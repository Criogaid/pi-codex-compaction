import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Model, Tool, UserMessage, SystemMessage } from "@earendil-works/pi-ai";
import { createGrammarToolInputProperties } from "@earendil-works/pi-ai/api/constrained-sampling";
import { convertResponsesMessages, convertResponsesTools } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { getDeclaredTools, normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { CapableModel } from "../src/capability.js";
import { checkpointMarker, createCheckpointDetails, fallbackSummary, fingerprintMessage } from "../src/checkpoint.js";
import { applyProviderRequest, compactionRequest, RequestSnapshotTracker, type ProviderRequestInputs } from "../src/request-snapshot.js";
import { isObject, type JsonObject } from "../src/protocol.js";

const sessionId = "snapshot-session";
const model: Model<"openai-responses"> = {
  id: "gpt-6.1-sol", name: "GPT-6.1 Sol", provider: "custom-codex", api: "openai-responses",
  baseUrl: "https://codex-gateway.example/v1", reasoning: true, input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 10_000,
};
const target: CapableModel = {
  model, identity: { provider: model.provider, api: model.api, modelId: model.id,
    baseUrl: model.baseUrl, endpoint: `${model.baseUrl}/responses` },
};
const tools: Tool[] = [{ name: "read", description: "Read", parameters: { type: "object", properties: {} } }];
const user = (content = "source", timestamp = 1): UserMessage => ({ role: "user", content, timestamp });
const system = (content = "canonical prompt", timestamp = 0): SystemMessage => ({ role: "system", content, timestamp });
const declarationsInTranscript: Parameters<typeof compactionRequest>[5] = {
  blockImages: false,
  tools: () => assert.fail("the transcript already declares its tools"),
};
const inputs: ProviderRequestInputs = {
  systemPrompt: "canonical prompt", thinkingLevel: "low", settings: {}, activeTools: ["read"],
  tools: [{ ...tools[0], exposure: "direct", sourceInfo: { path: "<inline:test>", source: "inline", scope: "temporary", origin: "top-level" } }],
};
const noPayload = () => ({ payload: undefined, inputs, replay: "skipped" as const });

function preparedTracker(canonical: AgentMessage[], projected: AgentMessage[] = canonical, forceSystemPrompt?: string) {
  const tracker = new RequestSnapshotTracker();
  tracker.recordRunStart(sessionId, { cwd: process.cwd(), forceSystemPrompt });
  tracker.recordContext(sessionId, target, () => canonical);
  tracker.recordProjectedRequest(sessionId, target, () => canonical, () => undefined, projected, false);
  return tracker;
}

test("current returns the live context projection without inferring a prompt override", () => {
  const tracker = new RequestSnapshotTracker();
  const live = tracker.current();
  const canonical = [system(), user()];
  const projected = [system("projected prompt"), user("projected source")];
  tracker.recordContext(sessionId, target, () => canonical);
  tracker.recordProjectedRequest(sessionId, target, () => canonical, () => undefined, projected, false);
  assert.deepEqual(live.context, undefined);
  tracker.recordProviderRequest(sessionId, target, () => canonical, () => "forced prompt", noPayload);
  assert.equal(tracker.current(), live);
  const snapshot = tracker.current().context;
  assert.ok(snapshot);
  assert.deepEqual(snapshot.messages, projected);
  assert.notEqual(snapshot.messages, projected);
  assert.deepEqual(snapshot.sourceFingerprints, canonical.map(fingerprintMessage));
  assert.equal(tracker.current(), live);
  const request = compactionRequest(live, sessionId, target, canonical, inputs, declarationsInTranscript);
  assert.deepEqual(request.context.messages, projected);
});

test("reset clears pending and published state without changing a previously returned view", () => {
  const canonical = [system(), user()];
  const tracker = preparedTracker(canonical, canonical, "forced prompt");
  tracker.recordProviderRequest(sessionId, target, () => canonical, () => "forced prompt", noPayload);
  const previous = tracker.current();
  const snapshot = previous.context;
  const override = previous.promptOverride;
  assert.ok(snapshot && override);
  tracker.reset();
  assert.notEqual(tracker.current(), previous);
  assert.deepEqual(tracker.current(), {});
  tracker.recordProviderRequest(sessionId, undefined, () => assert.fail("unsupported provider must not read canonical"),
    () => assert.fail("unsupported provider must not read prompt"), () => assert.fail("unsupported provider must not observe payload"));
  assert.equal(tracker.current().context, undefined);
  assert.equal(tracker.current().promptOverride, undefined);
  assert.equal(previous.context, snapshot);
  assert.equal(previous.promptOverride, override);
  tracker.recordProjectedRequest(sessionId, target, () => assert.fail("reset must also clear the pending source"),
    () => assert.fail("checkpoint must remain lazy"), canonical, false);
  const next = [system("next prompt"), user("next source", 2)];
  tracker.recordContext(sessionId, target, () => next);
  tracker.recordProjectedRequest(sessionId, target, () => next, () => undefined, next, false);
  tracker.recordProviderRequest(sessionId, target, () => next, () => "next forced prompt", noPayload);
  assert.deepEqual(tracker.current().context?.messages, next);
  assert.equal(tracker.current().promptOverride, undefined);
  assert.equal(previous.context, snapshot);
  assert.equal(previous.promptOverride, override);
});

for (const scenario of ["no source", "no target", "different session", "different model", "different backend", "changed prompt", "changed text", "changed timestamp", "extra message"] as const) {
  test(`recordProjectedRequest rejects ${scenario} and consumes the pending source`, (t) => {
    const canonical = [system(), user()];
    const tracker = new RequestSnapshotTracker();
    if (scenario !== "no source") tracker.recordContext(sessionId, target, () => canonical);
    const messages = scenario === "changed text" ? [system(), user("changed")]
      : scenario === "changed timestamp" ? [system(), user("source", 2)]
      : scenario === "changed prompt" ? [system("changed prompt"), user()]
      : scenario === "extra message" ? [...canonical, user("extra", 2)] : canonical;
    const readCanonical = t.mock.fn(() => messages);
    const readCheckpoint = t.mock.fn(() => undefined);
    const requestTarget = scenario === "no target" ? undefined
      : scenario === "different model" ? { ...target, model: { ...model, id: "other" } }
      : scenario === "different backend" ? { ...target, identity: { ...target.identity, endpoint: "https://other.example/responses" } } : target;
    tracker.recordProjectedRequest(scenario === "different session" ? "other-session" : sessionId,
      requestTarget, readCanonical, readCheckpoint, canonical, false);
    assert.equal(readCanonical.mock.callCount(), scenario.startsWith("changed") || scenario === "extra message" ? 1 : 0);
    assert.equal(readCheckpoint.mock.callCount(), 0);
    tracker.recordProjectedRequest(sessionId, target, () => assert.fail("a rejected source is consumed"), readCheckpoint, canonical, false);
    tracker.recordProviderRequest(sessionId, target, () => canonical, () => "canonical prompt", noPayload);
    assert.equal(tracker.current().context, undefined);
  });
}

test("canonical matching ignores interleaved system messages and captures a single pending projection", () => {
  const canonical = [system("first prompt"), user("first"), system("latest prompt", 2), user("second", 3)];
  const projected = [system("provider prompt", 2), user("projected conversation", 3)];
  const tracker = preparedTracker(canonical, projected);
  tracker.recordProviderRequest(sessionId, target, () => canonical, () => "latest prompt", noPayload);
  assert.deepEqual(tracker.current().context?.messages, projected);
  tracker.recordProjectedRequest(sessionId, target, () => assert.fail("a projected source is consumed once"),
    () => assert.fail("no second checkpoint read"), projected, false);
  tracker.recordProviderRequest(sessionId, target, () => canonical, () => "latest prompt", noPayload);
  assert.equal(tracker.current().context, undefined);
});

test("a checkpoint projects the source before binding and reusing the ordinary request", () => {
  const kept = user("kept", 2);
  const details = createCheckpointDetails({ identity: target.identity, checkpointId: "snapshot-checkpoint",
    replacementHistory: [{ type: "compaction", encrypted_content: "opaque" }], keptMessages: [kept] });
  const summary: AgentMessage = { role: "compactionSummary", summary: fallbackSummary(details.checkpointId), tokensBefore: 100, timestamp: 1 };
  const head = system();
  const after = user("after", 3);
  const canonical = [head, summary, kept, after];
  const projected = [head, user("provider projection", 1), after];
  const marker: UserMessage = { role: "user", content: [{ type: "text", text: checkpointMarker(details.checkpointId) }], timestamp: 1 };
  const source = [head, marker, after];
  const tracker = new RequestSnapshotTracker();
  tracker.recordContext(sessionId, target, () => canonical);
  tracker.recordProjectedRequest(sessionId, target, () => canonical, () => details, projected, false);
  tracker.recordProviderRequest(sessionId, target, () => canonical, () => "canonical prompt", noPayload);
  assert.deepEqual(tracker.current().context?.sourceFingerprints, source.map(fingerprintMessage));
  const result = compactionRequest(tracker.current(), sessionId, target, source, inputs, declarationsInTranscript);
  assert.deepEqual(result.messages, projected);
  assert.deepEqual(result.context, { messages: projected });
});

test("an invalid checkpoint projection cannot publish an ordinary context snapshot", () => {
  const details = createCheckpointDetails({ identity: target.identity, checkpointId: "invalid-projection",
    replacementHistory: [{ type: "compaction", encrypted_content: "opaque" }], keptMessages: [user("kept", 2)] });
  const canonical: AgentMessage[] = [system(), { role: "compactionSummary", summary: fallbackSummary(details.checkpointId), tokensBefore: 100, timestamp: 1 }, user("edited kept", 2)];
  const tracker = new RequestSnapshotTracker();
  tracker.recordContext(sessionId, target, () => canonical);
  tracker.recordProjectedRequest(sessionId, target, () => canonical, () => details, canonical, false);
  tracker.recordProviderRequest(sessionId, target, () => canonical, () => "canonical prompt", noPayload);
  assert.equal(tracker.current().context, undefined);
});

test("compaction reuses the projected prefix, appends new messages, and does not mutate either input", () => {
  const canonical = [system(), user()];
  const projected = [system(), user("projected source")];
  const tracker = preparedTracker(canonical, projected);
  tracker.recordProviderRequest(sessionId, target, () => canonical, () => "canonical prompt", noPayload);
  const current = [...canonical, user("new suffix", 2)];
  const saved = structuredClone({ current, projected });
  const result = compactionRequest(tracker.current(), sessionId, target, current, inputs, declarationsInTranscript);
  assert.deepEqual(result.messages, [...projected, current[2]]);
  assert.deepEqual(result.context, { messages: [...projected, current[2]] });
  assert.notEqual(result.messages[1], projected[1]);
  assert.deepEqual({ current, projected }, saved);
});

for (const scenario of ["session", "model", "backend", "changed prefix", "shortened prefix"] as const) {
  test(`compaction rejects a snapshot with a mismatched ${scenario}`, () => {
    const canonical = [system(), user()];
    const tracker = preparedTracker(canonical, [system(), user("must not be reused")]);
    tracker.recordProviderRequest(sessionId, target, () => canonical, () => "canonical prompt", noPayload);
    const requestTarget = scenario === "model" ? { ...target, model: { ...model, id: "other" }, identity: { ...target.identity, modelId: "other" } }
      : scenario === "backend" ? { ...target, identity: { ...target.identity, endpoint: "https://other.example/responses" } } : target;
    const current = scenario === "changed prefix" ? [system(), user("edited")]
      : scenario === "shortened prefix" ? [system()] : canonical;
    const result = compactionRequest(tracker.current(), scenario === "session" ? "other-session" : sessionId,
      requestTarget, current, inputs, declarationsInTranscript);
    assert.deepEqual(result.context, { messages: current });
    assert.equal(result.messages, current);
  });
}

test("a prompt override replaces the system text while retaining transcript tools and omitting fallback declarations", () => {
  const head: SystemMessage = { ...system(), toolsAdded: tools };
  const canonical = [head, user()];
  const tracker = preparedTracker(canonical, canonical, "forced prompt");
  tracker.recordProviderRequest(sessionId, target, () => canonical, () => "forced prompt", noPayload);
  const result = compactionRequest(tracker.current(), sessionId, target, canonical, inputs, declarationsInTranscript);
  assert.deepEqual(result.context, { messages: [{ ...head, content: "forced prompt" }, canonical[1]] });
  assert.deepEqual(canonical[0], head);
});

test("a changed system head invalidates a saved prompt override", () => {
  const canonical = [system(), user()];
  const tracker = new RequestSnapshotTracker();
  tracker.recordProviderRequest(sessionId, target, () => canonical, () => "forced prompt", noPayload);
  const current = [system("edited canonical prompt"), user()];
  const result = compactionRequest(tracker.current(), sessionId, target, current, inputs, declarationsInTranscript);
  assert.deepEqual(result.context, { messages: current });
});

test("a transcript without system messages includes the supplied prompt and loads tools", (t) => {
  const current = [user()];
  const readTools = t.mock.fn(() => tools);
  const result = compactionRequest({}, sessionId, target, current, { ...inputs, systemPrompt: "declared prompt" },
    { blockImages: false, tools: readTools });
  assert.deepEqual(result.context, { systemPrompt: "declared prompt", tools, messages: current });
  assert.equal(result.messages, current);
  assert.equal(readTools.mock.callCount(), 1);
});

for (const blockImages of [true, false]) {
  test(`image blocking ${blockImages} preserves text order and deduplicates only adjacent placeholders`, () => {
    const image = { type: "image" as const, data: "fixture", mimeType: "image/png" };
    const probe: UserMessage = { role: "user", content: [image], timestamp: 0 };
    const projected = compactionRequest({}, sessionId, target, [system(), probe], inputs, { ...declarationsInTranscript, blockImages: true });
    const projectedUser = projected.context.messages[1];
    assert.equal(projectedUser.role, "user");
    assert.ok(Array.isArray(projectedUser.content));
    const blocked = projectedUser.content[0];
    assert.ok(blocked.type === "text" && blocked.text.length > 0);
    const text = { type: "text" as const, text: "between images" };
    const content = [image, image, blocked, text, image, image];
    const head = system();
    const imageUser: UserMessage = { role: "user", content, timestamp: 1 };
    const tool: AgentMessage = { role: "toolResult", toolCallId: "read-call", toolName: "read", content, isError: false, timestamp: 2 };
    const textOnly: UserMessage = { role: "user", content: [blocked, blocked], timestamp: 3 };
    const current = [head, imageUser, tool, textOnly];
    const saved = structuredClone(current);
    const result = compactionRequest({}, sessionId, target, current, inputs, { ...declarationsInTranscript, blockImages });
    const expected = blockImages ? [blocked, text, blocked] : content;
    assert.deepEqual(result.context, { messages: [head, { ...imageUser, content: expected }, { ...tool, content: expected }, textOnly] });
    assert.deepEqual(current, saved);
  });
}

function observedRequest(canonical: AgentMessage[], payload: unknown, state = inputs) {
  const tracker = preparedTracker(canonical);
  tracker.recordProviderRequest(sessionId, target, () => canonical, () => state.systemPrompt, () => ({ payload, inputs: state, replay: "skipped" }));
  return tracker;
}

const wirePayload = () => ({
  model: model.id, instructions: "wire-prompt", tools: [{ type: "function", name: "router", parameters: { type: "object" } }],
  reasoning: { effort: "medium" }, prompt_cache_key: "wire-cache-key", prompt_cache_retention: "24h", service_tier: "priority",
  text: { verbosity: "low", format: { type: "json_object" } },
  input: [{ type: "message", role: "developer", content: [{ type: "input_text", text: "wire-prefix" }] },
    { type: "additional_tools", tools: [{ type: "function", name: "internal_read", parameters: { type: "object" } }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "source" }] }],
  max_output_tokens: 123, store: true, stream: false, metadata: { private: "not-copied" },
});

