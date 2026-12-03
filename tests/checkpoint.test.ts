import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import {
  SessionManager,
  buildSessionProjection,
  convertToLlm,
  sessionEntryToContextMessages,
  type CompactionEntry,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { capableModel, type ProviderIdentity } from "../src/capability.js";
import {
  checkpointHistory,
  createCheckpointDetails,
  createLayeredCheckpointDetails,
  checkpointMarker,
  fallbackSummary,
  fingerprintMessage,
  keptMessages,
  parseCheckpointDetails,
  prepareCheckpointLayer,
  projectCheckpointRequest,
  projectCheckpointTranscript,
  resolveLatestCheckpoint,
  withoutSystemMessages,
} from "../src/checkpoint.js";
import { legacyCheckpointSummary } from "./helpers.js";

const identity: ProviderIdentity = {
  provider: "custom-codex",
  api: "openai-codex-responses",
  modelId: "gpt-6.1-sol",
  baseUrl: "https://codex-gateway.example/v1",
  endpoint: "https://codex-gateway.example/v1/responses",
};
const opaque = { type: "compaction", encrypted_content: "opaque" };
function user(text: string, timestamp = 1): UserMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp };
}
function rawUser(text: string) {
  return { role: "user", content: [{ type: "input_text", text }] };
}
function checkpoint(kept: AgentMessage[] = [user("kept", 2)]) {
  return createCheckpointDetails({
    identity,
    replacementHistory: [rawUser("old"), opaque],
    keptMessages: kept,
  });
}

test("persists and validates the complete provider endpoint identity", () => {
  const details = checkpoint();
  assert.deepEqual(parseCheckpointDetails(details), details);
  for (const patch of [
    { provider: "other" },
    { modelId: "other" },
    { api: "anthropic-messages" },
    {
      baseUrl: "https://other.example/v1",
      endpoint: "https://other.example/v1/responses",
    },
  ]) {
    assert.ok(parseCheckpointDetails({ ...details, ...patch }));
  }
  assert.equal(
    parseCheckpointDetails({ ...details, baseUrl: "https://other.example/v1" }),
    undefined,
  );
  assert.equal(
    parseCheckpointDetails({ ...details, endpoint: "https://other.example/v1/responses" }),
    undefined,
  );
  assert.equal(parseCheckpointDetails({ ...details, version: 2 }), undefined);
  assert.doesNotMatch(JSON.stringify(details), /authorization|apiKey|token/i);
});

test("rejects bare query and fragment separators in configured and persisted checkpoint endpoints", () => {
  const details = checkpoint();
  const model: Model<Api> = {
    id: identity.modelId,
    name: "Fixture",
    api: identity.api,
    provider: identity.provider,
    baseUrl: identity.baseUrl,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 10_000,
  };
  const configuredModel = (endpoint: string) => ({
    ...model,
    compat: { ...model.compat, supportsStore: false, remoteCompaction: { protocol: "v2", endpoint } },
  });
  assert.equal(capableModel(configuredModel(identity.endpoint))?.identity.endpoint, identity.endpoint);
  assert.deepEqual(parseCheckpointDetails(details), details);

  const accepted: string[] = [];
  for (const separator of ["?", "#"]) {
    const endpoint = `${identity.endpoint}${separator}`;
    if (capableModel(configuredModel(endpoint)) !== undefined) accepted.push(`eligibility accepted ${endpoint}`);
    if (parseCheckpointDetails({ ...details, endpoint }) !== undefined) accepted.push(`checkpoint parser accepted ${endpoint}`);
  }
  assert.deepEqual(accepted, []);
});

