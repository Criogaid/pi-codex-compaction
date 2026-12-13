// Own the session-only Persistent toggle, provider stream subscription and footer timer.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ProviderStreamEvent } from "@earendil-works/pi-coding-agent";
import type { CodexCheckpointDetails } from "./checkpoint.js";
import { hasCodexWebSocketBaseline } from "./effort-updates.js";
import { createPersistentFooter } from "./persistent-footer.js";
import { createClockTools } from "./persistent-clock.js";
import { BUDGET_HOURS, REFRESH_HOURS } from "./persistent-instructions.js";
import { PERSISTENT_MODEL, captureOutput, responseAnchor, type ClockTool, type CodexRecord, type CodexSample, type PersistentHistory, type PersistentRequest } from "./persistent.js";
import { isObject, isObjectArray, type JsonObject } from "./protocol.js";

const MINUTE_MS = 60_000;
const MINUTES_PER_HOUR = 60;
const HOUR_MS = MINUTES_PER_HOUR * MINUTE_MS;
const TASK_BUDGET_MS = BUDGET_HOURS * HOUR_MS;
const RENEW_AFTER_MS = REFRESH_HOURS * HOUR_MS;

function supportsPersistent(model: Model<Api> | undefined): model is Model<Api> {
  return model?.id === PERSISTENT_MODEL && model.api === "openai-responses";
}

export function registerPersistentCommand(pi: ExtensionAPI) {
  let active: PersistentSession | undefined;
  let clocks: ClockTool[] | undefined;

  // Pi snapshots executable tools before the adapter builds its first payload.
  // Declare the tool on the wire only after the Codex adapter identifies itself.
  function activateClocks(): ClockTool[] {
    if (!clocks) {
      const existing = new Set(pi.getAllTools().map((tool) => tool.name));
      clocks = createClockTools(pi).filter((tool) => !existing.has(tool.name));
      for (const tool of clocks) pi.registerTool(tool);
    }
    const tools = pi.getActiveTools();
    pi.setActiveTools([...tools, ...clocks.map((tool) => tool.name)]);
    const enabled = pi.getActiveTools();
    return clocks.filter((tool) => enabled.includes(tool.name));
  }

  function deactivateClocks() {
    const owned = clocks;
    if (!owned?.length) return;
    const tools = pi.getActiveTools();
    const remaining = tools.filter((name) => !owned.some((tool) => tool.name === name));
    if (tools.length !== remaining.length) pi.setActiveTools(remaining);
  }

  function reset() {
    active?.dispose();
    active = undefined;
    deactivateClocks();
  }

  function usesWebSocket(model: Model<Api> | undefined) {
    const transport = pi.getSettings().transport;
    return model?.provider === "openai" && !!transport && transport !== "sse";
  }

  pi.registerCommand("persistent", {
    description: `Toggle persistent reasoning for ${PERSISTENT_MODEL} in this session`,
    handler: async (args, ctx) => {
      if (args.trim()) {
        ctx.ui.notify("Use /persistent without arguments to toggle persistent reasoning.", "warning");
        return;
      }
      if (active?.enabled) {
        if (active.keepHistoryOnDisable()) deactivateClocks();
        else reset();
        ctx.ui.notify("Persistent reasoning off. Future requests use Pi's thinking level.", "info");
        return;
      }
      if (!supportsPersistent(ctx.model)) {
        ctx.ui.notify(`Persistent reasoning requires ${PERSISTENT_MODEL} on openai-responses.`, "warning");
        return;
      }
      const websocket = usesWebSocket(ctx.model);
      if (active && websocket && active.matches(ctx.model, ctx)) active.enable(activateClocks());
      else {
        reset();
        active = new PersistentSession(pi, ctx, ctx.model, websocket
          ? { protocol: "detect", clocks: activateClocks() }
          : { protocol: "responses" });
      }
      ctx.ui.notify("Persistent reasoning on for this session. Extended tasks can use more tokens.", "info");
    },
  });

  return {
    reset,
    get current() { return active; },
    forRequest(ctx: ExtensionContext) {
      if (!active || !active.matches(ctx.model, ctx)) return;
      if (active.websocket === usesWebSocket(ctx.model)) return active;
      const notify = active.enabled;
      reset();
      if (notify) ctx.ui.notify("Persistent reasoning off because the request transport changed.", "info");
    },
    // Once inactive, Pi stops hiding past declarations of our local executors.
    // Keep them out of the plain function list; the Codex history owns the namespace.
    projectTools(messages: AgentMessage[]) {
      return clocks ? hideClockTools(messages, clocks) : messages;
    },
    afterCompaction(details: CodexCheckpointDetails | undefined, ctx: ExtensionContext) {
      if (!active) return;
      if (!active.enabled && details?.version === 1) {
        reset();
        return;
      }
      if (active.retainDeadline(details, ctx)) return;
      reset();
      ctx.ui.notify("Persistent reasoning off. Text compaction dropped this task's deadline. Continuing with Pi's thinking level.", "warning");
    },
    select(model: Model<Api>, ctx: ExtensionContext) {
      if (!active || active.matches(model, ctx)) return;
      const notify = active.enabled;
      reset();
      if (notify) ctx.ui.notify("Persistent reasoning off because the model or provider changed.", "info");
    },
  };
}

