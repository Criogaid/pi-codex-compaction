import { mkdir, writeFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import {
  createAssistantMessageEventStream,
  getCurrentSystemMessage,
  getSystemMessageText,
  type Context,
  type Tool,
  type Model,
  type Provider,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import {
  SessionManager,
  convertToLlm,
  type ContextEventResult,
  type ExtensionAPI,
  type ExtensionContext,
  type ModelRegistry,
  type SessionBeforeCompactEvent,
  type SessionBeforeCompactResult,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { checkpointMarker, createCheckpointDetails, fallbackSummary, parseCheckpointDetails } from "../src/checkpoint.js";
import codexCompaction from "../src/index.js";
import { isolateAgentConfig, mockFetch, sessionFixture, testRegistry } from "./helpers.js";
import { isObject, type JsonObject } from "../src/protocol.js";

const fallbackSettingsPath = join(isolateAgentConfig(), "extensions", "pi-codex-compaction", "config.json");
await mkdir(dirname(fallbackSettingsPath), { recursive: true });
let defaultFetchScope: Disposable;
beforeEach(() => { defaultFetchScope = mockFetch(async () => sseResponse()); });
afterEach(() => defaultFetchScope[Symbol.dispose]());
afterEach(() => rm(fallbackSettingsPath, { force: true }));

const capability = {
  provider: "custom-codex",
  api: "openai-responses" as const,
  baseUrl: "https://codex-gateway.example/v1",
  endpoint: "https://codex-gateway.example/v1/responses",
};
const model = {
  id: "gpt-5.6",
  name: "GPT-5.6",
  api: capability.api,
  provider: capability.provider,
  baseUrl: capability.baseUrl,
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100_000,
  maxTokens: 10_000,
  compat: {
    remoteCompaction: {
      protocol: "v2",
      endpoint: capability.endpoint,
    },
  },
} as Model<"openai-responses">;
const usage = {
  input: 20,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 21,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

type Handler = (...args: unknown[]) => unknown;

type TestSettings = ReturnType<ExtensionAPI["getSettings"]>;
interface TestTools { active: string[]; all: Tool[] }

function mockPi(thinkingLevel: ThinkingLevel = "high", settings: TestSettings = { transport: "sse" }, tools: TestTools = { active: [], all: [] }) {
  const events = new Map<string, Handler[]>();
  const appendedEntries: Array<{ customType: string; data: unknown }> = [];
  const entryRenderers = new Map<string, Handler>();
  const pi = {
    on(name: string, handler: Handler) {
      events.set(name, [...(events.get(name) ?? []), handler]);
    },
    registerCommand() {},
    registerEntryRenderer(customType: string, renderer: Handler) {
      entryRenderers.set(customType, renderer);
    },
    appendEntry(customType: string, data: unknown) {
      appendedEntries.push({ customType, data });
    },
    getThinkingLevel: () => thinkingLevel,
    getSettings: () => settings,
    getActiveTools: () => tools.active,
    getAllTools: () => tools.all,
  };
  return { pi: pi as unknown as ExtensionAPI, events, appendedEntries, entryRenderers };
}

function fakeProvider(observe?: (options: SimpleStreamOptions | undefined) => void, payloadPreparations = 1): Provider {
  return {
    id: capability.provider,
    name: "Custom Codex",
    baseUrl: capability.baseUrl,
    auth: {} as Provider["auth"],
    getModels: () => [model],
    streamSimple(currentModel, context, options) {
      observe?.(options);
      const stream = createAssistantMessageEventStream();
      void (async () => {
        try {
          const input = context.messages.map((message) => {
            const content = typeof message.content === "string" ? message.content : message.content[0];
            const text = typeof content === "string" ? content : "text" in content ? content.text : "image";
            return { role: "user", content: [{ type: "input_text", text }] };
          });
          for (let attempt = 0; attempt < payloadPreparations; attempt++) {
            await options?.onPayload?.({ model: currentModel.id, input }, currentModel);
          }
          const response = await options?.fetch?.(capability.endpoint, {
            method: "POST",
            headers: options.headers as HeadersInit,
          });
          for (const line of (await response?.text() ?? "").split("\n")) {
            if (line.startsWith("data: ")) await options?.onProviderStreamEvent?.(JSON.parse(line.slice(6)), currentModel);
          }
          const message = {
            role: "assistant" as const,
            content: [],
            api: currentModel.api,
            provider: currentModel.provider,
            model: currentModel.id,
            usage,
            stopReason: "stop" as const,
            timestamp: Date.now(),
          };
          stream.push({ type: "done", reason: "stop", message });
          stream.end(message);
        } catch (error) {
          const message = {
            role: "assistant" as const,
            content: [],
            api: currentModel.api,
            provider: currentModel.provider,
            model: currentModel.id,
            usage,
            stopReason: "error" as const,
            errorMessage: error instanceof Error ? error.message : String(error),
            timestamp: Date.now(),
          };
          stream.push({ type: "error", reason: "error", error: message });
          stream.end(message);
        }
      })();
      return stream;
    },
    stream() {
      throw new Error("not used");
    },
  };
}

function branch(): SessionEntry[] {
  return [
    {
      type: "message",
      id: "user",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 },
    },
    {
      type: "message",
      id: "assistant",
      parentId: "user",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "hi" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage,
        stopReason: "stop",
        timestamp: 2,
      },
    },
  ];
}

function compactEvent(signal = new AbortController().signal): SessionBeforeCompactEvent {
  return {
    type: "session_before_compact",
    preparation: {
      firstKeptEntryId: "assistant",
      messagesToSummarize: [],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 123,
      fileOps: { read: new Set(), written: new Set(), edited: new Set() },
      settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
    },
    branchEntries: branch(),
    reason: "manual",
    willRetry: false,
    signal,
  };
}

async function context(overrides: Record<string, unknown> = {}) {
  const notifications: Array<{ message: string; level: string }> = [];
  const statuses = new Map<string, string | undefined>();
  const entries = (overrides.entries as SessionEntry[] | undefined) ?? branch();
  const ctx = {
    model,
    hasUI: true,
    getSystemPrompt: () => "system",
    ui: {
      notify: (message: string, level: string) => notifications.push({ message, level }),
      setStatus: (key: string, value: string | undefined) => statuses.set(key, value),
    },
    sessionManager: {
      getSessionId: () => "session",
      getBranch: () => entries,
    },
    modelRegistry: await testRegistry(fakeProvider()),
    ...overrides,
  };
  return { ctx: ctx as unknown as ExtensionContext, notifications, statuses };
}

function sseResponse() {
  const item = { type: "compaction", encrypted_content: "opaque" };
  return new Response(
    `data: ${JSON.stringify({ type: "response.output_item.done", item })}\n\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "response-fixture", status: "completed", output: [item], usage: { input_tokens: 20, output_tokens: 1 } } })}\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}


async function compactSession(
  mock: ReturnType<typeof mockPi>,
  sessionManager: SessionManager,
  firstKeptEntryId: string,
  current: Awaited<ReturnType<typeof context>>,
  customInstructions?: string,
) {
  const event = compactEvent();
  event.customInstructions = customInstructions;
  event.branchEntries = sessionManager.getBranch();
  event.preparation.firstKeptEntryId = firstKeptEntryId;
  // The mock event bus erases Pi's event/result pairing.
  const result = await mock.events.get("session_before_compact")?.[0]?.(event, current.ctx) as SessionBeforeCompactResult | undefined;
  assert.ok(result?.compaction, "remote compaction must succeed");
  const { summary, tokensBefore, details, usage: compactionUsage } = result.compaction;
  sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, true, compactionUsage);
  const checkpoint = parseCheckpointDetails(details);
  assert.ok(checkpoint);
  return checkpoint;
}

/** Emit one request's context as Pi does: `context` sees only the conversation, then `context_with_system` sees all. */
async function projectContext(
  mock: ReturnType<typeof mockPi>,
  messages: AgentMessage[],
  ctx: ExtensionContext,
): Promise<AgentMessage[] | undefined> {
  const conversation = messages.filter((message) => message.role !== "system");
  const changed = await mock.events.get("context")?.[0]?.({ type: "context", messages: conversation }, ctx);
  assert.equal(changed, undefined, "Other extensions' context handlers must see Pi's own messages");
  const projected = await mock.events.get("context_with_system")?.[0]?.(
    { type: "context_with_system", messages }, ctx) as ContextEventResult | undefined;
  return projected?.messages;
}

async function assertSessionReplay(
  mock: ReturnType<typeof mockPi>,
  sessionManager: SessionManager,
  current: Awaited<ReturnType<typeof context>>,
  details: NonNullable<ReturnType<typeof parseCheckpointDetails>>,
) {
  const projected = await projectContext(mock, sessionManager.buildSessionProjection().messages, current.ctx);
  assert.ok(projected, "checkpoint must replay through Pi's canonical context");
  const conversation = projected.filter((message) => message.role !== "system");
  assert.equal(conversation.length, 1, "retained messages must be replaced exactly once");
  const marker = checkpointMarker(details.checkpointId);
  const markerMessage = conversation[0];
  assert.ok(markerMessage.role === "user");
  assert.deepEqual(markerMessage.content, [{ type: "text", text: marker }]);
  const rewritten = await mock.events.get("before_provider_request")?.[0]?.({
    type: "before_provider_request",
    payload: { model: model.id, input: [{ role: "user", content: [{ type: "input_text", text: marker }] }] },
  }, current.ctx);
  assert.deepEqual(rewritten, { model: model.id, input: details.replacementHistory });
}

for (const scenario of ["replacement", "omission", "older checkpoints", "system update"] as const) {
  test(`replays newly created checkpoints with ${scenario} in Pi's retained context`, async () => {
    const mock = mockPi();
    codexCompaction(mock.pi);
    const sessionManager = SessionManager.inMemory();
    sessionManager.appendMessage({ role: "user", content: "older", timestamp: 0 });
    const firstKeptEntryId = sessionManager.appendMessage({ role: "user", content: "kept start", timestamp: 1 });
    const targetId = sessionManager.appendMessage({ role: "user", content: "kept end", timestamp: 2 });
    if (scenario === "replacement") sessionManager.appendContextEdit(targetId, { content: "edited end" });
    if (scenario === "omission") sessionManager.appendContextEdit(targetId, null);
    if (scenario === "older checkpoints") {
      sessionManager.appendCompaction("first summary", firstKeptEntryId, 100);
      sessionManager.appendMessage({ role: "user", content: "between compactions", timestamp: 3 });
      sessionManager.appendCompaction("second summary", firstKeptEntryId, 100);
    }
    if (scenario === "system update") {
      sessionManager.appendMessage({ role: "system", content: "updated instructions", timestamp: 3 });
    }
    const current = await context({ sessionManager });
    const details = await compactSession(mock, sessionManager, firstKeptEntryId, current);
    await assertSessionReplay(mock, sessionManager, current, details);
    assert.deepEqual(current.notifications.filter((notice) => notice.level === "warning"), []);
  });
}

test("replays and recompacts legacy checkpoints through Pi lifecycle hooks", async () => {
  const mock = mockPi();
  codexCompaction(mock.pi);
  const sessionManager = SessionManager.inMemory();
  sessionManager.appendMessage({ role: "user", content: "older", timestamp: 0 });
  const original = { role: "user" as const, content: "original retained message", timestamp: 1 };
  const firstKeptEntryId = sessionManager.appendMessage(original);
  sessionManager.appendContextEdit(firstKeptEntryId, { content: "edited retained message" });
  const legacy = createCheckpointDetails({
    identity: { ...capability, modelId: model.id },
    replacementHistory: [
      { role: "user", content: [{ type: "input_text", text: "edited retained message" }] },
      { type: "compaction", encrypted_content: "legacy opaque" },
    ],
    keptMessages: [original],
  });
  const legacyEntryId = sessionManager.appendCompaction(fallbackSummary(legacy.checkpointId), firstKeptEntryId, 100, legacy);
  const savedLegacyEntry = structuredClone(sessionManager.getEntry(legacyEntryId));
  const current = await context({ sessionManager });
  await assertSessionReplay(mock, sessionManager, current, legacy);
  const next = await compactSession(mock, sessionManager, firstKeptEntryId, current);
  assert.notEqual(next.checkpointId, legacy.checkpointId);
  await assertSessionReplay(mock, sessionManager, current, next);
  assert.deepEqual(sessionManager.getEntry(legacyEntryId), savedLegacyEntry);
  assert.deepEqual(current.notifications.filter((notice) => notice.level === "warning"), []);
});

test("does not notify when a session starts", async () => {
  const mock = mockPi();
  codexCompaction(mock.pi);
  const current = await context();
  const start = mock.events.get("session_start")?.[0];
  await start?.({ type: "session_start", reason: "startup" }, current.ctx);
  assert.deepEqual(current.notifications, []);
});

test("compacts GPT models without metadata through the registered provider", async () => {
  const mock = mockPi();
  codexCompaction(mock.pi);
  const compact = mock.events.get("session_before_compact")?.[0];
  const current = await context({ model: { ...model, compat: undefined } });
  const result = await compact?.(compactEvent(), current.ctx) as {
    compaction: { details: unknown; usage: unknown };
  };
  const details = parseCheckpointDetails(result.compaction.details);
  assert.ok(details);
  assert.equal(details.modelId, model.id);
  assert.deepEqual(result.compaction.usage, usage);
});

test("creates and resumes a checkpoint for a configured custom provider", async () => {
  const mock = mockPi();
  codexCompaction(mock.pi);
  const compact = mock.events.get("session_before_compact")?.[0];
  const initial = branch();
  const current = await context({ entries: initial });
  const result = await compact?.(compactEvent(), current.ctx) as {
    compaction: { details: unknown; summary: string; usage: unknown };
  };
  const details = parseCheckpointDetails(result.compaction.details);
  assert.ok(details);
  assert.equal(details.provider, capability.provider);
  assert.equal(details.baseUrl, capability.baseUrl);
  assert.equal(details.endpoint, capability.endpoint);
  assert.deepEqual(result.compaction.usage, usage);
  assert.doesNotMatch(JSON.stringify(details), /secret/);
  assert.equal(current.statuses.get("codex-compaction"), undefined);
  assert.deepEqual(current.notifications.map((notice) => notice.level), ["info"]);

  const compactionEntry = {
    type: "compaction" as const,
    id: "compact",
    parentId: "assistant",
    timestamp: "2026-01-01T00:00:02.000Z",
    summary: result.compaction.summary,
    firstKeptEntryId: "assistant",
    tokensBefore: 123,
    details,
  };
  const afterCompact = mock.events.get("session_compact")?.[0];
  await afterCompact?.(
    {
      type: "session_compact",
      compactionEntry,
      fromExtension: true,
      reason: "manual",
      willRetry: false,
    },
    current.ctx,
  );
  assert.deepEqual(mock.appendedEntries, [
    {
      customType: "pi-codex-compaction-completed",
      data: {
        message: "Codex Remote Compaction V2 completed for custom-codex/gpt-5.6.",
        protocol: "remote-compaction-v2",
        checkpointId: details.checkpointId,
      },
    },
  ]);
  assert.ok(mock.entryRenderers.has("pi-codex-compaction-completed"));

  const replay = await context({ entries: [...initial, compactionEntry] });
  const summary = {
    role: "compactionSummary" as const,
    summary: result.compaction.summary,
    tokensBefore: 123,
    timestamp: 3,
  };
  const kept = initial[1].type === "message" ? initial[1].message : assert.fail("message");
  const later = { role: "user" as const, content: [{ type: "text" as const, text: "later" }], timestamp: 4 };
  const projected = await projectContext(mock, [summary, kept, later], replay.ctx);
  const markerMessage = projected?.[0];
  assert.ok(markerMessage?.role === "user" && Array.isArray(markerMessage.content) && markerMessage.content[0]?.type === "text");
  const marker = markerMessage.content[0].text;
  const rewrite = mock.events.get("before_provider_request")?.[0];
  const rewritten = await rewrite?.({
    type: "before_provider_request",
    payload: {
      model: model.id,
      input: [
        { role: "user", content: [{ type: "input_text", text: marker }] },
        { role: "user", content: [{ type: "input_text", text: "later" }] },
      ],
    },
  }, replay.ctx) as { input: Array<Record<string, unknown>> };
  assert.equal(rewritten.input.at(-2)?.type, "compaction");
  assert.match(JSON.stringify(rewritten.input.at(-1)), /later/);
});

test("V2 rebuilds history when an earlier provider hook removes the checkpoint marker", { timeout: 20_000 }, async () => {
  const wireOnlyText = "Ordinary-only replacement for the removed marker";
  let marker: string | undefined;
  let removedMarkers = 0;
  const fixture = await sessionFixture({ extensions: [
    (pi) => pi.on("before_provider_request", ({ payload }) => {
      const activeMarker = marker;
      if (!activeMarker || !isObject(payload) || !Array.isArray(payload.input)) return;
      return { ...payload, input: payload.input.map((item: unknown) => {
        if (!isObject(item) || !JSON.stringify(item).includes(activeMarker)) return item;
        removedMarkers++;
        return { role: "user", content: [{ type: "input_text", text: wireOnlyText }] };
      }) };
    }),
    codexCompaction,
  ] });
  try {
    for (let turn = 1; turn <= 3; turn++) {
      await fixture.session.prompt(`Task ${turn}: ${"Preserve the agreed implementation constraints. ".repeat(60)}`);
    }
    const first = await fixture.session.compact();
    const checkpoint = parseCheckpointDetails(first.details);
    assert.ok(checkpoint);
    marker = checkpointMarker(checkpoint.checkpointId);
    const opaque = checkpoint.replacementHistory.filter((item) => item.type === "compaction");
    assert.equal(opaque.length, 1);

    const continuation = "Continue the task after the first compaction.";
    await fixture.session.prompt(continuation.repeat(40));
    assert.equal(removedMarkers, 1, "The earlier hook must remove the ordinary request's marker");
    const ordinary = fixture.requests.at(-1)?.payload;
    assert.ok(ordinary && Array.isArray(ordinary.input));
    assert.ok(JSON.stringify(ordinary.input).includes(wireOnlyText));
    assert.ok(!JSON.stringify(ordinary.input).includes(marker));

    const beforeV2 = fixture.requests.length;
    const [outcome] = await Promise.allSettled([fixture.session.compact()]);
    const sent = fixture.requests.slice(beforeV2);
    assert.equal(sent.length, 1, "V2 must send exactly one request");
    if (outcome.status === "rejected") throw outcome.reason;
    const { input } = sent[0].payload;
    assert.ok(Array.isArray(input));
    assert.deepEqual(input.filter((item) => isObject(item) && item.type === "compaction"), opaque);
    assert.deepEqual(input.at(-1), { type: "compaction_trigger" });
    const history = JSON.stringify(input);
    assert.ok(history.includes(continuation));
    assert.ok(!history.includes(wireOnlyText));
    assert.doesNotMatch(history, /PI_CODEX_(?:REMOTE_CHECKPOINT|REQUEST_BOUNDARY)/);
  } finally {
    await fixture.close();
  }
});

test("provider switches do not replay opaque history", async () => {
  const mock = mockPi();
  codexCompaction(mock.pi);
  const details = parseCheckpointDetails({
    kind: "pi-codex-compaction",
    version: 1,
    checkpointId: "checkpoint-123",
    provider: capability.provider,
    api: capability.api,
    modelId: model.id,
    baseUrl: capability.baseUrl,
    endpoint: capability.endpoint,
    protocol: "remote-compaction-v2",
    replacementHistory: [{ type: "compaction", encrypted_content: "opaque" }],
    keptMessageFingerprints: [],
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  assert.ok(details);
  const entry = {
    type: "compaction" as const,
    id: "compact",
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    summary: "fallback",
    firstKeptEntryId: "kept",
    tokensBefore: 10,
    details,
  };
  const switchedModel = { ...model, provider: "other" };
  const switched = await context({ model: switchedModel, entries: [entry] });
  assert.equal(await projectContext(mock, [], switched.ctx), undefined);
  const select = mock.events.get("model_select")?.[0];
  await select?.({ type: "model_select", model: switchedModel }, switched.ctx);
  assert.equal(switched.notifications[0]?.level, "warning");
});

test("configured auth failures fall back to native Pi compaction", async () => {
  const mock = mockPi();
  codexCompaction(mock.pi);
  const compact = mock.events.get("session_before_compact")?.[0];
  const failed = await context({
    modelRegistry: await testRegistry(fakeProvider(), async () => { throw new Error("missing auth"); }),
  });
  assert.equal(await compact?.(compactEvent(), failed.ctx), undefined);
  assert.equal(failed.notifications.length, 1);
  assert.equal(failed.notifications.at(-1)?.level, "warning");

  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await compact?.(compactEvent(controller.signal), (await context()).ctx), { cancel: true });
});

test("cancels a pending compaction when session ownership changes", async () => {
  const mock = mockPi();
  codexCompaction(mock.pi);
  const compact = mock.events.get("session_before_compact")?.[0];
  let sessionId = "session";
  let releaseAuth: (() => void) | undefined;
  const authReady = new Promise<void>((resolve) => {
    releaseAuth = resolve;
  });
  const current = await context({
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => branch(),
    },
    modelRegistry: await testRegistry(fakeProvider(), async () => {
      await authReady;
      return { auth: { apiKey: "secret" } };
    }),
  });

  const pending = compact?.(compactEvent(), current.ctx);
  sessionId = "replacement-session";
  releaseAuth?.();

  assert.deepEqual(await pending, { cancel: true });
  assert.deepEqual(current.notifications, []);
});

for (const interruption of ["abort", "session-switch"] as const) {
  test(`a late remote checkpoint after ${interruption} is discarded without starting fallback`, async () => {
    const entered = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<Response>();
    const controller = new AbortController();
    const mock = mockPi("high", { transport: "sse", retry: { provider: { maxRetries: 0 } } });
    let requests = 0;
    using _fetchScope = mockFetch(async () => {
      requests++;
      entered.resolve();
      // Simulate a server completing after the caller stopped owning the request.
      return reply.promise;
    });
    codexCompaction(mock.pi);
    const native = openaiProvider();
    const registry = await testRegistry({ ...native, id: model.provider });
    let sessionId = "original-session";
    const entries = branch();
    const current = await context({
      modelRegistry: registry,
      sessionManager: { getSessionId: () => sessionId, getBranch: () => entries },
    });
    const compact = mock.events.get("session_before_compact")?.[0];
    assert.ok(compact);
    const pending = Promise.resolve(compact(compactEvent(controller.signal), current.ctx));
    try {
      await Promise.race([entered.promise, pending.then(() => { throw new Error("Compaction ended before its provider request"); })]);
      if (interruption === "abort") controller.abort();
      else sessionId = "replacement-session";
      reply.resolve(sseResponse());
      assert.deepEqual(await pending, { cancel: true });
      assert.equal(requests, 1);
      assert.deepEqual(mock.appendedEntries, []);
      assert.deepEqual(current.notifications.filter((notice) => notice.level !== "info"), []);
    } finally {
      controller.abort();
      reply.resolve(sseResponse());
    }
  });
}

test("non-GPT models, GPT models outside Responses APIs, and invalid metadata use Pi compaction silently", async () => {
  const mock = mockPi();
  codexCompaction(mock.pi);
  const compact = mock.events.get("session_before_compact")?.[0];

  const unsupported = await context({ model: { ...model, compat: { ...{ remoteCompaction: false } } } });
  assert.equal(await compact?.(compactEvent(), unsupported.ctx), undefined);
  assert.deepEqual(unsupported.notifications, []);

  const unconfigured = await context({ model: { ...model, id: "other-model", compat: undefined } });
  assert.equal(await compact?.(compactEvent(), unconfigured.ctx), undefined);
  assert.deepEqual(unconfigured.notifications, []);

  const chatCompletions = await context({ model: { ...model, api: "openai-completions", compat: undefined } });
  assert.equal(await compact?.(compactEvent(), chatCompletions.ctx), undefined);
  assert.deepEqual(chatCompletions.notifications, []);
});

test("inherits the runtime thinking level and active session for every compaction", async () => {
  for (const thinkingLevel of ["off", "high", "max"] as const) {
    const { pi, events } = mockPi(thinkingLevel);
    let observed = false;
    const provider = fakeProvider((options) => {
      observed = true;
      assert.equal(options?.reasoning, thinkingLevel === "off" ? undefined : thinkingLevel);
      assert.equal(options?.sessionId, "session");
      assert.equal(options?.cacheRetention, undefined);
    });
    codexCompaction(pi);
    const fixture = await context({
      modelRegistry: await testRegistry(provider),
    });
    const result = await events.get("session_before_compact")?.[0]?.(compactEvent(), fixture.ctx);
    assert.ok(result && observed);
    assert.deepEqual(fixture.notifications.filter((notice) => notice.level === "warning"), []);
  }
});

type SessionMessage = Parameters<SessionManager["appendMessage"]>[0];

async function providerCompaction(messages: SessionMessage[], options: {
  settings?: TestSettings; tools?: TestTools; customInstructions?: string;
  adaptPayload?: (payload: JsonObject) => JsonObject;
  ordinaryPrompt?: string;
  ordinaryProjection?: (messages: AgentMessage[]) => AgentMessage[];
  prepareOrdinarySource?: (messages: AgentMessage[]) => AgentMessage[];
  compactionResponses?: readonly Response[];
  afterOrdinary?: (session: SessionManager, mock: ReturnType<typeof mockPi>, current: Awaited<ReturnType<typeof context>>, requestModel: Model<"openai-responses">) => void | Promise<void>;
  reloadAfterOrdinary?: boolean;
} = {}) {
  let mock = mockPi("high", options.settings, options.tools);
  let payload: unknown;
  const requests: JsonObject[] = [];
  using _fetchScope = mockFetch(async (input, init) => {
    payload = await new Request(input, init).json();
    assert.ok(isObject(payload));
    requests.push(structuredClone(payload));
    return options.compactionResponses?.[requests.length - 1] ?? sseResponse();
  });
  codexCompaction(mock.pi);
  const sessionManager = SessionManager.inMemory();
  const entries = messages.map((message) => sessionManager.appendMessage(message));
  const firstUser = messages.findIndex((message) => message.role === "user");
  assert.ok(firstUser >= 0);
  const native = openaiProvider();
  const provider: Provider<"openai-responses"> = { ...native, id: model.provider,
    streamSimple(currentModel, transcript, streamOptions) {
      return native.streamSimple(currentModel, transcript, { ...streamOptions, onPayload: (input, preparedModel) => {
        assert.ok(isObject(input));
        return streamOptions?.onPayload?.(options.adaptPayload?.(input) ?? input, preparedModel);
      } });
    },
  };
  const registry = await testRegistry(provider);
  const contexts: Context[] = [];
  const modelRegistry: Pick<ModelRegistry, "streamSimple" | "getApiKeyAndHeaders"> = {
    streamSimple(currentModel, currentContext, streamOptions) {
      contexts.push(currentContext);
      return registry.streamSimple(currentModel, currentContext, streamOptions);
    },
    getApiKeyAndHeaders: registry.getApiKeyAndHeaders.bind(registry),
  };
  const requestModel: Model<"openai-responses"> = { ...model, input: ["text", "image"] };
  let runtimePrompt = options.ordinaryPrompt ?? "system";
  const contextOverrides = { sessionManager, modelRegistry, model: requestModel, getSystemPrompt: () => runtimePrompt };
  let current = await context(contextOverrides);
  let ordinaryPayload: JsonObject | undefined;
  if (options.ordinaryPrompt !== undefined || options.ordinaryProjection) {
    const canonical = sessionManager.buildSessionContext().messages;
    const source = options.prepareOrdinarySource?.(canonical) ?? canonical;
    const head = getCurrentSystemMessage(convertToLlm(source));
    assert.ok(head);
    const systemPromptOptions = { forceSystemPrompt: options.ordinaryPrompt };
    await mock.events.get("before_agent_start")?.[0]?.({ type: "before_agent_start", systemPromptOptions }, current.ctx);
    const changed = await mock.events.get("context")?.[0]?.({ type: "context", messages: source.filter((message) => message.role !== "system") }, current.ctx);
    assert.equal(changed, undefined, "Other extensions' context handlers must see Pi's own messages");
    // Other extensions' context handlers all run before this extension's system-inclusive projection.
    const hooked = options.ordinaryProjection?.(source) ?? source;
    const projected = await mock.events.get("context_with_system")?.[0]?.({ type: "context_with_system", messages: hooked }, current.ctx) as ContextEventResult | undefined;
    const transformed = projected?.messages ?? hooked;
    runtimePrompt = options.ordinaryPrompt ?? getSystemMessageText(head);
    const transcript = convertToLlm(transformed);
    const ordinaryContext: Context = { messages: options.ordinaryPrompt === undefined ? transcript : [
      { role: "system", content: options.ordinaryPrompt, toolsAdded: head.toolsAdded, timestamp: head.timestamp },
      ...transcript.filter((message) => message.role !== "system"),
    ] };
    for await (const event of registry.streamSimple(requestModel, ordinaryContext, {
      fetch: async () => sseResponse(), sessionId: sessionManager.getSessionId(),
      onPayload: async (input) => {
        assert.ok(isObject(input));
        ordinaryPayload = structuredClone(input);
        const event = { type: "before_provider_request", payload: input };
        return await mock.events.get("before_provider_request")?.[0]?.(event, current.ctx) ?? input;
      },
    })) {
      // Drain the ordinary response before Pi clears its per-run prompt override.
      if (event.type === "error") throw new Error(event.error.errorMessage ?? "Ordinary fixture request failed");
    }
    runtimePrompt = getSystemMessageText(head);
    await options.afterOrdinary?.(sessionManager, mock, current, requestModel);
  }
  if (options.reloadAfterOrdinary) {
    const shutdown = mock.events.get("session_shutdown")?.[0];
    const compact = mock.events.get("session_before_compact")?.[0];
    assert.ok(shutdown && compact);
    const queued = compactEvent();
    await shutdown({ type: "session_shutdown", reason: "reload" }, current.ctx);
    assert.deepEqual(await compact(queued, current.ctx), { cancel: true });
    assert.equal(requests.length, 0);
    // Keep the transcript and session ID so a snapshot leak would still match.
    mock = mockPi("high", options.settings, options.tools);
    codexCompaction(mock.pi);
    current = await context(contextOverrides);
  }
  const details = await compactSession(mock, sessionManager, entries[firstUser], current, options.customInstructions);
  assert.ok(isObject(payload));
  return { payload, ordinaryPayload, contexts, details, requests, notifications: current.notifications };
}

function toolHistory(): SessionMessage[] {
  return [
    { role: "system", content: "canonical prompt", timestamp: 0 },
    { role: "user", content: "request", timestamp: 1 },
    { role: "assistant", content: [{ type: "toolCall", id: "read-call", name: "read", arguments: { path: "settings.md" } }],
      api: model.api, provider: model.provider, model: model.id, usage, stopReason: "toolUse", timestamp: 2 },
    { role: "toolResult", toolCallId: "read-call", toolName: "read", content: [{ type: "text", text: "Original tool output" }], isError: false, timestamp: 3 },
  ];
}

function packToolHistory(messages: AgentMessage[]): AgentMessage[] {
  return messages.map((message) => message.role === "toolResult"
    ? { ...message, content: message.content.map((block) => block.type === "text"
        ? { ...block, text: "[large tool result replaced after 2 successful responses on this branch] obs_fixture" } : block) }
    : message);
}

test("compaction preserves Pi's ordinary context projection and appends only new history", async () => {
  const messages = toolHistory();
  const saved = structuredClone(messages);
  const result = await providerCompaction(messages, { ordinaryProjection: packToolHistory,
    afterOrdinary(session) {
      session.appendMessage({ role: "assistant", content: [{ type: "text", text: "New final answer" }],
        api: model.api, provider: model.provider, model: model.id, usage, stopReason: "stop", timestamp: 4 });
    },
  });
  assert.ok(result.ordinaryPayload && Array.isArray(result.ordinaryPayload.input) && Array.isArray(result.payload.input));
  assert.equal(JSON.stringify(result.payload.input.slice(0, result.ordinaryPayload.input.length)), JSON.stringify(result.ordinaryPayload.input));
  assert.match(JSON.stringify(result.payload.input.at(-2)), /New final answer/);
  assert.equal(result.payload.input.length, result.ordinaryPayload.input.length + 2);
  assert.deepEqual(messages, saved);
});

test("an image-bearing projected prefix survives a failed HTTP compaction attempt and its retry", async () => {
  const image = { type: "image" as const, mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==" };
  const messages: SessionMessage[] = toolHistory().map((message) => {
    if (message.role === "system") return { ...message, toolsAdded: [{
      name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } },
    }] };
    if (message.role === "user") return { ...message, content: [{ type: "text", text: "Inspect this image" }, image] };
    if (message.role === "toolResult") return { ...message, content: [...message.content, image] };
    return message;
  });
  const saved = structuredClone(messages);
  const result = await providerCompaction(messages, {
    ordinaryProjection: packToolHistory,
    settings: { transport: "sse", images: { blockImages: false }, retry: { provider: { maxRetries: 1, maxRetryDelayMs: 1 } } },
    compactionResponses: [new Response("Service unavailable", { status: 503 }), sseResponse()],
    afterOrdinary(session) {
      session.appendMessage({ role: "assistant", content: [{ type: "text", text: "Image inspected" }],
        api: model.api, provider: model.provider, model: model.id, usage, stopReason: "stop", timestamp: 4 });
    },
  });
  const ordinary = result.ordinaryPayload;
  assert.ok(ordinary && Array.isArray(ordinary.input));
  assert.ok(Array.isArray(ordinary.tools) && ordinary.tools.length > 0);
  const images = ordinary.input.filter(isObject).flatMap((item) => [
    ...(Array.isArray(item.content) ? item.content : []),
    ...(Array.isArray(item.output) ? item.output : []),
  ]).filter(isObject).filter((block) => block.type === "input_image");
  assert.equal(images.length, 2);
  assert.match(JSON.stringify(ordinary.input), /obs_fixture/);
  assert.equal(result.requests.length, 2);
  for (const request of result.requests) {
    assert.ok(Array.isArray(request.input));
    assert.equal(JSON.stringify(request.input.slice(0, ordinary.input.length)), JSON.stringify(ordinary.input));
    assert.deepEqual(request.instructions, ordinary.instructions);
    assert.deepEqual(request.tools, ordinary.tools, "retries preserve the observed tool declarations and conversation prefix");
    assert.match(JSON.stringify(request.input.at(-2)), /Image inspected/);
    assert.deepEqual(request.input.at(-1), { type: "compaction_trigger" });
    assert.equal(request.input.length, ordinary.input.length + 2);
  }
  assert.deepEqual(result.requests[1], result.requests[0]);
  assert.deepEqual(messages, saved);
});