test("projects exact retained messages for resume and rejects corrupt state", () => {
  const kept = user("kept", 2);
  const details = checkpoint([kept]);
  const summary: AgentMessage = {
    role: "compactionSummary",
    summary: fallbackSummary(details.checkpointId),
    tokensBefore: 100,
    timestamp: 1,
  };
  const after = user("after", 3);
  const projected = projectCheckpointRequest([summary, kept, after], details);
  assert.equal(projected?.length, 2);
  assert.match(JSON.stringify(projected?.[0]), /PI_CODEX_REMOTE_CHECKPOINT/);
  assert.equal(projectCheckpointRequest([summary, user("changed", 2), after], details), undefined);
  assert.equal(parseCheckpointDetails({ ...details, replacementHistory: [] }), undefined);
});

function toolResult(toolCallId: string, text: string, timestamp: number): ToolResultMessage {
  return { role: "toolResult", toolCallId, toolName: "read", content: [{ type: "text", text }], isError: false, timestamp };
}

function transcript(kept: AgentMessage[], after: AgentMessage[]) {
  const details = checkpoint(kept);
  const system: AgentMessage = { role: "system", content: "prompt", timestamp: 0 };
  const summary: AgentMessage = { role: "compactionSummary", summary: fallbackSummary(details.checkpointId), tokensBefore: 100, timestamp: 1 };
  const update: AgentMessage = { role: "system", content: "update", timestamp: 5 };
  return { details, system, summary, update, canonical: [system, summary, ...kept, update, ...after] };
}

test("keeps checkpoint system messages in place", async (t) => {
  const kept = user("kept", 2);
  const after = user("new user message", 6);
  const { details, system, summary, update, canonical } = transcript(
    [kept, toolResult("call-kept", "kept output", 3)],
    [after],
  );
  const edited = canonical.map((message) => message === kept ? user("edited retained message", kept.timestamp) : message);
  const cases = {
    "projectCheckpointTranscript exact match": () => projectCheckpointTranscript(canonical, canonical, details),
    "projectCheckpointTranscript provenance match": () => projectCheckpointTranscript(edited, canonical, details),
    projectCheckpointRequest: () => projectCheckpointRequest(canonical, details),
  };

  for (const [name, project] of Object.entries(cases)) {
    await t.test(name, () => {
      const projected = project();
      assert.ok(projected);
      assert.deepEqual(projected, [system, user(checkpointMarker(details.checkpointId), summary.timestamp), update, after]);
      assert.strictEqual(projected[0], system);
      assert.strictEqual(projected[2], update);
    });
  }
});

test("projects an unchanged request transcript exactly as a canonical request", () => {
  const after = user("after", 6);
  const { details, system, update, canonical } = transcript([user("kept", 2)], [after]);
  const projected = projectCheckpointTranscript(canonical, canonical, details);
  assert.deepEqual(projected, projectCheckpointRequest(canonical, details));
  assert.deepEqual(projected?.map((message) => message.role), ["system", "user", "system", "user"]);
  assert.strictEqual(projected?.[0], system);
  assert.strictEqual(projected?.[2], update);
  assert.strictEqual(projected?.[3], after);
});

test("traces request-local edits of retained messages to one marker without moving other messages", () => {
  const kept = [user("kept", 2), toolResult("call-kept", "kept output", 3)];
  const after = [user("after", 6), toolResult("call-after", "after output", 3)];
  const { details, system, summary, update, canonical } = transcript(kept, after);
  const note: AgentMessage = { role: "custom", customType: "note", content: "request-local note", display: false, timestamp: 1 };
  const request = [system, summary, note, user("[tagged] kept", 2), update, user("[tagged] after", 6), after[1]];
  const projected = projectCheckpointTranscript(request, canonical, details);
  assert.ok(projected);
  const exact = projectCheckpointRequest(canonical, details);
  assert.ok(exact);
  assert.deepEqual(projected.slice(0, 2), exact.slice(0, 2), "the leading system message and marker match the canonical projection");
  assert.deepEqual(projected.slice(2), [note, update, request[5], after[1]]);
  const pruned = projectCheckpointTranscript([summary, ...after], canonical, details);
  assert.deepEqual(pruned?.slice(1), after, "removed retained messages need no marker of their own");
});