type PersistentRoute = { protocol: "responses" } | { protocol: "detect" | "codex"; readonly clocks: readonly ClockTool[] };

function hideClockTools(messages: AgentMessage[], clocks: readonly ClockTool[]): AgentMessage[] {
  const visible = (tool: { name: string }) => !clocks.some((clock) => clock.name === tool.name);
  return messages.map((message) => {
    if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved)) return message;
    const { toolsAdded, toolsRemoved, ...rest } = message;
    const added = toolsAdded?.filter(visible);
    const removed = toolsRemoved?.filter(visible);
    return { ...rest, ...(added?.length ? { toolsAdded: added } : {}), ...(removed?.length ? { toolsRemoved: removed } : {}) };
  });
}

class PersistentSession {
  private readonly sessionId: string;
  private readonly unsubscribe: () => void;
  private readonly outputs = new Map<string, readonly JsonObject[]>();
  private streamId?: string;
  private history: PersistentHistory[number][] = [];
  private timer?: NodeJS.Timeout;
  private deadline?: number;
  private deadlineResponseId?: string;
  private warnedMissingDeadline = false;
  private footer?: ReturnType<typeof createPersistentFooter>;
  private readonly records = new Map<string, CodexRecord>();
  private turn = Symbol();
  private sample?: CodexSample;
  readonly websocket: boolean;
  requesting = false;

  constructor(
    pi: ExtensionAPI, private readonly ctx: ExtensionContext, private readonly model: Model<Api>,
    private route: PersistentRoute,
  ) {
    this.websocket = route.protocol === "detect";
    this.sessionId = ctx.sessionManager.getSessionId();
    this.unsubscribe = pi.on("provider_stream_event", (event) => this.observe(event));
    this.showFooter();
  }

  get enabled(): boolean { return this.footer !== undefined; }

  enable(clocks: readonly ClockTool[]): void {
    this.route = { protocol: "codex", clocks };
    this.showFooter();
  }

  private showFooter(): void {
    this.footer = createPersistentFooter(this.ctx);
    this.footer.set("Persistent");
  }

  keepHistoryOnDisable(): boolean {
    if (this.route.protocol !== "codex") return false;
    clearTimeout(this.timer);
    this.footer?.dispose();
    this.footer = undefined;
    this.deadline = undefined;
    return true;
  }

  matches(model: Model<Api> | undefined, ctx: ExtensionContext): boolean {
    return supportsPersistent(model) && model.provider === this.model.provider && model.baseUrl === this.model.baseUrl &&
      ctx.sessionManager.getSessionId() === this.sessionId;
  }

  beginRequest(): void {
    this.requesting = true;
    this.outputs.clear();
    this.streamId = undefined;
    this.sample = undefined;
  }

  request(payload: unknown): PersistentRequest | undefined {
    if (!this.requesting) return;
    // pi-openai-ws marks the pinned baseline before onPayload. V2 uses SSE and
    // has no such marker, so keep the protocol selected by the chat request.
    if (this.route.protocol === "codex" && !hasCodexWebSocketBaseline(payload)) return;
    if (this.route.protocol === "detect") {
      if (hasCodexWebSocketBaseline(payload)) this.route.protocol = "codex";
      else this.route = { protocol: "responses" };
    }
    if (this.route.protocol === "responses") return { protocol: "responses", history: this.history };
    if (!this.enabled) this.sample ??= "off";
    if (!this.sample) {
      // Refresh the model-visible budget only when sampling again. A long wait
      // consumes one interval, regardless of how many intervals it spanned.
      const time = Date.now();
      const deadline = this.deadline === undefined || time - (this.deadline - TASK_BUDGET_MS) >= RENEW_AFTER_MS
        ? time + TASK_BUDGET_MS : this.deadline;
      this.setDeadline(deadline);
      this.sample = { turn: this.turn, time, deadline, clocks: this.route.clocks };
    }
    return { protocol: "codex", history: this.records, sample: this.sample };
  }

