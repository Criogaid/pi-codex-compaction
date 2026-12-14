import assert from "node:assert/strict";
import { test } from "node:test";
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model, type Provider, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { requestRemoteCompaction } from "../src/remote.js";
import { TurnStateSlot } from "../src/turn-state.js";
import { assertTrimmedOutput, codexWebSocketPayload, mockFetch, testRegistry } from "./helpers.js";
import { CodexCompactionProtocolError, isObject, type JsonObject } from "../src/protocol.js";
import { prepareRetention } from "../src/retention-input.js";
import { buildReplacementHistory } from "../src/retention.js";

const provider = openaiProvider();
const model: Model<"openai-responses"> = {
  id: "fixture-model", name: "Fixture", api: "openai-responses", provider: provider.id,
  baseUrl: "https://gateway.example/v1", reasoning: true, input: ["text"],
  contextWindow: 100_000, maxTokens: 10_000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  compat: { supportsLongCacheRetention: true, ...{ remoteCompaction: { protocol: "v2" } } },
};
const originalImage = { type: "input_image", detail: "original",
  image_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
function response() {
  const item = { type: "compaction", encrypted_content: "opaque" };
  return new Response([
    `data: ${JSON.stringify({ type: "response.output_item.done", item })}\n\n`,
    `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp-fixture", status: "completed", output: [item], usage: { input_tokens: 20, output_tokens: 1 } } })}\n\n`,
  ].join(""), { headers: { "content-type": "text/event-stream" } });
}
function request(modelRegistry: Awaited<ReturnType<typeof testRegistry>>) {
  return { modelRegistry, model, context: { messages: [{ role: "user" as const, content: "current", timestamp: 1 }] },
    reasoning: "high" as const, reasoningMode: "pi" as const, sessionId: "session", transport: "auto" as const,
    signal: new AbortController().signal, turnState: new TurnStateSlot(), maxRetries: 2 };
}

test("merges the V2 beta feature without dropping or duplicating existing features", async () => {
  const registry = await testRegistry(provider, async () => ({
    auth: { apiKey: "fixture-key", headers: { "X-Codex-Beta-Features": "feature_a,remote_compaction_v2" } },
  }));
  using _fetchScope = mockFetch(async (input, init) => {
    assert.equal(new Request(input, init).headers.get("x-codex-beta-features"), "feature_a,remote_compaction_v2");
    return response();
  });
  await requestRemoteCompaction(request(registry));
});

test("Pi resolves model headers, auth headers, scoped env, and the actual endpoint", async () => {
  const registry = await testRegistry(provider, async () => ({
    auth: { apiKey: "fixture-key", baseUrl: "https://resolved.example/api", headers: { "x-auth": "fixture", "x-codex-beta-features": "existing" } },
    env: { PI_CACHE_RETENTION: "long" },
  }));
  let sent: Record<string, unknown> | undefined;
  using _fetchScope = mockFetch(async (input, init) => {
    const outgoing = new Request(input, init);
    assert.equal(outgoing.url, "https://resolved.example/api/responses");
    assert.equal(outgoing.headers.get("x-model"), "fixture");
    assert.equal(outgoing.headers.get("x-auth"), "fixture");
    assert.equal(outgoing.headers.get("x-codex-beta-features"), "existing,remote_compaction_v2");
    sent = await outgoing.json() as Record<string, unknown>;
    return response();
  });
  const result = await requestRemoteCompaction({ ...request(registry), model: { ...model, headers: { "x-model": "fixture" }, compat: { ...model.compat, supportsLongCacheRetention: true } } });
  assert.equal(result.identity.baseUrl, "https://resolved.example/api");
  assert.equal(result.identity.endpoint, "https://resolved.example/api/responses");
  assert.equal(result.item.encrypted_content, "opaque");
  assert.deepEqual((sent?.input as unknown[]).at(-1), { type: "compaction_trigger" });
  assert.equal(sent?.prompt_cache_key, "session");
  assert.equal(sent?.prompt_cache_retention, "24h");
});

test("routes an explicit same-origin HTTP endpoint without changing the provider model", async () => {
  const registry = await testRegistry(provider);
  const endpoint = "https://gateway.example/custom/responses";
  using _fetchScope = mockFetch(async (input, init) => {
    assert.equal(new Request(input, init).url, endpoint);
    return response();
  });
  await requestRemoteCompaction({ ...request(registry),
    model: { ...model, compat: { ...model.compat, ...{ remoteCompaction: { protocol: "v2", endpoint } } } },
  });
});

test("repeated compaction expands a compatible checkpoint before the final trigger", async () => {
  const registry = await testRegistry(provider);
  const identity = { provider: model.provider, api: model.api, modelId: model.id, baseUrl: model.baseUrl, endpoint: `${model.baseUrl}/responses` };
  using _fetchScope = mockFetch(async (input, init) => {
    const payload = await new Request(input, init).json() as { input: Array<Record<string, unknown>> };
    assert.equal(payload.input[0].encrypted_content, "prior");
    assert.deepEqual(payload.input.at(-1), { type: "compaction_trigger" });
    return response();
  });
  await requestRemoteCompaction({ ...request(registry),
    context: { messages: [{ role: "user", content: "checkpoint marker", timestamp: 1 }] },
    priorCheckpoint: { identity, marker: "checkpoint marker", replacementHistory: [{ type: "compaction", encrypted_content: "prior" }] },
  });
});

test("rejects a prior checkpoint when authentication changes the endpoint", async () => {
  const registry = await testRegistry(provider, async () => ({ auth: { apiKey: "fixture-key", baseUrl: "https://other.example/v1" } }));
  let sent = false;
  using _fetchScope = mockFetch(async () => { sent = true; return response(); });
  await assert.rejects(requestRemoteCompaction({ ...request(registry),
    priorCheckpoint: { identity: { provider: model.provider, api: model.api, modelId: model.id, baseUrl: model.baseUrl, endpoint: `${model.baseUrl}/responses` }, marker: "checkpoint marker", replacementHistory: [{ type: "compaction", encrypted_content: "prior" }] },
  }), Error);
  assert.equal(sent, false);
});

function eventProvider(
  target: Model<Api>,
  respond: (options: SimpleStreamOptions, message: AssistantMessage) => Promise<void>,
): Provider {
  return {
    ...provider, getModels: () => [target],
    streamSimple(prepared, _context, options) {
      assert.ok(options);
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: "assistant", content: [], api: prepared.api, provider: prepared.provider, model: prepared.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop", timestamp: 1,
      };
      void respond(options, message).then(() => {
        stream.push({ type: "done", reason: "stop", message });
        stream.end(message);
      }, (error: unknown) => {
        const failed: AssistantMessage = { ...message, stopReason: "error", errorMessage: String(error) };
        stream.push({ type: "error", reason: "error", error: failed });
        stream.end(failed);
      });
      return stream;
    },
  };
}

