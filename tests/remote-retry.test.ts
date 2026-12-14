import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { setImmediate as nextEventLoopTurn, setTimeout as delay } from "node:timers/promises";
import { zstdDecompressSync } from "node:zlib";
import type { Api, AuthResult, Context, Model, Provider, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { getLatestCompactionEntry } from "@earendil-works/pi-coding-agent";
import { parseCheckpointDetails } from "../src/checkpoint.js";
import { COMPACTION_SETTINGS_RELATIVE_PATH } from "../src/fallback-settings.js";
import codexCompaction from "../src/index.js";
import { RemoteCompactionTransientError, requestRemoteCompaction, type RemoteCompactionRequest } from "../src/remote.js";
import { compactionRetryLimit } from "../src/remote-retry.js";
import { TurnStateSlot } from "../src/turn-state.js";
import { CodexCompactionProtocolError, isObject, type JsonObject } from "../src/protocol.js";
import { isolateAgentConfig, mockFetch, sessionFixture, testRegistry } from "./helpers.js";

type ResponsesApi = "openai-responses" | "openai-codex-responses";
const token = `fixture.${Buffer.from(JSON.stringify({
  "https://api.openai.com/auth": { chatgpt_account_id: "fixture-retry-account" },
})).toString("base64url")}.signature`;
const streamHeaders = { "content-type": "text/event-stream" };
const created = { type: "response.created", response: { id: "resp-retry" } };
const partialItem = { type: "compaction", encrypted_content: "discard-this-partial-attempt" };
const partialDone = { type: "response.output_item.done", output_index: 0, item: partialItem };

function frames(events: readonly unknown[], newline = "\n"): string {
  return events.map((event) => `data: ${JSON.stringify(event)}${newline}${newline}`).join("");
}

function sse(events: readonly unknown[]): Response {
  return new Response(frames(events), { headers: streamHeaders });
}

function chunkedSse(chunks: readonly string[], headers: HeadersInit = streamHeaders): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  }), { headers });
}

function success(): Response {
  const item = { type: "compaction", encrypted_content: "fresh-successful-checkpoint" };
  return sse([created, { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp-success", status: "completed", output: [item],
      usage: { input_tokens: 23, output_tokens: 7, total_tokens: 30 } } }]);
}

function failedEvent(code: string, message: string | number, headers?: Readonly<Record<string, string>>) {
  return { type: "response.failed", response: { status: "failed", error: { code, message, headers } } };
}

function failed(code: string, message = "Fixture provider error"): Response {
  return sse([created, failedEvent(code, message)]);
}

function errorEvent(code: string, named: boolean): Response {
  const payload = named
    ? { type: "error", code, message: "Fixture provider error" }
    : { type: "error", error: { code, message: "Fixture provider error" } };
  return new Response(frames([created]) + `${named ? "event: error\n" : ""}data: ${JSON.stringify(payload)}\n\n`,
    { headers: streamHeaders });
}

function httpError(status: number, retryAfterMs = "1", code = "server_error"): Response {
  return new Response(JSON.stringify({ error: { code, message: "Fixture HTTP failure" } }), {
    status, headers: { "content-type": "application/json", "retry-after-ms": retryAfterMs },
  });
}

function assertTransientWithCause(error: unknown): boolean {
  assert.ok(error instanceof RemoteCompactionTransientError);
  assert.ok(error.cause instanceof Error);
  return true;
}

async function fixture(api: ResponsesApi, resolve?: () => Promise<AuthResult | undefined>, asRequest = false,
  prepareModel?: (model: Model<Api>, attempt: number) => Model<Api>) {
  const provider: Provider = api === "openai-responses" ? openaiProvider() : openaiCodexProvider();
  const catalog = provider.getModels().find((candidate) => candidate.id === "gpt-6.1-sol");
  assert.ok(catalog);
  const options: Array<SimpleStreamOptions | undefined> = [];
  const observed: Provider = { ...provider, streamSimple(model, context, settings) {
    options.push(settings);
    const fetch = settings?.fetch;
    return provider.streamSimple(prepareModel?.(model, options.length) ?? model, context, asRequest && fetch
      ? { ...settings, fetch: (input, init) => fetch(new Request(input, init)) } : settings);
  } };
  const registry = await testRegistry(observed, resolve ?? (async () => ({ auth: { apiKey: token } })));
  const model = { ...catalog, baseUrl: "https://retry.example/backend-api", contextWindow: 100_000, maxTokens: 10_000 };
  const context: Context = { messages: [{ role: "user", content: "Preserve the original constraint.", timestamp: 1 }] };
  const payloads: JsonObject[] = [];
  const urls: string[] = [];
  let prepared = 0;
  const request: RemoteCompactionRequest = {
    modelRegistry: registry, model, context, reasoning: "low", reasoningMode: "pi", sessionId: "retry-session", transport: "sse",
    signal: new AbortController().signal, maxRetries: 2, maxRetryDelayMs: 1,
    turnState: new TurnStateSlot(),
    onPrepared: () => { prepared += 1; },
  };
  function fetchReplies(reply: (attempt: number, signal: AbortSignal) => Response | Promise<Response>): typeof globalThis.fetch {
    return async (input, init) => {
      assert.ok(payloads.length < 8, "Fixture request limit exceeded");
      const outgoing = new Request(input, init);
      const bytes = Buffer.from(await outgoing.arrayBuffer());
      const body = outgoing.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
      const payload: unknown = JSON.parse(body.toString("utf8"));
      assert.ok(isObject(payload));
      payloads.push(payload);
      urls.push(outgoing.url);
      return reply(payloads.length, outgoing.signal);
    };
  }
  function assertAttempts(expected: number) {
    assert.equal(payloads.length, expected);
    assert.equal(prepared, expected, "session validation runs before every attempt");
    assert.equal(options.length, expected);
    for (const option of options) {
      assert.equal(option?.maxRetries, 0, "Pi must not multiply the outer retry budget");
      assert.equal(option?.transport, "sse");
    }
    for (const payload of payloads.slice(1)) assert.deepEqual(payload, payloads[0]);
    for (const url of urls.slice(1)) assert.equal(url, urls[0]);
  }
  return { request, context, payloads, urls, options, fetchReplies, assertAttempts };
}