test("compaction reuses request-local messages while their canonical source stays unchanged", async () => {
  const result = await providerCompaction(toolHistory(), { ordinaryProjection: packToolHistory,
    prepareOrdinarySource(messages) {
      return [...messages, { role: "user", content: "request-local message", timestamp: 4 }];
    },
  });
  const ordinary = result.ordinaryPayload;
  assert.ok(ordinary && Array.isArray(ordinary.input) && Array.isArray(result.payload.input));
  assert.equal(JSON.stringify(result.payload.input.slice(0, ordinary.input.length)), JSON.stringify(ordinary.input));
  assert.match(JSON.stringify(result.payload.input), /obs_fixture/);
  assert.match(JSON.stringify(result.payload.input), /request-local message/);
  assert.doesNotMatch(JSON.stringify(result.payload.input), /Original tool output/);
});

test("compaction keeps its ordinary context projection when a system delta is appended", async () => {
  const delta = { role: "system" as const, content: "new instructions", timestamp: 4 };
  const result = await providerCompaction(toolHistory(), { ordinaryProjection: packToolHistory,
    afterOrdinary(session) { session.appendMessage(delta); },
  });
  assert.deepEqual(result.contexts[0]?.messages.at(-1), delta);
  assert.match(JSON.stringify(result.payload.input), /new instructions/);
  assert.match(JSON.stringify(result.payload.input), /obs_fixture/);
  assert.doesNotMatch(JSON.stringify(result.payload.input), /Original tool output/);
});