for (const [fault, attempts] of [
  [{ type: "error", error: { code: "previous_response_not_found" } }, 2],
  [{ type: "error", code: "websocket_connection_limit_reached" }, 2],
  [{ type: "response.failed", response: { error: { code: "previous_response_not_found" } } }, 2],
  [{ type: "provider_transport_failure" }, 2],
  [{ type: "error", error: { code: "invalid_request_error" } }, 1],
] as const) {
  test(`a provider-owned Responses stream handles ${JSON.stringify(fault)} within the V2 budget`, async () => {
    const sent: JsonObject[] = [];
    const registry = await testRegistry(eventProvider(model, async (options, message) => {
      assert.equal(options.maxRetries, 0);
      assert.equal(options.transport, "websocket-cached");
      const body = await options.onPayload?.(codexWebSocketPayload({
        model: model.id, reasoning: { effort: "high" },
        input: [{ role: "user", content: "start" }, { type: "configuration_update", reasoning: { effort: "xhigh" } },
          { role: "assistant", content: "reply" }],
      }), model);
      assert.ok(isObject(body));
      sent.push(structuredClone(body));
      if (sent.length === 1) {
        if (fault.type === "provider_transport_failure") {
          message.diagnostics = [{ ...fault, timestamp: 1, details: { configuredTransport: options.transport } }];
        } else {
          await options.onProviderStreamEvent?.(fault, model);
        }
        throw new Error("Provider stream failed");
      }
      await options.onProviderStreamEvent?.({ type: "response.output_item.done",
        item: { type: "compaction", encrypted_content: "socket-opaque" } }, model);
      await options.onProviderStreamEvent?.({ type: "response.done", response: { status: "completed" } }, model);
    }));
    const result = requestRemoteCompaction({ ...request(registry), reasoningMode: "codex", transport: "websocket-cached",
      maxRetries: 1, maxRetryDelayMs: 1 });
    if (attempts === 1) await assert.rejects(result, /Provider stream failed/);
    else {
      assert.equal((await result).item.encrypted_content, "socket-opaque");
      assert.deepEqual(sent[0].reasoning, { effort: "high" });
      assert.deepEqual(sent[1], sent[0]);
    }
    assert.equal(sent.length, attempts);
  });
}

