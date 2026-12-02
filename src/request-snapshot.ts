// Own ordinary-request prompt and context snapshots that let compaction reuse Pi's projected request prefix,
// and build compaction's provider context using Pi's transcript model.
import { randomUUID } from "node:crypto";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage, getSystemMessageText, type Context, type Message, type SystemMessage, type Tool } from "@earendil-works/pi-ai";
import { convertToLlm, type BuildSystemPromptOptions, type ExtensionAPI, type ToolInfo } from "@earendil-works/pi-coding-agent";
import { RESPONSES_APIS, sameBackend, sameModel, type CapableModel, type ProviderIdentity } from "./capability.js";
import { type CodexCheckpointDetails, fingerprintMessage, projectCheckpointRequest, withoutSystemMessages } from "./checkpoint.js";
import { isUserItem } from "./history-groups.js";
import { BLOCKED_IMAGE_TEXT, CodexCompactionProtocolError, type CompactionPayload, isObject, isObjectArray, type JsonObject } from "./protocol.js";
import { contextUserItems, UNMATCHED_USER_ITEMS, userItemOrigins } from "./retention-input.js";

/**
 * These Pi 1.5.0 settings affect presentation, so their changes preserve the wire snapshot.
 * The reuse key includes all other settings, including unknown keys.
 */
const INTERFACE_ONLY_SETTINGS: ReadonlySet<string> = new Set([
  "autocompleteMaxVisible", "collapseChangelog", "doubleEscapeAction", "editorPaddingX", "extensionChangelogVersions", "externalEditor",
  "fullscreenCopyOnSelect", "fullscreenExitOutput", "fullscreenScrollbar", "fullscreenWheelScrollLines",
  "hideThinkingBlock", "lastChangelogVersion", "markdown", "outputPad", "quietStartup", "showCacheMissNotices",
  "showHardwareCursor", "terminal", "theme", "treeFilterMode", "tuiMode", "warnings",
]);

interface SnapshotScope {
  readonly sessionId: string;
  readonly identity: ProviderIdentity;
}

interface SourceSnapshot extends SnapshotScope {
  readonly sourceFingerprints: readonly string[];
}

interface ProjectedSourceSnapshot extends SourceSnapshot {
  /** Content visible only in the projection; a matching new source message makes the suffix ambiguous. */
  readonly projectionOnlyFingerprints: ReadonlySet<string>;
}

export interface ContextSnapshot extends ProjectedSourceSnapshot {
  readonly messages: readonly AgentMessage[];
}

interface PromptOverride {
  readonly text: string;
  readonly sourcePrompt?: string;
}

/** Snapshots apply only to the session, model, and backend that produced them. */
export function snapshotFor<T extends SnapshotScope>(
  snapshot: T | undefined,
  sessionId: string,
  target: CapableModel,
): T | undefined {
  return snapshot?.sessionId === sessionId && sameModel(snapshot.identity, target.model) &&
    sameBackend(snapshot.identity, target.identity) ? snapshot : undefined;
}

/** Compare Pi-visible content across persistence, which can change timestamps and custom-message metadata. */
function contentFingerprints(messages: readonly AgentMessage[]): string[] {
  return convertToLlm([...messages]).filter((message) => message.role !== "system").map((message) =>
    fingerprintMessage({ ...message, timestamp: 0, ...(message.role === "user" && typeof message.content === "string"
      ? { content: [{ type: "text" as const, text: message.content }] } : {}) }));
}

function projectionOnlyFingerprints(source: readonly AgentMessage[], projected: readonly AgentMessage[]): ReadonlySet<string> {
  const remaining = new Map<string, number>();
  for (const key of contentFingerprints(source)) remaining.set(key, (remaining.get(key) ?? 0) + 1);
  const unmatched = new Set<string>();
  for (const key of contentFingerprints(projected)) {
    const count = remaining.get(key) ?? 0;
    if (count > 0) remaining.set(key, count - 1);
    else unmatched.add(key);
  }
  return unmatched;
}