  compactionRequest(): PersistentRequest | undefined {
    if (this.route.protocol === "detect") return;
    if (this.route.protocol === "codex") return { protocol: "codex", history: new Map(this.records) };
    return { protocol: "responses", history: this.history.slice() };
  }

  retainDeadline(details: CodexCheckpointDetails | undefined, ctx: ExtensionContext): boolean {
    // A V2 base covers every submitted item. A text layer only covers the dropped
    // plaintext, so a deadline must survive in its retained tail or opaque base.
    if (details?.version === 1) {
      this.records.clear();
      this.history = [];
      this.deadlineResponseId = undefined;
      return true;
    }
    const retained = new Set<string>();
    for (const message of ctx.sessionManager.buildSessionProjection().messages) {
      if (message.role === "assistant" && message.responseId) retained.add(message.responseId);
    }
    if (this.route.protocol === "codex") {
      for (const [key, record] of this.records) if (!retained.has(record.responseId)) this.records.delete(key);
      return true;
    }
    this.history = this.history.filter((group) => retained.has(group.responseId));
    if (this.deadline === undefined) return true;
    return this.deadlineResponseId ? retained.has(this.deadlineResponseId) : details?.version === 2;
  }

  private observe({ provider, api, model, data }: ProviderStreamEvent): void {
    if (!this.requesting || provider !== this.model.provider || api !== this.model.api || model !== this.model.id || !isObject(data)) return;
    if (this.route.protocol === "codex") {
      // Codex may omit response.output from the terminal event. Pi receives
      // individual completed items even when there is no terminal echo.
      if (data.type === "response.created" && isObject(data.response) && typeof data.response.id === "string") {
        this.streamId = data.response.id;
      }
      if (data.type === "response.output_item.done" && data.output_index === 0 && this.streamId && isObject(data.item)) {
        this.outputs.set(this.streamId, [data.item]);
      }
    } else if ((data.type === "response.output_item.added" || data.type === "response.output_item.done") && isObject(data.item)) {
      this.observeDeadline(data.item);
    }
    // A max_output_tokens stop can still lead to a tool result and a continuation.
    if ((data.type !== "response.completed" && data.type !== "response.done" && data.type !== "response.incomplete") ||
      !isObject(data.response)) return;
    const { id, output } = data.response;
    if (typeof id === "string" && isObjectArray(output) && (output.length || this.route.protocol === "responses")) {
      this.outputs.set(id, output);
    }
  }

  endRequest(message: AssistantMessage): void {
    this.requesting = false;
    // Cache warmers share the provider hooks. Only Pi's own completed assistant owns the output.
    const { responseId } = message;
    const output = responseId && this.outputs.get(responseId);
    this.outputs.clear();
    if (!responseId || !output || message.stopReason === "aborted" || message.stopReason === "error") return;
    if (this.route.protocol === "codex") {
      const key = responseAnchor(output[0]);
      if (key && this.sample) this.records.set(key, { responseId, sample: this.sample });
      return;
    }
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
    this.setDeadline(Date.parse(item.deadline));
  }

  private setDeadline(deadline: number): void {
    if (!Number.isFinite(deadline) || deadline === this.deadline) return;
    clearTimeout(this.timer);
    this.deadline = deadline;
    const render = () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        this.footer?.set("Persistent · deadline reached");
        return;
      }
      const minutes = Math.ceil(remaining / MINUTE_MS);
      const hours = Math.floor(minutes / MINUTES_PER_HOUR);
      this.footer?.set(`Persistent · ${hours}h ${minutes % MINUTES_PER_HOUR}m remaining`);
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
    this.turn = Symbol();
    this.sample = undefined;
    this.footer?.set("Persistent");
  }

  dispose(): void {
    this.unsubscribe();
    clearTimeout(this.timer);
    this.footer?.dispose();
  }
}