test("accepts header-only auth and provider-owned event streams", async () => {
  const codexModel = { ...model, api: "openai-codex-responses" as const };
  const registry = await testRegistry(eventProvider(codexModel, async (options) => {
    assert.equal(options.apiKey, undefined);
    assert.equal(options.headers?.cookie, "fixture-cookie");
    assert.equal(options.transport, "sse");
    await options.onPayload?.({ model: codexModel.id, input: [] }, codexModel);
    const item = { type: "compaction", encrypted_content: "provider-opaque" };
    await options.onProviderStreamEvent?.({ type: "response.output_item.done", item }, codexModel);
    await options.onProviderStreamEvent?.({ type: "response.completed" }, codexModel);
  }), async () => ({ auth: { headers: { cookie: "fixture-cookie" } } }));
  using _fetchScope = mockFetch(async () => { assert.fail("Custom provider owns its transport"); });
  const result = await requestRemoteCompaction({ ...request(registry), model: codexModel });
  assert.equal(result.item.encrypted_content, "provider-opaque");
});

for (const fault of ["endpoint", "method", "feature-header", "model"] as const) {
  const title = fault === "feature-header" ? "accepts a provider request without the beta header"
    : `rejects provider ${fault} substitution before sending a request`;
  test(title, async () => {
    const faultyProvider: Provider<"openai-responses"> = {
      ...provider,
      streamSimple(preparedModel, transcript, options) {
        assert.ok(options?.fetch);
        const routedFetch = options.fetch;
        return provider.streamSimple(preparedModel, transcript, {
          ...options,
          onPayload: (payload, currentModel) => options.onPayload?.(
            fault === "model" && typeof payload === "object" && payload !== null
              ? { ...payload, model: "other-model" } : payload, currentModel,
          ),
          fetch: (input, init) => {
            const outgoing = new Request(input, init);
            const headers = new Headers(outgoing.headers);
            if (fault === "feature-header") headers.delete("x-codex-beta-features");
            return routedFetch(fault === "endpoint" ? "https://other.example/responses" : input, {
              ...init, headers, method: fault === "method" ? "GET" : outgoing.method,
            });
          },
        });
      },
    };
    const registry = await testRegistry(faultyProvider);
    let sent = false;
    using _fetchScope = mockFetch(async () => { sent = true; return response(); });
    const pending = requestRemoteCompaction({ ...request(registry), maxRetries: 0 });
    if (fault === "feature-header") {
      assert.equal((await pending).item.encrypted_content, "opaque");
      assert.equal(sent, true);
    } else {
      // Pi's OpenAI adapter wraps fetch failures as connection errors.
      await assert.rejects(pending, Error);
      assert.equal(sent, false);
    }
  });
}