for (const change of ["edit", "session-start", "session-id", "model", "backend"] as const) {
  test(`compaction discards its ordinary context projection after ${change} changes`, async () => {
    const result = await providerCompaction(toolHistory(), { ordinaryProjection: packToolHistory,
      async afterOrdinary(session, mock, current, requestModel) {
        if (change === "edit") {
          const entry = session.getBranch().find((entry) => entry.type === "message" && entry.message.role === "user");
          assert.ok(entry);
          session.appendContextEdit(entry.id, { content: "edited request" });
        }
        if (change === "session-start") await mock.events.get("session_start")?.[0]?.({ type: "session_start" }, current.ctx);
        if (change === "session-id") session.getSessionId = () => "replacement-session";
        if (change === "model") requestModel.id = "other-model";
        if (change === "backend") {
          requestModel.baseUrl = "https://other.example/v1";
          const compat = { ...requestModel.compat, remoteCompaction: { protocol: "v2", endpoint: "https://other.example/v1/responses" } };
          requestModel.compat = compat;
        }
      },
    });
    assert.match(JSON.stringify(result.payload.input), /Original tool output/);
    assert.doesNotMatch(JSON.stringify(result.payload.input), /obs_fixture/);
    if (change === "edit") assert.match(JSON.stringify(result.payload.input), /edited request/);
  });
}

test("compaction after reload does not reuse the old extension instance's context projection", async () => {
  const result = await providerCompaction(toolHistory(), { ordinaryProjection: packToolHistory, reloadAfterOrdinary: true });
  assert.ok(result.ordinaryPayload && Array.isArray(result.ordinaryPayload.input));
  assert.ok(Array.isArray(result.payload.input));
  assert.match(JSON.stringify(result.ordinaryPayload.input), /obs_fixture/);
  assert.match(JSON.stringify(result.payload.input), /Original tool output/);
  assert.doesNotMatch(JSON.stringify(result.payload.input), /obs_fixture/);
});

test("compaction reuses the effective ordinary prompt after Pi clears its run override", async () => {
  const tool: Tool = { name: "read", description: "Read", parameters: { type: "object", properties: {} } };
  const messages: SessionMessage[] = [
    { role: "system", content: "", sections: { preamble: "Preamble", tools: "<tools>\nread\n</tools>", docs: "<docs>\nDocs\n</docs>" }, toolsAdded: [tool], timestamp: 0 },
    { role: "user", content: "request", timestamp: 1 },
  ];
  const saved = structuredClone(messages);
  const result = await providerCompaction(messages, { ordinaryPrompt: "Preamble\n\n<docs>\nDocs\n</docs>\n\n<tools>\nread\n</tools>" });
  assert.ok(result.ordinaryPayload && Array.isArray(result.ordinaryPayload.input) && Array.isArray(result.payload.input));
  assert.deepEqual(result.payload.input[0], result.ordinaryPayload.input[0]);
  assert.deepEqual(messages, saved);
});

for (const change of ["system", "session-start", "session-id", "model"] as const) {
  test(change === "system" ? "compaction keeps an ordinary prompt override before new system instructions"
    : `compaction discards an ordinary prompt override after ${change} changes`, async () => {
    const messages: SessionMessage[] = [
      { role: "system", content: "canonical prompt", timestamp: 0 },
      { role: "user", content: "request", timestamp: 1 },
    ];
    const result = await providerCompaction(messages, { ordinaryPrompt: "per-run override",
      async afterOrdinary(session, mock, current, requestModel) {
        if (change === "system") session.appendMessage({ role: "system", content: "new instructions", timestamp: 2 });
        if (change === "session-start") await mock.events.get("session_start")?.[0]?.({ type: "session_start" }, current.ctx);
        if (change === "session-id") session.getSessionId = () => "replacement-session";
        if (change === "model") requestModel.id = "other-model";
      },
    });
    assert.ok(Array.isArray(result.payload.input));
    const expected = change === "system" ? "per-run override\n\nnew instructions" : "canonical prompt";
    assert.deepEqual(result.payload.input[0], { role: "developer", content: expected });
  });
}

test("compaction after reload does not reuse the old extension instance's prompt override", async () => {
  const result = await providerCompaction([
    { role: "system", content: "canonical prompt", timestamp: 0 },
    { role: "user", content: "request", timestamp: 1 },
  ], { ordinaryPrompt: "per-run override", reloadAfterOrdinary: true });
  assert.ok(result.ordinaryPayload && Array.isArray(result.ordinaryPayload.input));
  assert.ok(Array.isArray(result.payload.input));
  assert.deepEqual(result.ordinaryPayload.input[0], { role: "developer", content: "per-run override" });
  assert.deepEqual(result.payload.input[0], { role: "developer", content: "canonical prompt" });
});

for (const withSystem of [true, false]) {
  test(`sends one system prompt and tool declarations with transcript system messages ${withSystem}`, async () => {
    const tool: Tool = { name: "transcript_tool", description: "Transcript tool", parameters: { type: "object", properties: {} } };
    const inactive = { ...tool, name: "inactive_tool" };
    const messages: SessionMessage[] = [
      ...(withSystem ? [{ role: "system" as const, content: "system", toolsAdded: [tool], timestamp: 0 }] : []),
      { role: "user", content: "request", timestamp: 1 },
    ];
    const result = await providerCompaction(messages, { tools: { active: [tool.name], all: [tool, inactive] } });
    assert.equal(result.contexts.length, 1);
    if (withSystem) {
      assert.deepEqual(Object.keys(result.contexts[0]), ["messages"]);
    } else {
      assert.equal(result.contexts[0].systemPrompt, "system");
      assert.deepEqual(result.contexts[0].tools, [tool], "Pi may use internal declarations to serialize historical tool calls");
    }
    assert.ok(Array.isArray(result.payload.input));
    const instructions = result.payload.input.filter(isObject).filter((item) => item.role === "system" || item.role === "developer");
    assert.deepEqual(instructions, [{ role: "developer", content: "system" }]);
    assert.ok(Array.isArray(result.payload.tools));
    assert.deepEqual(result.payload.tools.map((item) => isObject(item) ? item.name : undefined), [tool.name]);
    assert.equal(result.payload.instructions, undefined);
    assert.deepEqual(result.notifications.filter((notice) => notice.level === "warning"), []);
  });
}