test("skips request projection when a rewrite and insertion share one retained message's provenance", () => {
  const kept = user("kept", 2);
  const { details, canonical } = transcript([kept], [user("after", 6)]);
  const rewritten = user("rewritten retained message", kept.timestamp);
  const inserted = user("new request-local message", kept.timestamp);
  const request = canonical.flatMap((message) => message === kept ? [rewritten, inserted] : [message]);

  assert.equal(projectCheckpointTranscript(request, canonical, details), undefined,
    "Pi must keep its request, including the inserted message, when checkpoint replay is ambiguous");
});

test("does not consume the first live user message when a request prunes a same-timestamp retained message", () => {
  const live = user("live input", 2);
  const { details, summary, canonical } = transcript([user("kept", live.timestamp)], [live]);
  assert.equal(projectCheckpointTranscript([summary, live], canonical, details), undefined);
});

test("skips request projection without the summary, with ambiguous provenance, or with changed canonical history", () => {
  const { details, summary, canonical } = transcript([user("kept", 2)], [user("after", 6)]);
  assert.equal(projectCheckpointTranscript([user("[tagged] kept", 2), user("after", 6)], canonical, details), undefined);
  const repeated = transcript([user("kept", 2)], [user("same time", 2)]);
  assert.equal(projectCheckpointTranscript([repeated.summary, user("[tagged] kept", 2), user("same time", 2)],
    repeated.canonical, repeated.details), undefined);
  const edited = canonical.map((message) => message.role === "user" && message.timestamp === 2 ? user("edited", 2) : message);
  assert.equal(projectCheckpointTranscript([summary, user("[tagged] kept", 2)], edited, details), undefined);
});

test("selects checkpoints from the active fork only", () => {
  const first = checkpoint([]);
  const second = checkpoint([]);
  const entry = (id: string, details: ReturnType<typeof checkpoint>, parentId: string | null): CompactionEntry => ({
    type: "compaction",
    id,
    parentId,
    timestamp: "2026-01-01T00:00:00.000Z",
    summary: fallbackSummary(details.checkpointId),
    firstKeptEntryId: "kept",
    tokensBefore: 10,
    details,
  });
  const branch = [entry("first", first, null), entry("second", second, "first")];
  const latest = resolveLatestCheckpoint(branch);
  assert.equal(latest.state, "parsed");
  assert.equal(latest.details.checkpointId, second.checkpointId);
  const older = resolveLatestCheckpoint(branch.slice(0, 1));
  assert.equal(older.state, "parsed");
  assert.equal(older.details.checkpointId, first.checkpointId);
  const native = { ...entry("native", second, "second"), details: undefined, summary: "native" };
  assert.equal(resolveLatestCheckpoint([...branch, native]).state, "none");
});

test("round-trips custom API identities and rejects missing API identifiers", () => {
  const details = createCheckpointDetails({ identity: { ...identity, api: "custom-api" },
    replacementHistory: [opaque], keptMessages: [] });
  assert.deepEqual(parseCheckpointDetails(JSON.parse(JSON.stringify(details))), details);
  for (const api of [undefined, null, "", 42]) {
    assert.equal(parseCheckpointDetails({ ...details, api }), undefined);
  }
});

test("normalizes the legacy compaction alias when loading a saved checkpoint", () => {
  const details = checkpoint();
  const legacy = { ...details, replacementHistory: [rawUser("old"), { ...opaque, type: "compaction_summary" }] };
  assert.deepEqual(parseCheckpointDetails(legacy), details);
  const last = legacy.replacementHistory.at(-1);
  assert.ok(last && "type" in last);
  assert.equal(last.type, "compaction_summary");
});

test("persists retained images above the former checkpoint byte ceiling", () => {
  const image = { type: "input_image", image_url: `data:image/png;base64,${"x".repeat(9 * 1024 * 1024)}` };
  const details = createCheckpointDetails({ identity, replacementHistory: [{ role: "user", content: [image] }, opaque], keptMessages: [] });
  assert.deepEqual(parseCheckpointDetails(details), details);
});