const compactionConfig = join(isolateAgentConfig(), COMPACTION_SETTINGS_RELATIVE_PATH);
const summaryModelId = "fixture-text-summary";

function hasTrigger(payload: JsonObject): boolean {
  return Array.isArray(payload.input) && payload.input.some((item) => isObject(item) && item.type === "compaction_trigger");
}

const responsesApis = ["openai-responses", "openai-codex-responses"] as const;

for (const [reason, willRetry, configured, expectedAttempts] of [
  ["manual", false, undefined, 3],
  ["manual", false, Number.MAX_SAFE_INTEGER + 1, 3],
  ["manual", false, 0, 1],
  ["manual", false, -3, 1],
  ["manual", false, 3.9, 4],
  ["manual", false, 4, 5],
  ["threshold", false, 1, 2],
  ["threshold", false, 4, 3],
  ["overflow", false, 4, 3],
  ["overflow", true, 4, 5],
  ["overflow", true, Number.MAX_SAFE_INTEGER + 1, 3],
] as const) {
  test(`V2 attempt budget for ${reason} (willRetry=${willRetry}, provider retries=${configured})`, async (t) => {
    const starts: [string, boolean, number][] = [];
    const attempts: JsonObject[] = [];
    let ordinary = 0;
    const fixture = await sessionFixture({
      api: "openai-responses",
      settings: {
        compaction: { enabled: true, reserveTokens: 1_024, keepRecentTokens: 128 },
        retry: { enabled: false, provider: { maxRetries: configured } },
      },
      extensions: [(pi) => {
        pi.on("session_before_compact", (event) => {
          starts.push([event.reason, event.willRetry, compactionRetryLimit(event, configured)]);
        });
      }, codexCompaction],
      ordinaryInputTokens: () => ordinary === 3 && reason !== "manual" ? (reason === "threshold" ? 31_500 : 32_001) : undefined,
      respond({ payload }) {
        if (hasTrigger(payload)) {
          attempts.push(payload);
          // Stop a regressed unbounded budget at the first unexpected request.
          return attempts.length > expectedAttempts ? httpError(400, "1", "invalid_request_error") : httpError(503);
        }
        if (++ordinary === 3 && willRetry) {
          return Response.json({ error: { code: "context_length_exceeded", message: "Your input exceeds the context window of this model" } }, { status: 400 });
        }
      },
    });
    t.after(() => fixture.close());
    for (let turn = 1; turn <= 3; turn++) await fixture.session.prompt(`Task ${turn}. ${"Keep these constraints. ".repeat(80)}`);
    if (reason === "manual") await fixture.session.compact();
    assert.deepEqual(starts, [[reason, willRetry, expectedAttempts - 1]]);
    assert.equal(attempts.length, expectedAttempts);
    for (const retry of attempts.slice(1)) assert.deepEqual(retry, attempts[0]);
    assert.deepEqual(fixture.errors, []);
  });
}

test("only Codex Responses reads past an SSE error name carrying a progress event", async () => {
  const body = `event: error\n${frames([{ type: "response.in_progress" }])}` +
    frames([failedEvent("server_error", "Transient response failure")]);
  for (const [api, error, attempts] of [
    ["openai-responses", { constructor: Error }, 1],
    ["openai-codex-responses", assertTransientWithCause, 3],
  ] as const) {
    const f = await fixture(api);
    using _fetchScope = mockFetch(f.fetchReplies(() => new Response(body, { headers: streamHeaders })));
    await assert.rejects(requestRemoteCompaction(f.request), error);
    f.assertAttempts(attempts);
  }
});

test("SSE uses response.done as a terminal event only on Codex Responses", async () => {
  const events = [partialDone,
    { type: "response.done", response: { id: "resp-alias", status: "completed", output: [partialItem],
      usage: { input_tokens: 23, output_tokens: 1, total_tokens: 24 } } },
    { type: "response.completed", response: { id: "resp-alias", status: "completed", output: [partialItem],
      usage: { input_tokens: 91, output_tokens: 1, total_tokens: 92 } } },
  ];
  const usages: number[] = [];
  for (const api of responsesApis) {
    const f = await fixture(api);
    using _fetchScope = mockFetch(f.fetchReplies(() => sse(events)));
    const result = await requestRemoteCompaction(f.request);
    assert.deepEqual(result.item, partialItem);
    f.assertAttempts(1);
    usages.push(result.usage.input);
  }
  assert.deepEqual(usages, [91, 23]);
});

const codexAliasOutcomes = [
  ["completed", undefined],
  ["incomplete", /Response incomplete without a provider reason/],
  ["failed", /An unknown error occurred/],
  ["cancelled", /An unknown error occurred/],
  ["in_progress", /ended without response\.completed/],
  [undefined, /ended without response\.completed/],
] as const;
for (const api of responsesApis) {
  for (const [status, codexError] of codexAliasOutcomes) {
    test(`${api}: handles response.done with ${status ?? "missing status"} and no response.completed`, async () => {
      const f = await fixture(api);
      using _fetchScope = mockFetch(f.fetchReplies(() => sse([
        created, partialDone,
        { type: "response.done", response: { id: "resp-alias", status, output: [partialItem],
          usage: { input_tokens: 23, output_tokens: 1, total_tokens: 24 } } },
      ])));
      const result = requestRemoteCompaction(f.request);

      if (api === "openai-responses") {
        await assert.rejects(result, /ended before a terminal response event/);
        f.assertAttempts(3);
        return;
      }
      if (codexError) await assert.rejects(result, codexError);
      else assert.deepEqual((await result).item, partialItem);
      f.assertAttempts(1);
    });
  }
}