test("uses transcript system updates and tool declarations", async () => {
  const tool: Tool = { name: "transcript_tool", description: "Transcript tool", parameters: { type: "object", properties: {} } };
  const result = await providerCompaction([
    { role: "system", content: "initial instructions", toolsAdded: [tool], timestamp: 0 },
    { role: "user", content: "request", timestamp: 1 },
    { role: "system", content: "updated instructions", timestamp: 2 },
  ], { tools: { active: ["fallback_tool"], all: [{ ...tool, name: "fallback_tool" }] } });
  const wire = JSON.stringify(result.payload);
  assert.equal(wire.split("initial instructions").length - 1, 1);
  assert.equal(wire.split("updated instructions").length - 1, 1);
  assert.doesNotMatch(wire, /fallback_tool/);
  assert.match(wire, /transcript_tool/);
  assert.deepEqual(Object.keys(result.contexts[0]), ["messages"]);
});

for (const blockImages of [true, false]) {
  test(`applies blockImages=${blockImages} to user and tool-result payloads without changing history`, async () => {
    const image = { type: "image" as const, data: "fixture-image", mimeType: "image/png" };
    const separator = { type: "text" as const, text: "separator" };
    const content = [image, image, separator, image, image];
    const messages: SessionMessage[] = [
      { role: "user", content, timestamp: 1 },
      { role: "assistant", content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }],
        api: model.api, provider: model.provider, model: model.id, usage, stopReason: "toolUse", timestamp: 2 },
      { role: "toolResult", toolCallId: "call", toolName: "read", content, isError: false, timestamp: 3 },
    ];
    const saved = structuredClone(messages);
    const result = await providerCompaction(messages, { settings: { transport: "sse", images: { blockImages } } });
    const converted = result.contexts[0].messages.filter((message) => message.role === "user" || message.role === "toolResult");
    assert.equal(converted.length, 2);
    const first = converted[0].content;
    assert.ok(Array.isArray(first));
    const placeholder = first[0];
    if (blockImages) assert.ok(placeholder.type === "text" && placeholder.text.length > 0);
    for (const message of converted) {
      assert.deepEqual(message.content, blockImages ? [placeholder, separator, placeholder] : content);
    }
    const wire = JSON.stringify(result.payload);
    if (blockImages) {
      assert.doesNotMatch(wire, /input_image|fixture-image/);
      assert.ok(placeholder.type === "text");
      assert.equal(wire.split(placeholder.text).length - 1, 4);
    } else {
      assert.match(wire, /input_image/);
      assert.match(wire, /fixture-image/);
    }
    assert.deepEqual(messages, saved);
  });
}

test("automatic transport leaves the built-in HTTP chat headers alone", async () => {
  const mock = mockPi("high", {});
  codexCompaction(mock.pi);
  const provider = openaiProvider();
  const registry = await testRegistry(provider);
  registry.unregisterProvider(provider.id);
  const target = provider.getModels().find((entry) => entry.api === "openai-responses" && entry.id.includes("gpt"));
  assert.ok(target);
  const current = await context({ modelRegistry: registry, model: target });
  const headers = { "x-existing": "keep" };
  await mock.events.get("before_provider_headers")?.[0]?.({ type: "before_provider_headers", headers }, current.ctx);
  assert.deepEqual(headers, { "x-existing": "keep" });
});

test("disabling V2 skips handshake negotiation for registered transports", async () => {
  await writeFile(fallbackSettingsPath, JSON.stringify({ version: 2, remoteCompaction: { enabled: false } }));
  const mock = mockPi("high", { transport: "websocket-cached" });
  codexCompaction(mock.pi);
  const current = await context({ model: { ...model, compat: undefined } });
  const headers = { "x-existing": "keep" };
  await mock.events.get("before_provider_headers")?.[0]?.({ type: "before_provider_headers", headers }, current.ctx);
  assert.deepEqual(headers, { "x-existing": "keep" });
});

for (const transport of [undefined, "auto", "websocket-cached", "websocket", "sse"] as const) {
  test(`V2 and chat share Responses handshake headers with Pi transport ${transport ?? "default"}`, async () => {
    const settings = { transport, websocketConnectTimeoutMs: 5432 };
    const mock = mockPi("high", settings);
    codexCompaction(mock.pi);
    const options: SimpleStreamOptions[] = [];
    const provider = fakeProvider((call) => { assert.ok(call); options.push(call); });
    const headers = { "X-Codex-Beta-Features": "existing", "X-Codex-Exclude": "tools" };
    const modelRegistry = await testRegistry(provider, async () => ({ auth: { apiKey: "fixture-key", headers } }));
    const current = await context({ modelRegistry, model: { ...model, compat: undefined } });
    const chat = { ...headers };
    await mock.events.get("before_provider_headers")?.[0]?.({ type: "before_provider_headers", headers: chat }, current.ctx);
    await mock.events.get("session_before_compact")?.[0]?.(compactEvent(), current.ctx);
    assert.equal(options.length, 1);
    const [call] = options;
    assert.equal(call.transport, transport ?? "auto");
    assert.equal(call.websocketConnectTimeoutMs, transport === "sse" ? undefined : 5432);
    assert.equal(call.maxRetries, 0);
    assert.equal(call.sessionId, current.ctx.sessionManager.getSessionId());
    assert.equal(call.headers?.["x-codex-beta-features"], "existing,remote_compaction_v2");
    assert.equal(call.headers?.["X-Codex-Exclude"], "tools");
    assert.ok(call.headers?.["x-codex-exclude-stream-fields"]);
    assert.deepEqual(chat, transport === "sse" ? headers : call.headers);
  });
}

test("explicit compaction endpoints keep checked HTTP routing and Pi retry settings", async () => {
  const settings: TestSettings = { transport: "websocket", thinkingBudgets: { minimal: 16, low: 32, medium: 64, high: 128 },
    retry: { maxRetries: 17, provider: { maxRetries: 9, maxRetryDelayMs: 321 } }, websocketConnectTimeoutMs: 0 };
  const observed: SimpleStreamOptions[] = [];
  const provider = fakeProvider((options) => { assert.ok(options); observed.push(options); });
  const mock = mockPi("high", settings);
  codexCompaction(mock.pi);
  const current = await context({ modelRegistry: await testRegistry(provider) });
  const compact = mock.events.get("session_before_compact")?.[0];
  assert.ok(compact);
  assert.ok(await compact(compactEvent(), current.ctx));
  assert.equal(observed[0].transport, "sse");
  assert.deepEqual(observed[0].thinkingBudgets, settings.thinkingBudgets);
  assert.equal(observed[0].maxRetries, 0, "V2 owns the complete-request retry budget");
  assert.equal(observed[0].maxRetryDelayMs, 321);
  assert.equal(observed[0].websocketConnectTimeoutMs, undefined);
  settings.transport = "sse";
  settings.retry = { provider: { maxRetries: 0, maxRetryDelayMs: 123 } };
  settings.websocketConnectTimeoutMs = 45;
  assert.ok(await compact(compactEvent(), current.ctx));
  assert.equal(observed[1].transport, "sse");
  assert.equal(observed[1].maxRetries, 0);
  assert.equal(observed[1].maxRetryDelayMs, 123);
  assert.equal(observed[1].websocketConnectTimeoutMs, undefined);
});

test("warns for nonempty custom instructions and leaves provider instructions unchanged", async () => {
  for (const customInstructions of [undefined, "", " \n\t", "Summarize only security issues."]) {
    const result = await providerCompaction([{ role: "user", content: "request", timestamp: 1 }], { customInstructions });
    const warnings = result.notifications.filter((notice) => notice.level === "warning");
    assert.equal(warnings.length, customInstructions?.trim() ? 1 : 0);
    assert.doesNotMatch(JSON.stringify(result.payload), /Summarize only security issues/);
  }
});

test("announces once when a provider prepares multiple retry payloads and again for the next compaction", async () => {
  const mock = mockPi();
  codexCompaction(mock.pi);
  const current = await context({ modelRegistry: await testRegistry(fakeProvider(undefined, 3)) });
  const compact = mock.events.get("session_before_compact")?.[0];
  assert.ok(compact);
  assert.ok(await compact(compactEvent(), current.ctx));
  assert.equal(current.notifications.filter((notice) => notice.level === "info").length, 1);
  assert.ok(await compact(compactEvent(), current.ctx));
  assert.equal(current.notifications.filter((notice) => notice.level === "info").length, 2);
  assert.deepEqual(current.notifications.filter((notice) => notice.level === "warning"), []);
});

test("keeps visible custom and skill user text while excluding bash, hidden custom and skill-only content", async () => {
  const skill = '<skill name="fixture" location="E:/skills/fixture/SKILL.md">\nSkill instructions.\n</skill>';
  const result = await providerCompaction([
    { role: "user", content: [], timestamp: 0 },
    { role: "bashExecution", command: "echo fixture", output: "shell context", exitCode: 0, cancelled: false, truncated: false, timestamp: 1 },
    { role: "custom", customType: "fixture", content: "hidden context", display: false, timestamp: 2 },
    { role: "custom", customType: "fixture", content: "visible notice", display: true, timestamp: 3 },
    { role: "user", content: `${skill}\n\nUser request.`, timestamp: 4 },
    { role: "user", content: skill, timestamp: 5 },
  ]);
  assert.match(JSON.stringify(result.payload), /shell context/);
  assert.match(JSON.stringify(result.payload), /hidden context/);
  assert.deepEqual(result.details.replacementHistory, [
    { role: "user", content: [{ type: "input_text", text: "visible notice" }] },
    { role: "user", content: [{ type: "input_text", text: "User request." }] },
    { type: "compaction", encrypted_content: "opaque" },
  ]);
});

test("retains no plaintext when the compaction adapter inserts an extra user item", async () => {
  const result = await providerCompaction([
    { role: "user", content: "request", timestamp: 1 },
    { role: "custom", customType: "fixture", content: "hidden without marker", display: false, timestamp: 2 },
  ], { adaptPayload(payload) {
    assert.ok(Array.isArray(payload.input));
    return { ...payload, input: [...payload.input, { role: "user", content: [{ type: "input_text", text: "<environment_context>injected</environment_context>" }] }] };
  } });
  assert.match(JSON.stringify(result.payload), /hidden without marker/);
  assert.deepEqual(result.details.replacementHistory, [{ type: "compaction", encrypted_content: "opaque" }]);
});

test("excludes string-form provider user content from the V2 checkpoint", async () => {
  const ordinary = { role: "user", content: [{ type: "input_text", text: "request" }] };
  const stringForm = { role: "user", content: "provider string content" };
  const result = await providerCompaction([{ role: "user", content: "request", timestamp: 1 }], {
    adaptPayload(payload) {
      assert.ok(Array.isArray(payload.input));
      return { ...payload, input: [...payload.input, stringForm] };
    },
  });
  assert.ok(Array.isArray(result.payload.input));
  assert.deepEqual(result.payload.input.filter((item: unknown) => isObject(item) && item.role === "user"), [ordinary, stringForm]);
  assert.deepEqual(result.details.replacementHistory, [{ type: "compaction", encrypted_content: "opaque" }]);
});

test("warns about failed projection once per session and checkpoint and resets on session start", async () => {
  const mock = mockPi();
  codexCompaction(mock.pi);
  const session = SessionManager.inMemory();
  const message: AgentMessage = { role: "user", content: "kept", timestamp: 1 };
  const firstKept = session.appendMessage(message);
  const append = () => {
    const details = createCheckpointDetails({ identity: { ...capability, modelId: model.id },
      replacementHistory: [{ type: "compaction", encrypted_content: "opaque" }], keptMessages: [message] });
    session.appendCompaction(fallbackSummary(details.checkpointId), firstKept, 100, details);
  };
  append();
  let sessionId = "first-session";
  const current = await context({ sessionManager: { getSessionId: () => sessionId, getBranch: () => session.getBranch() } });
  const failProjection = async () => {
    // Another context handler dropped the checkpoint summary from this request.
    const messages = session.buildSessionProjection().messages.filter((message) => message.role !== "compactionSummary");
    assert.equal(await projectContext(mock, messages, current.ctx), undefined);
  };
  await failProjection();
  await failProjection();
  assert.equal(current.notifications.length, 1);
  assert.equal(current.notifications[0].level, "warning");
  sessionId = "second-session";
  await failProjection();
  assert.equal(current.notifications.length, 2);
  append();
  await failProjection();
  await failProjection();
  assert.equal(current.notifications.length, 3);
  await mock.events.get("session_start")?.[0]?.({ type: "session_start" }, current.ctx);
  await failProjection();
  assert.equal(current.notifications.length, 4);
});

test("keeps projection failures silent without a UI or a compatible model identity", async () => {
  const session = SessionManager.inMemory();
  const message: AgentMessage = { role: "user", content: "kept", timestamp: 1 };
  const firstKept = session.appendMessage(message);
  const details = createCheckpointDetails({ identity: { ...capability, modelId: model.id },
    replacementHistory: [{ type: "compaction", encrypted_content: "opaque" }], keptMessages: [message] });
  session.appendCompaction(fallbackSummary(details.checkpointId), firstKept, 100, details);
  for (const overrides of [{ hasUI: false }, { model: { ...model, provider: "other" } }, { model: { ...model, api: "openai-completions" } }]) {
    const mock = mockPi();
    codexCompaction(mock.pi);
    const current = await context({ sessionManager: session, ...overrides });
    assert.equal(await projectContext(mock, [], current.ctx), undefined);
    assert.deepEqual(current.notifications, []);
  }
});

const fallbackModel: Model<"openai-responses"> = {
  ...model, provider: "cheap-provider", id: "gpt-6.1-sol", name: "Cheap summary", compat: undefined,
};
const astraModel: Model<"openai-responses"> = { ...model, id: "astra", compat: undefined };

async function configureFallback(thinkingLevel = "high") {
  await writeFile(fallbackSettingsPath, JSON.stringify({
    version: 2, summaryModel: { provider: fallbackModel.provider, model: fallbackModel.id, thinkingLevel },
  }));
}