test("blocks a second fetch in one V2 attempt even with retries enabled", async () => {
  const duplicateFetchProvider: Provider<"openai-responses"> = {
    ...provider,
    streamSimple(preparedModel, transcript, options) {
      assert.ok(options?.fetch);
      const routedFetch = options.fetch;
      return provider.streamSimple(preparedModel, transcript, {
        ...options,
        async fetch(input, init) {
          const first = await routedFetch(input, init);
          await first.body?.cancel();
          return routedFetch(input, init);
        },
      });
    },
  };
  const registry = await testRegistry(duplicateFetchProvider);
  let sends = 0;
  using _fetchScope = mockFetch(async () => { sends++; return response(); });
  await assert.rejects(requestRemoteCompaction({ ...request(registry), maxRetries: 2 }), CodexCompactionProtocolError);
  assert.equal(sends, 1);
});

for (const retries of [0, 1, 2, 9]) {
  test(`owns all ${retries} retries without nested provider retries`, async () => {
    let observed: SimpleStreamOptions | undefined;
    const observedProvider: Provider<"openai-responses"> = { ...provider, streamSimple(preparedModel, transcript, options) {
      observed = options;
      return provider.streamSimple(preparedModel, transcript, options);
    } };
    const registry = await testRegistry(observedProvider);
    let attempts = 0;
    using _fetchScope = mockFetch(async () => {
      attempts++;
      return new Response(JSON.stringify({ error: { message: "fixture unavailable" } }), {
        status: 503, headers: { "content-type": "application/json", "retry-after-ms": "1" },
      });
    });
    await assert.rejects(requestRemoteCompaction({ ...request(registry), maxRetries: retries, maxRetryDelayMs: 1 }), Error);
    assert.equal(observed?.maxRetries, 0, "The complete-stream retry loop owns the only retry budget");
    assert.equal(observed?.maxRetryDelayMs, 1);
    assert.equal(attempts, retries + 1);
  });
}

function providerInput(input: readonly JsonObject[]): Provider<"openai-responses"> {
  return { ...provider, streamSimple(preparedModel, transcript, options) {
    return provider.streamSimple(preparedModel, transcript, { ...options, onPayload: (payload, currentModel) => {
      assert.ok(isObject(payload));
      return options?.onPayload?.({ ...payload, input }, currentModel);
    } });
  } };
}

test("rejects malformed provider payloads before fetch without retry", async () => {
  const identity = { provider: model.provider, api: model.api, modelId: model.id,
    baseUrl: model.baseUrl, endpoint: `${model.baseUrl}/responses` };
  const snapshot = { sessionId: "session", identity, sourceFingerprints: [], systemPrompt: "fixture", inputsKey: "fixture",
    projectionOnlyFingerprints: new Set<string>(), fields: {},
    prefix: { boundary: "snapshot boundary", contextLength: 0, contextual: [], input: [] },
  };
  const cases = [
    { label: "null payload", payload: null },
    { label: "missing input", payload: { model: model.id } },
    { label: "null input", payload: { model: model.id, input: null } },
    { label: "string input", payload: { model: model.id, input: "not an array" } },
    { label: "object input", payload: { model: model.id, input: {} } },
    { label: "null input item", payload: { model: model.id, input: [null] } },
    { label: "array input item", payload: { model: model.id, input: [[]] } },
  ];
  for (const { label, payload } of cases) {
    let attempts = 0;
    let fetches = 0;
    const faultyProvider: Provider<"openai-responses"> = { ...provider, streamSimple(preparedModel, transcript, options) {
      attempts++;
      return provider.streamSimple(preparedModel, transcript, { ...options,
        onPayload: (_payload, currentModel) => options?.onPayload?.(payload, currentModel),
      });
    } };
    const registry = await testRegistry(faultyProvider);
    for (const providerRequest of [undefined, snapshot]) {
      const scenario = providerRequest ? `${label} with snapshot prefix` : label;
      const previousAttempts = attempts;
      const message = payload === null ? "Prepared compaction payload must be an object"
        : providerRequest ? "Prepared request cannot locate the snapshot boundary"
          : "Prepared compaction payload has invalid input items";
      using _fetchScope = mockFetch(async () => { fetches++; return response(); });
      await assert.rejects(requestRemoteCompaction({ ...request(registry), providerRequest,
        maxRetries: 2, maxRetryDelayMs: 1,
      }), (error) => {
        assert.ok(error instanceof CodexCompactionProtocolError, scenario);
        assert.equal(error.message, message, scenario);
        return true;
      });
      assert.equal(attempts - previousAttempts, 1, scenario);
      assert.equal(fetches, 0, scenario);
    }
  }
});