function legacySession(scenario: "replacement" | "omission" | "older checkpoints" | "system update") {
  const session = SessionManager.inMemory();
  session.appendMessage(user("older", 0));
  const firstKeptEntryId = session.appendMessage(user("kept start", 1));
  const original = user("kept end", 2);
  const targetId = session.appendMessage(original);
  if (scenario === "replacement") session.appendContextEdit(targetId, { content: "edited end" });
  if (scenario === "omission") session.appendContextEdit(targetId, null);
  if (scenario === "older checkpoints") {
    session.appendCompaction("first summary", firstKeptEntryId, 100);
    session.appendMessage(user("between compactions", 3));
    session.appendCompaction("second summary", firstKeptEntryId, 100);
  }
  if (scenario === "system update") {
    session.appendMessage({ role: "system", content: "updated instructions", timestamp: 3 });
  }
  // Reproduce the v1 writer's raw-entry fingerprints before saving the checkpoint.
  const entries = session.buildContextEntries();
  const keptIndex = entries.findIndex((entry) => entry.id === firstKeptEntryId);
  const details = checkpoint(entries.slice(keptIndex).flatMap(sessionEntryToContextMessages));
  const entryId = session.appendCompaction(fallbackSummary(details.checkpointId), firstKeptEntryId, 100, details);
  return { session, details, entryId, firstKeptEntryId, targetId, original };
}

for (const scenario of ["replacement", "omission", "older checkpoints", "system update"] as const) {
  test(`loads legacy checkpoints with ${scenario} without changing persisted entries`, () => {
    const { session, details } = legacySession(scenario);
    const savedEntries = structuredClone(session.getEntries());
    const active = resolveLatestCheckpoint(session.getBranch());
    assert.equal(active.state, "parsed");
    const projected = projectCheckpointRequest(session.buildSessionProjection().messages, active.details);
    assert.ok(projected, "legacy checkpoint must replay against Pi's canonical messages");
    assert.notDeepEqual(active.details.keptMessageFingerprints, details.keptMessageFingerprints);
    assert.deepEqual(active.details.replacementHistory, details.replacementHistory);
    assert.equal(active.details.version, 1);
    assert.deepEqual(session.getEntries(), savedEntries);
  });
}

test("does not reinterpret later edits as a legacy fingerprint repair", () => {
  const { session, details, targetId, original } = legacySession("replacement");
  session.appendContextEdit(targetId, { content: original.content });
  const projected = session.buildSessionProjection();
  const restored = projected.entries.find((entry) => entry.sourceEntry.id === targetId)?.messages[0];
  assert.ok(restored);
  assert.equal(fingerprintMessage(restored), details.keptMessageFingerprints.at(-1));
  const active = resolveLatestCheckpoint(session.getBranch());
  assert.equal(active.state, "parsed");
  assert.equal(projectCheckpointRequest(projected.messages, active.details), undefined);
});

test("does not normalize corrupt legacy fingerprints", () => {
  const { session, details } = legacySession("replacement");
  details.keptMessageFingerprints[0] = fingerprintMessage(user("unrelated", 99));
  const active = resolveLatestCheckpoint(session.getBranch());
  assert.equal(active.state, "parsed");
  assert.deepEqual(active.details.keptMessageFingerprints, details.keptMessageFingerprints);
  assert.equal(projectCheckpointRequest(session.buildSessionProjection().messages, active.details), undefined);
});

test("requires the creation-time retained entries to repair legacy fingerprints", () => {
  const { session, details, firstKeptEntryId } = legacySession("replacement");
  const incomplete = session.getBranch().filter((entry) => entry.id !== firstKeptEntryId);
  const active = resolveLatestCheckpoint(incomplete);
  assert.equal(active.state, "parsed");
  assert.deepEqual(active.details.keptMessageFingerprints, details.keptMessageFingerprints);
  assert.equal(projectCheckpointRequest(session.buildSessionProjection().messages, active.details), undefined);
});