async function fallbackFixture(options: {
  currentModel?: Model<"openai-responses">;
  stopReason?: "stop" | "length" | "error" | "aborted";
  firstResponse?: { stopReason: "error" | "aborted"; errorMessage?: string };
  retry?: TestSettings["retry"];
  text?: string;
  onRequest?: () => void;
  auth?: boolean;
  thinkingLevelMap?: Model<"openai-responses">["thinkingLevelMap"];
} = {}) {
  const calls: Array<{ model: Model<"openai-responses">; context: Context; options?: SimpleStreamOptions }> = [];
  let remoteRequests = 0;
  const registry = await testRegistry(fakeProvider(() => { remoteRequests++; }));
  const configured = { ...fallbackModel, thinkingLevelMap: options.thinkingLevelMap };
  registry.registerProvider({
    id: fallbackModel.provider, name: "Cheap provider", baseUrl: fallbackModel.baseUrl,
    auth: { apiKey: { name: "Fixture", resolve: async () => options.auth === false ? undefined : { auth: { apiKey: "cheap-fixture-key" } } } },
    getModels: () => [configured],
    streamSimple(requestModel, requestContext, streamOptions) {
      const stream = createAssistantMessageEventStream();
      void (async () => {
        let stopReason = options.stopReason ?? "stop";
        let errorMessage;
        try {
          await streamOptions?.onPayload?.({ model: requestModel.id, input: [] }, requestModel);
          calls.push({ model: configured, context: requestContext, options: streamOptions });
          if (calls.length === 1 && options.firstResponse) {
            ({ stopReason, errorMessage } = options.firstResponse);
          }
          options.onRequest?.();
        } catch (error) {
          stopReason = "error";
          errorMessage = error instanceof Error ? error.message : String(error);
        }
        const response = {
          role: "assistant" as const, content: [{ type: "text" as const, text: options.text ?? "Keep working on the cache fix." }],
          api: fallbackModel.api, provider: fallbackModel.provider, model: fallbackModel.id, usage, stopReason,
          errorMessage: errorMessage ?? (stopReason === "error" ? "fixture request failed" : undefined), timestamp: 1,
        };
        if (stopReason === "error" || stopReason === "aborted") {
          stream.push({ type: "error", reason: stopReason, error: response });
        } else {
          stream.push({ type: "done", reason: stopReason, message: response });
        }
        stream.end(response);
      })();
      return stream;
    },
    stream() { throw new Error("not used"); },
  });
  const sessionManager = SessionManager.inMemory();
  sessionManager.appendMessage({ role: "user", content: "older task", timestamp: 1 });
  const firstKeptEntryId = sessionManager.appendMessage({ role: "user", content: "recent task", timestamp: 2 });
  const current = await context({ model: options.currentModel ?? astraModel, modelRegistry: registry, sessionManager });
  const event = compactEvent();
  event.branchEntries = sessionManager.getBranch();
  event.preparation.firstKeptEntryId = firstKeptEntryId;
  event.preparation.messagesToSummarize = [{ role: "user", content: "older task", timestamp: 1 }];
  const mock = mockPi("low", { transport: "sse", retry: options.retry ?? { enabled: false } });
  codexCompaction(mock.pi);
  const run = () => mock.events.get("session_before_compact")?.[0]?.(event, current.ctx) as Promise<SessionBeforeCompactResult | undefined>;
  return { ...current, mock, event, sessionManager, calls, run, remoteRequests: () => remoteRequests };
}

for (const reason of ["manual", "threshold", "overflow"] as const) {
  test(`uses the configured native summary model for ${reason} compaction without changing the chat model`, async () => {
    await configureFallback();
    const fixture = await fallbackFixture();
    fixture.event.reason = reason;
    fixture.event.willRetry = reason === "overflow";
    fixture.event.customInstructions = "Preserve the failing cache test.";
    fixture.event.preparation.previousSummary = "Previously investigated request prefixes.";
    fixture.event.preparation.fileOps.read.add("src/fallback.ts");
    const result = await fixture.run();
    assert.ok(result?.compaction);
    const compacted = result.compaction;
    assert.match(compacted.summary, /Keep working on the cache fix/);
    assert.match(compacted.summary, /<read-files>\nsrc\/fallback.ts\n<\/read-files>/);
    assert.equal(compacted.firstKeptEntryId, fixture.event.preparation.firstKeptEntryId);
    assert.equal(compacted.tokensBefore, 123);
    assert.deepEqual(compacted.usage, usage);
    assert.equal(parseCheckpointDetails(compacted.details), undefined);
    assert.equal(fixture.remoteRequests(), 0);
    assert.equal(fixture.calls.length, 1);
    const call = fixture.calls[0];
    assert.equal(call.model.id, fallbackModel.id);
    assert.equal(call.options?.reasoning, "high");
    assert.equal(call.options?.sessionId, fixture.sessionManager.getSessionId());
    assert.equal(call.options?.cacheRetention, "none");
    assert.equal(call.options?.signal, fixture.event.signal);
    assert.equal(call.options?.apiKey, "cheap-fixture-key");
    const prompt = JSON.stringify(call.context);
    assert.match(prompt, /older task/);
    assert.match(prompt, /Previously investigated request prefixes/);
    assert.match(prompt, /Preserve the failing cache test/);
    assert.doesNotMatch(prompt, /recent task/);
    fixture.sessionManager.appendCompaction(compacted.summary, compacted.firstKeptEntryId, compacted.tokensBefore, compacted.details, true, compacted.usage);
    await fixture.mock.events.get("session_compact")?.[0]?.({ type: "session_compact", fromExtension: true, compactionEntry: { details: compacted.details } }, fixture.ctx);
    assert.deepEqual(fixture.mock.appendedEntries, []);
    const projection = fixture.sessionManager.buildSessionProjection();
    assert.match(JSON.stringify(projection.messages), /Keep working on the cache fix/);
    assert.match(JSON.stringify(projection.messages), /recent task/);
    assert.equal(fixture.ctx.model, astraModel);
    assert.equal(fixture.mock.pi.getThinkingLevel(), "low");
    assert.equal(fixture.statuses.get("codex-compaction"), undefined);
  });
}

test("uses the configured fallback after a remote failure and preserves legacy behavior without configuration", async () => {
  await configureFallback();
  const fixture = await fallbackFixture({ currentModel: model });
  // Returning no compaction item makes the remote protocol fail after payload preparation.
  using _fetchScope = mockFetch(async () => new Response("", { headers: { "content-type": "text/event-stream" } }));
  fixture.mock.events.clear();
  codexCompaction(fixture.mock.pi);
  const result = await fixture.run();
  assert.ok(result?.compaction);
  assert.equal(fixture.remoteRequests(), 1);
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.ctx.model, model);
  const warnings = () => fixture.notifications.filter((item) => item.level === "warning").length;
  assert.equal(warnings(), 1);
  await rm(fallbackSettingsPath);
  const legacy = await fixture.run();
  assert.equal(legacy, undefined);
  assert.equal(fixture.calls.length, 1);
  assert.equal(warnings(), 2);
});

test("an older compaction's Pi fallback cannot overwrite or clear the newer compaction's footer status", async () => {
  await configureFallback();
  const { ctx, event, calls, mock } = await fallbackFixture({ currentModel: model });
  const firstV2 = { entered: Promise.withResolvers<void>(), reply: Promise.withResolvers<Response>() };
  const secondV2 = { entered: Promise.withResolvers<void>(), reply: Promise.withResolvers<Response>() };
  const requests = [firstV2, secondV2];
  let requestCount = 0;
  mock.events.clear();
  using _fetchScope = mockFetch(async () => {
    const request = requests[requestCount++];
    assert.ok(request, "Expected exactly two V2 requests");
    request.entered.resolve();
    return request.reply.promise;
  });
  codexCompaction(mock.pi);

  const statusWrites: Array<[key: string, value: string | undefined]> = [];
  ctx.ui.setStatus = (key, value) => { statusWrites.push([key, value]); };
  const compact = mock.events.get("session_before_compact")?.[0];
  assert.ok(compact);
  const run = (input: SessionBeforeCompactEvent) => Promise.resolve(compact(input, ctx)) as Promise<SessionBeforeCompactResult | undefined>;
  const firstRun = run(event);
  let secondRun: typeof firstRun | undefined;
  try {
    await Promise.race([firstV2.entered.promise, firstRun.then(() => { throw new Error("First compaction ended before its V2 request"); })]);
    const secondStatusIndex = statusWrites.length;
    secondRun = run({ ...event, signal: new AbortController().signal });
    await Promise.race([secondV2.entered.promise, secondRun.then(() => { throw new Error("Second compaction ended before its V2 request"); })]);
    const statusKey = "codex-compaction";
    assert.equal(statusWrites[secondStatusIndex]?.[0], statusKey);
    assert.ok(statusWrites[secondStatusIndex]?.[1], "Second compaction must show its footer status");

    firstV2.reply.resolve(new Response("", { headers: { "content-type": "text/event-stream" } }));
    const firstResult = await firstRun;
    const beforeSecondRelease = statusWrites.length;
    secondV2.reply.resolve(sseResponse());
    const secondResult = await secondRun;

    assert.ok(firstResult?.compaction);
    assert.equal(parseCheckpointDetails(firstResult.compaction.details), undefined);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options?.signal, event.signal);
    assert.ok(parseCheckpointDetails(secondResult?.compaction?.details), "Second compaction must complete in V2");
    assert.equal(requestCount, 2);
    assert.deepEqual({
      whileSecondWasBlocked: statusWrites.slice(secondStatusIndex + 1, beforeSecondRelease),
      whenSecondFinished: statusWrites.slice(beforeSecondRelease),
    }, {
      whileSecondWasBlocked: [],
      whenSecondFinished: [[statusKey, undefined]],
    });
  } finally {
    firstV2.reply.resolve(sseResponse());
    secondV2.reply.resolve(sseResponse());
    await Promise.allSettled([firstRun, secondRun]);
  }
});

test("reload shutdown keeps the footer cleared when a pending V2 request fails", async () => {
  await configureFallback();
  const { ctx, event, mock } = await fallbackFixture({ currentModel: model });
  const entered = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Response>();
  mock.events.clear();
  using _fetchScope = mockFetch(async () => {
    entered.resolve();
    return reply.promise;
  });
  codexCompaction(mock.pi);

  const statusKey = "codex-compaction";
  const statusWrites: Array<[key: string, value: string | undefined]> = [];
  ctx.ui.setStatus = (key, value) => { statusWrites.push([key, value]); };
  const compact = mock.events.get("session_before_compact")?.[0];
  const shutdown = mock.events.get("session_shutdown")?.[0];
  assert.ok(compact && shutdown);
  const pending = Promise.resolve(compact(event, ctx));
  try {
    await Promise.race([entered.promise, pending.then(() => { throw new Error("Compaction ended before its V2 request"); })]);
    assert.equal(statusWrites.at(-1)?.[0], statusKey);
    assert.ok(statusWrites.at(-1)?.[1], "V2 must show its footer status before shutdown");
    const shutdownIndex = statusWrites.length;
    await shutdown({ type: "session_shutdown", reason: "reload" }, ctx);
    assert.deepEqual(statusWrites.slice(shutdownIndex), [[statusKey, undefined]]);

    reply.resolve(new Response("", { headers: { "content-type": "text/event-stream" } }));
    await pending;
    assert.deepEqual(statusWrites.slice(shutdownIndex + 1), [], "Shutdown must be the final footer write");
  } finally {
    reply.resolve(sseResponse());
    await Promise.allSettled([pending]);
  }
});

test("reload shutdown cancels a failed V2 request over an opaque checkpoint with a stale context", async () => {
  await configureFallback();
  const fixture = await fallbackFixture({ currentModel: model });
  const { ctx, event, mock, sessionManager, calls } = fixture;
  const checkpoint = await compactSession(mock, sessionManager, event.preparation.firstKeptEntryId, fixture);
  const previous = sessionManager.getLeafEntry();
  assert.ok(previous?.type === "compaction");
  event.preparation.previousSummary = previous.summary;
  event.preparation.messagesToSummarize = sessionManager.buildSessionContext().messages.slice(1);
  event.preparation.firstKeptEntryId = sessionManager.appendMessage({ role: "user", content: "next task", timestamp: 3 });
  event.branchEntries = sessionManager.getBranch();
  const originalBranch = structuredClone(event.branchEntries);

  const native = openaiProvider();
  ctx.modelRegistry.registerProvider({ ...native, id: model.provider, getModels: () => [model],
    auth: { apiKey: { name: "Fixture", resolve: async () => ({ auth: { apiKey: "fixture-key" } }) } },
  });
  const entered = Promise.withResolvers<JsonObject>();
  const reply = Promise.withResolvers<Response>();
  let requests = 0;
  mock.events.clear();
  using _fetchScope = mockFetch(async (input, init) => {
    assert.equal(++requests, 1, "Expected one V2 request after seeding the checkpoint");
    const payload: unknown = await new Request(input, init).json();
    assert.ok(isObject(payload));
    entered.resolve(payload);
    return reply.promise;
  });
  codexCompaction(mock.pi);

  const compact = mock.events.get("session_before_compact")?.[0];
  const shutdown = mock.events.get("session_shutdown")?.[0];
  assert.ok(compact && shutdown);
  const pending = Promise.resolve(compact(event, ctx));
  try {
    const payload = await Promise.race([entered.promise, pending.then(() => { throw new Error("Compaction ended before its V2 request"); })]);
    assert.ok(Array.isArray(payload.input));
    const opaque = checkpoint.replacementHistory.filter((item) => item.type === "compaction");
    assert.ok(opaque.length > 0);
    assert.deepEqual(payload.input.filter((item) => isObject(item) && item.type === "compaction"), opaque);
    assert.deepEqual(payload.input.at(-1), { type: "compaction_trigger" });

    await shutdown({ type: "session_shutdown", reason: "reload" }, ctx);
    for (const key of ["sessionManager", "modelRegistry", "hasUI", "ui"] as const) {
      Object.defineProperty(ctx, key, { get() { throw new Error(`This extension ctx is stale after reload: ${key}`); } });
    }
    reply.resolve(new Response("Bad request", { status: 400 }));
  } finally {
    reply.resolve(sseResponse());
    await Promise.allSettled([pending]);
  }
  assert.equal(requests, 1);
  assert.equal(calls.length, 0);
  assert.deepEqual(sessionManager.getBranch(), originalBranch);
  assert.deepEqual(await pending, { cancel: true });
});

