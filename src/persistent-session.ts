// Own the session-only Persistent toggle, provider stream subscription and footer timer.
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ProviderStreamEvent } from "@earendil-works/pi-coding-agent";
import type { CodexCheckpointDetails } from "./checkpoint.js";
import { PERSISTENT_MODEL, captureOutput, type PersistentHistory } from "./persistent.js";
import { isObject, isObjectArray, type JsonObject } from "./protocol.js";

const STATUS_KEY = "codex-persistent";
const MINUTE_MS = 60_000;
const MINUTES_PER_HOUR = 60;

function supportsPersistent(model: Model<Api> | undefined): model is Model<Api> {
  return model?.id === PERSISTENT_MODEL && model.api === "openai-responses";
}

export function registerPersistentCommand(pi: ExtensionAPI) {
  let active: PersistentSession | undefined;

  function reset() {
    active?.dispose();
    active = undefined;
  }

  pi.registerCommand("persistent", {
    description: `Toggle persistent reasoning for ${PERSISTENT_MODEL} in this session (up to 24 hours per task)`,
    handler: async (args, ctx) => {
      if (args.trim()) {
        ctx.ui.notify("Use /persistent without arguments to toggle persistent reasoning.", "warning");
        return;
      }
      if (active) {
        reset();
        ctx.ui.notify("Persistent reasoning off. Future requests use Pi's thinking level.", "info");
        return;
      }
      if (!supportsPersistent(ctx.model)) {
        ctx.ui.notify(`Persistent reasoning requires ${PERSISTENT_MODEL} on openai-responses.`, "warning");
        return;
      }
      active = new PersistentSession(pi, ctx, ctx.model);
      ctx.ui.notify("Persistent reasoning on for this session. Tasks can run for up to 24 hours and use more tokens.", "info");
    },
  });

  return {
    reset,
    get current() { return active; },
    afterCompaction(details: CodexCheckpointDetails | undefined, ctx: ExtensionContext) {
      if (!active || active.retainDeadline(details, ctx)) return;
      reset();
      ctx.ui.notify("Persistent reasoning off. Text compaction dropped this task's deadline. Continuing with Pi's thinking level.", "warning");
    },
    select(model: Model<Api>, ctx: ExtensionContext) {
      if (!active || active.matches(model, ctx)) return;
      reset();
      ctx.ui.notify("Persistent reasoning off because the model or provider changed.", "info");
    },
  };
}

class PersistentSession {
  private readonly sessionId: string;
  private readonly unsubscribe: () => void;
  private readonly outputs = new Map<string, readonly JsonObject[]>();
  private history: PersistentHistory[number][] = [];
  private timer?: NodeJS.Timeout;
  private deadline?: number;
  private deadlineResponseId?: string;
  private warnedMissingDeadline = false;
  private requesting = false;

  constructor(pi: ExtensionAPI, private readonly ctx: ExtensionContext, private readonly model: Model<Api>) {
    this.sessionId = ctx.sessionManager.getSessionId();
    this.unsubscribe = pi.on("provider_stream_event", (event) => this.observe(event));
    ctx.ui.setStatus(STATUS_KEY, "Persistent");
  }

  matches(model: Model<Api> | undefined, ctx: ExtensionContext): boolean {
    return supportsPersistent(model) && model.provider === this.model.provider && model.baseUrl === this.model.baseUrl &&
      ctx.sessionManager.getSessionId() === this.sessionId;
  }

  beginRequest(ctx: ExtensionContext): void {
    this.requesting = this.matches(ctx.model, ctx);
    this.outputs.clear();
  }

  get requestHistory(): PersistentHistory | undefined {
    return this.requesting ? this.history : undefined;
  }

  // A running compaction keeps its own view even if the command toggles during an await.
  compactionHistory(ctx: ExtensionContext): PersistentHistory | undefined {
    return this.matches(ctx.model, ctx) ? this.history.slice() : undefined;
  }

  retainDeadline(details: CodexCheckpointDetails | undefined, ctx: ExtensionContext): boolean {
    // A V2 base covers every submitted item. A text layer only covers the dropped
    // plaintext, so a deadline must survive in its retained tail or opaque base.
    if (details?.version === 1) {
      this.history = [];
      this.deadlineResponseId = undefined;
      return true;
    }
    const retained = new Set<string>();
    for (const message of ctx.sessionManager.buildSessionProjection().messages) {
      if (message.role === "assistant" && message.responseId) retained.add(message.responseId);
    }
    this.history = this.history.filter((group) => retained.has(group.responseId));
    if (this.deadline === undefined) return true;
    return this.deadlineResponseId ? retained.has(this.deadlineResponseId) : details?.version === 2;
  }

  private observe({ provider, api, model, data }: ProviderStreamEvent): void {
    if (!this.requesting || provider !== this.model.provider || api !== this.model.api || model !== this.model.id || !isObject(data)) return;
    if ((data.type === "response.output_item.added" || data.type === "response.output_item.done") && isObject(data.item)) {
      this.observeDeadline(data.item);
    }
    // A max_output_tokens stop can still lead to a tool result and a continuation.
    if ((data.type !== "response.completed" && data.type !== "response.incomplete") || !isObject(data.response)) return;
    const { id, output } = data.response;
    if (typeof id === "string" && isObjectArray(output)) this.outputs.set(id, output);
  }

  endRequest(message: AssistantMessage): void {
    this.requesting = false;
    // Cache warmers share the provider hooks. Only Pi's own completed assistant owns the output.
    const { responseId } = message;
    const output = responseId && this.outputs.get(responseId);
    this.outputs.clear();
    if (!responseId || !output || message.stopReason === "aborted" || message.stopReason === "error") return;
    for (const item of output) {
      if (item.type !== "reasoning_deadline") continue;
      this.observeDeadline(item);
      this.deadlineResponseId = responseId;
    }
    if (this.deadline === undefined && !this.warnedMissingDeadline) {
      this.warnedMissingDeadline = true;
      this.ctx.ui.notify("The provider did not report a Persistent deadline. Check that it supports persistent reasoning.", "warning");
    }
    const group = captureOutput(responseId, output);
    if (group) this.history.push(group);
  }

  private observeDeadline(item: JsonObject): void {
    if (item.type !== "reasoning_deadline" || typeof item.deadline !== "string") return;
    const deadline = Date.parse(item.deadline);
    if (!Number.isFinite(deadline) || deadline === this.deadline) return;
    clearTimeout(this.timer);
    this.deadline = deadline;
    const render = () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        this.ctx.ui.setStatus(STATUS_KEY, "Persistent · deadline reached");
        return;
      }
      const minutes = Math.ceil(remaining / MINUTE_MS);
      const hours = Math.floor(minutes / MINUTES_PER_HOUR);
      this.ctx.ui.setStatus(STATUS_KEY, `Persistent · ${hours}h ${minutes % MINUTES_PER_HOUR}m remaining`);
      this.timer = setTimeout(render, remaining % MINUTE_MS || MINUTE_MS);
      this.timer.unref();
    };
    render();
  }

  settle(): void {
    this.requesting = false;
    this.outputs.clear();
    clearTimeout(this.timer);
    this.deadline = undefined;
    this.deadlineResponseId = undefined;
    this.ctx.ui.setStatus(STATUS_KEY, "Persistent");
  }

  dispose(): void {
    this.unsubscribe();
    clearTimeout(this.timer);
    this.ctx.ui.setStatus(STATUS_KEY, undefined);
  }
}