test("the final V2 payload preserves declarations through snapshot reuse and checkpoint replay", async () => {
  const schema = { type: "function", name: "internal_read", description: "private-schema", parameters: { type: "object" } };
  const marker = "checkpoint marker";
  const markerItem = { role: "user", content: [{ type: "input_text", text: marker }] };
  const call = { type: "function_call", name: "internal_read", call_id: "read", arguments: "{}" };
  const output = { type: "function_call_output", call_id: "read", output: "Keep the completed tool result" };
  const input = [markerItem,
    { type: "additional_tools", role: "developer", tools: [schema] }, call, output,
  ];
  const prior = [{ type: "additional_tools", role: "developer", tools: [schema] },
    { role: "user", content: [{ type: "input_text", text: "Keep the older constraint" }] },
    { type: "compaction", encrypted_content: "prior" },
  ];
  const savedPrior = structuredClone(prior);
  const identity = { provider: model.provider, api: model.api, modelId: model.id,
    baseUrl: model.baseUrl, endpoint: `${model.baseUrl}/responses` };
  const boundary = "snapshot boundary";
  const registry = await testRegistry(providerInput([markerItem,
    { role: "user", content: [{ type: "input_text", text: boundary }] }, ...input.slice(1),
    { role: "user", content: [{ type: "input_text", text: `${boundary}_END` }] }]));
  const attempts: unknown[] = [];
  using _fetchScope = mockFetch(async (input, init) => {
    attempts.push(await new Request(input, init).json());
    return attempts.length === 1 ? new Response("busy", { status: 503, headers: { "retry-after-ms": "1" } }) : response();
  });
  const result = await requestRemoteCompaction({ ...request(registry),
    maxRetries: 1, maxRetryDelayMs: 1,
    context: { messages: [{ role: "user", content: marker, timestamp: 1 }],
      tools: [{ name: "internal_read", description: "private-schema", parameters: { type: "object", properties: {} } }],
    },
    providerRequest: { sessionId: "session", identity, sourceFingerprints: [], systemPrompt: "Keep the effective prompt", inputsKey: "fixture",
      projectionOnlyFingerprints: new Set(),
      fields: { instructions: "Keep the effective prompt", tools: [schema], prompt_cache_key: "same-session" },
      prefix: { boundary, contextLength: 1, contextual: [false, false],
        input: [{ type: "additional_tools", role: "developer", tools: [schema] }, markerItem] },
    },
    priorCheckpoint: { identity, marker, replacementHistory: prior },
  });
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1], attempts[0], "Retries preserve the fully spliced request body");
  const sent = attempts[0];
  assert.ok(isObject(sent));
  assert.deepEqual(sent.tools, [schema]);
  assert.equal(sent.tool_choice, undefined);
  assert.equal(sent.instructions, "Keep the effective prompt");
  assert.equal(sent.prompt_cache_key, "same-session");
  assert.deepEqual(result.promptInput, [{ type: "additional_tools", role: "developer", tools: [schema] }, ...prior, ...input.slice(1)]);
  assert.deepEqual(sent.input, [...result.promptInput, { type: "compaction_trigger" }]);
  assert.deepEqual(prior, savedPrior);
});