test("reload shutdown cancels a queued compaction before reading its stale context", async () => {
  const mock = mockPi();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  mock.pi.on("session_before_compact", async () => {
    entered.resolve();
    await resume.promise;
  });
  let requests = 0;
  using _fetchScope = mockFetch(async () => {
    requests++;
    return sseResponse();
  });
  codexCompaction(mock.pi);

  const { ctx } = await context();
  let stale = false;
  const staleReads: PropertyKey[] = [];
  const guardedCtx = new Proxy(ctx, {
    get(target, key, receiver) {
      if (stale) {
        staleReads.push(key);
        throw new Error("This extension ctx is stale after reload");
      }
      return Reflect.get(target, key, receiver);
    },
  });
  const handlers = mock.events.get("session_before_compact");
  const shutdown = mock.events.get("session_shutdown")?.[0];
  assert.ok(handlers?.length === 2 && shutdown);
  const [earlier, compact] = handlers;
  const event = compactEvent();
  const pending = (async () => {
    await earlier(event, guardedCtx);
    return compact(event, guardedCtx);
  })();
  try {
    await entered.promise;
    await shutdown({ type: "session_shutdown", reason: "reload" }, guardedCtx);
    stale = true;
  } finally {
    resume.resolve();
  }
  assert.deepEqual(await pending, { cancel: true });
  assert.deepEqual(staleReads, []);
  assert.equal(requests, 0);
});

test("successful remote compaction does not validate an unused malformed fallback section", async () => {
  await writeFile(fallbackSettingsPath, JSON.stringify({ version: 1, fallback: null }));
  const fixture = await fallbackFixture({ currentModel: model });
  const result = await fixture.run();
  assert.ok(result?.compaction);
  assert.ok(parseCheckpointDetails(result.compaction.details));
  assert.equal(fixture.calls.length, 0);
});

test("disabled fallback delegates unsupported models to Pi", async () => {
  const fixture = await fallbackFixture();
  assert.equal(await fixture.run(), undefined);
  await writeFile(fallbackSettingsPath, "{}");
  assert.equal(await fixture.run(), undefined);
  assert.equal(fixture.calls.length, 0);
});

test("an explicit off switch skips model resolution even when the saved model is unavailable", async () => {
  await writeFile(fallbackSettingsPath, JSON.stringify({
    version: 1, fallback: { enabled: false, provider: "removed", model: "old", thinkingLevel: "unsupported" },
  }));
  const fixture = await fallbackFixture();
  fixture.ctx.modelRegistry.find = () => { throw new Error("Disabled fallback must not resolve a model"); };
  assert.equal(await fixture.run(), undefined);
  assert.equal(fixture.calls.length, 0);
  assert.equal(fixture.remoteRequests(), 0);
});

for (const enabled of [false, true]) {
  test(`a switch without a configured model remains inactive (enabled=${enabled})`, async () => {
    await writeFile(fallbackSettingsPath, JSON.stringify({ version: 1, fallback: { enabled } }));
    const fixture = await fallbackFixture();
    fixture.ctx.modelRegistry.find = () => { throw new Error("An unconfigured fallback must not resolve a model"); };
    assert.equal(await fixture.run(), undefined);
    assert.equal(fixture.calls.length, 0);
    assert.equal(fixture.remoteRequests(), 0);
  });
}

test("an explicit on switch uses the selected fallback model", async () => {
  await writeFile(fallbackSettingsPath, JSON.stringify({
    version: 1, fallback: { enabled: true, provider: fallbackModel.provider, model: fallbackModel.id, thinkingLevel: "high" },
  }));
  const fixture = await fallbackFixture();
  assert.ok((await fixture.run())?.compaction);
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.calls[0].options?.reasoning, "high");
  assert.equal(fixture.ctx.model, astraModel);
});

for (const content of [
  "invalid JSON",
  "[]",
  JSON.stringify({ version: 2, fallback: { provider: fallbackModel.provider, model: fallbackModel.id, thinkingLevel: "high" } }),
  JSON.stringify({ fallback: { provider: fallbackModel.provider, model: fallbackModel.id, thinkingLevel: "high" } }),
  JSON.stringify({ version: 1, fallback: null }),
  JSON.stringify({ version: 1, fallback: { provider: fallbackModel.provider, model: fallbackModel.id } }),
  JSON.stringify({ version: 1, fallback: { provider: fallbackModel.provider, model: fallbackModel.id, thinkingLevel: "typo" } }),
  JSON.stringify({ version: 1, fallback: { provider: "missing", model: fallbackModel.id, thinkingLevel: "high" } }),
  JSON.stringify({ version: 1, fallback: { provider: fallbackModel.provider, model: "missing", thinkingLevel: "high" } }),
  JSON.stringify({ version: 1, fallback: { provider: fallbackModel.provider, model: fallbackModel.id, thinkingLevel: "high", unexpected: true } }),
  ...["false", 0, null].map((enabled) => JSON.stringify({ version: 1, fallback: { enabled, provider: fallbackModel.provider, model: fallbackModel.id, thinkingLevel: "high" } })),
  JSON.stringify({ unexpected: true }),
  " ".repeat(16 * 1024 + 1),
]) {
  test(`invalid fallback settings stop compaction before a provider request (${content.slice(0, 45).trim() || "oversized"})`, async () => {
    await writeFile(fallbackSettingsPath, content);
    const fixture = await fallbackFixture();
    assert.deepEqual(await fixture.run(), { cancel: true });
    assert.equal(fixture.calls.length, 0);
    assert.equal(fixture.remoteRequests(), 0);
    assert.ok(fixture.notifications.some((item) => item.level === "error"));
    assert.equal(fixture.sessionManager.getBranch().filter((item) => item.type === "compaction").length, 0);
  });
}

for (const stopReason of ["length", "error"] as const) {
  test(`a fallback ${stopReason} response stops compaction without delegating to the chat model`, async () => {
    await configureFallback();
    const fixture = await fallbackFixture({ stopReason });
    assert.deepEqual(await fixture.run(), { cancel: true });
    assert.equal(fixture.calls.length, 1);
    assert.equal(fixture.remoteRequests(), 0);
    assert.equal(fixture.ctx.model, astraModel);
    assert.equal(fixture.statuses.get("codex-compaction"), undefined);
  });
}

test("missing fallback authentication stops compaction", async () => {
  await configureFallback();
  const fixture = await fallbackFixture({ auth: false });
  assert.deepEqual(await fixture.run(), { cancel: true });
  assert.equal(fixture.calls.length, 0);
});

test("empty fallback summaries stop compaction", async () => {
  await configureFallback();
  const fixture = await fallbackFixture({ text: " " });
  fixture.event.preparation.fileOps.read.add("tracked.ts");
  assert.deepEqual(await fixture.run(), { cancel: true });
});

test("cancellation before fallback preparation sends no request", async () => {
  await configureFallback();
  const fixture = await fallbackFixture();
  fixture.event.signal = AbortSignal.abort();
  assert.deepEqual(await fixture.run(), { cancel: true });
  assert.equal(fixture.calls.length, 0);
  assert.deepEqual(fixture.notifications, []);
});

test("cancellation during fallback discards its result", async () => {
  await configureFallback();
  const controller = new AbortController();
  const fixture = await fallbackFixture({ onRequest: () => controller.abort() });
  fixture.event.signal = controller.signal;
  assert.deepEqual(await fixture.run(), { cancel: true });
  assert.equal(fixture.calls.length, 1);
  assert.ok(!fixture.notifications.some((item) => item.level === "error"));
});

test("a session switch during fallback discards its result", async () => {
  await configureFallback();
  const fixture = await fallbackFixture({ onRequest: () => { fixture.ctx.sessionManager.getSessionId = () => "other-session"; } });
  assert.deepEqual(await fixture.run(), { cancel: true });
  assert.equal(fixture.calls.length, 1);
  assert.ok(!fixture.notifications.some((item) => item.level === "error"));
});

test("unsupported model thinking levels stop compaction instead of silently reducing effort", async () => {
  await configureFallback("high");
  const fixture = await fallbackFixture({ thinkingLevelMap: { high: null } });
  assert.deepEqual(await fixture.run(), { cancel: true });
  assert.equal(fixture.calls.length, 0);
});

test("fallback off disables reasoning and forwards Pi provider runtime settings", async () => {
  await configureFallback("off");
  const fixture = await fallbackFixture();
  const mock = mockPi("high", {
    transport: "sse", thinkingBudgets: { high: 1234 }, websocketConnectTimeoutMs: 4567,
    retry: { enabled: false, provider: { timeoutMs: 7890, maxRetries: 1, maxRetryDelayMs: 2345 } },
  });
  codexCompaction(mock.pi);
  const result = await mock.events.get("session_before_compact")?.[0]?.(fixture.event, fixture.ctx) as SessionBeforeCompactResult;
  assert.ok(result.compaction);
  const options = fixture.calls[0].options;
  assert.equal(options?.reasoning, undefined);
  assert.equal(options?.transport, "sse");
  assert.deepEqual(options?.thinkingBudgets, { high: 1234 });
  assert.equal(options?.websocketConnectTimeoutMs, 4567);
  assert.equal(options?.timeoutMs, 7890);
  assert.equal(options?.maxRetries, 1);
  assert.equal(options?.maxRetryDelayMs, 2345);
});

async function splitTurnFallbackFixture(options?: Parameters<typeof fallbackFixture>[0]) {
  const fixture = await fallbackFixture(options);
  fixture.event.preparation.isSplitTurn = true;
  fixture.event.preparation.turnPrefixMessages = [{ role: "user", content: "unfinished turn", timestamp: 3 }];
  return fixture;
}

test("split-turn fallback uses Pi's two summary requests and combines usage", async () => {
  await configureFallback();
  const fixture = await splitTurnFallbackFixture();
  const result = await fixture.run();
  assert.ok(result?.compaction);
  assert.equal(result.compaction.summary.split("Keep working on the cache fix.").length - 1, 2);
  assert.equal(fixture.calls.length, 2);
  assert.equal(result.compaction.usage?.input, usage.input * 2);
  assert.equal(result.compaction.usage?.output, usage.output * 2);
  assert.ok(fixture.calls.every((call) => call.options?.reasoning === "high"));
});

for (const cancelSignal of [false, true]) {
  const signalState = cancelSignal ? "an aborted" : "a live";
  test(`split-turn fallback stops after a first-segment provider abort with ${signalState} signal`, async (t) => {
    await configureFallback();
    const controller = new AbortController();
    const fixture = await splitTurnFallbackFixture({
      firstResponse: { stopReason: "aborted" },
      onRequest: () => { if (cancelSignal) controller.abort(); },
    });
    fixture.event.signal = controller.signal;
    const streamSimple = t.mock.method(fixture.ctx.modelRegistry, "streamSimple");

    assert.deepEqual(await fixture.run(), { cancel: true });
    assert.equal(controller.signal.aborted, cancelSignal);
    assert.deepEqual(fixture.mock.appendedEntries, []);
    assert.equal(fixture.sessionManager.getBranch().filter((entry) => entry.type === "compaction").length, 0);
    assert.deepEqual(fixture.notifications.filter((notice) => notice.level !== "info").map((notice) => notice.level),
      cancelSignal ? [] : ["error"]);
    assert.equal(fixture.calls.length, 1, "only the first summary request should reach the model");
    assert.equal(streamSimple.mock.callCount(), 1, "only the first summary request should be dispatched through the registry");
    assert.match(JSON.stringify(fixture.calls[0].context.messages), /older task/);
    assert.doesNotMatch(JSON.stringify(fixture.calls[0].context.messages), /unfinished turn/);
  });
}

test("split-turn fallback retries a transient first-segment error before requesting the turn prefix", async () => {
  await configureFallback();
  const fixture = await splitTurnFallbackFixture({
    firstResponse: { stopReason: "error", errorMessage: "HTTP 503 Service unavailable" },
    retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 },
  });

  const result = await fixture.run();
  assert.ok(result?.compaction);
  assert.deepEqual(fixture.calls.map(({ context }) => JSON.stringify(context.messages).match(/older task|unfinished turn/g)), [
    ["older task"],
    ["older task"],
    ["unfinished turn"],
  ]);
  assert.equal(result.compaction.usage?.input, usage.input * 2);
});

test("split-turn fallback aborted during first-segment retry backoff does not route or request the second segment", async () => {
  const controller = new AbortController();
  const fixture = await splitTurnFallbackFixture({
    firstResponse: { stopReason: "error", errorMessage: "HTTP 503 Service unavailable" },
    retry: { enabled: true, maxRetries: 1, baseDelayMs: 5_000 },
    onRequest: () => { setImmediate(() => controller.abort()); },
  });
  fixture.event.signal = controller.signal;
  let routes = 0;
  fixture.ctx.modelRegistry.registerVirtualModel({
    provider: "summary-router", id: "virtual-abort", name: "Virtual abort",
    thinkingLevels: ["off", "high"], maxTokens: 4_096,
    route() {
      routes++;
      return { model: fallbackModel, thinkingLevel: "high" };
    },
  });
  await fixture.ctx.modelRegistry.refresh({ allowNetwork: false });
  await writeFile(fallbackSettingsPath, JSON.stringify({
    version: 2, summaryModel: { provider: "summary-router", model: "virtual-abort", thinkingLevel: "high" },
  }));

  assert.deepEqual(await fixture.run(), { cancel: true });
  assert.equal(fixture.calls.length, 1, "only the first segment's initial attempt should reach the provider");
  assert.equal(routes, 1, "cancelled compaction must not route the second split-turn segment");
  assert.deepEqual(fixture.notifications.filter((notice) => notice.level === "error"), []);
});

