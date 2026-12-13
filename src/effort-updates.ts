// Own the optional Codex reasoning-effort rewrite of a finished OpenAI Responses payload.
import type { Api } from "@earendil-works/pi-ai";
import { CODEX_API, isCompactionType, isObject, type JsonObject, PI_COMPACTION_SUMMARY_PREFIX, PI_COMPACTION_SUMMARY_SUFFIX } from "./protocol.js";
import { applyPersistentReasoning, PERSISTENT_EFFORT, responseAnchor, type CodexRequest, type PersistentRequest } from "./persistent.js";

export type ReasoningMode = "pi" | "codex" | PersistentRequest;

export function applyRequestReasoning(payload: unknown, api: Api | undefined, mode: ReasoningMode): unknown {
  if (mode === "pi" || api === CODEX_API) return payload;
  if (mode === "codex") return isObject(payload) && REWRITTEN in payload ? payload : applyCodexEffortUpdates(payload);
  const projected = applyPersistentReasoning(payload, mode);
  return mode.protocol === "codex" && projected !== payload ? applyCodexEffortUpdates(projected, mode) : projected;
}

/**
 * Marks rewritten payloads. A compacted window's dropped update survives only as the request
 * baseline, which can have the same shape as an unmodified Responses payload. The shared symbol
 * also covers reloads and the standalone @criogaid/pi-codex-reasoning-effort extension.
 */
const REWRITTEN = Symbol.for("@criogaid/pi-codex-reasoning-effort/rewritten");

// Only pi-openai-ws makes the marker survive object spread. Ordinary effort
// rewrites use the same symbol but keep it non-enumerable.
export function hasCodexWebSocketBaseline(payload: unknown): boolean {
  return isObject(payload) && Object.prototype.propertyIsEnumerable.call(payload, REWRITTEN);
}

function updateEffort(item: JsonObject): string | undefined {
  if (item.type !== "configuration_update") return undefined;
  const { reasoning } = item;
  if (!isObject(reasoning)) return undefined;
  const { effort } = reasoning;
  return typeof effort === "string" ? effort : undefined;
}

/** Codex starts a fresh context window after any compaction, remote or local. */
function startsCompactedWindow(item: JsonObject): boolean {
  const { type } = item;
  if (isCompactionType(type) || type === "context_compaction") return true;
  const { content } = item;
  if (item.role !== "user" || !Array.isArray(content) || content.length !== 1) return false;
  const part: unknown = content[0];
  if (!isObject(part) || part.type !== "input_text" || typeof part.text !== "string") return false;
  const { text } = part;
  // A user pasting the exact summary as one text part is indistinguishable on the wire.
  return text.length >= PI_COMPACTION_SUMMARY_PREFIX.length + PI_COMPACTION_SUMMARY_SUFFIX.length &&
    text.startsWith(PI_COMPACTION_SUMMARY_PREFIX) && text.endsWith(PI_COMPACTION_SUMMARY_SUFFIX);
}

/**
 * Rewrite Pi's per-output updates into Codex's sparse history.
 *
 * Codex (`core/src/session/reasoning_effort.rs`) keeps effort changes within each
 * window and sends the window's baseline as `reasoning.effort`. The first update
 * after compaction sets that baseline without appearing in the history.
 * A shared history prefix rewrites identically in later requests, except that a
 * `compaction_trigger` drops the run of retained updates immediately before it.
 * Everything before that run stays stable for prompt caching.
 * Rewriting a returned payload again returns it unchanged; a copy loses the mark.
 */
function applyCodexEffortUpdates(payload: unknown, websocket?: CodexRequest): unknown {
  if (!isObject(payload) || !Array.isArray(payload.input)) return payload;
  const input: unknown[] = payload.input;
  if (!input.some((item) => isObject(item) && updateEffort(item) !== undefined)) return payload;

  const pinned = websocket && isObject(payload.reasoning) ? payload.reasoning.effort : undefined;
  type WindowState = "fresh" | "compacted" | { baseline: string; latest: string };
  let windowState: WindowState = "fresh";
  const kept: unknown[] = [];
  let runStart = 0;
  for (let i = 0; i < input.length; i++) {
    const raw = input[i];
    const item = isObject(raw) ? raw : undefined;
    if (item && startsCompactedWindow(item)) windowState = "compacted";
    // pi-openai-ws omits the initial update. An assistant before any explicit
    // change uses the baseline already pinned by that adapter.
    if (typeof windowState === "string" && typeof pinned === "string" && item && responseAnchor(item)) {
      windowState = { baseline: pinned, latest: pinned };
    }
    const effort = item && updateEffort(item);
    if (effort === undefined) {
      // The extension trims the preceding run of retained updates to mirror Codex V2,
      // which sends the existing history plus the trigger before the next sampling update.
      // The window keeps its recorded effort.
      if (item?.type === "compaction_trigger") kept.length = runStart;
      runStart = kept.push(raw);
      continue;
    }
    if (typeof windowState === "string") {
      // V2's SSE adapter emits an extra initial update when rebuilding a
      // WebSocket window. Only a Persistent start explicitly sent that item.
      const keepFirst = windowState === "fresh" && (!websocket || websocket.sample !== undefined || effort === PERSISTENT_EFFORT);
      windowState = { baseline: effort, latest: effort };
      if (!keepFirst) continue;
    } else {
      if (effort === windowState.latest) continue;
      windowState.latest = effort;
    }
    kept.push(raw);
  }

  const changed = kept.length !== input.length;
  const baseline = typeof windowState === "string" ? undefined : windowState.baseline;
  const reasoning = isObject(payload.reasoning) && baseline !== undefined && payload.reasoning.effort !== baseline
    ? { ...payload.reasoning, effort: baseline }
    : payload.reasoning;
  if (!changed && reasoning === payload.reasoning) return payload;
  const rewritten = { ...payload, input: changed ? kept : input, reasoning };
  // Non-enumerable, so serialization and later spreads leave no trace on the wire.
  return Object.defineProperty(rewritten, REWRITTEN, { value: true });
}