test("observed declarations and cache fields survive newer messages without copying transient state", () => {
  const canonical = [system(), user()];
  const observed = wirePayload();
  const tracker = observedRequest(canonical, observed);
  const current = [...canonical, user("new turn", 2)];
  const { providerRequest: snapshot } = compactionRequest(tracker.current(), sessionId, target, current, inputs, declarationsInTranscript);
  assert.ok(snapshot?.prefix);
  observed.tools[0].name = "mutated-after-capture";
  observed.input[0].content?.push({ type: "input_text", text: "mutated-after-capture" });
  const fresh = { model: model.id, input: [{ role: "system", content: "fresh prompt" },
    { role: "user", content: [{ type: "input_text", text: snapshot.prefix.boundary }] }, { role: "user", content: "new turn" },
    { role: "user", content: [{ type: "input_text", text: `${snapshot.prefix.boundary}_END` }] }],
    tools: [], text: { verbosity: "high" }, max_output_tokens: 4_096, store: false, stream: true };
  const { payload: result } = applyProviderRequest(fresh, target, snapshot, new Set());
  const original = wirePayload();
  assert.deepEqual(result.tools, original.tools);
  assert.deepEqual(result.reasoning, original.reasoning);
  assert.equal(result.prompt_cache_key, original.prompt_cache_key);
  assert.equal(result.prompt_cache_retention, original.prompt_cache_retention);
  assert.equal(result.service_tier, original.service_tier);
  assert.deepEqual(result.text, original.text);
  assert.deepEqual(result.input, [...original.input, fresh.input[2]]);
  assert.equal(result.previous_response_id, undefined);
  assert.equal(result.metadata, undefined);
  assert.equal(result.max_output_tokens, fresh.max_output_tokens);
  assert.equal(result.store, fresh.store);
  assert.equal(result.stream, fresh.stream);
  assert.deepEqual(fresh.tools, []);
});