test("layered recovery distinguishes unconfigured chat-model summaries, configured summary failures, and preserved-history stops", async () => {
  await rm(fallbackSettingsPath, { force: true });
  const seedLayeredSession = async (options: {
    emptyCut?: boolean;
    corruptRetained?: boolean;
    summaryStopReason?: "stop" | "error";
    configuredSummary?: boolean;
  } = {}) => {
    if (options.configuredSummary) await configureFallback();
    else await rm(fallbackSettingsPath, { force: true });

    const session = SessionManager.inMemory();
    session.appendMessage({ role: "user", content: "before-a", timestamp: 1 });
    const keptByA: AgentMessage = { role: "user", content: "kept-by-a", timestamp: 2 };
    const firstKeptA = session.appendMessage(keptByA);
    const baseDetails = createCheckpointDetails({
      identity: { ...capability, modelId: model.id },
      replacementHistory: [{ type: "compaction", encrypted_content: "opaque-a" }],
      keptMessages: [keptByA],
    });
    session.appendCompaction(fallbackSummary(baseDetails.checkpointId), firstKeptA, 100, baseDetails);
    if (options.corruptRetained) session.appendContextEdit(firstKeptA, { content: "edited-after-a" });
    const droppedId = session.appendMessage({ role: "user", content: "dropped-after-a", timestamp: 3 });
    const tailId = session.appendMessage({ role: "user", content: "retained-after-a", timestamp: 4 });

    const native = openaiProvider();
    const summaryStopReason = options.summaryStopReason ?? "stop";
    const registry = await testRegistry({
      ...native,
      id: model.provider,
      getModels: () => [model],
      streamSimple(requestModel, requestContext, streamOptions) {
        if (streamOptions?.onProviderStreamEvent) {
          return native.streamSimple(requestModel as Model<"openai-responses">, requestContext, streamOptions);
        }
        const stream = createAssistantMessageEventStream();
        void (async () => {
          await streamOptions?.onPayload?.({ model: requestModel.id, input: [] }, requestModel);
          const response = {
            role: "assistant" as const,
            content: [{ type: "text" as const, text: "Chat model layered summary." }],
            api: model.api, provider: model.provider, model: model.id, usage,
            stopReason: summaryStopReason,
            errorMessage: summaryStopReason === "error" ? "chat summary failed" : undefined,
            timestamp: 5,
          };
          if (summaryStopReason === "error") stream.push({ type: "error", reason: "error", error: response });
          else stream.push({ type: "done", reason: "stop", message: response });
          stream.end(response);
        })();
        return stream;
      },
    });
    if (options.configuredSummary) {
      registry.registerProvider({
        id: fallbackModel.provider, name: "Cheap provider", baseUrl: fallbackModel.baseUrl,
        auth: { apiKey: { name: "Fixture", resolve: async () => ({ auth: { apiKey: "cheap-key" } }) } },
        getModels: () => [fallbackModel],
        streamSimple(requestModel) {
          const stream = createAssistantMessageEventStream();
          const response = {
            role: "assistant" as const, content: [{ type: "text" as const, text: "" }],
            api: requestModel.api, provider: requestModel.provider, model: requestModel.id, usage,
            stopReason: "error" as const, errorMessage: "configured summary boom", timestamp: 5,
          };
          stream.push({ type: "error", reason: "error", error: response });
          stream.end(response);
          return stream;
        },
        stream() { throw new Error("not used"); },
      });
    }

    const mock = mockPi("low", { transport: "sse", retry: { enabled: false, provider: { maxRetries: 0 } } });
    codexCompaction(mock.pi);
    const current = await context({ model, modelRegistry: registry, sessionManager: session });
    const event = compactEvent();
    event.branchEntries = session.getBranch();
    event.preparation.firstKeptEntryId = options.emptyCut ? droppedId : tailId;
    event.preparation.messagesToSummarize = options.emptyCut ? [] : [{ role: "user", content: "dropped-after-a", timestamp: 3 }];
    using _fetchScope = mockFetch(async () => new Response("Service unavailable", { status: 503 }));
    const result = await mock.events.get("session_before_compact")?.[0]?.(event, current.ctx) as SessionBeforeCompactResult | undefined;
    return { result, notifications: current.notifications };
  };

  const unconfiguredOk = await seedLayeredSession();
  assert.ok(unconfiguredOk.result?.compaction);
  assert.equal(parseCheckpointDetails(unconfiguredOk.result.compaction.details)?.version, 2);
  assert.ok(!unconfiguredOk.notifications.some((notice) => /\/tree\b/.test(notice.message)));
  const warnings = unconfiguredOk.notifications.filter((item) => item.level === "warning");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /using Pi compaction\./);
  assert.doesNotMatch(warnings[0].message, /configured summary model/i);

  const chatFailed = await seedLayeredSession({ summaryStopReason: "error" });
  assert.deepEqual(chatFailed.result, { cancel: true });
  const chatErrors = chatFailed.notifications.filter((item) => item.level === "error");
  assert.equal(chatErrors.length, 1);
  assert.match(chatErrors[0].message, /Compaction stopped; previous history was preserved\./);
  assert.doesNotMatch(chatErrors[0].message, /Configured summary model failed/i);

  const emptyCut = await seedLayeredSession({ emptyCut: true });
  assert.deepEqual(emptyCut.result, { cancel: true });
  const emptyErrors = emptyCut.notifications.filter((item) => item.level === "error");
  assert.equal(emptyErrors.length, 1);
  assert.match(emptyErrors[0].message, /Compaction stopped; previous history was preserved\./);

  const boundaryFailed = await seedLayeredSession({ corruptRetained: true });
  assert.deepEqual(boundaryFailed.result, { cancel: true });
  const boundaryErrors = boundaryFailed.notifications.filter((item) => item.level === "error");
  assert.equal(boundaryErrors.length, 1);
  assert.match(boundaryErrors[0].message, /Compaction stopped; previous history was preserved\./);
  assert.doesNotMatch(boundaryErrors[0].message, /Configured summary model failed/i);

  const configuredFailed = await seedLayeredSession({ configuredSummary: true });
  assert.deepEqual(configuredFailed.result, { cancel: true });
  const configuredErrors = configuredFailed.notifications.filter((item) => item.level === "error");
  assert.equal(configuredErrors.length, 1);
  assert.match(configuredErrors[0].message, /Configured summary model failed; compaction stopped\./);
});

test("V2 branch-change cancellation emits an English warning and preserves history", async () => {
  await rm(fallbackSettingsPath, { force: true });
  const session = SessionManager.inMemory();
  const firstId = session.appendMessage({ role: "user", content: "initial request", timestamp: 1 });
  session.appendMessage({ role: "user", content: "follow-up", timestamp: 2 });

  const native = openaiProvider();
  const registry = await testRegistry({ ...native, id: model.provider, getModels: () => [model] });
  const mock = mockPi("low", { transport: "sse", retry: { enabled: false, provider: { maxRetries: 0 } } });
  codexCompaction(mock.pi);
  const current = await context({ model, modelRegistry: registry, sessionManager: session });
  const event = compactEvent();
  event.branchEntries = session.getBranch();
  event.preparation.firstKeptEntryId = firstId;

  const sseBody = [
    `data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "compaction", encrypted_content: "opaque-v2" } })}`,
    `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } })}`,
    "",
  ].join("\n\n");
  using _fetchScope = mockFetch(async () => {
    session.appendMessage({ role: "user", content: "concurrent message", timestamp: 3 });
    return new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } });
  });

  const result = await mock.events.get("session_before_compact")?.[0]?.(event, current.ctx) as SessionBeforeCompactResult | undefined;
  assert.deepEqual(result, { cancel: true });
  const warnings = current.notifications.filter((item) => item.level === "warning");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /^[\x20-\x7E]+$/);
  assert.match(warnings[0].message, /Session history changed during V2 compaction/i);
});

test("unconfigured fallback does not blame a configured summary model on unexpected errors", async () => {
  await writeFile(fallbackSettingsPath, JSON.stringify({ version: 2, remoteCompaction: { enabled: false } }));
  const mock = mockPi();
  mock.pi.getSettings = () => { throw new Error("settings boom"); };
  codexCompaction(mock.pi);
  const current = await context({ model });

  const result = await mock.events.get("session_before_compact")?.[0]?.(compactEvent(), current.ctx) as SessionBeforeCompactResult | undefined;
  assert.deepEqual(result, { cancel: true });
  const errors = current.notifications.filter((item) => item.level === "error");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /Compaction stopped\. settings boom/);
  assert.doesNotMatch(errors[0].message, /Configured summary model failed/i);
});

test("a provider abort without a cancelled signal does not become a fallback summary", async () => {
  await configureFallback();
  const fixture = await fallbackFixture({ stopReason: "aborted" });
  assert.deepEqual(await fixture.run(), { cancel: true });
  assert.equal(fixture.calls.length, 1);
});

test("native Responses fallback authenticates and retries with the configured effort, then preserves provider usage", async () => {
  await configureFallback();
  const fixture = await fallbackFixture();
  const native = openaiProvider();
  const payloads: JsonObject[] = [];
  const provider: Provider<"openai-responses"> = {
    ...native, id: fallbackModel.provider, getModels: () => [fallbackModel],
    streamSimple(requestModel, requestContext, options) {
      return native.streamSimple(requestModel, requestContext, { ...options, fetch: async (input, init) => {
        const request = new Request(input, init);
        assert.equal(request.headers.get("authorization"), "Bearer native-fixture-key");
        const payload: unknown = await request.json();
        assert.ok(isObject(payload));
        payloads.push(payload);
        if (payloads.length === 1) return new Response("Service unavailable", { status: 503 });
        const item = { type: "message", id: "msg-summary", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Native HTTP summary.", annotations: [] }] };
        const events = [
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response: { id: "summary-response", status: "completed", output: [item], usage: { input_tokens: 321, output_tokens: 7 } } },
        ];
        return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
      } });
    },
  };
  const registry = await testRegistry(provider, async () => ({ auth: { apiKey: "native-fixture-key" } }));
  fixture.ctx.modelRegistry = registry;
  const mock = mockPi("low", { transport: "sse", retry: { enabled: true, maxRetries: 1, baseDelayMs: 0, provider: { maxRetries: 0 } } });
  codexCompaction(mock.pi);
  const result = await mock.events.get("session_before_compact")?.[0]?.(fixture.event, fixture.ctx) as SessionBeforeCompactResult;
  assert.ok(result.compaction);
  assert.equal(result.compaction.summary, "Native HTTP summary.");
  assert.equal(result.compaction.usage?.input, 321);
  assert.equal(result.compaction.usage?.output, 7);
  assert.equal(payloads.length, 2);
  assert.equal(payloads[1].model, fallbackModel.id);
  assert.ok(isObject(payloads[1].reasoning));
  assert.equal(payloads[1].reasoning.effort, "high");
  assert.doesNotMatch(JSON.stringify(payloads[1]), /compaction_trigger/);
  assert.match(JSON.stringify(payloads[1]), /older task/);
  assert.equal(fixture.ctx.model, astraModel);
});

for (const reason of ["manual", "threshold", "overflow"] as const) {
  test(`V2 off uses the configured text fallback for ${reason} compaction without a remote request`, async () => {
    await writeFile(fallbackSettingsPath, JSON.stringify({
      version: 1, remoteCompaction: { enabled: false },
      fallback: { enabled: true, provider: fallbackModel.provider, model: fallbackModel.id, thinkingLevel: "high" },
    }));
    const fixture = await fallbackFixture({ currentModel: model });
    fixture.event.reason = reason;
    fixture.event.willRetry = reason === "overflow";
    fixture.event.customInstructions = "Preserve the V2 switch test.";
    const result = await fixture.run();
    assert.ok(result?.compaction);
    assert.equal(parseCheckpointDetails(result.compaction.details), undefined);
    assert.equal(fixture.remoteRequests(), 0);
    assert.equal(fixture.calls.length, 1);
    assert.ok(!fixture.notifications.some((notice) => notice.level === "warning"));
    assert.equal(fixture.calls[0].options?.reasoning, "high");
    assert.match(JSON.stringify(fixture.calls[0].context), /Preserve the V2 switch test/);
    assert.equal(fixture.ctx.model, model);
    assert.equal(fixture.mock.pi.getThinkingLevel(), "low");
  });
}

for (const { latest, hasUI, shouldWarn } of [
  { latest: "V1 checkpoint", hasUI: true, shouldWarn: true },
  { latest: "V1 checkpoint", hasUI: false, shouldWarn: false },
  { latest: "Pi text summary", hasUI: true, shouldWarn: false },
]) {
  test(`V2 off uses text compaction after a ${latest} (UI=${hasUI})`, async () => {
    let warningsAtSummary: string[] | undefined;
    const fixture = await fallbackFixture({ currentModel: model, onRequest() {
      warningsAtSummary = fixture.notifications.filter((notice) => notice.level === "warning").map((notice) => notice.message);
    } });
    const { ctx, event, mock, sessionManager } = fixture;
    const checkpoint = await compactSession(mock, sessionManager, event.preparation.firstKeptEntryId, fixture);
    assert.equal(checkpoint.version, 1);
    const previous = sessionManager.getLeafEntry();
    assert.ok(previous?.type === "compaction");
    const next = { role: "user", content: "new work", timestamp: 3 } as const;
    const nextId = sessionManager.appendMessage(next);
    if (latest === "Pi text summary") {
      event.preparation.previousSummary = "Pi summarized the newer work.";
      sessionManager.appendCompaction(event.preparation.previousSummary, nextId, 150);
    } else {
      event.preparation.previousSummary = previous.summary;
    }
    event.preparation.messagesToSummarize = [next];
    event.preparation.firstKeptEntryId = sessionManager.appendMessage({ role: "user", content: "keep this", timestamp: 4 });
    event.branchEntries = sessionManager.getBranch();
    ctx.hasUI = hasUI;
    fixture.notifications.length = 0;
    await writeFile(fallbackSettingsPath, JSON.stringify({
      version: 2, remoteCompaction: { enabled: false },
      summaryModel: { provider: fallbackModel.provider, model: fallbackModel.id, thinkingLevel: "high" },
    }));

    const result = await fixture.run();
    assert.ok(result?.compaction);
    assert.equal(parseCheckpointDetails(result.compaction.details), undefined);
    assert.equal(fixture.remoteRequests(), 1, "Only the seed compaction should use V2");
    assert.equal(fixture.calls.length, 1);
    const warnings = fixture.notifications.filter((notice) => notice.level === "warning").map((notice) => notice.message);
    assert.equal(warnings.length, shouldWarn ? 1 : 0);
    assert.deepEqual(warningsAtSummary, warnings);
    if (shouldWarn) assert.match(warnings[0], /\/tree\b/);
    if (!hasUI) assert.deepEqual(fixture.notifications, []);
  });
}