const layouts = [
  ...responsesApis.map((api) => [[api], "LF", "\n", "same chunk", "text/event-stream"] as const),
  [["openai-responses"], "LF", "\n", "separate chunks", "text/event-stream"],
  [["openai-responses"], "CRLF", "\r\n", "same chunk", "text/event-stream"],
  [["openai-responses"], "CRLF", "\r\n", "separate chunks", "text/event-stream"],
  [responsesApis, "LF", "\n", "same chunk", undefined],
  [responsesApis, "LF", "\n", "same chunk", "text/plain"],
] as const;
for (const [apis, lineEnding, newline, layout, contentType] of layouts) {
  for (const tail of ["response.completed", "response.failed"] as const) {
    const format = contentType === "text/event-stream" ? "SSE" : `SSE with ${contentType ?? "no Content-Type"}`;
    test(`${apis.join(" and ")}: first ${format} completion wins over ${tail} (${lineEnding}, ${layout})`,
      { timeout: 20_000 }, async () => {
        for (const api of apis) {
          const firstItem = { type: "compaction", encrypted_content: "first-checkpoint" };
          const laterItem = { type: "compaction", encrypted_content: "later-checkpoint" };
          const first = frames([created, { type: "response.output_item.done", output_index: 0, item: firstItem },
            { type: "response.completed", response: { id: "resp-first", status: "completed", output: [firstItem],
              usage: { input_tokens: 11, output_tokens: 1, total_tokens: 12 } } }], newline);
          const later = frames([tail === "response.completed"
            ? { type: tail, response: { id: "resp-later", status: "completed", output: [laterItem],
              usage: { input_tokens: 99, output_tokens: 1, total_tokens: 100 } } }
            : { type: tail, response: { status: "failed", error: { code: "server_error", message: "Late failure" } } }], newline);
          const fixture = await sessionFixture({
            api, extensions: [codexCompaction],
            models: (base) => [base, { ...base, id: summaryModelId, name: "Fixture text summary" }],
            settings: { retry: { enabled: false, provider: { maxRetries: 1 } } },
            respond: ({ payload }) => {
              if (!hasTrigger(payload)) return;
              const chunks = layout === "same chunk" ? [first + later] : [first, later];
              return chunkedSse(chunks, contentType === undefined ? {} : { "content-type": contentType });
            },
          });
          try {
            await mkdir(dirname(compactionConfig), { recursive: true });
            await writeFile(compactionConfig, JSON.stringify({ version: 2,
              summaryModel: { provider: fixture.model.provider, model: summaryModelId, thinkingLevel: "low" } }));
            for (let turn = 1; turn <= 3; turn++) {
              await fixture.session.prompt(`Task ${turn}: ${"Preserve the agreed implementation constraints. ".repeat(60)}`);
            }
            const start = fixture.requests.length;
            await fixture.session.compact();
            const entry = getLatestCompactionEntry(fixture.session.sessionManager.getBranch());
            assert.deepEqual({
              requests: fixture.requests.slice(start).map(({ payload }) => ({ model: payload.model, v2: hasTrigger(payload) })),
              item: entry && parseCheckpointDetails(entry.details)?.replacementHistory.at(-1),
              inputTokens: entry?.usage?.input,
            }, { requests: [{ model: fixture.model.id, v2: true }], item: firstItem, inputTokens: 11 });
          } finally {
            await fixture.close();
          }
        }
      });
  }
}