export function captureContextSnapshot(
  sessionId: string,
  target: CapableModel,
  source: readonly AgentMessage[],
  projected: readonly AgentMessage[],
): ContextSnapshot {
  return {
    sessionId,
    identity: target.identity,
    sourceFingerprints: source.map(fingerprintMessage),
    projectionOnlyFingerprints: projectionOnlyFingerprints(source, projected),
    messages: structuredClone(projected),
  };
}

function matchesSourcePrefix(messages: readonly AgentMessage[], snapshot: SourceSnapshot): boolean {
  return messages.length >= snapshot.sourceFingerprints.length && snapshot.sourceFingerprints.every(
    (fingerprint, index) => fingerprintMessage(messages[index]) === fingerprint,
  );
}

function matchingProjectionSuffix(messages: readonly AgentMessage[], snapshot: ProjectedSourceSnapshot): AgentMessage[] | undefined {
  if (!matchesSourcePrefix(messages, snapshot)) return undefined;
  // A transient message may have been persisted after the request. Rebuilding is safer than guessing whether
  // the new entry is that message or an intentional repetition, which could duplicate or delete user content.
  const suffix = messages.slice(snapshot.sourceFingerprints.length);
  return snapshot.projectionOnlyFingerprints.size > 0 && contentFingerprints(suffix).some((key) =>
    snapshot.projectionOnlyFingerprints.has(key)) ? undefined : suffix;
}

function reuseContextSnapshot(
  messages: AgentMessage[], snapshot: ContextSnapshot | undefined, suffix: AgentMessage[] | undefined, forced: string | undefined,
): AgentMessage[] {
  if (!snapshot) return messages;
  if (!suffix) {
    if (forced === undefined) return messages;
    // The projection overlaps the new tail, so rebuild from the transcript and fold only its validated prefix.
    const prefix = messages.slice(0, snapshot.sourceFingerprints.length);
    const head = forcedSystemHead(getCurrentSystemMessage(prefix), forced);
    return [head, ...withoutSystemMessages(prefix), ...messages.slice(prefix.length)];
  }
  if (forced !== undefined) {
    const head = forcedSystemHead(getCurrentSystemMessage(snapshot.messages), forced);
    return [...structuredClone([head, ...withoutSystemMessages(snapshot.messages)]), ...suffix];
  }
  if (suffix.some((message) => message.role === "system")) {
    const source = messages.slice(0, snapshot.sourceFingerprints.length).filter((message) => message.role === "system");
    const observed = snapshot.messages.filter((message) => message.role === "system");
    const sameLayout = source.length === observed.length && source.every((message, index) =>
      fingerprintMessage(message) === fingerprintMessage(observed[index]));
    // Pi can fold the transcript when a context handler replaces conversation messages. A single
    // unchanged head carries no evidence of a fold, so keep new deltas in order in that case.
    if (!sameLayout) {
      const folded = observed.length === 1 && snapshot.messages[0] === observed[0] && getCurrentSystemMessage(source);
      if (!folded || fingerprintMessage(folded) !== fingerprintMessage(observed[0])) return messages;
      // The validated source prefix contains a system message, so the full transcript folds to a head.
      const head = getCurrentSystemMessage(messages)!;
      return [head, ...structuredClone(snapshot.messages.slice(1)), ...withoutSystemMessages(suffix)];
    }
  }
  return [...structuredClone(snapshot.messages), ...suffix];
}

/** Pi projects a forced prompt as one system head with the tools active at the end of the projection. */
function forcedSystemHead(head: SystemMessage | undefined, text: string): SystemMessage {
  return { role: "system", content: text, ...(head?.toolsAdded ? { toolsAdded: head.toolsAdded } : {}), timestamp: head?.timestamp ?? 0 };
}

