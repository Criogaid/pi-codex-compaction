// Own V2 request adaptation; Pi's model registry owns authentication and provider dispatch.
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Context, Model, ProviderHeaders, ThinkingBudgets, Transport, Usage } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { capableModel, deriveEndpoint, normalizeUrl, sameBackend, sameModel, type ProviderIdentity } from "./capability.ts";
import { trimToolOutputsToContextWindow } from "./context-window.ts";
import { applyRequestReasoning, type ReasoningMode } from "./effort-updates.ts";
import { estimateImages, type ImageEstimates } from "./image-budget.ts";
import { contextUserItems, type UserItemOrigin } from "./retention-input.ts";
import { CodexCompactionProtocolError, type CompactionPayload, createCompactionCollector, isObject, isObjectArray, type JsonObject, normalizeCompactionEvent, prepareRemoteCompactionPayload, withoutInputImages } from "./protocol.ts";
import { applyProviderRequest, type ProviderRequestSnapshot } from "./request-snapshot.ts";
import { CompactionAttempt, waitForCompactionRetry } from "./remote-retry.ts";
import { applyTurnStateHeader, type TurnStateSlot } from "./turn-state.ts";

const REMOTE_COMPACTION_FEATURE = "remote_compaction_v2";
const REQUEST_TIMEOUT_MS = 300_000;
const MISSING_PAYLOAD_MESSAGE = "Provider did not expose a request payload";
const UNEXPECTED_PAYLOAD_MODEL = "Provider payload used an unexpected model";
const LEGACY_COMPACTION_FAMILIES = ["gpt-5", "gpt-5.1", "gpt-5.2", "gpt-5.4-nano"];

// Codex compact_remote_v2_attempt.rs excludes GPT-5.2-Codex even under Bedrock's openai. prefix.
function usesLegacyCompaction(modelId: string): boolean {
  const slug = modelId.replace(/^openai\./, "");
  return !slug.startsWith("gpt-5.2-codex") &&
    LEGACY_COMPACTION_FAMILIES.some((family) => slug === family || slug.startsWith(`${family}-`));
}

/** A confirmed transient failure can use layered recovery when resending stops. */
export class RemoteCompactionTransientError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "RemoteCompactionTransientError";
  }
}

export interface RemoteCompactionRequest {
  modelRegistry: Pick<ModelRegistry, "streamSimple">;
  model: Model<Api>;
  context: Context;
  reasoning: ThinkingLevel;
  sessionId: string;
  transport: Transport;
  websocketConnectTimeoutMs?: number;
  thinkingBudgets?: ThinkingBudgets;
  /** Apply the current Pi image policy to both fresh input and replayed opaque checkpoint history. */
  blockImages?: boolean;
  /** V2 bypasses the ordinary payload hook and uses the mode captured at compaction start. */
  reasoningMode: ReasoningMode;
  /** Additional whole-request attempts allowed for this compaction. */
  maxRetries: number;
  maxRetryDelayMs?: number;
  signal: AbortSignal;
  /** Pi origins of the context's user messages, used to align provider user items with Pi roles. */
  userItemOrigins?: readonly UserItemOrigin[];
  priorCheckpoint?: {
    identity: ProviderIdentity;
    marker: string;
    replacementHistory: readonly JsonObject[];
    /** Injected text layers at and after this offset are absorbed by the new opaque item. */
    contextualFrom?: number;
  };
  providerRequest?: ProviderRequestSnapshot;
  /** The active turn's sticky-routing slot, or a fresh one for a compaction outside a turn. */
  turnState: TurnStateSlot;
  onPrepared?: () => void;
}

export interface RemoteCompactionResponse {
  item: JsonObject;
  promptInput: JsonObject[];
  identity: ProviderIdentity;
  usage: Usage;
  images: ImageEstimates;
  /** Whether each promptInput item came from Pi context that Codex would not retain. */
  contextual: boolean[];
}

/** Negotiate the same features on the initial chat handshake and every V2 attempt. */
export function applyCompactionHeaders(headers: ProviderHeaders, modelHeaders: Model<Api>["headers"]): void {
  const defaults: ProviderHeaders = {
    "x-codex-exclude": "tools,usage.attribution",
    "x-codex-exclude-stream-fields": "delta.sequence_number,reasoning.added.encrypted_content",
  };
  // Adapters also apply model headers. Explicit empty values and auth deletions opt out.
  for (const source of [modelHeaders, headers]) {
    for (const name in source) delete defaults[name.toLowerCase()];
  }
  Object.assign(headers, defaults);
  const existingKey = Object.keys(headers).find((key) => key.toLowerCase() === "x-codex-beta-features");
  const features = new Set(((existingKey ? headers[existingKey] : "") ?? "")
    .split(",").map((feature) => feature.trim()).filter(Boolean));
  features.add(REMOTE_COMPACTION_FEATURE);
  if (existingKey && existingKey !== "x-codex-beta-features") delete headers[existingKey];
  headers["x-codex-beta-features"] = [...features].join(",");
}