for (const api of responsesApis) {
  for (const abort of [false, true]) {
    test(`${api}: ${abort ? "aborts" : "finishes"} compaction while source cancellation is pending`,
      { timeout: 20_000 }, async (t) => {
        const cancelStarted = Promise.withResolvers<void>();
        const sourceCancel = Promise.withResolvers<void>();
        const bytes = Buffer.from(frames([partialDone, { type: "response.completed", response: {
          id: "resp-cancel", status: "completed", output: [partialItem],
          usage: { input_tokens: 11, output_tokens: 1, total_tokens: 12 },
        } }]));
        const body = new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(bytes); },
          cancel() {
            cancelStarted.resolve();
            return sourceCancel.promise;
          },
        });
        const f = await sessionFixture({
          api, extensions: [codexCompaction],
          respond: ({ payload }) => hasTrigger(payload) ? new Response(body, { headers: streamHeaders }) : undefined,
        });
        t.after(() => f.close());
        for (let turn = 1; turn <= 3; turn++) {
          await f.session.prompt(`Task ${turn}: ${"Preserve the agreed implementation constraints. ".repeat(60)}`);
        }
        const start = f.requests.length;
        const run = f.session.compact();
        const outcome = abort ? assert.rejects(run, /Compaction cancelled/) : run;
        const deadline = delay(2_000, "deadline", { ref: false });
        try {
          assert.equal(await Promise.race([cancelStarted.promise, outcome.then(() => "settled"), deadline]), undefined,
            "the source receives cancel after streaming completion");
          if (abort) f.session.abortCompaction();
          assert.equal(await Promise.race([outcome.then(() => "settled"), deadline]), "settled",
            "Pi compaction settles while the source cancel promise is pending");
          assert.equal(f.session.isCompacting, false);
          assert.equal(body.locked, false);
          assert.equal(f.requests.length - start, 1);
          const entry = getLatestCompactionEntry(f.session.sessionManager.getBranch());
          if (abort) assert.equal(entry, null);
          else assert.equal(entry?.usage?.input, 11);
        } finally {
          sourceCancel.resolve();
          await Promise.allSettled([outcome]);
        }
      });
  }

  test(`${api}: trims tool output to the actual prepared model's physical window`, async () => {
    const f = await fixture(api, undefined, false, (model) => ({ ...model, contextWindow: 512 }));
    const output = "x".repeat(16_000);
    f.context.messages.push({
      role: "assistant", api, provider: f.request.model.provider, model: f.request.model.id,
      content: [{ type: "toolCall", id: "call_metadata|fc_metadata", name: "read", arguments: { path: "large.txt" } }],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse", timestamp: 2,
    }, {
      role: "toolResult", toolCallId: "call_metadata|fc_metadata", toolName: "read",
      content: [{ type: "text", text: output }], isError: false, timestamp: 3,
    });
    using _fetchScope = mockFetch(f.fetchReplies(success));
    const result = await requestRemoteCompaction(f.request);
    const retainedOutput = result.promptInput.find((item) => item.type === "function_call_output");
    assert.ok(retainedOutput);
    assert.equal(typeof retainedOutput.output, "string");
    assert.notEqual(retainedOutput.output, output);
    assert.ok(String(retainedOutput.output).length < output.length);
    assert.doesNotMatch(JSON.stringify(f.payloads[0]), /x{16000}/);
    f.assertAttempts(1);
  });


  for (const stage of ["created", "compaction-output"] as const) {
    test(`${api}: retries EOF after ${stage} with a fresh collector and unchanged request`, async () => {
      const f = await fixture(api);
      using _fetchScope = mockFetch(f.fetchReplies((attempt) =>
        attempt === 1 ? sse(stage === "created" ? [created] : [created, partialDone]) : success()));
      const result = await requestRemoteCompaction(f.request);
      assert.equal(result.item.encrypted_content, "fresh-successful-checkpoint");
      assert.equal(result.usage.input, 23);
      assert.equal(result.usage.output, 7);
      f.assertAttempts(2);
    });
  }

  test(`${api}: retries EOF cutting a JSON data frame with a fresh collector`, async () => {
    const f = await fixture(api);
    using _fetchScope = mockFetch(f.fetchReplies((attempt) =>
      attempt === 1 ? new Response(frames([created, partialDone]) +
        'data: {"type":"response.completed","response":', { headers: streamHeaders }) : success()));
    const result = await requestRemoteCompaction(f.request);
    assert.equal(result.item.encrypted_content, "fresh-successful-checkpoint");
    assert.equal(result.usage.input, 23);
    f.assertAttempts(2);
  });

  for (const [name, failure] of [
    ["ECONNRESET", new TypeError("Fixture socket termination", {
      cause: Object.assign(new Error("Fixture reset"), { code: "ECONNRESET" }),
    })],
    ["TimeoutError", new DOMException("Fixture response body timed out", "TimeoutError")],
  ] as const) {
    test(`${api}: retries a response-body ${name} without retaining the partial item`, async () => {
      const f = await fixture(api);
      using _fetchScope = mockFetch(f.fetchReplies((attempt) => {
        if (attempt > 1) return success();
        const body = new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(new TextEncoder().encode(frames([created, partialDone]))); },
          pull(controller) {
            controller.error(failure);
          },
        });
        return new Response(body, { headers: streamHeaders });
      }));
      const result = await requestRemoteCompaction(f.request);
      assert.equal(result.item.encrypted_content, "fresh-successful-checkpoint");
      f.assertAttempts(2);
    });
  }

  test(`${api}: retries a coded connection failure through the real fetch adapter`, async () => {
    const f = await fixture(api);
    using _fetchScope = mockFetch(f.fetchReplies((attempt) => {
      if (attempt === 1) throw new TypeError("Fixture fetch failure", {
        cause: Object.assign(new Error("Fixture connection reset"), { code: "ECONNRESET" }),
      });
      return success();
    }));
    const result = await requestRemoteCompaction(f.request);
    assert.equal(result.item.encrypted_content, "fresh-successful-checkpoint");
    f.assertAttempts(2);
  });

  test(`${api}: retries a TimeoutError while awaiting response headers within the retry budget`, async () => {
    const f = await fixture(api);
    const timedOut = () => { throw new DOMException("Fixture response headers timed out", "TimeoutError"); };
    using _fetchScope = mockFetch(f.fetchReplies((attempt) => attempt === 1 ? timedOut() : success()));
    const result = await requestRemoteCompaction({ ...f.request, maxRetries: 1 });
    assert.equal(result.item.encrypted_content, "fresh-successful-checkpoint");
    f.assertAttempts(2);
  });

  test(`${api}: a plain AbortError while awaiting response headers is not retried`, async () => {
    const f = await fixture(api);
    using _fetchScope = mockFetch(f.fetchReplies(() => {
      throw new DOMException("Fixture response headers aborted", "AbortError");
    }));
    await assert.rejects(requestRemoteCompaction({ ...f.request, maxRetries: 1 }), Error);
    f.assertAttempts(1);
  });

  test(`${api}: cancellation while awaiting response headers stops without retry`, { timeout: 2_000 }, async () => {
    const f = await fixture(api);
    const controller = new AbortController();
    const waiting = Promise.withResolvers<void>();
    const cancelled = new DOMException("Fixture user cancellation", "AbortError");
    using _fetchScope = mockFetch(f.fetchReplies(async (_attempt, signal) => {
      const aborted = once(signal, "abort");
      waiting.resolve();
      await aborted;
      throw signal.reason;
    }));
    const pending = requestRemoteCompaction({ ...f.request, signal: controller.signal, maxRetries: 1 });
    const rejected = assert.rejects(pending, (error) => error === cancelled);
    await Promise.race([waiting.promise, pending]);
    controller.abort(cancelled);
    await rejected;
    f.assertAttempts(1);
  });

  test(`${api}: does not infer a transport failure from an arbitrary error message`, async () => {
    const f = await fixture(api);
    using _fetchScope = mockFetch(f.fetchReplies(() => { throw new TypeError("ECONNRESET timeout temporarily unavailable; try again"); }));
    await assert.rejects(requestRemoteCompaction(f.request), Error);
    f.assertAttempts(1);
  });

  test(`${api}: retries the captured payload after caller context changes`, async () => {
    const f = await fixture(api);
    using _fetchScope = mockFetch(f.fetchReplies((attempt) => {
      if (attempt > 1) return success();
      f.context.messages.push({ role: "user", content: "Do not include this concurrent addition.", timestamp: 2 });
      const first = f.context.messages[0];
      if (first.role === "user") first.content = "The caller mutated the original message.";
      return sse([created]);
    }));
    const result = await requestRemoteCompaction(f.request);
    assert.doesNotMatch(JSON.stringify(result.promptInput), /concurrent addition|caller mutated/);
    assert.match(JSON.stringify(result.promptInput), /original constraint/);
    f.assertAttempts(2);
  });

  test(`${api}: rejects invalid output, permanent failures, and malformed SSE without retry`, async () => {
    const terminal = { type: "response.completed", response: { status: "completed", output: [] } };
    const cases: Array<[string, () => Response]> = [
      ["duplicate compaction", () => sse([created, partialDone, partialDone, terminal])],
      ["invalid compaction", () => sse([created, { type: "response.output_item.done", item: {
        type: "compaction", encrypted_content: "",
      } }, terminal])],
      ["missing compaction", () => sse([created, terminal])],
      ["quota", () => failed("insufficient_quota")],
      ["HTTP quota", () => httpError(429, "1", "insufficient_quota")],
      ["HTTP invalid request", () => httpError(400, "1", "invalid_request_error")],
      ["oversized HTTP quota", () => new Response(JSON.stringify({
        padding: "x".repeat(1_048_576), error: { code: "insufficient_quota", message: "Fixture quota exceeded" },
      }), { status: 429, headers: { "content-type": "application/json", "retry-after-ms": "1" } })],
      ["conflicting permanent and transient codes", () => sse([created, {
        type: "error", code: "insufficient_quota", error: { code: "server_error" },
      }])],
      ["policy", () => failed("cyber_policy")],
      ["missing event type", () => sse([created, { arbitrary: "value" }])],
      ["unknown event only", () => sse([{ type: "response.fixture_unknown" }])],
      ["malformed JSON", () => new Response(frames([created]) + "data: {not-json}\n\n", { headers: streamHeaders })],
      ["malformed error", () => sse([created, { type: "error", error: { code: 429 } }])],
    ];
    for (const [label, reply] of cases) {
      const f = await fixture(api);
      using _fetchScope = mockFetch(f.fetchReplies(reply));
      await assert.rejects(requestRemoteCompaction(f.request), Error, label);
      f.assertAttempts(1);
    }
  });

  test(`${api}: retries HTTP 503 with an unknown error code and uses the successful retry`, async () => {
    const f = await fixture(api);
    using _fetchScope = mockFetch(f.fetchReplies((attempt) =>
      attempt === 1 ? httpError(503, "1", "unknown_fixture_error") : success()));
    const result = await requestRemoteCompaction(f.request);
    assert.equal(result.item.encrypted_content, "fresh-successful-checkpoint");
    f.assertAttempts(2);
  });

  test(`${api}: retries content filtering but not the output limit before [DONE]`, async () => {
    for (const [reason, error, attempts] of [
      ["content_filter", assertTransientWithCause, 3],
      ["max_output_tokens", CodexCompactionProtocolError, 1],
    ] as const) {
      const f = await fixture(api);
      const body = frames([created, { type: "response.incomplete", response: {
        status: "incomplete", incomplete_details: { reason },
      } }]) + "data: [DONE]\n\n";
      using _fetchScope = mockFetch(f.fetchReplies(() => new Response(body, { headers: streamHeaders })));
      await assert.rejects(requestRemoteCompaction(f.request), error);
      f.assertAttempts(attempts);
    }
  });

  for (const code of ["server_error", "rate_limit_exceeded"] as const) {
    test(`${api}: retries a structured response.failed ${code}`, async () => {
      const f = await fixture(api);
      using _fetchScope = mockFetch(f.fetchReplies((attempt) => attempt === 1 ? failed(code) : success()));
      const result = await requestRemoteCompaction(f.request);
      assert.equal(result.item.encrypted_content, "fresh-successful-checkpoint");
      f.assertAttempts(2);
    });
  }

  for (const [field, value, advice, error] of [
    ["message", 42, "0", CodexCompactionProtocolError],
    ["type", 42, undefined, CodexCompactionProtocolError],
    ["plan_type", {}, "0", CodexCompactionProtocolError],
    ["resets_at", "bogus", undefined, CodexCompactionProtocolError],
    ["resets_at", 123, undefined, assertTransientWithCause],
  ] as const) {
    test(`${api}: classifies capacity failure with ${field}=${JSON.stringify(value)}`, async () => {
      const f = await fixture(api);
      const failure = { type: "response.failed", response: { status: "failed", error: {
        code: "server_is_overloaded", message: "busy", [field]: value,
        headers: advice === undefined ? undefined : { "retry-after": advice },
      } } };
      using _fetchScope = mockFetch(f.fetchReplies(() => sse([created, failure])));
      await assert.rejects(requestRemoteCompaction(f.request), error);
      f.assertAttempts(1);
    });
  }

  test(`${api}: rate-limit wording cannot make an unknown response.failed code retryable`, async () => {
    const f = await fixture(api);
    using _fetchScope = mockFetch(f.fetchReplies(() => failed("unknown_fixture_failure", "Rate limit. Please try again in 0.001s.")));
    await assert.rejects(requestRemoteCompaction(f.request),
    CodexCompactionProtocolError);
    f.assertAttempts(1);
  });

  for (const [label, record, split] of [
    ["empty data in one chunk", "data:\n\n", false],
    ["empty data in split chunks", "data:\n\n", true],
    ["a ping comment", ": ping\n\n", false],
  ] as const) {
    test(`${api}: handles ${label} before a transient SSE failure`, async () => {
      const f = await fixture(api);
      const chunks = [frames([created]), record, frames([failedEvent("server_error", "Fixture outage")])];
      const sdkRejects = api === "openai-responses" && record.startsWith("data:");
      using _fetchScope = mockFetch(f.fetchReplies(() => chunkedSse(split ? chunks : [chunks.join("")])));
      await assert.rejects(requestRemoteCompaction(f.request),
        sdkRejects ? { constructor: Error } : assertTransientWithCause);
      f.assertAttempts(sdkRejects ? 1 : 3);
    });
  }

  test(`${api}: applies the first terminal retry advice regardless of chunk boundaries`, async () => {
    for (const [firstAdvice, secondAdvice, attempts] of [["0", "60", 3], ["60", "0", 1]] as const) {
      const first = frames([created, failedEvent("server_error", "First failure", { "retry-after": firstAdvice })]);
      const laterRecords = [
        frames([failedEvent("server_error", "Later failure", { "retry-after": secondAdvice })]),
        frames([failedEvent("insufficient_quota", "Later quota error")]),
      ];
      for (const later of laterRecords) {
        for (const chunks of [[first + later], [first, later]]) {
          const f = await fixture(api);
          using _fetchScope = mockFetch(f.fetchReplies(() => chunkedSse(chunks)));
          await assert.rejects(requestRemoteCompaction(f.request), assertTransientWithCause);
          f.assertAttempts(attempts);
        }
      }
    }
  });

  test(`${api}: capacity failures require valid advice to resend but stay transient`, async () => {
    for (const [headers, attempts] of [[undefined, 1], [{ "retry-after-ms": "0" }, 3],
      [{ "retry-after-ms": "\u000b0\u000b" }, 1], [{ "retry-after": "\u00a00\u00a0" }, 1]] as const) {
      const f = await fixture(api);
      using _fetchScope = mockFetch(f.fetchReplies(() => sse([created, failedEvent("server_is_overloaded", "Capacity failure", headers)])));
      await assert.rejects(requestRemoteCompaction(f.request), assertTransientWithCause);
      f.assertAttempts(attempts);
    }
  });

  test(`${api}: stream retry headers take precedence over a known rate-limit message`, async () => {
    const f = await fixture(api);
    const reply = () => sse([created, failedEvent("rate_limit_exceeded", "Please try again in 500ms.", { "retry-after": "0" })]);
    using _fetchScope = mockFetch(f.fetchReplies(reply));
    await assert.rejects(requestRemoteCompaction(f.request), assertTransientWithCause);
    f.assertAttempts(3);
  });

  for (const [label, whitespace, attempts] of [
    ["a space", " ", 1], ["a vertical tab", "\u000b", 1], ["a non-breaking space", "\u00a0", 3],
  ] as const) {
    test(`${api}: rate-limit text with ${label} makes ${attempts} attempt(s) under a 1 ms wait cap`, async () => {
      const f = await fixture(api);
      using _fetchScope = mockFetch(f.fetchReplies(() => failed("rate_limit_exceeded", `Please try again in${whitespace}500ms.`)));
      await assert.rejects(requestRemoteCompaction(f.request), assertTransientWithCause);
      f.assertAttempts(attempts);
    });
  }

  for (const named of [false, true]) {
    test(`${api}: does not retry a standalone ${named ? "named SSE error" : "nested error"} followed by EOF`, async () => {
      const f = await fixture(api);
      using _fetchScope = mockFetch(f.fetchReplies(() => errorEvent("server_error", named)));
      await assert.rejects(requestRemoteCompaction(f.request), { constructor: Error });
      f.assertAttempts(1);
    });

    test(`${api}: does not retry a permanent ${named ? "SSE event:error" : "nested error"}`, async () => {
      const f = await fixture(api);
      using _fetchScope = mockFetch(f.fetchReplies(() => errorEvent(named ? "insufficient_quota" : "cyber_policy", named)));
      await assert.rejects(requestRemoteCompaction(f.request), Error);
      f.assertAttempts(1);
    });
  }

  test(`${api}: vetoes retry on [DONE] at EOF with or without a trailing blank line`, async () => {
    for (const trailingLf of [0, 1, 2]) {
      const f = await fixture(api);
      const reply = () => new Response(frames([created]) + "data: [DONE]" + "\n".repeat(trailingLf), { headers: streamHeaders });
      using _fetchScope = mockFetch(f.fetchReplies(reply));
      await assert.rejects(requestRemoteCompaction(f.request), { constructor: Error });
      f.assertAttempts(1);
    }
  });

  test(`${api}: keeps complete HTTP 503 error evidence when the response body resets`, async () => {
    for (const [code, error] of [
      ["insufficient_quota", { constructor: Error }],
      ["server_error", assertTransientWithCause],
    ] as const) {
      const f = await fixture(api);
      const reply = () => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(JSON.stringify({ error: { code, message: "Fixture HTTP failure" } })));
          },
          pull(controller) {
            controller.error(new TypeError("Fixture HTTP body reset", {
              cause: Object.assign(new Error("Fixture reset"), { code: "ECONNRESET" }),
            }));
          },
        });
        return new Response(body, { status: 503, headers: { "content-type": "application/json", "retry-after": "60" } });
      };
      using _fetchScope = mockFetch(f.fetchReplies(reply));
      await assert.rejects(requestRemoteCompaction(f.request), error);
      f.assertAttempts(1);
    }
  });

  test(`${api}: HTTP 429 needs valid advice to become retryable`, async () => {
    for (const [advice, attempts] of [[{}, 1], [{ "retry-after": "0" }, 3], [{ "retry-after": "\u00a00\u00a0" }, 1],
      [{ "retry-after": "Thu, 01 Jan 1970 00:00:00 GMT" }, 3]] as const) {
      const f = await fixture(api);
      const reply = () => new Response("Fixture rate limit", { status: 429, headers: advice });
      using _fetchScope = mockFetch(f.fetchReplies(reply));
      await assert.rejects(requestRemoteCompaction(f.request),
        attempts === 1 ? { constructor: Error } : assertTransientWithCause);
      f.assertAttempts(attempts);
    }
  });

  for (const [status, code, attempts] of [
    [503, "usage_not_included", 1], [503, "usage_limit_reached", 1],
    [429, "usage_not_included", 1], [429, "api_key_spend_limit_exceeded", 1],
    [429, "organization_usage_limit_exceeded", 1], [503, "model_not_found", 3],
  ] as const) {
    test(`${api}: HTTP ${status} with code-only ${code} makes ${attempts} attempt(s)`, async () => {
      const f = await fixture(api);
      using _fetchScope = mockFetch(f.fetchReplies(() =>
        new Response(JSON.stringify({ error: { code } }), {
          status, headers: { "content-type": "application/json", "retry-after": "0" },
        })));
      await assert.rejects(requestRemoteCompaction(f.request), attempts === 1 ? { constructor: Error } : assertTransientWithCause);
      f.assertAttempts(attempts);
    });
  }

  for (const code of ["api_key_spend_limit_exceeded", "organization_usage_limit_exceeded"] as const) {
    test(`${api}: HTTP 429 ${code} stops after 1 V2 attempt without layered fallback`, { timeout: 20_000 }, async (t) => {
      let failCode: string | undefined;
      const session = await sessionFixture({
        api,
        extensions: [codexCompaction],
        settings: { retry: { provider: { maxRetries: 2, maxRetryDelayMs: 1_000 } } },
        respond({ payload }) {
          if (failCode && hasTrigger(payload)) {
            return new Response(JSON.stringify({ error: { code: failCode, message: "Permanent quota cap" } }), {
              status: 429,
              headers: { "content-type": "application/json", "retry-after": "0" },
            });
          }
          return undefined;
        },
      });
      t.after(() => session.close());
      await session.session.prompt("Preserve prior constraint. ".repeat(80));
      await session.session.prompt("Continue prior task. ".repeat(80));
      await session.session.compact();
      const baseEntry = getLatestCompactionEntry(session.session.sessionManager.getBranch());
      assert.ok(baseEntry);
      await session.session.prompt("New work after checkpoint. ".repeat(80));
      await session.session.prompt("Recent tail after checkpoint. ".repeat(80));

      const before = session.requests.length;
      failCode = code;
      await assert.rejects(session.session.compact(), { message: "Compaction cancelled" });
      const attempted = session.requests.slice(before);
      assert.equal(attempted.filter(({ payload }) => hasTrigger(payload)).length, 1);
      assert.equal(attempted.filter(({ payload }) => !hasTrigger(payload)).length, 0);
      assert.equal(getLatestCompactionEntry(session.session.sessionManager.getBranch())?.id, baseEntry.id);
      assert.deepEqual(session.errors, []);
    });
  }

  for (const [label, seconds] of [["2^63", 1n << 63n], ["u64::MAX", (1n << 64n) - 1n]] as const) {
    test(`${api}: a 429 with ${label} seconds of advice is transient even with a high monotonic clock`, async (t) => {
      const f = await fixture(api);
      // A high reading crosses the old Instant ceiling even on hosts with a wider range.
      const nsPerSecond = 1_000_000_000n;
      t.mock.method(process.hrtime, "bigint", () => ((1n << 63n) + 1n) * nsPerSecond);
      using _fetchScope = mockFetch(f.fetchReplies(() =>
        new Response("Fixture rate limit", { status: 429, headers: { "retry-after": String(seconds) } })));
      await assert.rejects(requestRemoteCompaction(f.request), assertTransientWithCause);
      f.assertAttempts(1);
    });
  }

  test(`${api}: ignores a five-digit HTTP-date year and retries with backoff`, async () => {
    const f = await fixture(api);
    const fiveDigitDate = new Date("+010000-01-01T00:00:00.000Z").toUTCString();
    using _fetchScope = mockFetch(f.fetchReplies((attempt) => attempt === 1
      ? new Response("Fixture outage", { status: 503, headers: { "retry-after": fiveDigitDate } })
      : success()));
    const result = await requestRemoteCompaction(f.request);
    assert.equal(result.item.encrypted_content, "fresh-successful-checkpoint");
    f.assertAttempts(2);
  });

  for (const code of [undefined, null, "server_error"] as const) {
    test(`${api}: retries a server_error type with code=${String(code)}`, async () => {
      const f = await fixture(api);
      using _fetchScope = mockFetch(f.fetchReplies((attempt) => attempt === 1
        ? new Response(JSON.stringify({ error: { type: "server_error", code } }), {
          status: 503, headers: { "content-type": "application/json", "retry-after-ms": "1" },
        }) : success()));
      await requestRemoteCompaction(f.request);
      f.assertAttempts(2);
    });
  }

  test(`${api}: a permanent string code overrides a transient error type`, async () => {
    const f = await fixture(api);
    using _fetchScope = mockFetch(f.fetchReplies(() =>
      new Response(JSON.stringify({ error: { type: "server_error", code: "insufficient_quota" } }), {
        status: 503, headers: { "content-type": "application/json", "retry-after-ms": "1" },
      })));
    await assert.rejects(requestRemoteCompaction(f.request), Error);
    f.assertAttempts(1);
  });

  test(`${api}: never retries HTTP authentication errors`, async () => {
    const f = await fixture(api);
    using _fetchScope = mockFetch(f.fetchReplies(() => httpError(401, "1", "invalid_api_key")));
    await assert.rejects(requestRemoteCompaction(f.request), Error);
    f.assertAttempts(1);
  });

  test(`${api}: preserves redirect mode for Request transports and endpoint overrides`, async () => {
    for (const endpoint of [undefined, "https://retry.example/custom/responses"]) {
      const f = await fixture(api, undefined, true);
      const model = { ...f.request.model, compat: { ...f.request.model.compat, supportsStore: false,
        remoteCompaction: { protocol: "v2", ...(endpoint ? { endpoint } : {}) } } };
      const replies = f.fetchReplies(success);
      using _fetchScope = mockFetch((input, init) => {
        const outgoing = new Request(input, init);
        assert.equal(outgoing.redirect, "follow");
        return replies(outgoing);
      });
      await requestRemoteCompaction({ ...f.request, model });
      if (endpoint) assert.equal(f.urls[0], endpoint);
      f.assertAttempts(1);
    }
  });

  test(`${api}: follows redirects for provider URLs and endpoint overrides`, { timeout: 10_000 }, async (t) => {
    const successfulBody = await success().text();
    const received: IncomingMessage[] = [];
    const server = createServer((request, response) => {
      received.push(request);
      request.resume();
      if (request.url === "/final") {
        response.writeHead(200, streamHeaders);
        response.end(successfulBody);
      } else {
        response.writeHead(307, { location: "/final" });
        response.end();
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}`;
    for (const endpoint of [undefined, `${origin}/custom/responses`]) {
      received.length = 0;
      const f = await fixture(api);
      const model = { ...f.request.model, baseUrl: `${origin}/backend-api`,
        compat: { ...f.request.model.compat, supportsStore: false,
          remoteCompaction: { protocol: "v2", ...(endpoint ? { endpoint } : {}) } } };
      const result = await requestRemoteCompaction({ ...f.request, model });
      assert.equal(result.item.encrypted_content, "fresh-successful-checkpoint");
      assert.equal(f.options.length, 1, "Following a redirect is still one provider attempt");
      assert.deepEqual(received.map((request) => request.url), [endpoint ? "/custom/responses" : api === "openai-responses"
        ? "/backend-api/responses" : "/backend-api/codex/responses", "/final"]);
      for (const { headers } of received) {
        assert.equal(headers["x-codex-exclude"], "tools,usage.attribution");
        assert.equal(headers["x-codex-exclude-stream-fields"], "delta.sequence_number,reasoning.added.encrypted_content");
      }
    }
  });

  test(`${api}: shares the configured cap across HTTP 429, stream EOF, and HTTP 503`, async () => {
    for (const configured of [0, 1, 2, 4]) {
      const f = await fixture(api);
      using _fetchScope = mockFetch(f.fetchReplies((attempt) => attempt === 1 ? httpError(429, "1", "rate_limit_exceeded")
        : attempt === 2 ? sse([created, partialDone]) : httpError(503)));
      await assert.rejects(requestRemoteCompaction({ ...f.request, maxRetries: configured }), Error);
      f.assertAttempts(configured + 1);
    }
  });

  for (const source of ["HTTP header", "stream error"] as const) {
    test(`${api}: ${source} HTTP-date advice survives a pause between clock samples`, { timeout: 2_000 }, async (t) => {
      const f = await fixture(api);
      const startMs = Date.UTC(2026, 0, 1);
      const adviceMs = 1_000;
      const pauseMs = 250;
      const nsPerMs = 1_000_000n;
      const retryAfter = new Date(startMs + adviceMs).toUTCString();
      const reply = source === "HTTP header"
        ? new Response("Fixture outage", { status: 503, headers: { "retry-after": retryAfter } })
        : sse([created, failedEvent("server_is_overloaded", "Fixture outage", { "retry-after": retryAfter })]);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      // The retry module imports the named timers/promises export.
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.timers.reset();
        syncBuiltinESMExports();
      });
      let elapsedMs = 0;
      let firstClock: "wall" | "monotonic" | undefined;
      const samplingSite = source === "HTTP header" ? "observeResponse" : "observeFailure";
      let paused = false;
      const readClock = (clock: "wall" | "monotonic") => {
        // The SDK also reads the wall clock after fetch resolves.
        if (paused || !new Error().stack?.includes(samplingSite)) return;
        if (firstClock === undefined) firstClock = clock;
        else if (clock !== firstClock) {
          elapsedMs += pauseMs;
          paused = true;
        }
      };
      t.mock.method(Date, "now", () => { readClock("wall"); return startMs + elapsedMs; });
      t.mock.method(process.hrtime, "bigint", () => { readClock("monotonic"); return BigInt(elapsedMs) * nsPerMs; });
      let resendAtMs: number | undefined;
      using _fetchScope = mockFetch(f.fetchReplies((attempt) => {
        if (attempt === 1) return reply;
        resendAtMs = elapsedMs;
        return success();
      }));
      const pending = requestRemoteCompaction({ ...f.request, maxRetryDelayMs: adviceMs });
      await nextEventLoopTurn();
      // Let any timer due before the server date fire before advancing past it.
      const beforeDateMs = adviceMs - pauseMs - 1;
      for (const stepMs of [beforeDateMs, adviceMs - beforeDateMs]) {
        elapsedMs += stepMs;
        t.mock.timers.tick(stepMs);
        await nextEventLoopTurn();
      }
      await pending;
      f.assertAttempts(2);
      assert.ok(paused, "The fixture must inject a pause between retry clock samples");
      assert.ok(resendAtMs !== undefined && resendAtMs >= adviceMs,
        `Resent at ${resendAtMs} ms, server date is at ${adviceMs} ms`);
    });
  }

  test(`${api}: honors an allowed Retry-After header and retries HTTP 503`, async () => {
    const f = await fixture(api);
    using _fetchScope = mockFetch(f.fetchReplies((attempt) => attempt === 1 ? httpError(503, "1") : success()));
    const result = await requestRemoteCompaction(f.request);
    assert.equal(result.item.encrypted_content, "fresh-successful-checkpoint");
    f.assertAttempts(2);
  });

  test(`${api}: cancellation interrupts a 500 ms server backoff`, { timeout: 1_000 }, async () => {
    const f = await fixture(api);
    const controller = new AbortController();
    let abortTimer: ReturnType<typeof setTimeout> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      using _fetchScope = mockFetch(f.fetchReplies(() => {
        abortTimer = setTimeout(() => controller.abort(new Error("Fixture cancellation")), 10);
        return httpError(503, "500");
      }));
      const pending = requestRemoteCompaction({ ...f.request, signal: controller.signal, maxRetryDelayMs: 1_000 });
      const deadline = new Promise<never>((_resolve, reject) => {
        deadlineTimer = setTimeout(() => reject(new Error("Backoff ignored cancellation")), 250);
      });
      await assert.rejects(Promise.race([pending, deadline]), /Fixture cancellation|abort/i);
      assert.equal(controller.signal.aborted, true);
      f.assertAttempts(1);
    } finally {
      clearTimeout(abortTimer);
      clearTimeout(deadlineTimer);
      controller.abort();
    }
  });

  test(`${api}: refuses a Retry-After delay above the cap instead of retrying early`, async () => {
    const f = await fixture(api);
    using _fetchScope = mockFetch(f.fetchReplies(() => httpError(503, "500")));
    await assert.rejects(requestRemoteCompaction(f.request), assertTransientWithCause);
    f.assertAttempts(1);
  });

  test(`${api}: overflowing numeric retry advice does not fall back to an earlier retry`, async () => {
    const f = await fixture(api);
    using _fetchScope = mockFetch(f.fetchReplies(() => httpError(503, "9".repeat(400))));
    await assert.rejects(requestRemoteCompaction(f.request), assertTransientWithCause);
    f.assertAttempts(1);
  });

  test(`${api}: authentication cannot move a retry to a different backend`, async () => {
    let resolutions = 0;
    const f = await fixture(api, async () => ({ auth: { apiKey: token,
      baseUrl: ++resolutions === 1 ? "https://original.example/backend-api" : "https://changed.example/backend-api",
    } }));
    using _fetchScope = mockFetch(f.fetchReplies(() => sse([created])));
    await assert.rejects(requestRemoteCompaction(f.request), /backend|endpoint|identity/i);
    assert.equal(f.payloads.length, 1, "a changed backend must never receive the captured request");
    assert.match(f.urls[0], /^https:\/\/original\.example\//);
    assert.equal(f.options.length, 2, "the second auth resolution is checked before transport");
    for (const options of f.options) assert.equal(options?.maxRetries, 0);
  });
}