/** Public Pi state that can change declarations or request parameters without changing the conversation. */
export interface ProviderRequestInputs {
  readonly systemPrompt: string;
  readonly thinkingLevel: ThinkingLevel;
  readonly settings: ReturnType<ExtensionAPI["getSettings"]>;
  readonly activeTools: readonly string[];
  readonly tools: readonly ToolInfo[];
}

interface ProviderRequestFields {
  readonly instructions?: string;
  readonly tools?: readonly JsonObject[];
  readonly reasoning?: JsonObject;
  readonly parallel_tool_calls?: boolean;
  readonly text?: JsonObject;
  readonly prompt_cache_options?: { readonly mode?: string; readonly ttl?: string };
  readonly prompt_cache_key?: string;
  readonly prompt_cache_retention?: string;
  readonly service_tier?: string;
}

export interface ProviderRequestSnapshot extends ProjectedSourceSnapshot {
  /** The effective prompt `ctx.getSystemPrompt()` reported for the observed request. */
  readonly systemPrompt: string;
  readonly inputsKey: string;
  /** The same inputs after the observed run settled and Pi fell back to its base prompt options. */
  readonly settledInputsKey?: string;
  readonly fields: ProviderRequestFields;
  /** Absent when the observed input lacks a safe replay, local history, or user-item origins. */
  readonly prefix?: {
    readonly boundary: string;
    readonly contextLength: number;
    readonly input: readonly JsonObject[];
    readonly contextual: readonly boolean[];
  };
}

function requestInputsKey(target: CapableModel, inputs: ProviderRequestInputs): string {
  const settings = Object.fromEntries(Object.entries(inputs.settings).filter(([key]) => !INTERFACE_ONLY_SETTINGS.has(key)));
  return JSON.stringify({ model: target.model, ...inputs, settings });
}

function fieldsIndependentOfSystemMessages({ instructions: _instructions, tools: _tools, ...fields }: ProviderRequestFields) {
  return fields;
}

function captureProviderRequest(
  context: ContextSnapshot, target: CapableModel, payload: unknown, inputs: ProviderRequestInputs, replayMissing: boolean,
): ProviderRequestSnapshot | undefined {
  if (!isObject(payload) || payload.model !== target.model.id ||
    !isObjectArray(payload.input)) return undefined;
  const { instructions, tools, reasoning, parallel_tool_calls, prompt_cache_key, prompt_cache_retention, prompt_cache_options, service_tier, text } = payload;
  const verbosity = isObject(text) ? text.verbosity : undefined;
  const format = isObject(text) ? text.format : undefined;
  const mode = isObject(prompt_cache_options) ? prompt_cache_options.mode : undefined;
  const ttl = isObject(prompt_cache_options) ? prompt_cache_options.ttl : undefined;
  if ((instructions !== undefined && typeof instructions !== "string") ||
    (tools !== undefined && (!Array.isArray(tools) || !tools.every(isObject))) ||
    (reasoning !== undefined && !isObject(reasoning)) ||
    (parallel_tool_calls !== undefined && typeof parallel_tool_calls !== "boolean") ||
    (format !== undefined && !isObject(format)) ||
    (prompt_cache_options !== undefined && !isObject(prompt_cache_options)) ||
    (mode !== undefined && typeof mode !== "string") || (ttl !== undefined && typeof ttl !== "string") ||
    (prompt_cache_key !== undefined && typeof prompt_cache_key !== "string") ||
    (prompt_cache_retention !== undefined && typeof prompt_cache_retention !== "string") ||
    (service_tier !== undefined && typeof service_tier !== "string") ||
    (text !== undefined && !isObject(text)) || (verbosity !== undefined && typeof verbosity !== "string")) return undefined;
  // Copy policy only: a diagnostic response ID or prewarm operation belongs to the observed request.
  const cachePolicy = mode !== undefined || ttl !== undefined ? { mode, ttl } : undefined;
  const independentFieldsOnly = replayMissing || payload.previous_response_id != null || payload.conversation != null ||
    payload.input.some((item) => item.type === "item_reference");
  const contextual = independentFieldsOnly ? undefined : contextUserItems(payload.input, userItemOrigins(context.messages));
  return {
    sessionId: context.sessionId, identity: context.identity, sourceFingerprints: context.sourceFingerprints,
    projectionOnlyFingerprints: context.projectionOnlyFingerprints,
    systemPrompt: inputs.systemPrompt, inputsKey: requestInputsKey(target, inputs),
    fields: structuredClone({ instructions, tools, reasoning, parallel_tool_calls, text, prompt_cache_key,
      prompt_cache_retention, prompt_cache_options: cachePolicy, service_tier }),
    prefix: contextual && contextual !== UNMATCHED_USER_ITEMS ? {
      boundary: `PI_CODEX_REQUEST_BOUNDARY_${randomUUID()}`, contextLength: context.messages.length,
      input: structuredClone(payload.input), contextual: payload.input.map((item) => contextual.has(item)),
    } : undefined,
  };
}