function parseCompactionPayload(
  payload: unknown, snapshot: ProviderRequestSnapshot | undefined,
): CompactionPayload {
  if (!isObject(payload)) throw new CodexCompactionProtocolError("Prepared compaction payload must be an object");
  if (!isObjectArray(payload.input)) {
    throw new CodexCompactionProtocolError(snapshot?.prefix
      ? "Prepared request cannot locate the snapshot boundary" : "Prepared compaction payload has invalid input items");
  }
  // TypeScript narrows the validated properties, not the original object.
  return payload as CompactionPayload;
}

export async function requestRemoteCompaction(request: RemoteCompactionRequest): Promise<RemoteCompactionResponse> {
  request.signal.throwIfAborted();
  const model = structuredClone(request.model);
  const context = structuredClone(request.context);
  const configured = capableModel(model);
  if (!configured) throw new CodexCompactionProtocolError("Model is not configured for remote compaction");
  const { turnState, maxRetries } = request;
  const transport = configured.transport === "provider" ? request.transport : "sse";
  let prepared: (Pick<RemoteCompactionResponse, "promptInput" | "images" | "contextual"> & { readonly wire: unknown }) | undefined;
  let identity: ProviderIdentity | undefined;
  const baseFetch = globalThis.fetch;
  for (let retry = 0; ; retry++) {
    request.signal.throwIfAborted();
    const attempt = new CompactionAttempt(model.api);
    const collector = createCompactionCollector();
    let usage: Usage | undefined;
    let fetched = false;
    const routedFetch: typeof globalThis.fetch = async (input, init) => {
      try {
        request.signal.throwIfAborted();
        if (!identity) throw new CodexCompactionProtocolError(MISSING_PAYLOAD_MESSAGE);
        const actual = normalizeUrl(input instanceof Request ? input.url : String(input));
        const defaultEndpoint = deriveEndpoint(identity.baseUrl, identity.api);
        if (actual !== defaultEndpoint && actual !== identity.endpoint) {
          throw new CodexCompactionProtocolError(`Provider requested unexpected compaction endpoint ${actual}`);
        }
        const method = init?.method ?? (input instanceof Request ? input.method : "GET");
        if (method.toUpperCase() !== "POST") throw new CodexCompactionProtocolError("Remote compaction request must use POST");
        if (fetched) throw new CodexCompactionProtocolError("Provider exceeded the single-request compaction attempt budget");
        fetched = true;
      } catch (error) {
        attempt.blockRetry(error);
        throw error;
      }
      try {
        // Endpoint overrides are same-origin HTTP routes; authentication remains assembled by Pi.
        const actual = normalizeUrl(input instanceof Request ? input.url : String(input));
        const response = actual === identity!.endpoint ? await baseFetch(input, init)
          : input instanceof Request
            ? await baseFetch(new Request(identity!.endpoint, new Request(input, init)))
            : await baseFetch(identity!.endpoint, init);
        turnState.observeResponse(response.status, response.headers);
        return attempt.observeResponse(response, request.signal, () => collector.completed);
      } catch (error) {
        attempt.fetchFailed(error);
        throw error;
      }
    };
    try {
      const stream = request.modelRegistry.streamSimple(model, structuredClone(context), {
        signal: request.signal,
        transport,
        websocketConnectTimeoutMs: transport === "sse" ? undefined : request.websocketConnectTimeoutMs,
        reasoning: request.reasoning === "off" ? undefined : request.reasoning,
        thinkingBudgets: request.thinkingBudgets,
        sessionId: request.sessionId,
        timeoutMs: REQUEST_TIMEOUT_MS,
        // The V2 loop owns the whole-request retry budget.
        maxRetries: 0,
        maxRetryDelayMs: request.maxRetryDelayMs,
        transformHeaders: (headers) => {
          const merged = { ...headers };
          applyCompactionHeaders(merged, model.headers);
          applyTurnStateHeader(merged, turnState.value);
          return merged;
        },
        fetch: routedFetch,
        onPayload: async (payload, preparedModel) => {
          try {
            request.signal.throwIfAborted();
            if (!sameModel(configured.identity, preparedModel)) {
              throw new CodexCompactionProtocolError("Provider resolved an unexpected compaction model");
            }
            const resolved = capableModel(model, preparedModel.baseUrl);
            if (!resolved) throw new CodexCompactionProtocolError("Resolved provider endpoint is incompatible with remote compaction");
            if (identity && !sameBackend(identity, resolved.identity)) {
              throw new CodexCompactionProtocolError("Resolved provider backend changed during remote compaction retries");
            }
            identity = resolved.identity;
            const prior = request.priorCheckpoint?.identity;
            if (prior && !sameBackend(prior, identity)) {
              throw new CodexCompactionProtocolError("The active opaque checkpoint belongs to a different resolved provider backend");
            }
            if (prepared) {
              if (!isObject(payload) || payload.model !== model.id) {
                throw new CodexCompactionProtocolError(UNEXPECTED_PAYLOAD_MODEL);
              }
              // Re-authenticate each attempt, but never let a new serialization change the compacted input.
              request.onPrepared?.();
              return structuredClone(prepared.wire);
            }
            const parsed = parseCompactionPayload(payload, request.providerRequest);
            const applied = applyProviderRequest(parsed, resolved, request.providerRequest,
              contextUserItems(parsed.input, request.userItemOrigins));
            const adapted = request.blockImages
              ? { ...applied.payload, input: withoutInputImages(applied.payload.input) } : applied.payload;
            const checkpoint = request.priorCheckpoint && request.blockImages
              ? { ...request.priorCheckpoint, replacementHistory: withoutInputImages(request.priorCheckpoint.replacementHistory) }
              : request.priorCheckpoint;
            const contextItems = new Set(adapted.input.filter((_, index) => applied.contextual[index]));
            const estimates = await estimateImages([...adapted.input, ...checkpoint?.replacementHistory ?? []], request.signal);
            const trackedCheckpoint = checkpoint && {
              ...checkpoint,
              onReplay: (items: readonly JsonObject[]) => {
                // Track injected object identities, never user-visible text equality.
                if (checkpoint.contextualFrom === undefined) return;
                for (const item of items.slice(checkpoint.contextualFrom)) contextItems.add(item);
              },
            };
            const body = prepareRemoteCompactionPayload(adapted, trackedCheckpoint, (payload) => {
              // Codex estimates instructions and history before adding request-level items.
              const historyEnd = payload.input.length - applied.requestTailLength;
              const history = applied.requestTailLength ? payload.input.slice(0, historyEnd) : payload.input;
              const input = trimToolOutputsToContextWindow(history, payload.instructions, preparedModel.contextWindow, estimates);
              if (applied.requestTailLength) input.push(...payload.input.slice(historyEnd));
              return { ...payload, input };
            });
            // Boundary, marker, and trigger errors take precedence over a payload model mismatch.
            if (body.model !== model.id) throw new CodexCompactionProtocolError(UNEXPECTED_PAYLOAD_MODEL);
            // Legacy models write summaries on the final channel, where a chat schema constrains them.
            const { text } = body;
            if (isObject(text) && isObject(text.format) && text.format.type === "json_schema" && usesLegacyCompaction(model.id)) {
              const { format: _schema, ...controls } = text;
              if (Object.keys(controls).length) body.text = controls;
              else delete body.text;
            }
            const sent = body.input.slice(0, -1);
            const contextual = sent.map((item) => contextItems.has(item));
            // Preserve the final wire projection. Cloning before rewriting loses provider-only
            // metadata and can pin a different initial effort on a retry.
            const wire = applyRequestReasoning(body, model.api, request.reasoningMode);
            prepared = { promptInput: structuredClone(sent), images: estimates, contextual, wire: structuredClone(wire) };
            request.onPrepared?.();
            return wire;
          } catch (error) {
            attempt.blockRetry(error);
            throw error;
          }
        },
        onProviderStreamEvent: (rawEvent) => {
          request.signal.throwIfAborted();
          const activeTransport = fetched ? "sse" : transport;
          const event = normalizeCompactionEvent(model.api, activeTransport, rawEvent);
          const transient = attempt.observeEvent(event, activeTransport);
          if (transient) throw transient;
          try {
            collector.observe(event);
          } catch (error) {
            attempt.blockRetry(error);
            throw error;
          }
        },
      });
      for await (const event of stream) {
        request.signal.throwIfAborted();
        if (event.type === "error") {
          if (prepared && !fetched && transport !== "sse") attempt.observeProviderError(event.error);
          throw new Error(event.error.errorMessage ?? "Codex compaction request failed");
        }
        if (event.type === "done") usage = event.message.usage;
      }
      request.signal.throwIfAborted();
      if (attempt.fatal) throw attempt.fatal.error;
      if (!prepared || !identity) throw new CodexCompactionProtocolError(MISSING_PAYLOAD_MESSAGE);
      if (!usage) throw new CodexCompactionProtocolError("Provider stream ended without a completed message");
      const { promptInput, images, contextual } = prepared;
      return { item: collector.finish(), promptInput, identity, usage, images, contextual };
    } catch (error) {
      request.signal.throwIfAborted();
      if (attempt.fatal) throw attempt.fatal.error;
      const failure = attempt.outcome();
      if (!failure) throw error;
      if (failure.retry !== undefined && retry < maxRetries &&
          await waitForCompactionRetry(failure.retry, retry, request.maxRetryDelayMs, request.signal)) continue;
      throw new RemoteCompactionTransientError(error);
    }
  }
}
