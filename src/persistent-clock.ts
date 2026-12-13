import { addAbortListener } from "node:events";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isObject } from "./protocol.js";

const MAX_SLEEP_DURATION_MS = 43_200_000;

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
    name: "curr_time",
    label: "Current time",
    description: "Return the current time in UTC.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    exposure: "model-only",
    defaultActive: false,
    prepareLoadout() { return { hiddenDeclarations: [this.name] }; },
    execute: async () => ({ content: [{ type: "text", text: `It is ${utcTime(Date.now())}.` }], details: {} }),
  });

  const sleep = defineTool({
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
          using abort = signal && addAbortListener(signal, () => reject(signal.reason));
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