/** Marks the end of the transcript; Pi serializes request-level items after it. */
function transcriptEndBoundary(boundary: string): string {
  return `${boundary}_END`;
}

function boundaryIndex(input: readonly JsonObject[], text: string): number {
  const matches = input.flatMap((item, index) => item.role === "user" && Array.isArray(item.content) &&
    item.content.length === 1 && isObject(item.content[0]) && item.content[0].type === "input_text" &&
    item.content[0].text === text ? [index] : []);
  if (matches.length !== 1) throw new CodexCompactionProtocolError("Prepared request must contain exactly one of each snapshot boundary");
  return matches[0];
}

function piEffortUpdate(item: JsonObject | undefined): string | undefined {
  return item?.type === "configuration_update" && Object.keys(item).length === 2 &&
    isObject(item.reasoning) && Object.keys(item.reasoning).length === 1 &&
    typeof item.reasoning.effort === "string" ? item.reasoning.effort : undefined;
}

function configurationUpdates(input: readonly JsonObject[], end: number): number {
  let count = 0;
  for (let i = 0; i < end; i++) if (input[i].type === "configuration_update") count++;
  return count;
}

/** Replace the serialized prefix up to the private boundaries; never let a boundary reach the provider. */
export function applyProviderRequest(
  payload: CompactionPayload, target: CapableModel, snapshot: ProviderRequestSnapshot | undefined,
  contextItems: ReadonlySet<JsonObject>,
): { readonly payload: CompactionPayload; readonly contextual: readonly boolean[]; readonly requestTailLength: number } {
  const { input } = payload;
  // Without user-item provenance, exclude those items from plaintext retention.
  const hasOrigins = contextItems !== UNMATCHED_USER_ITEMS;
  const isContextual = hasOrigins ? (item: JsonObject) => contextItems.has(item) : isUserItem;
  const responses = RESPONSES_APIS.includes(target.model.api);
  const compatible = snapshot !== undefined && sameBackend(snapshot.identity, target.identity) &&
    sameModel(snapshot.identity, target.model) && payload.model === target.model.id;
  const prefix = snapshot?.prefix;
  if (!prefix) {
    return {
      payload: compatible ? { ...payload, ...structuredClone(snapshot.fields) } : payload,
      contextual: input.map(isContextual),
      requestTailLength: Number(responses && input.at(-1)?.type === "configuration_update"),
    };
  }
  const start = boundaryIndex(input, prefix.boundary);
  const end = boundaryIndex(input, transcriptEndBoundary(prefix.boundary));
  if (end < start) throw new CodexCompactionProtocolError("Prepared request reordered the snapshot boundaries");
  const suffix = input.slice(start + 1, end);
  const tail = input.slice(end + 1);
  const observed = prefix.input.at(-1);
  const observedEffort = responses ? piEffortUpdate(observed) : undefined;
  const kept = prefix.input.length - Number(observedEffort !== undefined);
  // Pi emits a historical update before assistant output. Codex Responses can then omit the trailing update.
  const movedEffort = responses && tail.length === 0 ? piEffortUpdate(suffix[0]) : undefined;
  const { compat } = target.model;
  const expectedUpdate = observedEffort !== undefined || (compat && "supportsMidConvoEffort" in compat && compat.supportsMidConvoEffort);
  const safeTail = movedEffort !== undefined && expectedUpdate ? observedEffort === movedEffort
    : tail.length === 0 ? observed?.type !== "configuration_update"
    : responses && tail.length === 1 && piEffortUpdate(tail[0]) !== undefined && observedEffort !== undefined;
  // A hook can append another update at the end. Removing it alone can leave the original behind.
  if (!compatible || !hasOrigins || !safeTail || ((observedEffort !== undefined || movedEffort !== undefined) &&
      configurationUpdates(prefix.input, kept) > configurationUpdates(input, start))) {
    const unmarked = [...input.slice(0, start), ...suffix, ...tail];
    return { payload: { ...payload, input: unmarked }, contextual: unmarked.map(isContextual), requestTailLength: tail.length };
  }
  const fresh = [...suffix, ...tail];
  return {
    payload: { ...payload, ...structuredClone(snapshot.fields), input: [...structuredClone(prefix.input.slice(0, kept)), ...fresh] },
    contextual: [...prefix.contextual.slice(0, kept), ...fresh.map(isContextual)],
    requestTailLength: tail.length,
  };
}

