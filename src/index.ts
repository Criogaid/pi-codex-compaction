// Own Pi lifecycle integration, active-session ownership, checkpoint replay hooks, and compaction orchestration.
import { resolve } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Tool } from "@earendil-works/pi-ai";
import {
  buildSessionProjection,
  convertToLlm,
  getAgentDir,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionBeforeCompactEvent,
  type SessionEntry,
  type SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { prepareRetention, userItemOrigins } from "./retention-input.ts";
import { buildReplacementHistory } from "./retention.ts";
import {
  capableModel,
  sameBackend,
  sameProvider,
  type CapableModel,
  type ProviderIdentity,
} from "./capability.ts";
import {
  type CheckpointResolution,
  type CodexCheckpointDetails,
  checkpointMarker,
  checkpointHistory,
  createCheckpointDetails,
  createLayeredCheckpointDetails,
  fallbackSummary,
  fingerprintMessage,
  keptMessages,
  parseCheckpointDetails,
  projectCheckpointRequest,
  projectCheckpointTranscript,
  prepareCheckpointLayer,
  resolveLatestCheckpoint,
  restoreSystemUpdates,
} from "./checkpoint.ts";
import { applyRequestReasoning, type ReasoningMode } from "./effort-updates.ts";
import { hideClockTools } from "./persistent-clock.ts";
import { registerPersistentCommand } from "./persistent-session.ts";
import { hasCheckpointMarker, type JsonObject, REMOTE_COMPACTION_PROTOCOL, rewriteCheckpointMarker, withoutInputImages } from "./protocol.ts";
import { applyCompactionHeaders, requestRemoteCompaction, RemoteCompactionTransientError } from "./remote.ts";
import { compactionRetryLimit } from "./remote-retry.ts";
import { requestFallbackCompaction, type FallbackCompactionRequest } from "./fallback.ts";
import {
  COMPACTION_SETTINGS_RELATIVE_PATH,
  DEFAULT_REASONING_EFFORT_UPDATES_ENABLED,
  loadCompactionSettings,
  type CompactionConfiguration,
  type CompactionSwitches,
} from "./fallback-settings.ts";
import { registerCompactionCommand } from "./fallback-command.ts";
import { compactionRequest, RequestSnapshotTracker, type ProviderRequestInputs, type RequestSnapshots } from "./request-snapshot.ts";
import { type TurnStateSlot, TurnStateTracker } from "./turn-state.ts";

const STATUS_KEY = "codex-compaction";
const COMPLETION_ENTRY_TYPE = "pi-codex-compaction-completed";
const INCOMPATIBLE_BACKEND_WARNING =
  "The active Codex checkpoint cannot replay on this provider backend; only its fallback marker and retained recent messages remain available.";
const OPAQUE_HISTORY_DROPPED_WARNING =
  "A text summary cannot read the encrypted history of the last V2 compaction, so this compaction drops it. To get it back, use /tree to return to a message before this compaction.";

interface CompletionEntryData {
  message: string;
  protocol: typeof REMOTE_COMPACTION_PROTOCOL;
  checkpointId: string;
}

function activeCheckpoint(ctx: ExtensionContext): CodexCheckpointDetails | undefined {
  const checkpoint = resolveLatestCheckpoint(ctx.sessionManager.getBranch());
  return checkpoint.state === "parsed" ? checkpoint.details : undefined;
}

async function compatibleIdentity(
  details: CodexCheckpointDetails,
  ctx: ExtensionContext,
  model = ctx.model,
): Promise<CapableModel | undefined> {
  if (!model || !sameProvider(details, model)) return undefined;
  // Resolve only endpoint identity here; Pi still owns authorization and request dispatch.
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
  if (!auth.ok) return undefined;
  const supported = capableModel(model, auth.baseUrl);
  return supported && sameBackend(details, supported.identity) ? supported : undefined;
}

function activeTools(pi: ExtensionAPI): Tool[] {
  const enabled = new Set(pi.getActiveTools());
  return pi
    .getAllTools()
    .filter((tool) => enabled.has(tool.name))
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
}

function providerRequestInputs(pi: ExtensionAPI, ctx: ExtensionContext): ProviderRequestInputs {
  return {
    systemPrompt: ctx.getSystemPrompt(), thinkingLevel: pi.getThinkingLevel(), settings: pi.getSettings(),
    activeTools: pi.getActiveTools(), tools: pi.getAllTools(),
  };
}

function projectBranch(branch: SessionEntry[]): SessionProjection {
  return buildSessionProjection(branch, branch.at(-1)?.id ?? null);
}

function canonicalMessages(branch: SessionEntry[]): AgentMessage[] {
  return projectBranch(branch).messages;
}

interface BranchSource {
  readonly length: number;
  readonly leafId: string | undefined;
  readonly projection: SessionProjection;
  readonly fingerprints: readonly string[];
}

function captureBranchSource(branch: SessionEntry[]): BranchSource {
  const projection = projectBranch(branch);
  return {
    length: branch.length,
    leafId: branch.at(-1)?.id,
    projection,
    fingerprints: convertToLlm(projection.messages).map(fingerprintMessage),
  };
}

function validateUnchangedBranch(branch: SessionEntry[], source: BranchSource): SessionProjection | undefined {
  if (branch.length < source.length) return undefined;
  // Append-only branch IDs establish ancestry. A new compaction may have the same summary but different details.
  if (source.length > 0 && branch[source.length - 1]?.id !== source.leafId) return undefined;
  if (branch.slice(source.length).some((entry) => entry.type === "compaction")) return undefined;
  const projection = projectBranch(branch);
  const visible = convertToLlm(projection.messages);
  return visible.length === source.fingerprints.length &&
    visible.every((message, index) => fingerprintMessage(message) === source.fingerprints[index])
    ? projection : undefined;
}

function projectCompactionMessages(
  messages: AgentMessage[],
  identity: ProviderIdentity,
  prior: CodexCheckpointDetails | undefined,
): AgentMessage[] {
  if (!prior) return messages;
  if (!sameProvider(prior, identity)) {
    throw new Error("The active opaque checkpoint belongs to a different provider backend");
  }
  const projected = projectCheckpointRequest(messages, prior);
  if (!projected) throw new Error("The previous opaque checkpoint could not be projected safely");
  return projected;
}

async function replayCheckpoint(payload: unknown, ctx: ExtensionContext, blockImages: boolean): Promise<JsonObject | undefined> {
  const checkpoint = activeCheckpoint(ctx);
  if (!checkpoint) return undefined;
  const marker = checkpointMarker(checkpoint.checkpointId);
  if (!hasCheckpointMarker(payload, marker)) return undefined;
  if (!await compatibleIdentity(checkpoint, ctx)) {
    throw new Error("The active opaque checkpoint no longer matches the resolved provider endpoint");
  }
  const history = checkpointHistory(checkpoint);
  return rewriteCheckpointMarker(payload, marker, blockImages ? withoutInputImages(history) : history);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class ConfiguredSummaryModelError extends Error {
  constructor(cause: unknown) {
    super(errorMessage(cause), { cause });
    this.name = "ConfiguredSummaryModelError";
  }
}

interface CompactionRun {
  readonly sessionId: string;
  readonly signal: AbortSignal;
  readonly reasoningMode: ReasoningMode;
  owned(): boolean;
  setStatus(message: string): void;
  summarize(
    input: Pick<FallbackCompactionRequest, "preparation" | "defaultModel">,
    remoteError: unknown,
  ): ReturnType<typeof requestFallbackCompaction>;
}

function notifyStopped(
  ctx: ExtensionContext,
  run: CompactionRun,
  error: unknown,
  fallbackHeadline = "Compaction stopped; previous history was preserved.",
) {
  if (run.owned() && ctx.hasUI) {
    const headline = error instanceof ConfiguredSummaryModelError
      ? "Configured summary model failed; compaction stopped."
      : fallbackHeadline;
    ctx.ui.notify(`${headline} ${errorMessage(error)}`, "error");
  }
  // Returning undefined would make Pi send the same context to the active chat model.
  return { cancel: true };
}

function createCompactionRun(
  pi: ExtensionAPI,
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  configuration: CompactionConfiguration,
  context: {
    readonly sessionId: string;
    readonly reasoningMode: ReasoningMode;
    readonly owned: () => boolean;
    readonly ownsStatus: () => boolean;
  },
): CompactionRun {
  const { sessionId, reasoningMode, owned, ownsStatus } = context;
  const { signal } = event;
  const setStatus = (message: string) => {
    if (ownsStatus()) ctx.ui.setStatus(STATUS_KEY, message);
  };
  return {
    sessionId,
    signal,
    reasoningMode,
    owned,
    setStatus,
    async summarize(input, remoteError) {
      // Validate lazily so unused malformed fallback settings never fail a remote compaction run.
      let summaryModel: CompactionConfiguration["summaryModel"];
      try {
        summaryModel = configuration.summaryModel;
      } catch (error) {
        throw new ConfiguredSummaryModelError(error);
      }
      let announced = false;
      try {
        return await requestFallbackCompaction({
          ...input,
          summaryModel,
          modelRegistry: ctx.modelRegistry,
          settings: pi.getSettings(),
          customInstructions: event.customInstructions,
          signal,
          sessionId,
          onPrepared: ({ model, thinkingLevel }) => {
            if (!owned()) throw new Error("Compaction session changed");
            if (announced) return;
            announced = true;
            setStatus("Pi fallback compaction...");
            if (!ctx.hasUI) return;
            if (remoteError !== undefined) {
              const target = summaryModel ? "the configured summary model" : "Pi compaction";
              ctx.ui.notify(`Codex remote compaction failed; using ${target}. ${errorMessage(remoteError)}`, "warning");
            }
            ctx.ui.notify(`Using Pi text compaction with ${model.provider}/${model.id} (${thinkingLevel}).`, "info");
          },
        });
      } catch (error) {
        throw summaryModel && owned() ? new ConfiguredSummaryModelError(error) : error;
      }
    },
  };
}

async function compactFallback(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  run: CompactionRun,
  remoteError: unknown,
) {
  try {
    if (!run.owned()) return { cancel: true };
    // Native prepareCompaction reads entry.summary (the recovery placeholder). Updating event.preparation
    // lets Pi's native compaction keep its starting model and before_provider_headers hook while carrying
    // a v2 layer's plain text forward for both native and configured-model summaries.
    const checkpoint = remoteError === undefined ? resolveLatestCheckpoint(event.branchEntries) : undefined;
    if (checkpoint?.state === "parsed") {
      if (checkpoint.details.version === 2) event.preparation.previousSummary = checkpoint.details.textSummary;
      if (ctx.hasUI) ctx.ui.notify(OPAQUE_HISTORY_DROPPED_WARNING, "warning");
    }
    const result = await run.summarize({ preparation: event.preparation }, remoteError);
    if (!run.owned()) return { cancel: true };
    if (!result && remoteError !== undefined && ctx.hasUI) {
      ctx.ui.notify(`Codex remote compaction failed; using Pi compaction. ${errorMessage(remoteError)}`, "warning");
    }
    return result;
  } catch (error) {
    return notifyStopped(ctx, run, error, "Compaction stopped.");
  }
}

async function recoverLayeredCheckpoint(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  run: CompactionRun,
  remoteError: RemoteCompactionTransientError,
  prior: CodexCheckpointDetails,
  selection: NonNullable<FallbackCompactionRequest["defaultModel"]>,
  source: BranchSource,
) {
  if (!run.owned()) return { cancel: true };
  const { firstKeptEntryId } = event.preparation;
  const messagesToSummarize = prepareCheckpointLayer(source.projection, firstKeptEntryId, prior);
  if (convertToLlm(messagesToSummarize).length === 0) {
    throw new Error(`No messages after the active checkpoint need summarization (${errorMessage(remoteError)})`, {
      cause: remoteError,
    });
  }
  const result = await run.summarize({
    defaultModel: selection,
    preparation: {
      ...event.preparation,
      messagesToSummarize,
      turnPrefixMessages: [],
      isSplitTurn: false,
      previousSummary: prior.textSummary,
      // Do not leak old file operations through Pi's appended file list.
      fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
    },
  }, remoteError);
  if (!run.owned()) return { cancel: true };
  if (!result) throw new Error("Layered compaction did not produce a summary");
  if (!await compatibleIdentity(prior, ctx, selection.model)) {
    throw new Error("The opaque checkpoint backend changed during layered compaction");
  }
  if (!run.owned()) return { cancel: true };
  // Revalidate branch ancestry and model-visible messages after the asynchronous summary request.
  const projection = validateUnchangedBranch(ctx.sessionManager.getBranch(), source);
  if (!projection) {
    throw new Error("The layered compaction source changed");
  }
  const details = createLayeredCheckpointDetails(
    prior,
    keptMessages(projection, firstKeptEntryId),
    result.compaction.summary,
  );
  return { compaction: { ...result.compaction, summary: fallbackSummary(details.checkpointId), details } };
}

async function recoverAfterRemoteFailure(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  run: CompactionRun,
  supported: CapableModel,
  reasoning: ReturnType<ExtensionAPI["getThinkingLevel"]>,
  checkpoint: CheckpointResolution | undefined,
  source: BranchSource | undefined,
  error: unknown,
) {
  if (!run.owned()) return { cancel: true };
  // A failure during checkpoint resolution cannot establish that native fallback is safe.
  if (checkpoint?.state === "none") return compactFallback(event, ctx, run, error);
  if (checkpoint?.state !== "parsed" || !source || !(error instanceof RemoteCompactionTransientError) ||
      !await compatibleIdentity(checkpoint.details, ctx, supported.model)) {
    return notifyStopped(
      ctx,
      run,
      new Error("The failed remote request is not eligible for safe layered recovery", { cause: error }),
    );
  }
  try {
    return await recoverLayeredCheckpoint(event, ctx, run, error, checkpoint.details, {
      model: supported.model,
      thinkingLevel: reasoning,
    }, source);
  } catch (failure) {
    return notifyStopped(ctx, run, failure);
  }
}

async function compactRemotely(
  pi: ExtensionAPI,
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  run: CompactionRun,
  supported: CapableModel,
  snapshots: RequestSnapshots,
  turnState: TurnStateSlot,
) {
  const { sessionId, signal } = run;
  const reasoning = pi.getThinkingLevel();
  const settings = pi.getSettings();
  let checkpoint: CheckpointResolution | undefined;
  let source: BranchSource | undefined;
  let announced = false;
  run.setStatus("Codex remote compaction...");
  try {
    if (!run.owned()) return { cancel: true };
    checkpoint = resolveLatestCheckpoint(event.branchEntries);
    if (checkpoint.state === "invalid") {
      throw new Error("The previous checkpoint format is invalid or unsupported");
    }
    source = captureBranchSource(event.branchEntries);
    if (event.customInstructions?.trim() && ctx.hasUI) {
      ctx.ui.notify("Codex Remote Compaction V2 does not accept custom instructions; they are ignored.", "warning");
    }
    const prior = checkpoint.state === "parsed" ? checkpoint.details : undefined;
    const currentMessages = projectCompactionMessages(source.projection.messages, supported.identity, prior);
    const request = compactionRequest(snapshots, sessionId, supported, currentMessages, providerRequestInputs(pi, ctx), {
      blockImages: settings.images?.blockImages ?? false,
      tools: () => activeTools(pi),
    });
    const connection = SettingsManager.inMemory({
      transport: settings.transport, websocketConnectTimeoutMs: settings.websocketConnectTimeoutMs,
    });
    const response = await requestRemoteCompaction({
      modelRegistry: ctx.modelRegistry,
      model: supported.model,
      context: request.context,
      userItemOrigins: userItemOrigins(request.messages),
      providerRequest: request.providerRequest,
      turnState,
      reasoning,
      sessionId,
      transport: connection.getTransport(),
      websocketConnectTimeoutMs: connection.getWebSocketConnectTimeoutMs(),
      thinkingBudgets: settings.thinkingBudgets,
      blockImages: settings.images?.blockImages ?? false,
      reasoningMode: run.reasoningMode,
      maxRetries: compactionRetryLimit(event, settings.retry?.provider?.maxRetries),
      maxRetryDelayMs: settings.retry?.provider?.maxRetryDelayMs,
      signal,
      onPrepared: () => {
        if (!run.owned()) throw new Error("Compaction session changed");
        // Each V2 attempt prepares the payload again; announce the compaction once.
        if (announced) return;
        announced = true;
        if (ctx.hasUI) ctx.ui.notify(
          `Starting Codex Remote Compaction V2 for ${supported.identity.provider}/${supported.identity.modelId}.`,
          "info",
        );
      },
      priorCheckpoint: prior
        ? {
            identity: prior,
            marker: checkpointMarker(prior.checkpointId),
            replacementHistory: checkpointHistory(prior),
            contextualFrom: prior.replacementHistory.length,
          }
        : undefined,
    });
    if (!run.owned()) return { cancel: true };
    const projection = validateUnchangedBranch(ctx.sessionManager.getBranch(), source);
    if (!projection) {
      if (ctx.hasUI) {
        ctx.ui.notify("Session history changed during V2 compaction; compaction cancelled and current history preserved.", "warning");
      }
      return { cancel: true };
    }
    const retention = prepareRetention(response.promptInput, signal, response);
    const replacementHistory = buildReplacementHistory(retention, response.item);
    const details = createCheckpointDetails({
      identity: response.identity,
      replacementHistory,
      keptMessages: keptMessages(projection, event.preparation.firstKeptEntryId),
    });
    return {
      compaction: {
        summary: fallbackSummary(details.checkpointId),
        firstKeptEntryId: event.preparation.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
        usage: response.usage,
        details,
      },
    };
  } catch (error) {
    return recoverAfterRemoteFailure(event, ctx, run, supported, reasoning, checkpoint, source, error);
  }
}

export default function codexCompaction(pi: ExtensionAPI): void {
  const compactionSettingsPath = resolve(getAgentDir(), COMPACTION_SETTINGS_RELATIVE_PATH);
  let switches: Promise<CompactionSwitches> | undefined;
  const readSwitches = async (ctx: ExtensionContext): Promise<CompactionSwitches> => {
    try {
      return (await loadCompactionSettings(compactionSettingsPath)).configuration;
    } catch (error) {
      if (ctx.hasUI) ctx.ui.notify(`Could not read compaction settings; Codex reasoning effort updates are Off. ${errorMessage(error)}`, "warning");
      return { remoteCompactionEnabled: false, reasoningEffortUpdatesEnabled: DEFAULT_REASONING_EFFORT_UPDATES_ENABLED };
    }
  };
  // Publish reads before awaiting them so a later menu save cannot be overwritten by an older read.
  const currentSwitches = (ctx: ExtensionContext) => switches ??= readSwitches(ctx);
  registerCompactionCommand(pi, compactionSettingsPath, (saved) => { switches = Promise.resolve(saved); });
  const persistent = registerPersistentCommand(pi);
  const warnings = new Set<string>();
  const snapshots = new RequestSnapshotTracker();
  const turnState = new TurnStateTracker();
  let latestRun = 0;
  let live = true;
  const warnOnce = (ctx: ExtensionContext, key: string, message: string) => {
    const scoped = `${ctx.sessionManager.getSessionId()}:${key}`;
    if (warnings.has(scoped)) return;
    warnings.add(scoped);
    if (ctx.hasUI) ctx.ui.notify(message, "warning");
  };

  pi.registerEntryRenderer<CompletionEntryData>(
    COMPLETION_ENTRY_TYPE,
    (entry, _options, theme) => {
      const message = entry.data?.message;
      return typeof message === "string"
        ? new Text(theme.fg("success", message), 1, 0)
        : undefined;
    },
  );

  pi.on("session_start", async (_event, ctx) => {
    warnings.clear();
    snapshots.reset();
    turnState.reset();
    persistent.reset();
    await (switches = readSwitches(ctx));
  });

  pi.on("session_before_compact", async (event, ctx) => {
    if (!live) return { cancel: true };
    const runNumber = ++latestRun;
    const sessionId = ctx.sessionManager.getSessionId();
    const { signal } = event;
    const sameSession = () => live && ctx.sessionManager.getSessionId() === sessionId;
    const ownsStatus = () => runNumber === latestRun && sameSession();
    // A model switch leaves the run on its starting model, as in Pi's compaction.
    const owned = () => !signal.aborted && sameSession();
    try {
      const requestSnapshots = snapshots.current();
      const supported = capableModel(ctx.model);
      // Capture before the awaits below: a model switch while settings load replaces the turn's slot.
      const compactionTurnState = turnState.compactionSlot(sessionId, supported);
      const timedRequest = persistent.forRequest(ctx)?.compactionRequest();
      if (!owned()) return { cancel: true };
      const active = currentSwitches(ctx);
      let configuration: CompactionConfiguration;
      try {
        configuration = (await loadCompactionSettings(compactionSettingsPath)).configuration;
      } catch (error) {
        if (owned() && ctx.hasUI) {
          ctx.ui.notify(`Could not read compaction settings; compaction stopped. ${errorMessage(error)}`, "error");
        }
        return { cancel: true };
      }
      const reasoningMode = timedRequest ?? ((await active).reasoningEffortUpdatesEnabled ? "codex" : "pi");
      if (!owned()) return { cancel: true };

      const run = createCompactionRun(pi, event, ctx, configuration, {
        sessionId,
        reasoningMode,
        owned,
        ownsStatus,
      });

      const result = configuration.remoteCompactionEnabled && supported
        ? await compactRemotely(pi, event, ctx, run, supported, requestSnapshots, compactionTurnState)
        : await compactFallback(event, ctx, run, undefined);
      return owned() ? result : { cancel: true };
    } finally {
      if (ownsStatus()) ctx.ui.setStatus(STATUS_KEY, undefined);
    }
  });

  pi.on("session_compact", async (event, ctx) => {
    const details = event.fromExtension ? parseCheckpointDetails(event.compactionEntry.details) : undefined;
    persistent.afterCompaction(details, ctx);
    if (!details) return;
    pi.appendEntry<CompletionEntryData>(COMPLETION_ENTRY_TYPE, {
      message: details.version === 2
        ? `Layered text fallback completed for ${details.provider}/${details.modelId}.`
        : `Codex Remote Compaction V2 completed for ${details.provider}/${details.modelId}.`,
      protocol: REMOTE_COMPACTION_PROTOCOL,
      checkpointId: details.checkpointId,
    });
    // The model may have switched to another backend while compaction ran.
    if (await compatibleIdentity(details, ctx)) return;
    warnOnce(ctx, `${details.checkpointId}:backend`, INCOMPATIBLE_BACKEND_WARNING);
  });

  pi.on("before_agent_start", (event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    snapshots.recordRunStart(sessionId, event.systemPromptOptions);
    turnState.startTurn(sessionId, capableModel(ctx.model));
  });

  pi.on("agent_start", (_event, ctx) => {
    turnState.ensureTurn(ctx.sessionManager.getSessionId(), capableModel(ctx.model));
  });

  pi.on("before_provider_headers", async (event, ctx) => {
    const target = capableModel(ctx.model);
    const { transport } = pi.getSettings();
    // Pi's built-in Responses adapter ignores transport and always uses HTTP.
    // Only an extension-supplied stream can open a socket for this API.
    if (target?.transport === "provider" && transport !== "sse") {
      const { provider, api } = target.model;
      const registered = ctx.modelRegistry.getRegisteredProviderConfig(provider);
      const custom = (registered?.api === api && registered.streamSimple) || ctx.modelRegistry.getRegisteredNativeProvider(provider);
      if (custom && (await currentSwitches(ctx)).remoteCompactionEnabled) applyCompactionHeaders(event.headers, target.model.headers);
    }
    turnState.applyToHeaders(ctx.sessionManager.getSessionId(), target, transport, event.headers);
  });

  pi.on("after_provider_response", (event) => {
    turnState.observeResponse(event.status, event.headers);
  });

  // A streaming cache refresh reuses the real request's callbacks and could start another 24-hour task.
  pi.on("cache_warming_decision", () => {
    if (persistent.current?.enabled && persistent.current.requesting) return { action: "stop" };
  });

  pi.on("context", (_event, ctx) => {
    persistent.forRequest(ctx)?.beginRequest();
    turnState.beginRequest(ctx.sessionManager.getSessionId(), capableModel(ctx.model));
    snapshots.recordContext(ctx.sessionManager.getSessionId(), capableModel(ctx.model), () => canonicalMessages(ctx.sessionManager.getBranch()));
  });

  // Pi runs every extension's `context` handlers first, so none of them sees the marker and load order cannot
  // change the projection. Later `context_with_system` handlers still see and can change it.
  pi.on("context_with_system", async (event, ctx) => {
    let messages: AgentMessage[] | undefined;
    let canonical: AgentMessage[] | undefined;
    const getCanonical = () => canonical ??= canonicalMessages(ctx.sessionManager.getBranch());
    const target = capableModel(ctx.model);
    const compat = target?.model.compat;
    const request = compat && "supportsMidConvoSystemMessages" in compat && compat.supportsMidConvoSystemMessages &&
      event.messages.some((message) => message.role === "custom")
      ? restoreSystemUpdates(event.messages, getCanonical()) : event.messages;
    const checkpoint = activeCheckpoint(ctx);
    if (checkpoint && await compatibleIdentity(checkpoint, ctx)) {
      messages = projectCheckpointTranscript(request, getCanonical(), checkpoint);
      if (!messages) {
        snapshots.discardSnapshots();
        warnOnce(ctx, `${checkpoint.checkpointId}:projection`,
          "The active Codex checkpoint no longer matches this request's retained messages, so its opaque history is not replayed.");
      }
    }
    const transcript = messages ?? request;
    snapshots.recordProjectedRequest(
      ctx.sessionManager.getSessionId(),
      target,
      getCanonical,
      () => activeCheckpoint(ctx),
      transcript,
      messages !== undefined,
    );
    const projected = hideClockTools(transcript, () => pi.getAllTools());
    return projected === event.messages ? undefined : { messages: projected };
  });

  pi.on("before_provider_request", async (event, ctx) => {
    let replay: "applied" | "skipped" | "failed" = "failed";
    try {
      const active = currentSwitches(ctx);
      const timedRequest = persistent.current?.request(event.payload);
      const payload = await replayCheckpoint(event.payload, ctx, pi.getSettings().images?.blockImages ?? false);
      replay = payload === undefined ? "skipped" : "applied";
      // Apply the same reasoning policy to the expanded chat and V2 histories.
      const mode = timedRequest ?? ((await active).reasoningEffortUpdatesEnabled ? "codex" : "pi");
      const rewritten = applyRequestReasoning(payload ?? event.payload, ctx.model?.api, mode);
      return rewritten === event.payload ? undefined : rewritten;
    } finally {
      // Pi continues the ordinary request after a hook throws, so publish this turn even on replay failure.
      try {
        snapshots.recordProviderRequest(
          ctx.sessionManager.getSessionId(),
          capableModel(ctx.model),
          () => canonicalMessages(ctx.sessionManager.getBranch()),
          () => ctx.getSystemPrompt(),
          () => ({ payload: event.payload, inputs: providerRequestInputs(pi, ctx), replay }),
        );
      } catch (error) {
        warnOnce(ctx, "request-snapshot", `Could not record the provider request snapshot. ${errorMessage(error)}`);
      }
    }
  });

  pi.on("message_end", (event) => {
    if (event.message.role !== "assistant") return;
    snapshots.endRequest();
    turnState.endRequest();
    persistent.current?.endRequest(event.message);
  });

  pi.on("agent_settled", (_event, ctx) => {
    turnState.reset();
    persistent.current?.settle();
    snapshots.recordSettledRun(ctx.sessionManager.getSessionId(), capableModel(ctx.model), () => providerRequestInputs(pi, ctx));
  });

  pi.on("model_select", async (event, ctx) => {
    persistent.select(event.model, ctx);
    turnState.selectModel(ctx.sessionManager.getSessionId(), capableModel(event.model));
    const checkpoint = activeCheckpoint(ctx);
    if (!checkpoint || await compatibleIdentity(checkpoint, ctx, event.model)) return;
    warnOnce(ctx, `${checkpoint.checkpointId}:${event.model.provider}:${event.model.id}`, INCOMPATIBLE_BACKEND_WARNING);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    live = false;
    warnings.clear();
    snapshots.reset();
    turnState.reset();
    persistent.reset();
    ctx.ui.setStatus(STATUS_KEY, undefined);
  });
}