for (const scenario of [
  { name: "equal effort updates", prefixEffort: "low", suffixEffort: "low", tailEffort: "low", newMessage: true, reuse: "trim" },
  { name: "different effort updates", prefixEffort: "low", suffixEffort: "high", tailEffort: "high", newMessage: true, reuse: "trim" },
  { name: "only a request-level update after the join", prefixEffort: "low", suffixEffort: undefined, tailEffort: "low", newMessage: false, reuse: "trim" },
  { name: "an effort update moved before its assistant reply", prefixEffort: "low", suffixEffort: "low", tailEffort: undefined, newMessage: true, reuse: "trim" },
  { name: "only a trailing prefix update", prefixEffort: "low", suffixEffort: undefined, tailEffort: undefined, newMessage: true, reuse: "fresh" },
  { name: "only a leading suffix update", prefixEffort: undefined, suffixEffort: "high", tailEffort: undefined, newMessage: true, reuse: "fresh" },
  { name: "neither side has an update", prefixEffort: undefined, suffixEffort: undefined, tailEffort: undefined, newMessage: true, reuse: "keep" },
  { name: "an empty suffix and tail", prefixEffort: "low", suffixEffort: undefined, tailEffort: undefined, newMessage: false, reuse: "fresh" },
  { name: "a matching tail without a leading suffix update", prefixEffort: "low", suffixEffort: undefined, tailEffort: "high", newMessage: true, reuse: "trim" },
]) {
  test(`wire prefix join preserves input and contextual alignment for ${scenario.name}`, () => {
    const canonical = [system(), user()];
    const prefix: JsonObject[] = [{ role: "user", content: "source" }];
    if (scenario.prefixEffort) prefix.push({ type: "configuration_update", reasoning: { effort: scenario.prefixEffort } });
    const tracker = observedRequest(canonical, { ...wirePayload(), input: prefix });
    const { providerRequest: captured } = compactionRequest(tracker.current(), sessionId, target, canonical, inputs, declarationsInTranscript);
    assert.ok(captured?.prefix);
    const snapshot = { ...captured, prefix: { ...captured.prefix, contextual: prefix.map((_, index) => index === 0) } };
    const suffix: JsonObject[] = [];
    if (scenario.suffixEffort) suffix.push({ type: "configuration_update", reasoning: { effort: scenario.suffixEffort } });
    if (scenario.newMessage) suffix.push(scenario.suffixEffort
      ? { type: "message", role: "assistant", content: [{ type: "output_text", text: "Reply", annotations: [] }] }
      : { role: "user", content: "new turn" });
    const tail: JsonObject[] = scenario.tailEffort
      ? [{ type: "configuration_update", reasoning: { effort: scenario.tailEffort } }] : [];
    const fresh = { model: model.id, instructions: "fresh prompt", input: [
      { role: "user", content: "fresh serialization" },
      { role: "user", content: [{ type: "input_text", text: snapshot.prefix.boundary }] },
      ...suffix,
      { role: "user", content: [{ type: "input_text", text: `${snapshot.prefix.boundary}_END` }] },
      ...tail,
    ] };
    const contextItems = new Set(suffix.filter((item) => item.role === "user"));
    const before = structuredClone({ snapshot, fresh });
    const result = applyProviderRequest(fresh, target, snapshot, contextItems);
    const keptPrefix = scenario.reuse === "fresh" ? fresh.input.slice(0, 1)
      : scenario.reuse === "trim" ? prefix.slice(0, -1) : prefix;
    assert.deepEqual(result.payload.input, [...keptPrefix, ...suffix, ...tail]);
    assert.equal(result.payload.instructions, scenario.reuse === "fresh" ? fresh.instructions : wirePayload().instructions);
    assert.deepEqual(result.contextual, [
      ...keptPrefix.map((_, index) => scenario.reuse !== "fresh" && index === 0),
      ...[...suffix, ...tail].map((item) => contextItems.has(item)),
    ]);
    assert.equal(result.requestTailLength, tail.length);
    assert.deepEqual({ snapshot, fresh }, before);
  });
}

