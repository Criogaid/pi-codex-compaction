// Persistent reasoning on stateless Responses requests. Pi serializes the assistant
// and local calls, but drops the hosted clock and deadline items between them.
import { parseToolCallArguments } from "@earendil-works/pi-ai";
import { isObject, isObjectArray, type JsonObject } from "./protocol.js";

export const PERSISTENT_MODEL = "gpt-6.3-astra";
const TIMING_TYPES = new Set(["reasoning_deadline", "current_time_reminder", "clock_call", "clock_call_output"]);

interface OutputGroup {
  readonly responseId: string;
  readonly anchors: readonly string[];
  readonly output: readonly JsonObject[];
}

export type PersistentHistory = readonly OutputGroup[];

function isTiming(item: JsonObject): boolean {
  return typeof item.type === "string" && TIMING_TYPES.has(item.type);
}

// Pi may reserialize arguments or omit the tool item ID, but preserves the call ID.
function anchor(item: JsonObject): string | undefined {
  switch (item.type) {
    case "function_call":
    case "custom_tool_call":
      return typeof item.call_id === "string" && item.call_id ? `${item.type}:${item.call_id}` : undefined;
    case "message":
      if (item.role !== "assistant") return;
      break;
    case "reasoning":
      break;
    default:
      return;
  }
  return typeof item.id === "string" && item.id ? `${item.type}:${item.id}` : undefined;
}

/** Preserve the provider's output order without resurrecting content removed by a hook. */
export function captureOutput(responseId: string, output: readonly JsonObject[]): OutputGroup | undefined {
  const anchors: string[] = [];
  for (const item of output) {
    if (isTiming(item)) continue;
    const key = anchor(item);
    if (!key) return;
    anchors.push(key);
  }
  if (anchors.length) return { responseId, anchors, output: structuredClone(output) };
}

// Pi compacts JSON arguments and collapses output_text parts. Restore their wire shape
// only while the visible content still matches. An edit in another extension wins.
function replayItem(original: JsonObject, current: JsonObject): JsonObject {
  if (current.type === "function_call" && current.name === original.name && current.namespace === original.namespace &&
    typeof original.arguments === "string") {
    const parsed = parseToolCallArguments(original.arguments);
    if (!parsed.argumentsError && JSON.stringify(parsed.arguments) === current.arguments) {
      return { ...current, ...original };
    }
  }
  if (current.type === "message" && original.phase === current.phase &&
    isObjectArray(original.content) && original.content.every((part) => part.type === "output_text" && typeof part.text === "string") &&
    isObjectArray(current.content) && current.content.length === 1 && current.content[0].type === "output_text" &&
    original.content.map((part) => part.text).join("") === current.content[0].text) {
    return { ...current, ...original };
  }
  return current;
}

function persistentInput(input: readonly JsonObject[], history: PersistentHistory): JsonObject[] {
  const positions = new Map<string, number>();
  const present = new Set<unknown>();
  const items: JsonObject[] = [];
  for (const item of input) {
    if (item.type === "configuration_update" && isObject(item.reasoning) && "effort" in item.reasoning) {
      const { reasoning, type, ...fields } = item;
      const { effort: _effort, ...rest } = reasoning;
      if (Object.keys(rest).length) fields.reasoning = rest;
      if (Object.keys(fields).length) items.push({ type, ...fields });
      continue;
    }
    if (history.length) {
      if (isTiming(item)) present.add(item.id);
      const key = anchor(item);
      if (key) positions.set(key, positions.has(key) ? -1 : items.length);
    }
    items.push(item);
  }
  if (!history.length) return items;

  // An extension may project, reorder or duplicate history. Never guess a gap or
  // restore an assistant item removed by a checkpoint or another extension.
  const result: JsonObject[] = [];
  let cursor = 0;
  for (const { anchors, output } of history) {
    const start = positions.get(anchors[0]);
    if (start === undefined || start < cursor ||
      !anchors.every((key, index) => positions.get(key) === start + index) ||
      output.some((item) => isTiming(item) && present.has(item.id))) continue;
    while (cursor < start) result.push(items[cursor++]);
    for (const item of output) {
      result.push(isTiming(item) ? structuredClone(item) : replayItem(item, items[cursor++]));
    }
  }
  while (cursor < items.length) result.push(items[cursor++]);
  return result;
}

export function applyPersistentReasoning(payload: unknown, history: PersistentHistory): unknown {
  if (!isObject(payload) || payload.model !== PERSISTENT_MODEL || !isObjectArray(payload.input)) return payload;
  const { effort: _effort, experimental, ...reasoning } = isObject(payload.reasoning) ? payload.reasoning : {};
  const tools = isObjectArray(payload.tools) ? payload.tools : [];
  const include: unknown[] = Array.isArray(payload.include) ? payload.include : [];
  return {
    ...payload,
    input: persistentInput(payload.input, history),
    reasoning: {
      ...reasoning,
      experimental: { ...(isObject(experimental) ? experimental : {}), persistent: { deadline: "24h" } },
    },
    tools: tools.some((tool) => tool.type === "clock") ? tools : [...tools, { type: "clock" }],
    include: include.includes("reasoning.encrypted_content") ? include : [...include, "reasoning.encrypted_content"],
  };
}