/** The snapshots that the latest ordinary request left for compaction. */
export interface RequestSnapshots {
  readonly promptOverride?: PromptOverride;
  readonly context?: ContextSnapshot;
  readonly providerRequest?: ProviderRequestSnapshot;
}

type PendingRequest =
  | { readonly stage: "context"; readonly source: SourceSnapshot }
  | { readonly stage: "projected"; readonly source: SourceSnapshot; readonly context: ContextSnapshot; readonly requiresReplay: boolean }
  | { readonly stage: "unmatched" };

interface TrackedSnapshots {
  promptOverride?: PromptOverride;
  pending?: PendingRequest;
  context?: ContextSnapshot;
  providerRequest?: ProviderRequestSnapshot;
}

type RunPrompt = { readonly sessionId: string } & (
  | { readonly options: Readonly<BuildSystemPromptOptions> }
  | { readonly forced: string | undefined }
);

/**
 * Follow one ordinary request through Pi's hooks: `context`, then `context_with_system`, then
 * `before_provider_request` for serialization, then the assistant's `message_end`.
 */
export class RequestSnapshotTracker {
  private state: TrackedSnapshots = {};
  private runPrompt?: RunPrompt;

  /** Forget every snapshot; a compaction that already started keeps the state it captured. */
  reset(): void {
    this.runPrompt = undefined;
    this.state = {};
  }

  /** Drop invalid snapshots while keeping an active request distinct from a prewarm without context. */
  discardSnapshots(): void {
    this.state = this.state.pending ? { pending: { stage: "unmatched" } } : {};
  }

  /** The live snapshots a compaction reads; later provider requests may still update them. */
  current(): RequestSnapshots {
    return this.state;
  }

  recordRunStart(sessionId: string, options: Readonly<BuildSystemPromptOptions>): void {
    // Pi shares the options across before_agent_start handlers and writes the forced text back there.
    this.runPrompt = { sessionId, options };
  }

  /** `context`: bind to canonical history independently of earlier request-local transformations. */
  recordContext(sessionId: string, target: CapableModel | undefined, canonical: () => readonly AgentMessage[]): void {
    const run = this.runPrompt;
    if (run && "options" in run) {
      this.runPrompt = run.sessionId === sessionId ? { sessionId, forced: run.options.forceSystemPrompt } : undefined;
    }
    this.state.pending = target ? {
      stage: "context",
      source: { sessionId, identity: target.identity, sourceFingerprints: canonical().map(fingerprintMessage) },
    } : { stage: "unmatched" };
  }