for (const fallback of [undefined, { enabled: true }, { enabled: false, provider: "missing", model: "missing", thinkingLevel: "high" }]) {
  test(`V2 off delegates to Pi when fallback is inactive (${JSON.stringify(fallback)})`, async () => {
    await writeFile(fallbackSettingsPath, JSON.stringify({ version: 1, remoteCompaction: { enabled: false }, fallback }));
    const fixture = await fallbackFixture({ currentModel: model });
    assert.equal(await fixture.run(), undefined);
    assert.equal(fixture.remoteRequests(), 0);
    assert.equal(fixture.calls.length, 0);
    assert.equal(fixture.ctx.model, model);
  });
}

test("turning V2 back on restores remote compaction on the next attempt", async () => {
  const fixture = await fallbackFixture({ currentModel: model });
  await writeFile(fallbackSettingsPath, JSON.stringify({ version: 1, remoteCompaction: { enabled: false } }));
  assert.equal(await fixture.run(), undefined);
  assert.equal(fixture.remoteRequests(), 0);
  await writeFile(fallbackSettingsPath, JSON.stringify({ version: 1, remoteCompaction: { enabled: true } }));
  const result = await fixture.run();
  assert.ok(result?.compaction && parseCheckpointDetails(result.compaction.details));
  assert.equal(fixture.remoteRequests(), 1);
  assert.equal(fixture.calls.length, 0);
});

test("V2 off still stops compaction when the enabled fallback fails", async () => {
  await writeFile(fallbackSettingsPath, JSON.stringify({
    version: 1, remoteCompaction: { enabled: false },
    fallback: { enabled: true, provider: fallbackModel.provider, model: fallbackModel.id, thinkingLevel: "high" },
  }));
  const fixture = await fallbackFixture({ currentModel: model, stopReason: "error" });
  assert.deepEqual(await fixture.run(), { cancel: true });
  assert.equal(fixture.remoteRequests(), 0);
  assert.equal(fixture.calls.length, 1);
});

test("a settings edit during a remote request applies to the next compaction only", async () => {
  await configureFallback();
  const fixture = await fallbackFixture({ currentModel: model });
  fixture.mock.events.clear();
  using _fetchScope = mockFetch(async () => {
    await writeFile(fallbackSettingsPath, JSON.stringify({ version: 1, remoteCompaction: { enabled: false }, fallback: { enabled: false } }));
    return new Response("", { headers: { "content-type": "text/event-stream" } });
  });
  codexCompaction(fixture.mock.pi);
  assert.ok((await fixture.run())?.compaction);
  assert.equal(fixture.remoteRequests(), 1);
  assert.equal(fixture.calls.length, 1);
  assert.equal(await fixture.run(), undefined);
  assert.equal(fixture.remoteRequests(), 1);
  assert.equal(fixture.calls.length, 1);
});

test("V2 off preserves replay of an existing opaque checkpoint", async () => {
  const mock = mockPi();
  codexCompaction(mock.pi);
  const session = SessionManager.inMemory();
  session.appendMessage({ role: "user", content: "older", timestamp: 0 });
  const firstKept = session.appendMessage({ role: "user", content: "retained", timestamp: 1 });
  const current = await context({ sessionManager: session });
  const details = await compactSession(mock, session, firstKept, current);
  await writeFile(fallbackSettingsPath, JSON.stringify({ version: 1, remoteCompaction: { enabled: false } }));
  await assertSessionReplay(mock, session, current, details);
});

for (const remoteCompaction of [null, true, {}, { enabled: "false" }, { enabled: 0 }, { enabled: false, unexpected: true }]) {
  test(`invalid V2 settings stop before remote or fallback requests (${JSON.stringify(remoteCompaction)})`, async () => {
    await writeFile(fallbackSettingsPath, JSON.stringify({ version: 1, remoteCompaction }));
    const fixture = await fallbackFixture({ currentModel: model });
    assert.deepEqual(await fixture.run(), { cancel: true });
    assert.equal(fixture.remoteRequests(), 0);
    assert.equal(fixture.calls.length, 0);
    assert.ok(fixture.notifications.some((notice) => notice.level === "error"));
  });
}

test("malformed JSON stops before any remote request because the V2 switch cannot be read", async () => {
  await writeFile(fallbackSettingsPath, "invalid JSON");
  const fixture = await fallbackFixture({ currentModel: model });
  assert.deepEqual(await fixture.run(), { cancel: true });
  assert.equal(fixture.remoteRequests(), 0);
  assert.equal(fixture.calls.length, 0);
});

for (const { virtualMaxTokens, reserveTokens } of [
  { virtualMaxTokens: 1_024, reserveTokens: 16_384 },
  { virtualMaxTokens: 0, reserveTokens: 16_384 },
  { virtualMaxTokens: 20_000, reserveTokens: 16_384 },
  { virtualMaxTokens: 1_024, reserveTokens: 1_000 },
]) {
  test(`virtual fallback leaves the output budget to the routed model with display limit ${virtualMaxTokens} and reserve ${reserveTokens}`, async () => {
    const fixture = await fallbackFixture();
    const registry: ModelRegistry = fixture.ctx.modelRegistry;
    let routes = 0;
    registry.registerVirtualModel({
      provider: "summary-router", id: "virtual-summary", name: "Virtual summary",
      thinkingLevels: ["off", "high"], maxTokens: virtualMaxTokens,
      route(request) {
        routes++;
        assert.equal(request.reason, "direct");
        assert.equal(request.model.maxTokens, virtualMaxTokens, "route the original catalog model");
        assert.equal(request.thinkingLevel, "high");
        return { model: fallbackModel, thinkingLevel: "medium" };
      },
    });
    await registry.refresh({ allowNetwork: false });
    await writeFile(fallbackSettingsPath, JSON.stringify({ version: 1, fallback: {
      enabled: true, provider: "summary-router", model: "virtual-summary", thinkingLevel: "high",
    } }));
    fixture.event.preparation.settings.reserveTokens = reserveTokens;
    fixture.event.preparation.isSplitTurn = true;
    fixture.event.preparation.turnPrefixMessages = [{ role: "user", content: "Continue the current task.", timestamp: 2 }];
    const result = await fixture.run();
    assert.ok(result?.compaction);
    assert.equal(fixture.calls.length, 2, "send both native summaries");
    assert.equal(routes, 2, "route each native summary once");
    for (const call of fixture.calls) {
      assert.equal(call.model.id, fallbackModel.id);
      assert.equal(call.model.maxTokens, fallbackModel.maxTokens);
      assert.equal(call.options?.maxTokens, undefined, "Pi leaves the output budget to the physical adapter");
      assert.equal(call.options?.reasoning, "medium");
    }
    assert.equal(fixture.ctx.model?.id, astraModel.id);
    assert.equal(registry.find("summary-router", "virtual-summary")?.maxTokens, virtualMaxTokens);
  });
}

for (const selection of ["unchanged", "same backend", "different backend", "no model"] as const) {
  test(`checkpoint installation warns once only when ${selection} cannot replay it`, async () => {
    const mock = mockPi();
    const current = await context();
    const selected: Model<"openai-responses"> | undefined = selection === "no model" ? undefined
      : selection === "unchanged" ? model : { ...model, id: "gpt-peer",
        ...(selection === "different backend" ? { baseUrl: "https://other.example/v1", compat: undefined } : {}) };
    using _fetchScope = mockFetch(async () => {
      current.ctx.model = selected;
      return sseResponse();
    });
    codexCompaction(mock.pi);
    const result = await mock.events.get("session_before_compact")?.[0]?.(compactEvent(), current.ctx) as SessionBeforeCompactResult;
    assert.ok(result?.compaction);
    const details = parseCheckpointDetails(result.compaction.details);
    assert.ok(details);
    assert.equal(details.modelId, model.id);
    assert.equal(current.ctx.model, selected);
    const warnings = () => current.notifications.filter((notice) => notice.level === "warning");
    assert.equal(warnings().length, 0, "No backend warning precedes installation");
    const event = { type: "session_compact", fromExtension: true, compactionEntry: { details } };
    const installed = mock.events.get("session_compact")?.[0];
    assert.ok(installed);
    await installed(event, current.ctx);
    const expected = selection === "different backend" || selection === "no model" ? 1 : 0;
    assert.equal(warnings().length, expected);
    assert.equal(mock.appendedEntries.length, 1, "Completion is recorded even if the new backend cannot replay it");
    await installed(event, current.ctx);
    assert.equal(warnings().length, expected, "The same checkpoint cannot warn twice");
    await installed({ ...event, compactionEntry: { details: { ...details, checkpointId: "another-checkpoint" } } }, current.ctx);
    assert.equal(warnings().length, expected * 2, "A different checkpoint has its own warning scope");
  });
}

for (const phase of ["authentication", "preparation", "prepared request", "request", "response", "retry"] as const) {
  for (const interruption of ["session change", "abort"] as const) {
    test(`${interruption} during ${phase} cancels V2 without installing a result or retrying transport`, async () => {
      const controller = new AbortController();
      const mock = mockPi("low", { transport: "sse", retry: { provider: { maxRetries: 1, maxRetryDelayMs: 1 } } });
      let sessionId = "session";
      let interrupted = false;
      const interrupt = () => {
        interrupted = true;
        if (interruption === "abort") controller.abort();
        else sessionId = "replacement-session";
      };
      const provider = fakeProvider();
      const registry = await testRegistry({ ...provider, streamSimple(currentModel, context, options) {
        return provider.streamSimple(currentModel, context, { ...options,
          onPayload: async (payload, preparedModel) => {
            if (phase === "preparation") interrupt();
            const result = await options?.onPayload?.(payload, preparedModel);
            if (phase === "prepared request") interrupt();
            return result;
          },
          onProviderStreamEvent: async (event, currentModel) => {
            await options?.onProviderStreamEvent?.(event, currentModel);
            if (phase === "response" && isObject(event) && event.type === "response.completed") interrupt();
          },
        });
      } }, async () => {
        if (phase === "authentication") interrupt();
        return { auth: { apiKey: "fixture-key" } };
      });
      let requests = 0;
      using _fetchScope = mockFetch(async () => {
        requests++;
        if (phase === "request" || phase === "retry") interrupt();
        return phase === "retry" ? new Response("busy", { status: 503, headers: { "retry-after-ms": "1" } }) : sseResponse();
      });
      codexCompaction(mock.pi);
      const current = await context({ modelRegistry: registry, sessionManager: { getSessionId: () => sessionId, getBranch: branch } });
      const result = await mock.events.get("session_before_compact")?.[0]?.(compactEvent(controller.signal), current.ctx);
      assert.ok(interrupted);
      assert.deepEqual(result, { cancel: true });
      const sent = phase === "authentication" || phase === "preparation" || (phase === "prepared request" && interruption === "abort") ? 0 : 1;
      assert.equal(requests, sent);
      assert.deepEqual(mock.appendedEntries, []);
      assert.deepEqual(current.notifications.filter((notice) => notice.level !== "info"), []);
    });
  }
}

for (const backend of ["same", "different"] as const) {
  test(`a ${backend}-backend chat model switch during configured fallback keeps the original summary model`, async () => {
    await configureFallback();
    const selected = { ...model, id: "gpt-peer", ...(backend === "different" ? { provider: "other-provider" } : {}) };
    const fixture = await fallbackFixture({ onRequest: () => { fixture.ctx.model = selected; } });
    const result = await fixture.run();
    assert.ok(result?.compaction);
    assert.equal(fixture.calls.length, 1);
    assert.equal(fixture.calls[0].model.provider, fallbackModel.provider);
    assert.equal(fixture.calls[0].model.id, fallbackModel.id);
    assert.equal(fixture.ctx.model, selected);
    assert.match(result.compaction.summary, /Keep working on the cache fix/);
    fixture.sessionManager.appendCompaction(result.compaction.summary, result.compaction.firstKeptEntryId,
      result.compaction.tokensBefore, result.compaction.details, true, result.compaction.usage);
    assert.ok(fixture.sessionManager.getBranch().some((entry) => entry.type === "compaction"));
    assert.deepEqual(fixture.notifications.filter((notice) => notice.level !== "info"), []);
  });
}

test("an aborted signal during configured fallback discards the summary", async () => {
  await configureFallback();
  const controller = new AbortController();
  const fixture = await fallbackFixture({ onRequest: () => { controller.abort(); } });
  fixture.event.signal = controller.signal;
  assert.deepEqual(await fixture.run(), { cancel: true });
  assert.equal(fixture.calls.length, 1);
  assert.deepEqual(fixture.mock.appendedEntries, []);
  assert.deepEqual(fixture.notifications.filter((notice) => notice.level !== "info"), []);
});

test("model selection warns once per checkpoint for the same incompatible model", async () => {
  const mock = mockPi();
  codexCompaction(mock.pi);
  const sessionManager = SessionManager.inMemory();
  sessionManager.appendMessage({ role: "user", content: "older", timestamp: 0 });
  const kept = sessionManager.appendMessage({ role: "user", content: "keep", timestamp: 1 });
  const current = await context({ sessionManager });
  const select = mock.events.get("model_select")?.[0];
  assert.ok(select);
  const warnings = () => current.notifications.filter((notice) => notice.level === "warning").length;
  for (let checkpoint = 0; checkpoint < 2; checkpoint++) {
    current.ctx.model = model;
    await compactSession(mock, sessionManager, kept, current);
    current.ctx.model = { ...model, baseUrl: "https://different.example/v1", compat: undefined };
    await select({ type: "model_select", model: current.ctx.model, previousModel: model, source: "set" }, current.ctx);
    assert.equal(warnings(), checkpoint + 1);
    await select({ type: "model_select", model: current.ctx.model, previousModel: model, source: "set" }, current.ctx);
    assert.equal(warnings(), checkpoint + 1);
  }
});