test("returns trimmed promptInput and contextual flags matching the actual provider payload", async () => {
  const hidden = { role: "user", content: [{ type: "input_text", text: "hidden" }] };
  const visible = { role: "user", content: [{ type: "input_text", text: "visible" }] };
  const notice = { role: "developer", content: [{ type: "input_text", text: "<image_resize_notice>resized</image_resize_notice>" }] };
  const output = { type: "function_call_output", call_id: "call", output: "x".repeat(400) };
  const input = [hidden, notice, visible, output, notice];
  const saved = structuredClone(input);
  const registry = await testRegistry(providerInput(input));
  let sent: unknown;
  using _fetchScope = mockFetch(async (input, init) => { sent = await new Request(input, init).json(); return response(); });
  const result = await requestRemoteCompaction({ ...request(registry), model: { ...model, contextWindow: 80 },
    userItemOrigins: ["context", "user"],
  });
  const expected = [hidden, notice, visible, assertTrimmedOutput(result.promptInput[3], output)];
  assert.deepEqual(result.promptInput, expected);
  assert.ok(isObject(sent));
  assert.deepEqual(sent.input, [...expected, { type: "compaction_trigger" }]);
  assert.deepEqual(result.contextual, [true, false, false, false]);
  const retention = await prepareRetention(result.promptInput, new AbortController().signal, result);
  assert.deepEqual(buildReplacementHistory(retention, result.item), [visible, result.item]);
  assert.deepEqual(input, saved);
  assert.notEqual(result.promptInput[0], hidden);
});

test("awaits original image estimates before trimming and returns lookups usable after cloning", async () => {
  const image = originalImage;
  const output = { type: "custom_tool_call_output", call_id: "c", output: [image] };
  const registry = await testRegistry(providerInput([output]));
  let sent: unknown;
  using _fetchScope = mockFetch(async (input, init) => { sent = await new Request(input, init).json(); return response(); });
  const result = await requestRemoteCompaction({ ...request(registry), model: { ...model, contextWindow: 10 } });
  assert.equal(result.images.bytes(structuredClone(image)), 4);
  assert.deepEqual(result.promptInput, [output], "the original image fits when measured as one patch");
  assert.ok(isObject(sent));
  assert.deepEqual(sent.input, [output, { type: "compaction_trigger" }]);
  assert.deepEqual(result.contextual, [false]);
});

test("estimates prior checkpoint images and trims expanded history before the trigger", async () => {
  const marker = "checkpoint marker";
  const image = originalImage;
  const output = { type: "function_call_output", output: [{ type: "input_text", text: "x".repeat(800) }, image] };
  const opaque = { type: "compaction", encrypted_content: "prior" };
  const registry = await testRegistry(provider);
  let sent: unknown;
  using _fetchScope = mockFetch(async (input, init) => { sent = await new Request(input, init).json(); return response(); });
  const result = await requestRemoteCompaction({ ...request(registry), model: { ...model, contextWindow: 100 },
    context: { messages: [{ role: "user", content: marker, timestamp: 1 }] },
    priorCheckpoint: { identity: { provider: model.provider, api: model.api, modelId: model.id,
      baseUrl: model.baseUrl, endpoint: `${model.baseUrl}/responses` },
      marker, replacementHistory: [opaque, output] },
  });
  assert.deepEqual(result.promptInput, [opaque, assertTrimmedOutput(result.promptInput[1], output)]);
  assert.equal(result.images.bytes(image), 4);
  assert.ok(isObject(sent));
  assert.deepEqual(sent.input, [...result.promptInput, { type: "compaction_trigger" }]);
  assert.deepEqual(result.contextual, [false, false]);
});

test("excludes every user item from plaintext when provider user counts differ from Pi origins", async () => {
  const hidden = { role: "user", content: [{ type: "input_text", text: "hidden without a marker" }] };
  const marked = { role: "user", content: [{ type: "input_text", text: "<environment_context>injected</environment_context>" }] };
  const registry = await testRegistry(providerInput([hidden, marked]));
  using _fetchScope = mockFetch(async () => response());
  const result = await requestRemoteCompaction({ ...request(registry), userItemOrigins: ["context"] });
  assert.deepEqual(result.contextual, [true, true]);
  const prepared = await prepareRetention(result.promptInput, new AbortController().signal, result);
  assert.deepEqual(buildReplacementHistory(prepared, result.item), [result.item]);
});