test("repairs only the selected checkpoint branch after navigating back", () => {
  const { session, entryId, targetId, original } = legacySession("replacement");
  session.appendContextEdit(targetId, { content: original.content });
  session.branch(entryId);
  const active = resolveLatestCheckpoint(session.getBranch());
  assert.equal(active.state, "parsed");
  assert.ok(projectCheckpointRequest(session.buildSessionProjection().messages, active.details));
});

test("caches a fingerprint per immutable message object without conflating equal copies", () => {
  let reads = 0;
  const message: UserMessage = { role: "user", timestamp: 1, get content() { reads++; return "unchanged"; } };
  const fingerprint = fingerprintMessage(message);
  const firstReads = reads;
  assert.ok(firstReads > 0);
  assert.equal(fingerprintMessage(message), fingerprint);
  assert.equal(reads, firstReads, "the same message is not serialized twice");
  assert.equal(fingerprintMessage({ timestamp: 1, content: "unchanged", role: "user" }), fingerprint);
  assert.notEqual(fingerprintMessage({ role: "user", content: "changed", timestamp: 1 }), fingerprint);
  assert.notEqual(fingerprintMessage({ role: "user", content: "unchanged", timestamp: 2 }), fingerprint);
});

test("caches normalized legacy details by entry object across branch array snapshots", () => {
  const { session, entryId, details } = legacySession("replacement");
  const original = session.getEntry(entryId);
  assert.ok(original?.type === "compaction");
  let reads = 0;
  const entry: CompactionEntry = { ...original, details: { ...details, get version() { reads++; return details.version; } } };
  const entries = session.getBranch().map((item) => item.id === entryId ? entry : item);
  const first = resolveLatestCheckpoint(entries);
  assert.equal(first.state, "parsed");
  const firstReads = reads;
  assert.ok(firstReads > 0);
  const second = resolveLatestCheckpoint([...entries]);
  assert.equal(second.state, "parsed");
  assert.equal(second.details, first.details);
  assert.equal(reads, firstReads, "parsing and legacy normalization run only once per entry");
  const copy = resolveLatestCheckpoint(entries.map((item) => item === entry ? { ...entry } : item));
  assert.equal(copy.state, "parsed");
  assert.deepEqual(copy.details, first.details);
  assert.notEqual(copy.details, first.details, "the cache is not keyed by persisted entry ID");
});

test("caches unparseable Codex checkpoints without reviving an older checkpoint", () => {
  let reads = 0;
  const details = checkpoint([]);
  const valid: CompactionEntry = { type: "compaction", id: "valid", parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z", summary: fallbackSummary(details.checkpointId),
    firstKeptEntryId: "kept", tokensBefore: 10, details };
  const invalid: CompactionEntry = { ...valid, id: "invalid", parentId: valid.id,
    details: { ...details, get version() { reads++; return undefined; } } };
  assert.equal(resolveLatestCheckpoint([valid, invalid]).state, "invalid");
  const firstReads = reads;
  assert.ok(firstReads > 0);
  assert.equal(resolveLatestCheckpoint([valid, invalid]).state, "invalid");
  assert.equal(reads, firstReads);
  const older = resolveLatestCheckpoint([valid]);
  assert.equal(older.state, "parsed");
  assert.equal(older.details.checkpointId, details.checkpointId);
  const reloaded: CompactionEntry = { ...invalid, details };
  const restored = resolveLatestCheckpoint([valid, reloaded]);
  assert.equal(restored.state, "parsed");
  assert.equal(restored.details.checkpointId, details.checkpointId);
});

function localizedToolMessage(): ToolResultMessage {
  return { role: "toolResult", toolCallId: "call", toolName: "fixture",
    content: [{ type: "text", text: "original output" }],
    details: { z: 1, ä: 2, Case: 3, case: 4 }, isError: false, timestamp: 2 };
}