test("a multi-item request tail preserves fresh history, fields and contextual flags", () => {
  const canonical = [system(), user()];
  const history = { role: "user", content: "observed source" };
  const observedTail = [{ type: "configuration_update", reasoning: { effort: "low" } },
    { type: "request_options", policy: "previous" }];
  const tracker = observedRequest(canonical, { ...wirePayload(), input: [history, ...observedTail] });
  const { providerRequest: captured } = compactionRequest(tracker.current(), sessionId, target, canonical, inputs, declarationsInTranscript);
  assert.ok(captured?.prefix);
  const snapshot = { ...captured, prefix: { ...captured.prefix, contextual: [true, false, true] } };
  const suffix = { role: "user", content: "new turn" };
  const tail = [{ type: "configuration_update", reasoning: { effort: "high" } },
    { type: "request_options", policy: "current" }];
  const fresh = { model: model.id, instructions: "fresh prompt", input: [
    { role: "user", content: "fresh serialization" },
    { role: "user", content: [{ type: "input_text", text: snapshot.prefix.boundary }] },
    suffix,
    { role: "user", content: [{ type: "input_text", text: `${snapshot.prefix.boundary}_END` }] },
    ...tail,
  ] };
  const before = structuredClone({ snapshot, fresh });
  const result = applyProviderRequest(fresh, target, snapshot, new Set([suffix]));
  assert.deepEqual(result.payload, { ...fresh, input: [fresh.input[0], suffix, ...tail] });
  assert.deepEqual(result.contextual, [false, true, false, false]);
  assert.equal(result.requestTailLength, tail.length);
  assert.deepEqual({ snapshot, fresh }, before);
});

for (const scenario of [
  { name: "different item type", tail: [{ type: "request_options" }] },
  { name: "different item role", tail: [{ type: "configuration_update", role: "user" }] },
  { name: "more tail items than observed input", tail: [
    { type: "configuration_update" }, { type: "configuration_update" }, { type: "configuration_update" },
  ] },
]) {
  test(`a request tail with ${scenario.name} uses fresh serialization and fields`, () => {
    const canonical = [system(), user()];
    const tracker = observedRequest(canonical, { ...wirePayload(), input: [
      { role: "user", content: "observed source" },
      { type: "configuration_update", reasoning: { effort: "low" } },
    ] });
    const { providerRequest: snapshot } = compactionRequest(tracker.current(), sessionId, target, canonical, inputs, declarationsInTranscript);
    assert.ok(snapshot?.prefix);
    const head = { role: "user", content: "fresh source" };
    const suffix = { role: "user", content: "new turn" };
    const fresh = { model: model.id, instructions: "fresh prompt", tools: [], input: [
      head, { role: "user", content: [{ type: "input_text", text: snapshot.prefix.boundary }] },
      suffix, { role: "user", content: [{ type: "input_text", text: `${snapshot.prefix.boundary}_END` }] },
      ...scenario.tail,
    ] };
    const before = structuredClone({ snapshot, fresh });
    const result = applyProviderRequest(fresh, target, snapshot, new Set([head, scenario.tail[0]]));
    assert.deepEqual(result.payload, { ...fresh, input: [head, suffix, ...scenario.tail] });
    assert.deepEqual(result.contextual, [true, false, ...scenario.tail.map((_, index) => index === 0)]);
    assert.deepEqual({ snapshot, fresh }, before);
  });
}

