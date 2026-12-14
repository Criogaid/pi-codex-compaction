// Codex uses a client-side time budget. The public API returns hosted clock
// and deadline items that Pi drops between the assistant and local calls.
import { parseToolCallArguments } from "@earendil-works/pi-ai";
import { type createClockTools, utcTime } from "./persistent-clock.ts";
import { BUDGET_HOURS, PERSISTENT_INSTRUCTIONS, turnInstructions } from "./persistent-instructions.ts";
import { isObject, isObjectArray, type JsonObject } from "./protocol.ts";

export const PERSISTENT_MODEL = "gpt-6.3-astra";
export const PERSISTENT_EFFORT = "disabled";
const TIMING_TYPES = new Set(["reasoning_deadline", "current_time_reminder", "clock_call", "clock_call_output"]);

interface OutputGroup {
  readonly responseId: string;
  readonly anchors: readonly string[];
  readonly output: readonly JsonObject[];
}

export type PersistentHistory = readonly OutputGroup[];

export interface CodexRequest {
  readonly protocol: "codex";
  readonly history: ReadonlyMap<string, CodexRecord>;
  /** Only sampling appends an event. Compaction replays the captured history. */
  readonly sample?: CodexSample;
}

export type PersistentRequest = { readonly protocol: "responses"; readonly history: PersistentHistory } | CodexRequest;

export type ClockTool = ReturnType<typeof createClockTools>[number];

export type CodexSample = "off" | {
  readonly turn: symbol;
  readonly time: number;
  readonly deadline: number;
  readonly clocks: readonly ClockTool[];
};

export interface CodexRecord {
  readonly responseId: string;
  readonly sample: CodexSample;
}

const REMINDER_INTERVAL_MS = 1_000;

function developer(text: string): JsonObject {
  return { role: "developer", content: [{ type: "input_text", text }] };
}

// A full request rebuilds the same events at their original assistant boundaries.
// Tool calls and WebSocket continuations can then append just the new suffix.
function codexInput(input: readonly JsonObject[], request: CodexRequest, initialEffort: unknown) {
  const samples = new Map<number, CodexSample>();
  if (request.history.size) {
    // A repeated output ID cannot uniquely identify a historical request.
    const positions = new Map<string, number>();
    for (let i = 0; i < input.length; i++) {
      const key = responseAnchor(input[i]);
      if (!key) continue;
      const record = request.history.get(key);
      if (!record) continue;
      const first = positions.get(key);
      if (first !== undefined) samples.delete(first);
      else {
        positions.set(key, i);
        samples.set(i, record.sample);
      }
    }
  }
  if (request.sample) samples.set(input.length, request.sample);

  const result: JsonObject[] = [];
  let previous: CodexSample = "off";
  let lastReminder: number | undefined;
  let selected = initialEffort;
  function appendSample(sample: CodexSample) {
    if (sample === "off") {
      if (previous !== "off") {
        result.push(developer("<persistent_mode>\nThe previous persistent-mode instructions no longer apply.\n</persistent_mode>"));
        result.push(developer("The previous reasoning budget and deadline no longer apply."));
        if (previous.clocks.length) result.push(developer("The local clock tools are no longer available. Do not call them."));
      }
    } else {
      if (previous === "off") {
        if (sample.clocks.length) {
          result.push({ type: "additional_tools", role: "developer", tools: [{
            type: "namespace", name: "clock", description: "Tools for reading and waiting on time.",
            tools: sample.clocks.map(({ name, description, parameters }) => ({ type: "function", name, description, parameters, strict: false })),
          }] });
        }
        result.push(developer(PERSISTENT_INSTRUCTIONS));
      }
      if (previous === "off" || previous.turn !== sample.turn || previous.deadline !== sample.deadline) {
        const deadline = `The task deadline is ${utcTime(sample.deadline)}.`;
        const renewal = previous !== "off" && previous.turn === sample.turn;
        const text = renewal
          ? `<developer_instructions>${deadline} This replaces the previous task deadline.</developer_instructions>`
          : `<developer_instructions>${turnInstructions(sample.clocks.some((tool) => tool.name === "curr_time"))}</developer_instructions>\n\n${deadline}`;
        result.push(developer(text));
      }
      if (lastReminder === undefined || sample.time - lastReminder >= REMINDER_INTERVAL_MS) {
        result.push(developer(`<current_time_reminder>It is ${utcTime(sample.time)}.</current_time_reminder>`));
        lastReminder = sample.time;
      }
    }
    const effort = sample === "off" ? selected : PERSISTENT_EFFORT;
    if (typeof effort === "string") result.push({ type: "configuration_update", reasoning: { effort } });
    previous = sample;
  }

  for (let i = 0; i <= input.length; i++) {
    const item = input[i];
    if (item?.type === "configuration_update" && isObject(item.reasoning) && typeof item.reasoning.effort === "string") {
      selected = item.reasoning.effort;
      if (samples.has(i + 1)) {
        const rest = withoutEffort(item, item.reasoning);
        if (rest) result.push(rest);
        continue;
      }
    }
    const sample = samples.get(i);
    if (sample) appendSample(sample);
    if (item) result.push(item);
  }
  return result;
}

function withoutEffort(item: JsonObject, reasoning: JsonObject): JsonObject | undefined {
  const { reasoning: _reasoning, type, ...fields } = item;
  const { effort: _effort, ...rest } = reasoning;
  if (Object.keys(rest).length) fields.reasoning = rest;
  if (Object.keys(fields).length) return { type, ...fields };
}

function isTiming(item: JsonObject): boolean {
  return typeof item.type === "string" && TIMING_TYPES.has(item.type);
}

// Pi may reserialize arguments or omit the tool item ID, but preserves the call ID.
export function responseAnchor(item: JsonObject): string | undefined {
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
    const key = responseAnchor(item);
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
      const rest = withoutEffort(item, item.reasoning);
      if (rest) items.push(rest);
      continue;
    }
    if (history.length) {
      if (isTiming(item)) present.add(item.id);
      const key = responseAnchor(item);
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

export function applyPersistentReasoning(payload: unknown, request: PersistentRequest): unknown {
  if (!isObject(payload) || payload.model !== PERSISTENT_MODEL || !isObjectArray(payload.input)) return payload;
  if (request.protocol === "codex") {
    const initial = isObject(payload.reasoning) ? payload.reasoning.effort : undefined;
    return { ...payload, input: codexInput(payload.input, request, initial) };
  }
  const { effort: _effort, experimental, ...reasoning } = isObject(payload.reasoning) ? payload.reasoning : {};
  const tools = isObjectArray(payload.tools) ? payload.tools : [];
  const include: unknown[] = Array.isArray(payload.include) ? payload.include : [];
  return {
    ...payload,
    input: persistentInput(payload.input, request.history),
    reasoning: {
      ...reasoning,
      experimental: { ...(isObject(experimental) ? experimental : {}), persistent: { deadline: `${BUDGET_HOURS}h` } },
    },
    tools: tools.some((tool) => tool.type === "clock") ? tools : [...tools, { type: "clock" }],
    include: include.includes("reasoning.encrypted_content") ? include : [...include, "reasoning.encrypted_content"],
  };
}