test("new checkpoints replay unchanged across default collation changes", (t) => {
  let compare = new Intl.Collator("en-US").compare;
  t.mock.method(String.prototype, "localeCompare", function(this: string, other: string) { return compare(String(this), other); });
  const session = SessionManager.inMemory();
  const firstKept = session.appendMessage(localizedToolMessage());
  const details = checkpoint(keptMessages(session.buildSessionProjection(), firstKept));
  session.appendCompaction(fallbackSummary(details.checkpointId), firstKept, 100, details);
  const saved = JSON.stringify(session.getBranch());
  compare = new Intl.Collator("sv-SE").compare;
  const entries: SessionEntry[] = JSON.parse(saved);
  const restored = resolveLatestCheckpoint(entries);
  assert.equal(restored.state, "parsed");
  assert.ok(projectCheckpointRequest(buildSessionProjection(entries).messages, restored.details));
  assert.equal(fingerprintMessage(localizedToolMessage()), details.keptMessageFingerprints[0]);
  assert.equal(JSON.stringify(entries), saved);
});

// Golden hashes produced by the locale-sorted v1 writer, including its raw-entry predecessor.
const localeFingerprints = [
  { locale: "en-US", original: "f4805842843b412c0530ed203b067c63e8a91e805e48001db7f465638def5d1f",
    edited: "13ad52f731c97891aeac5e7113dcfdd24b2da7806872f8caa8e12ad9a5c6fee5" },
  { locale: "sv-SE", original: "f431c01890641c90d21522b23c5a1993911c94c4257a5d181debe0481060e47c",
    edited: "6bb925063d760fd715f71378f4fb9b4a267d0dbb2a7ff2ad7614ee6ede138723" },
];

for (const fixture of localeFingerprints) {
  for (const shape of ["canonical", "raw"] as const) {
    for (const editedAfterCheckpoint of [false, true]) {
      test(`loads ${fixture.locale} ${shape} legacy hashes and ${editedAfterCheckpoint ? "rejects later edits" : "preserves replay"}`, (t) => {
        const compare = new Intl.Collator(fixture.locale).compare;
        t.mock.method(String.prototype, "localeCompare", function(this: string, other: string) { return compare(String(this), other); });
        const session = SessionManager.inMemory();
        const targetId = session.appendMessage(localizedToolMessage());
        session.appendContextEdit(targetId, { content: [{ type: "text", text: "edited output" }] });
        const details = checkpoint(keptMessages(session.buildSessionProjection(), targetId));
        details.keptMessageFingerprints = [shape === "raw" ? fixture.original : fixture.edited];
        session.appendCompaction(fallbackSummary(details.checkpointId), targetId, 100, details);
        if (editedAfterCheckpoint) {
          session.appendContextEdit(targetId, { content: [{ type: "text", text: "original output" }] });
        }
        const saved = structuredClone(session.getEntries());
        const active = resolveLatestCheckpoint(session.getBranch());
        assert.equal(active.state, "parsed");
        assert.notEqual(active.details.keptMessageFingerprints[0], fixture.edited, "normalize to locale-independent hashes");
        const projected = projectCheckpointRequest(session.buildSessionProjection().messages, active.details);
        assert.equal(projected !== undefined, !editedAfterCheckpoint);
        assert.deepEqual(session.getEntries(), saved);
        assert.equal(active.details.version, 1);
      });
    }
  }
}

test("does not guess an unverifiable legacy locale or rewrite its checkpoint", (t) => {
  const compare = new Intl.Collator("en-US").compare;
  t.mock.method(String.prototype, "localeCompare", function(this: string, other: string) { return compare(String(this), other); });
  const session = SessionManager.inMemory();
  const firstKept = session.appendMessage(localizedToolMessage());
  const details = checkpoint([localizedToolMessage()]);
  details.keptMessageFingerprints = [localeFingerprints[1].original];
  session.appendCompaction(fallbackSummary(details.checkpointId), firstKept, 100, details);
  const saved = structuredClone(session.getEntries());
  const active = resolveLatestCheckpoint(session.getBranch());
  assert.equal(active.state, "parsed");
  assert.deepEqual(active.details.keptMessageFingerprints, details.keptMessageFingerprints);
  assert.equal(projectCheckpointRequest(session.buildSessionProjection().messages, active.details), undefined);
  assert.deepEqual(session.getEntries(), saved);
});