test("wire snapshots reject session, backend, source, prompt, tool, thinking and settings changes", () => {
  const canonical = [system(), user()];
  const tracker = observedRequest(canonical, wirePayload());
  const snapshots = tracker.current();
  assert.equal(
    compactionRequest(snapshots, "different-session", target, canonical, inputs,
      declarationsInTranscript).providerRequest, undefined);
  const otherBackend = { ...target, identity: { ...target.identity, baseUrl: "https://other.example", endpoint: "https://other.example/responses" } };
  assert.equal(compactionRequest(snapshots, sessionId, otherBackend, canonical, inputs, declarationsInTranscript).providerRequest, undefined);
  assert.equal(
    compactionRequest(snapshots, sessionId, target, [system(), user("edited")], inputs,
      declarationsInTranscript).providerRequest, undefined);
  assert.equal(compactionRequest(snapshots, sessionId, target, [system()], inputs, declarationsInTranscript).providerRequest, undefined);
  for (const changed of [
    { ...inputs, systemPrompt: "updated" },
    { ...inputs, thinkingLevel: "high" as const },
    { ...inputs, activeTools: ["new-tool"] },
    { ...inputs, tools: inputs.tools.map((tool) => ({ ...tool, parameters: { type: "object", properties: { path: { type: "string" } } } })) },
    { ...inputs, settings: { transport: "websocket" as const } },
  ]) assert.equal(compactionRequest(snapshots, sessionId, target, canonical, changed, declarationsInTranscript).providerRequest, undefined);
  const { providerRequest: snapshot } = compactionRequest(snapshots, sessionId, target, canonical, inputs, declarationsInTranscript);
  assert.ok(snapshot?.prefix);
  const fresh = wirePayload();
  const start = { role: "user", content: [{ type: "input_text", text: snapshot.prefix.boundary }] };
  const end = { role: "user", content: [{ type: "input_text", text: `${snapshot.prefix.boundary}_END` }] };
  const marked = { ...fresh, input: [...fresh.input, start, end] };
  assert.deepEqual(applyProviderRequest(marked, otherBackend, snapshot, new Set()).payload, fresh);
  assert.throws(() => applyProviderRequest(fresh, target, snapshot, new Set()), /boundary/);
  for (const boundaries of [[start], [end], [start, start, end], [start, end, end], [end, start]]) {
    assert.throws(() => applyProviderRequest({ ...fresh, input: [...fresh.input, ...boundaries] }, target, snapshot, new Set()), /boundar/);
  }
});

test("missing wire fields remove obsolete defaults and malformed observations discard earlier snapshots", () => {
  const canonical = [system(), user()];
  const payload = { model: model.id, input: [{ role: "user", content: "source" }] };
  const tracker = observedRequest(canonical, payload);
  const { providerRequest: snapshot } = compactionRequest(tracker.current(), sessionId, target, canonical, inputs, declarationsInTranscript);
  assert.ok(snapshot?.prefix);
  const fresh = wirePayload();
  const actual = applyProviderRequest({ ...fresh, input: [...fresh.input,
    { role: "user", content: [{ type: "input_text", text: snapshot.prefix.boundary }] },
    { role: "user", content: [{ type: "input_text", text: `${snapshot.prefix.boundary}_END` }] }] }, target, snapshot, new Set()).payload;
  assert.equal(actual.instructions, undefined);
  assert.equal(actual.tools, undefined);
  assert.equal(actual.prompt_cache_key, undefined);
  assert.equal(actual.text, undefined);
  for (const invalid of [null, {}, { ...payload, tools: "invalid" }, { ...payload, input: [null] },
    { ...payload, reasoning: false }, { ...payload, text: { verbosity: 2 } }, { ...payload, prompt_cache_key: 1 },
    { ...payload, parallel_tool_calls: "false" }, { ...payload, text: { format: false } },
    { ...payload, prompt_cache_options: true }, { ...payload, prompt_cache_options: { mode: false } }]) {
    tracker.recordProviderRequest(sessionId, target, () => canonical, () => inputs.systemPrompt, () => ({ payload: invalid, inputs, replay: "skipped" }));
    assert.equal(tracker.current().providerRequest, undefined);
  }
});

test("re-serialization replaces wire fields and reset detaches a captured compaction view", () => {
  const canonical = [system(), user()];
  const tracker = observedRequest(canonical, wirePayload());
  const view = tracker.current();
  const first = view.providerRequest;
  assert.ok(first);
  tracker.recordProviderRequest(sessionId, target, () => canonical, () => inputs.systemPrompt,
    () => ({ payload: { ...wirePayload(), prompt_cache_key: "re-serialized-cache-key" }, inputs, replay: "skipped" }));
  assert.notEqual(view.providerRequest, first);
  assert.equal(view.providerRequest?.fields.prompt_cache_key, "re-serialized-cache-key");
  tracker.reset();
  assert.equal(tracker.current().providerRequest, undefined);
  assert.equal(view.providerRequest?.fields.prompt_cache_key, "re-serialized-cache-key");
});

