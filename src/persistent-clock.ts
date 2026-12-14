import { addAbortListener } from "node:events";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { declarationsEqual } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI, type ToolInfo } from "@earendil-works/pi-coding-agent";
import { isObject } from "./protocol.ts";

const MAX_SLEEP_DURATION_MS = 43_200_000;

const CURRENT_TIME = {
  name: "curr_time",
  label: "Current time",
  description: "Return the current time in UTC.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
};
const SLEEP = {
  name: "sleep",
  label: "Sleep",
  description: "Pause execution for a specified duration. Steering the current task interrupts the wait. Queued follow-up tasks wait until this one finishes. Returns the elapsed wall-clock time.",
  parameters: {
    type: "object",
    properties: {
      duration_ms: {
        type: "integer", minimum: 1, maximum: MAX_SLEEP_DURATION_MS,
        description: `How long to sleep in milliseconds. Must be between 1 and ${MAX_SLEEP_DURATION_MS}.`,
      },
    },
    required: ["duration_ms"],
    additionalProperties: false,
  },
};
const CLOCK_TOOLS = new Map([CURRENT_TIME, SLEEP].map((tool) => [tool.name, tool]));

// Pi hides active executors by name, but reloads lose that loadout. Match the persisted
// declaration and its corresponding removal so a different tool with the same name survives.
export function hideClockTools(messages: AgentMessage[], tools: () => readonly ToolInfo[]): AgentMessage[] {
  let registered: readonly ToolInfo[] | undefined;
  let projected: AgentMessage[] | undefined;
  const hidden = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role !== "system") continue;
    const { toolsAdded, toolsRemoved } = message;
    // Pi applies removals before additions, including replacements within a single update.
    const removed = hidden.size ? toolsRemoved?.filter((tool) => !hidden.delete(tool.name)) : toolsRemoved;
    const added = toolsAdded?.some((tool) => CLOCK_TOOLS.has(tool.name))
      ? toolsAdded.filter((tool) => {
        const clock = CLOCK_TOOLS.get(tool.name);
        if (!clock || !declarationsEqual(tool, clock)) return true;
        // Pi's live registry retains the original schema object, even for identical declarations.
        const owner = (registered ??= tools()).find((entry) => entry.name === tool.name);
        if (owner && owner.parameters !== clock.parameters) return true;
        hidden.add(tool.name);
        return false;
      }) : toolsAdded;
    if (added?.length === toolsAdded?.length && removed?.length === toolsRemoved?.length) continue;
    projected ??= messages.slice();
    const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message;
    projected[i] = { ...rest, ...(added?.length ? { toolsAdded: added } : {}), ...(removed?.length ? { toolsRemoved: removed } : {}) };
  }
  return projected ?? messages;
}

export function utcTime(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 19).replace("T", " ") + " UTC";
}

export function createClockTools(pi: ExtensionAPI) {
  const sleepers = new Set<() => void>();
  // Follow-ups wait until the whole tool loop ends. Only steering reaches
  // the next inference and can safely wake a sleeping tool.
  let steering = false;
  pi.on("turn_start", () => { steering = false; });
  pi.on("input", ({ streamingBehavior }) => {
    if (streamingBehavior === "steer") {
      steering = true;
      for (const interrupt of sleepers) interrupt();
    }
  });

  const currTime = defineTool({
    ...CURRENT_TIME,
    exposure: "model-only",
    defaultActive: false,
    prepareLoadout() { return { hiddenDeclarations: [this.name] }; },
    execute: async () => ({ content: [{ type: "text", text: `It is ${utcTime(Date.now())}.` }], details: {} }),
  });

  const sleep = defineTool({
    ...SLEEP,
    exposure: "model-only",
    defaultActive: false,
    prepareLoadout() { return { hiddenDeclarations: [this.name] }; },
    prepareArguments(args) {
      // Pi's schema validator coerces strings and truncates fractions.
      if (!isObject(args) || typeof args.duration_ms !== "number" || !Number.isInteger(args.duration_ms)) {
        throw new TypeError(`duration_ms must be a JSON integer between 1 and ${MAX_SLEEP_DURATION_MS}.`);
      }
      return args;
    },
    async execute(_id, { duration_ms }, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      const started = performance.now();
      let interrupted = steering && ctx.hasPendingMessages();
      if (!interrupted) {
        const { promise, resolve, reject } = Promise.withResolvers<boolean>();
        const interrupt = () => resolve(true);
        // Pi validates the plain JSON Schema before execute, but its types don't infer the number.
        const timer = setTimeout(resolve, duration_ms as number, false);
        sleepers.add(interrupt);
        try {
          using _abort = signal && addAbortListener(signal, () => reject(signal.reason));
          interrupted = await promise;
        } finally {
          sleepers.delete(interrupt);
          clearTimeout(timer);
        }
      }
      const seconds = ((performance.now() - started) / 1000).toFixed(4);
      const status = interrupted ? "Sleep interrupted by new input." : "Sleep completed.";
      return { content: [{ type: "text", text: `Wall time: ${seconds} seconds\n${status}` }], details: {} };
    },
  });

  return [currTime, sleep] as const;
}