  /** `context_with_system`: bind the projection only while its canonical source and scope remain unchanged. */
  recordProjectedRequest(
    sessionId: string,
    target: CapableModel | undefined,
    canonical: () => AgentMessage[],
    checkpoint: () => CodexCheckpointDetails | undefined,
    projected: readonly AgentMessage[],
    requiresReplay: boolean,
  ): void {
    const pending = this.state.pending;
    if (!pending) return;
    this.state.pending = { stage: "unmatched" };
    if (pending.stage !== "context" || !target || !snapshotFor(pending.source, sessionId, target)) return;
    const messages = canonical();
    if (messages.length !== pending.source.sourceFingerprints.length || !matchesSourcePrefix(messages, pending.source)) return;
    const prior = checkpoint();
    const source = prior ? projectCheckpointRequest(messages, prior) : messages;
    if (source) this.state.pending = {
      stage: "projected", source: pending.source, context: captureContextSnapshot(sessionId, target, source, projected), requiresReplay,
    };
  }

  /** `before_provider_request`: record the effective prompt and publish the pending context. */
  recordProviderRequest(
    sessionId: string,
    target: CapableModel | undefined,
    canonical: () => AgentMessage[],
    systemPrompt: () => string,
    observation: () => { readonly payload: unknown; readonly inputs: ProviderRequestInputs; readonly replay: "applied" | "skipped" | "failed" },
  ): void {
    const pending = this.state.pending;
    // Pi's warmer can reuse the payload hook without starting a new context.
    if (!pending) return;
    this.state.providerRequest = undefined;
    this.state.promptOverride = undefined;
    const messages = target ? canonical() : undefined;
    // Strict-tool fallback can re-serialize a request without running the context hooks again.
    if (!target || !messages || pending.stage !== "projected" || !snapshotFor(pending.source, sessionId, target) ||
        messages.length !== pending.source.sourceFingerprints.length || !matchesSourcePrefix(messages, pending.source)) {
      this.state.pending = { stage: "unmatched" };
      this.state.context = undefined;
      return;
    }
    const run = this.runPrompt;
    const forced = run?.sessionId === sessionId && "forced" in run ? run.forced : undefined;
    if (forced !== undefined && forced === systemPrompt()) {
      const head = getCurrentSystemMessage(messages);
      this.state.promptOverride = { text: forced, sourcePrompt: head && getSystemMessageText(head) };
    }
    this.state.context = pending.context;
    const { payload, inputs, replay } = observation();
    const replayMissing = replay !== "applied" && (pending.requiresReplay || replay === "failed");
    this.state.providerRequest = captureProviderRequest(pending.context, target, payload, inputs, replayMissing);
  }

  endRequest(): void {
    this.state.pending = undefined;
  }

  /**
   * `agent_settled`: Pi drops the run's prompt options, so `ctx.getSystemPrompt()` reports the base prompt
   * until the next run. Accept that prompt for the run's last request only while every other input is unchanged;
   * the request prefix still comes from the transcript the snapshot's source fingerprints bind.
   */
  recordSettledRun(sessionId: string, target: CapableModel | undefined, inputs: () => ProviderRequestInputs): void {
    this.runPrompt = undefined;
    this.endRequest();
    if (!target) return;
    const snapshot = snapshotFor(this.state.providerRequest, sessionId, target);
    if (!snapshot || snapshot.settledInputsKey !== undefined) return;
    const settled = inputs();
    if (requestInputsKey(target, { ...settled, systemPrompt: snapshot.systemPrompt }) !== snapshot.inputsKey) return;
    this.state.providerRequest = { ...snapshot, settledInputsKey: requestInputsKey(target, settled) };
  }
}