for (const api of ["openai-responses", "openai-codex-responses"] as const) {
  test(`${api} preserves grammar declarations and historical custom-tool calls`, () => {
    const grammar: Tool = { name: "grammar_tool", description: "Grammar fixture",
      parameters: { type: "object", properties: { input: { type: "string" } }, required: ["input"] },
      constrainedSampling: { type: "grammar", variants: { openai_regex: "ping" } } };
    const grammarModel = { ...model, api, compat: { supportsOpenAIGrammarTools: true } };
    const grammarTarget: CapableModel = { model: grammarModel, identity: { ...target.identity, api } };
    const callId = "grammar-call|ctc_history";
    const assistant: AgentMessage = { role: "assistant", content: [{ type: "toolCall", id: callId, name: grammar.name, arguments: { input: "ping" } }],
      api, provider: model.provider, model: model.id, stopReason: "toolUse", timestamp: 2,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const resultMessage: AgentMessage = { role: "toolResult", toolCallId: callId, toolName: grammar.name,
      content: [{ type: "text", text: "pong" }], isError: false, timestamp: 3 };
    const canonical: AgentMessage[] = [{ ...system(), toolsAdded: [grammar] }, user(), assistant, resultMessage];
    const saved = structuredClone(canonical);
    const request = compactionRequest({}, sessionId, grammarTarget, canonical, inputs, declarationsInTranscript);
    const context = normalizeContext(request.context);
    const converted = convertResponsesMessages(grammarModel, context, new Set([model.provider]), {
      supportsMidConvoSystemMessages: true,
      grammarToolInputProperties: createGrammarToolInputProperties(getDeclaredTools(context.messages), true),
    });
    const wire = { model: model.id, input: converted,
      tools: convertResponsesTools([grammar], { supportsOpenAIGrammarTools: true }) };
    assert.equal(wire.tools[0].type, "custom");
    assert.ok(Array.isArray(wire.input));
    const calls = wire.input.filter(isObject).filter((item) => item.type === "custom_tool_call" || item.type === "custom_tool_call_output");
    assert.equal(calls.length, 2);
    assert.ok(calls[0].type === "custom_tool_call" && calls[1].type === "custom_tool_call_output");
    assert.equal(calls[0].input, "ping");
    assert.equal(calls[1].output, "pong");
    assert.equal(calls[0].call_id, calls[1].call_id);
    assert.deepEqual(request.messages, canonical);
    assert.deepEqual(canonical, saved);
  });
}

test("settled prompt overrides reuse matching wire state but reject a new effective prompt", () => {
  const canonical = [system(), user()];
  const force = { ...inputs, systemPrompt: "forced prompt" };
  const tracker = preparedTracker(canonical, canonical, force.systemPrompt);
  tracker.recordProviderRequest(sessionId, target, () => canonical, () => force.systemPrompt,
    () => ({ payload: wirePayload(), inputs: force, replay: "skipped" }));
  tracker.recordSettledRun(sessionId, target, () => inputs);
  assert.ok(compactionRequest(tracker.current(), sessionId, target, canonical, inputs, declarationsInTranscript).providerRequest);
  assert.ok(
    compactionRequest(tracker.current(), sessionId, target, canonical, { ...inputs, systemPrompt: "forced prompt" },
      declarationsInTranscript).providerRequest);
  assert.equal(
    compactionRequest(tracker.current(), sessionId, target, canonical, { ...inputs, thinkingLevel: "high" },
      declarationsInTranscript).providerRequest, undefined);
  const request = compactionRequest(tracker.current(), sessionId, target, canonical,
    { ...inputs, systemPrompt: "new configured prompt" }, declarationsInTranscript);
  assert.equal(request.providerRequest, undefined);
  assert.deepEqual(request.context.messages, canonical);
});

for (const reference of [
  { previous_response_id: "server-response" },
  { conversation: "server-conversation" },
  { input: [{ type: "item_reference", id: "server-item" }] },
]) {
  test(`server history references preserve locally reconstructed history for ${Object.keys(reference)[0]}`, () => {
    const canonical = [system(), user("full local history")];
    const tracker = observedRequest(canonical, { ...wirePayload(), ...reference });
    const { providerRequest: snapshot } = compactionRequest(tracker.current(), sessionId, target, canonical, inputs, declarationsInTranscript);
    assert.ok(snapshot);
    assert.equal(snapshot.prefix, undefined);
    const fresh = { model: model.id, input: [{ role: "user", content: "full local history" }] };
    const { payload } = applyProviderRequest(fresh, target, snapshot, new Set());
    assert.deepEqual(payload.input, fresh.input);
    assert.equal(payload.previous_response_id, undefined);
    assert.equal(payload.conversation, undefined);
    assert.deepEqual(payload.tools, wirePayload().tools);
    assert.equal(payload.prompt_cache_key, wirePayload().prompt_cache_key);
  });
}

test("a non-forced run prompt reuses its wire prefix only after the matching run settles", () => {
  const canonical = [system(), user()];
  const observed = { ...wirePayload(), prompt_cache_options: { mode: "explicit", ttl: "30m" } };
  const tracker = observedRequest(canonical, observed);
  const baseInputs = { ...inputs, systemPrompt: "base prompt" };
  assert.equal(tracker.current().promptOverride, undefined, "The persisted head already contains the run prompt");
  assert.equal(
    compactionRequest(tracker.current(), sessionId, target, canonical, baseInputs,
      declarationsInTranscript).providerRequest, undefined);
  tracker.recordSettledRun(sessionId, target, () => baseInputs);
  const current = [...canonical, user("new suffix", 2)];
  const request = compactionRequest(tracker.current(), sessionId, target, current, baseInputs, declarationsInTranscript);
  const snapshot = request.providerRequest;
  assert.ok(snapshot?.prefix);
  const input: readonly unknown[] = convertResponsesMessages(model, normalizeContext(request.context), new Set([model.provider]));
  assert.ok(input.every(isObject));
  const fresh = { model: model.id, input };
  const { payload } = applyProviderRequest(fresh, target, snapshot, new Set());
  assert.ok(Array.isArray(payload.input));
  assert.deepEqual(payload.input.slice(0, observed.input.length), observed.input);
  assert.deepEqual(payload.input.slice(observed.input.length), [{ role: "user", content: [{ type: "input_text", text: "new suffix" }] }]);
  for (const field of ["instructions", "tools", "prompt_cache_key", "prompt_cache_retention", "prompt_cache_options"] as const) {
    assert.deepEqual(payload[field], observed[field]);
  }
  assert.ok(
    compactionRequest(tracker.current(), sessionId, target, current, inputs,
      declarationsInTranscript).providerRequest, "The observed run prompt remains valid");
  assert.equal(
    compactionRequest(tracker.current(), sessionId, target, current, { ...baseInputs, systemPrompt: "unobserved prompt" },
      declarationsInTranscript).providerRequest, undefined);
  assert.equal(
    compactionRequest(tracker.current(), sessionId, target, [system("edited head"), user()], baseInputs,
      declarationsInTranscript).providerRequest, undefined);
});

const unknownSettings = { ...inputs.settings, futureRequestPolicy: "changed" };
const changedRequestInputs: readonly (readonly [string, Partial<ProviderRequestInputs>])[] = [
  ["thinking level", { thinkingLevel: "high" }],
  ["active tools", { activeTools: ["router"] }],
  ["tool definitions", { tools: inputs.tools.map((tool) => ({ ...tool, parameters: { type: "object", properties: { path: { type: "string" } } } })) }],
  ["transport", { settings: { transport: "websocket" } }],
  ["image blocking", { settings: { images: { blockImages: true } } }],
  ["thinking budgets", { settings: { thinkingBudgets: { low: 2_048 } } }],
  ["unknown setting", { settings: unknownSettings }],
];

for (const [name, change] of changedRequestInputs) {
  test(`a settled prompt alias rejects changed ${name} both at settlement and reuse`, () => {
    const canonical = [system(), user()];
    const baseInputs = { ...inputs, systemPrompt: "base prompt" };
    const changed = { ...baseInputs, ...change };
    const rejected = observedRequest(canonical, wirePayload());
    rejected.recordSettledRun(sessionId, target, () => changed);
    assert.equal(rejected.current().providerRequest?.settledInputsKey, undefined);
    assert.equal(
      compactionRequest(rejected.current(), sessionId, target, canonical, baseInputs,
        declarationsInTranscript).providerRequest, undefined);
    assert.equal(
      compactionRequest(rejected.current(), sessionId, target, canonical, changed,
        declarationsInTranscript).providerRequest, undefined);
    const accepted = observedRequest(canonical, wirePayload());
    accepted.recordSettledRun(sessionId, target, () => baseInputs);
    assert.ok(compactionRequest(accepted.current(), sessionId, target, canonical, baseInputs, declarationsInTranscript).providerRequest);
    assert.equal(
      compactionRequest(accepted.current(), sessionId, target, canonical, changed,
        declarationsInTranscript).providerRequest, undefined);
  });
}

test("settlement binds one base prompt and preserves the snapshot until a new request", () => {
  const canonical = [system(), user()];
  const tracker = observedRequest(canonical, wirePayload());
  const baseInputs = { ...inputs, systemPrompt: "first base prompt" };
  const laterInputs = { ...inputs, systemPrompt: "later base prompt" };
  tracker.recordSettledRun(sessionId, target, () => baseInputs);
  tracker.recordSettledRun(sessionId, target, () => laterInputs);
  assert.ok(compactionRequest(tracker.current(), sessionId, target, canonical, baseInputs, declarationsInTranscript).providerRequest);
  assert.equal(
    compactionRequest(tracker.current(), sessionId, target, canonical, laterInputs,
      declarationsInTranscript).providerRequest, undefined);
  const publishNextPayload = () => tracker.recordProviderRequest(sessionId, target, () => canonical, () => inputs.systemPrompt,
    () => ({ payload: { ...wirePayload(), prompt_cache_key: "next-request" }, inputs, replay: "skipped" }));
  publishNextPayload();
  const { providerRequest: settled } = compactionRequest(tracker.current(), sessionId, target, canonical, baseInputs, declarationsInTranscript);
  assert.equal(settled?.fields.prompt_cache_key, wirePayload().prompt_cache_key);

  tracker.recordContext(sessionId, target, () => canonical);
  tracker.recordProjectedRequest(sessionId, target, () => canonical, () => undefined, canonical, false);
  publishNextPayload();
  assert.equal(
    compactionRequest(tracker.current(), sessionId, target, canonical, baseInputs,
      declarationsInTranscript).providerRequest, undefined);
  assert.ok(compactionRequest(tracker.current(), sessionId, target, canonical, inputs, declarationsInTranscript).providerRequest);
  tracker.recordSettledRun(sessionId, target, () => laterInputs);
  const { providerRequest: latest } = compactionRequest(tracker.current(), sessionId, target, canonical, laterInputs, declarationsInTranscript);
  assert.equal(latest?.fields.prompt_cache_key, "next-request");
  assert.equal(
    compactionRequest(tracker.current(), sessionId, target, canonical, baseInputs,
      declarationsInTranscript).providerRequest, undefined);
});

for (const scope of ["session", "model", "backend", "unsupported model"] as const) {
  test(`settlement for another ${scope} cannot authorize prompt reuse`, () => {
    const canonical = [system(), user()];
    const tracker = observedRequest(canonical, wirePayload());
    const baseInputs = { ...inputs, systemPrompt: "base prompt" };
    const settledTarget = scope === "unsupported model" ? undefined
      : scope === "model" ? { ...target, model: { ...model, id: "gpt-other" }, identity: { ...target.identity, modelId: "gpt-other" } }
      : scope === "backend" ? { ...target, identity: { ...target.identity, endpoint: "https://other.example/responses" } } : target;
    tracker.recordSettledRun(scope === "session" ? "other-session" : sessionId, settledTarget, () => baseInputs);
    assert.equal(tracker.current().providerRequest?.settledInputsKey, undefined);
    assert.equal(
      compactionRequest(tracker.current(), sessionId, target, canonical, baseInputs,
        declarationsInTranscript).providerRequest, undefined);
    tracker.recordSettledRun(sessionId, target, () => baseInputs);
    assert.ok(compactionRequest(tracker.current(), sessionId, target, canonical, baseInputs, declarationsInTranscript).providerRequest);
  });
}

const interfaceSettings: readonly ProviderRequestInputs["settings"][] = [
  { autocompleteMaxVisible: 12 },
  { collapseChangelog: true },
  { doubleEscapeAction: "tree" },
  { editorPaddingX: 2 },
  { externalEditor: "code --wait" },
  { fullscreenCopyOnSelect: true },
  { fullscreenExitOutput: "resume-hint" },
  { fullscreenScrollbar: "always" },
  { fullscreenWheelScrollLines: 5 },
  { hideThinkingBlock: true },
  { lastChangelogVersion: "1.0.4" },
  { markdown: { codeBlockIndent: "    ", mermaid: "off" } },
  { outputPad: 0 },
  { quietStartup: true },
  { showCacheMissNotices: false },
  { showHardwareCursor: true },
  { terminal: { showImages: false, imageWidthCells: 40, clearOnShrink: true, showTerminalProgress: false, hyperlinks: false, images: false, trueColor: false } },
  { theme: "light" },
  { treeFilterMode: "user-only" },
  { tuiMode: "fullscreen" },
  { warnings: { anthropicExtraUsage: false } },
];

for (const settings of interfaceSettings) {
  test(`changing interface setting ${Object.keys(settings)[0]} preserves observed and settled snapshots`, () => {
    const canonical = [system(), user()];
    const tracker = observedRequest(canonical, wirePayload());
    const changed = { ...inputs, settings };
    assert.ok(compactionRequest(tracker.current(), sessionId, target, canonical, changed, declarationsInTranscript).providerRequest);
    const baseInputs = { ...changed, systemPrompt: "base prompt" };
    tracker.recordSettledRun(sessionId, target, () => baseInputs);
    assert.ok(compactionRequest(tracker.current(), sessionId, target, canonical, baseInputs, declarationsInTranscript).providerRequest);
    assert.ok(
      compactionRequest(tracker.current(), sessionId, target, canonical, { ...baseInputs, settings: inputs.settings },
        declarationsInTranscript).providerRequest);
    const observedWithSetting = observedRequest(canonical, wirePayload(), changed);
    assert.ok(
      compactionRequest(observedWithSetting.current(), sessionId, target, canonical, inputs,
        declarationsInTranscript).providerRequest, "Removing a display setting also preserves reuse");
  });
}

for (const phase of ["provider preparation", "provider re-serialization"] as const) {
  for (const change of ["append", "edit", "prompt", "session", "model", "backend"] as const) {
    test(`${phase} rejects ${change} after context capture and cannot resurrect that binding`, () => {
      const canonical = [system(), user()];
      const tracker = preparedTracker(canonical, [system(), user("projected source")]);
      if (phase === "provider re-serialization") tracker.recordProviderRequest(sessionId, target, () => canonical, () => inputs.systemPrompt,
        () => ({ payload: wirePayload(), inputs, replay: "skipped" }));
      const changed = change === "append" ? [...canonical, user("new source", 2)]
        : change === "edit" ? [system(), user("edited source")]
        : change === "prompt" ? [system("changed prompt"), user()] : canonical;
      const requestTarget = change === "model" ? { ...target, model: { ...model, id: "other" } }
        : change === "backend" ? { ...target, identity: { ...target.identity, endpoint: "https://other.example/responses" } } : target;
      tracker.recordProviderRequest(change === "session" ? "other-session" : sessionId, requestTarget, () => changed, () => inputs.systemPrompt,
        () => assert.fail("an invalid binding must not capture the payload"));
      assert.equal(tracker.current().context, undefined);
      assert.equal(tracker.current().providerRequest, undefined);
      tracker.recordProviderRequest(sessionId, target, () => canonical, () => inputs.systemPrompt,
        () => assert.fail("a rejected binding must stay invalid until the next context event"));
      assert.equal(tracker.current().context, undefined);
    });
  }
}

test("a persisted projection-only message rejects both snapshots without duplicating or suppressing content", () => {
  const canonical = [system(), user()];
  const transient: AgentMessage = { role: "custom", customType: "fixture", content: "Transient note", display: false, timestamp: 0 };
  const projected = [canonical[0], transient, canonical[1]];
  const tracker = preparedTracker(canonical, projected);
  tracker.recordProviderRequest(sessionId, target, () => canonical, () => inputs.systemPrompt, () => ({ payload: wirePayload(), inputs, replay: "skipped" }));
  assert.ok(compactionRequest(tracker.current(), sessionId, target, canonical, inputs, declarationsInTranscript).providerRequest);
  const current: AgentMessage[] = [...canonical, { ...transient, details: { persisted: true }, timestamp: 9 }];
  const request = compactionRequest(tracker.current(), sessionId, target, current, inputs, declarationsInTranscript);
  assert.equal(request.providerRequest, undefined);
  assert.deepEqual(request.messages, current);
});

test("a reordered repeated source message is not mistaken for a later persisted transient", () => {
  const canonical = [system(), user("repeat", 1), user("repeat", 2)];
  const projected = [canonical[0], canonical[2], canonical[1]];
  const tracker = preparedTracker(canonical, projected);
  const input = convertResponsesMessages(model, normalizeContext({ messages: projected }), new Set([model.provider]));
  const payload = { ...wirePayload(), input };
  tracker.recordProviderRequest(sessionId, target, () => canonical, () => inputs.systemPrompt, () => ({ payload, inputs, replay: "skipped" }));
  const suffix = user("repeat", 3);
  const current = [...canonical, suffix];
  const request = compactionRequest(tracker.current(), sessionId, target, current, inputs, declarationsInTranscript);
  assert.ok(request.providerRequest?.prefix);
  const { boundary } = request.providerRequest.prefix;
  assert.deepEqual(request.messages, [...projected, user(boundary, 0), suffix, user(`${boundary}_END`, 0)]);
});

test("a projection containing more copies than its source rejects an ambiguous repeated suffix", () => {
  const canonical = [system(), user("repeat")];
  const projected = [...canonical, user("repeat", 0)];
  const tracker = preparedTracker(canonical, projected);
  tracker.recordProviderRequest(sessionId, target, () => canonical, () => inputs.systemPrompt, () => ({ payload: wirePayload(), inputs, replay: "skipped" }));
  const current = [...canonical, user("repeat", 2)];
  const request = compactionRequest(tracker.current(), sessionId, target, current, inputs, declarationsInTranscript);
  assert.equal(request.providerRequest, undefined);
  assert.deepEqual(request.messages, current);
});