test("withoutSystemMessages removes interleaved system messages while preserving order and references", () => {
  const first = user("first", 1);
  const tool: AgentMessage = { role: "toolResult", toolCallId: "call", toolName: "read",
    content: [{ type: "text", text: "system" }], isError: false, timestamp: 3 };
  const custom: AgentMessage = { role: "custom", customType: "system", content: "metadata", display: false, timestamp: 5 };
  const last = user("last", 7);
  const input: readonly AgentMessage[] = Object.freeze([
    { role: "system", content: "first prompt", timestamp: 0 }, first,
    { role: "system", content: "middle prompt", timestamp: 2 }, tool,
    { role: "system", content: "another prompt", timestamp: 4 }, custom, last,
    { role: "system", content: "last prompt", timestamp: 8 },
  ]);
  const saved = structuredClone(input);
  const result = withoutSystemMessages(input);
  const expected = [first, tool, custom, last];
  assert.deepEqual(result, expected);
  for (const [index, message] of expected.entries()) assert.equal(result[index], message);
  assert.deepEqual(input, saved);
});

test("withoutSystemMessages handles empty and all-system transcripts and only filters the exact role", () => {
  assert.deepEqual(withoutSystemMessages([]), []);
  assert.deepEqual(withoutSystemMessages([{ role: "system" }, { role: "system" }]), []);
  const input = [{ role: "SYSTEM", text: "preserve case" }, { role: "user", text: "preserve" }];
  const result = withoutSystemMessages(input);
  assert.deepEqual(result, input);
  assert.notEqual(result, input);
});

test("persisted legacy summaries restore only their own unchanged checkpoint history", () => {
  const kept = user("kept", 2);
  const details = checkpoint([kept]);
  const summary: AgentMessage = { role: "compactionSummary", summary: legacyCheckpointSummary(details.checkpointId), tokensBefore: 100, timestamp: 1 };
  assert.ok(projectCheckpointRequest([summary, kept], details));
  assert.equal(projectCheckpointRequest([summary, user("edited", 2)], details), undefined);
  assert.equal(projectCheckpointRequest([{ ...summary, summary: legacyCheckpointSummary("different-checkpoint") }, kept], details), undefined);
});

test("checkpointHistory frames a layered v2 text summary like Pi's compaction summary while keeping persisted text raw", () => {
  const session = SessionManager.inMemory();
  session.appendMessage(user("before-a", 1));
  const keptByA = user("kept-by-a", 2);
  const firstKeptA = session.appendMessage(keptByA);
  const prior = checkpoint([keptByA]);
  session.appendCompaction(fallbackSummary(prior.checkpointId), firstKeptA, 100, prior);
  session.appendMessage(user("dropped-after-a", 3));
  const firstKeptB = session.appendMessage(user("retained-tail", 4));

  const rawSummary = "## Goal\nPreserve layered summary framing.";
  const projection = session.buildSessionProjection();
  assert.equal(prepareCheckpointLayer(projection, firstKeptB, prior).length, 1);
  const layered = createLayeredCheckpointDetails(prior, keptMessages(projection, firstKeptB), rawSummary);
  assert.equal(layered.version, 2);
  assert.equal(layered.textSummary, rawSummary);

  const [llmSummary] = convertToLlm([{ role: "compactionSummary", summary: rawSummary, tokensBefore: 100, timestamp: 5 }]);
  assert.ok(llmSummary && llmSummary.role === "user" && Array.isArray(llmSummary.content) && llmSummary.content[0]?.type === "text");
  assert.deepEqual(checkpointHistory(layered), [
    ...prior.replacementHistory,
    { type: "message", role: "user", content: [{ type: "input_text", text: llmSummary.content[0].text }] },
  ]);
});