/** Pi's internal declarations let the provider serialize historical grammar tool calls correctly. */
interface RequestDeclarations {
  readonly blockImages: boolean;
  readonly tools: () => Tool[];
}

// Match the SDK's request-time image blocking, including its deduplicated placeholders.
function withoutImages(messages: Message[]): Message[] {
  return messages.map((message) => {
    if ((message.role !== "user" && message.role !== "toolResult") || !Array.isArray(message.content) ||
        !message.content.some((part) => part.type === "image")) return message;
    const content = message.content
      .map((part) => part.type === "image" ? { type: "text" as const, text: BLOCKED_IMAGE_TEXT } : part)
      .filter((part, index, parts) => !(part.type === "text" && part.text === BLOCKED_IMAGE_TEXT && index > 0 &&
        parts[index - 1].type === "text" && (parts[index - 1] as { text: string }).text === BLOCKED_IMAGE_TEXT));
    return { ...message, content } as Message;
  });
}

/**
 * Build compaction's provider context from the current transcript and the snapshots bound to this
 * session, model, and backend. Preserve tool declarations for the request prefix and historical-call serialization.
 */
export function compactionRequest(
  snapshots: RequestSnapshots,
  sessionId: string,
  target: CapableModel,
  current: AgentMessage[],
  inputs: ProviderRequestInputs,
  declarations: RequestDeclarations,
): { readonly context: Context; readonly messages: AgentMessage[]; readonly providerRequest: ProviderRequestSnapshot | undefined } {
  const contextSnapshot = snapshotFor(snapshots.context, sessionId, target);
  const contextSuffix = contextSnapshot && matchingProjectionSuffix(current, contextSnapshot);
  const sampled = contextSnapshot && matchesSourcePrefix(current, contextSnapshot) ? snapshots.promptOverride : undefined;
  const forced = sampled && (inputs.systemPrompt === sampled.text || inputs.systemPrompt === sampled.sourcePrompt)
    ? sampled.text : undefined;
  const reused = reuseContextSnapshot(current, contextSnapshot, contextSuffix, forced);

  const snapshot = snapshotFor(snapshots.providerRequest, sessionId, target);
  const effectiveInputs = forced !== undefined && forced !== inputs.systemPrompt
    ? { ...inputs, systemPrompt: forced } : inputs;
  const key = requestInputsKey(target, effectiveInputs);
  const suffix = snapshot && matchingProjectionSuffix(current, snapshot);
  // A system delta can change the serialized history, instructions and tools on either side of the splice.
  const providerRequest = suffix && (snapshot.inputsKey === key || snapshot.settledInputsKey === key)
    ? suffix.some((message) => message.role === "system")
      ? { ...snapshot, prefix: undefined, fields: fieldsIndependentOfSystemMessages(snapshot.fields) }
      : snapshot
    : undefined;

  // The provider serializes the full transcript so grammar declarations and historical IDs keep their context.
  // Private user items mark the join and the transcript end; applyProviderRequest removes both,
  // replaces everything before the join, and keeps the request-level items Pi serializes after the end.
  const prefix = providerRequest?.prefix;
  let messages = reused;
  if (prefix) {
    const join = forced !== undefined && suffix ? reused.length - suffix.length : prefix.contextLength;
    messages = [
      ...reused.slice(0, join),
      { role: "user", content: prefix.boundary, timestamp: 0 },
      ...reused.slice(join),
      { role: "user", content: transcriptEndBoundary(prefix.boundary), timestamp: 0 },
    ];
  }
  const converted = convertToLlm(messages);
  const llmMessages = declarations.blockImages ? withoutImages(converted) : converted;
  if (llmMessages.some((message) => message.role === "system")) return { context: { messages: llmMessages }, messages, providerRequest };
  return {
    context: { systemPrompt: inputs.systemPrompt, messages: llmMessages, tools: declarations.tools() },
    messages,
    providerRequest,
  };
}
