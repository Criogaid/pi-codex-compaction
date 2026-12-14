import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { beforeEach, test } from "node:test";
import type { Model, Provider } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { getKeybindings } from "@earendil-works/pi-tui";
import { registerCompactionCommand } from "../src/fallback-command.js";
import { COMPACTION_SETTINGS_RELATIVE_PATH } from "../src/fallback-settings.js";
import { isolateAgentConfig, testRegistry } from "./helpers.js";

const settingsPath = join(isolateAgentConfig(), COMPACTION_SETTINGS_RELATIVE_PATH);
const settingsDirectory = dirname(settingsPath);
const model: Model<"openai-responses"> = {
  id: "cheap/model", name: "Cheap model", provider: "cheap", api: "openai-responses",
  baseUrl: "https://example.test/v1", reasoning: true, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 10_000,
};
const currentSettings = '\uFEFF{\r\n  "version": 2,\r\n  "summaryModel": {"provider":"cheap","model":"cheap/model","thinkingLevel":"low"}\r\n}\r\n';
type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
type Choice = string | undefined | ((options: readonly string[]) => Promise<string | undefined>);
const firstChoice: Choice = async (options) => options[0];
const modelChoice: Choice = async (options) => options[2];
const availableModelChoice: Choice = async (options) => options[1];

beforeEach(() => rm(settingsDirectory, { recursive: true, force: true }));

async function writeSettings(text = currentSettings) {
  await mkdir(settingsDirectory, { recursive: true });
  await writeFile(settingsPath, text);
}

async function fixture(choices: readonly Choice[], availableModel: Model<"openai-responses"> = model, hasUI = true, additionalModels: readonly Model<"openai-responses">[] = []) {
  const commands = new Map<string, Command>();
  const effortChanges: boolean[] = [];
  const pi = {
    registerCommand(name: string, command: Command) { commands.set(name, command); },
  } as ExtensionAPI;
  registerCompactionCommand(pi, settingsPath, ({ reasoningEffortUpdatesEnabled }) => effortChanges.push(reasoningEffortUpdatesEnabled));
  const rejectCompletion = () => { throw new Error("The settings command must not request a completion"); };
  const provider: Provider<"openai-responses"> = {
    id: "cheap", name: "Cheap provider", baseUrl: model.baseUrl, auth: {} as Provider["auth"],
    getModels: () => [availableModel, ...additionalModels],
    stream: rejectCompletion, streamSimple: rejectCompletion,
  };
  const registry = await testRegistry(provider);
  await registry.refresh({ allowNetwork: false });
  const dialogs: Array<{ title: string; options: string[] }> = [];
  const notices: Array<{ message: string; level: string | undefined }> = [];
  const remaining = [...choices];
  const ctx = {
    hasUI, modelRegistry: registry, model: { ...model, id: "chat-model" }, thinkingLevel: "off",
    ui: {
      async input() { return ""; },
      async select(title: string, options: string[]) {
        dialogs.push({ title, options });
        const choice = remaining.shift();
        return typeof choice === "function" ? choice(options) : choice;
      },
      notify(message: string, level?: string) { notices.push({ message, level }); },
    },
  } as unknown as ExtensionCommandContext;
  const command = commands.get("codex-compaction");
  assert.ok(command);
  return { ctx, dialogs, notices, effortChanges, run: (args = "") => command.handler(args, ctx) };
}

test("the command saves an available model and its supported thinking level without changing the chat model", async () => {
  const current = await fixture([modelChoice, availableModelChoice, "high"]);
  const chatModel = current.ctx.model;
  await current.run();
  assert.deepEqual(current.dialogs[0].options, [
    "Remote Compaction V2: On", "Codex reasoning effort updates: Off", "Summary model: Chat model",
  ]);
  assert.equal(current.dialogs[1].options[0], "Use the chat model");
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
    version: 2, remoteCompaction: { enabled: true }, reasoningEffortUpdates: { enabled: false }, summaryModel: { provider: model.provider, model: model.id, thinkingLevel: "high" },
  });
  assert.equal(current.ctx.model, chatModel);
  assert.equal(current.ctx.thinkingLevel, "off");
  assert.ok(current.notices.some((notice) => notice.level === "info"));
  assert.deepEqual(await readdir(settingsDirectory), ["config.json"]);
});

for (const stage of ["action", "model", "thinking"] as const) {
  test(`cancelling the ${stage} selector preserves existing settings byte for byte`, async () => {
    await writeSettings();
    const choices = stage === "action" ? [undefined] : stage === "model" ? [modelChoice, undefined] : [modelChoice, availableModelChoice, undefined];
    const current = await fixture(choices);
    await current.run();
    assert.equal(await readFile(settingsPath, "utf8"), currentSettings);
    assert.deepEqual(current.notices, []);
  });
}

test("cancelling an unconfigured command creates no configuration file", async () => {
  const current = await fixture([modelChoice, availableModelChoice, undefined]);
  await current.run();
  await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
});

test("choosing the chat model clears the summary model without changing V2", async () => {
  await writeSettings();
  const current = await fixture([modelChoice, firstChoice]);
  await current.run();
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
    version: 2, remoteCompaction: { enabled: true }, reasoningEffortUpdates: { enabled: false },
  });
  assert.equal(current.dialogs.length, 2);
});

test("choosing the chat model without prior settings saves no separate summary model", async () => {
  const current = await fixture([modelChoice, firstChoice]);
  await current.run();
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
    version: 2, remoteCompaction: { enabled: true }, reasoningEffortUpdates: { enabled: false },
  });
  assert.equal(current.dialogs.length, 2);
});

test("configuring a summary model migrates an enabled model-less v1 configuration", async () => {
  await writeSettings(JSON.stringify({ version: 1, fallback: { enabled: true } }));
  const current = await fixture([modelChoice, availableModelChoice, "high"]);
  await current.run();
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
    version: 2, remoteCompaction: { enabled: true }, reasoningEffortUpdates: { enabled: false }, summaryModel: { provider: model.provider, model: model.id, thinkingLevel: "high" },
  });
});

test("choosing a summary model replaces a disabled legacy selection", async () => {
  await writeSettings(JSON.stringify({ version: 1, fallback: { enabled: false, provider: "removed", model: "old", thinkingLevel: "low" } }));
  const current = await fixture([modelChoice, availableModelChoice, "high"]);
  await current.run();
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
    version: 2, remoteCompaction: { enabled: true }, reasoningEffortUpdates: { enabled: false }, summaryModel: { provider: model.provider, model: model.id, thinkingLevel: "high" },
  });
});

test("a settings action outside the offered choices cannot be saved", async () => {
  await writeSettings();
  const current = await fixture(["unlisted action"]);
  await current.run();
  assert.equal(await readFile(settingsPath, "utf8"), currentSettings);
  assert.equal(current.notices[0].level, "error");
});

test("only off is offered for a model without reasoning", async () => {
  const current = await fixture([modelChoice, availableModelChoice, firstChoice], { ...model, reasoning: false });
  await current.run();
  assert.deepEqual(current.dialogs[2].options, ["off"]);
  assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).summaryModel.thinkingLevel, "off");
});

test("a thinking level outside the offered choices cannot be saved", async () => {
  const current = await fixture([modelChoice, availableModelChoice, "high"], { ...model, reasoning: false });
  await current.run();
  await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
  assert.equal(current.notices[0].level, "error");
});

test("a model outside the offered choices cannot be saved", async () => {
  const current = await fixture([modelChoice, "unlisted model"]);
  await current.run();
  await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
  assert.equal(current.notices[0].level, "error");
});

test("an unavailable saved model can be replaced without being used for authentication or completion", async () => {
  await writeSettings(JSON.stringify({ version: 2, summaryModel: { provider: "removed", model: "old", thinkingLevel: "high" } }));
  const current = await fixture([modelChoice, availableModelChoice, "off"]);
  await current.run();
  assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).summaryModel.provider, model.provider);
});

test("external edits made during the menu are preserved and reported as a conflict", async () => {
  await writeSettings();
  const replacement = JSON.stringify({ version: 2, summaryModel: { provider: "other", model: "changed", thinkingLevel: "off" } });
  const current = await fixture([modelChoice, availableModelChoice, async () => {
    await writeFile(settingsPath, replacement);
    return "high";
  }]);
  await current.run();
  assert.equal(await readFile(settingsPath, "utf8"), replacement);

  assert.equal(current.notices[0].level, "error");
  assert.deepEqual(await readdir(settingsDirectory), ["config.json"]);
});

test("a newly created configuration is not overwritten by an older unconfigured menu", async () => {
  const current = await fixture([modelChoice, availableModelChoice, async () => {
    await writeSettings();
    return "high";
  }]);
  await current.run();
  assert.equal(await readFile(settingsPath, "utf8"), currentSettings);
  assert.equal(current.notices[0].level, "error");
});

test("malformed configuration is not overwritten or echoed to the UI", async () => {
  const secret = "private-invalid-configuration";
  await writeSettings(secret);
  const current = await fixture([modelChoice, availableModelChoice, "high"]);
  await current.run();
  assert.equal(await readFile(settingsPath, "utf8"), secret);
  assert.deepEqual(current.dialogs, []);
  assert.equal(current.notices[0].level, "error");
  assert.doesNotMatch(current.notices[0].message, /private-invalid-configuration/);
});

test("headless invocation leaves settings untouched", async () => {
  const current = await fixture([], model, false);
  await current.run();
  assert.deepEqual(current.dialogs, []);
  await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
  assert.equal(current.notices[0].level, "warning");
});

test("unexpected arguments leave settings unchanged", async () => {
  const current = await fixture([]);
  await current.run("unexpected");
  assert.deepEqual(current.dialogs, []);
  assert.equal(current.notices[0].level, "error");
  await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
});

test("an atomic settings update does not replace a symbolic link", async (t) => {
  await mkdir(settingsDirectory, { recursive: true });
  const target = join(settingsDirectory, "target.json");
  await writeFile(target, currentSettings);
  try {
    await symlink(target, settingsPath);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EPERM") {
      t.skip("Creating file symlinks requires platform privileges");
      return;
    }
    throw error;
  }
  const current = await fixture([modelChoice, availableModelChoice, "high"]);
  await current.run();
  assert.equal(await readFile(target, "utf8"), currentSettings);
  assert.equal(current.notices[0].level, "error");
  assert.deepEqual(await readdir(settingsDirectory), ["config.json", "target.json"]);
});

type CustomFactory = Parameters<ExtensionCommandContext["ui"]["custom"]>[0];

function driveTui(current: Awaited<ReturnType<typeof fixture>>, screens: readonly (readonly string[])[]) {
  initTheme("dark", false);
  current.ctx.mode = "tui";
  const remaining = [...screens];
  current.ctx.ui.custom = async <T>(factory: (tui: Parameters<CustomFactory>[0], theme: Parameters<CustomFactory>[1], keys: Parameters<CustomFactory>[2], done: (result: T) => void) => ReturnType<CustomFactory>): Promise<T> => {
    const result = Promise.withResolvers<T>();
    // Supply only the host surface used by these real Pi widgets; no terminal is started.
    const component = await factory(
      { requestRender() {} } as Parameters<CustomFactory>[0],
      {} as Parameters<CustomFactory>[1],
      getKeybindings() as Parameters<CustomFactory>[2],
      result.resolve,
    );
    const keys = remaining.shift();
    assert.ok(keys, "Unexpected extra screen");
    for (const key of keys) {
      component.render(80);
      component.render(1_000);
      component.handleInput?.(key);
    }
    component.render(32);
    component.dispose?.();
    return result.promise;
  };
}

test("TUI keeps the summary row selected after choosing a model and then the chat model", async () => {
  await writeSettings();
  const current = await fixture(["high"]);
  driveTui(current, [["\u001b[B", "\u001b[B", "\r"], ["\u001b[B", "\r"], ["\r"], ["\r"], ["\u001b"]]);
  await current.run();
  assert.equal(current.notices.length, 2);
  assert.equal(current.dialogs.length, 1);
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
    version: 2, remoteCompaction: { enabled: true }, reasoningEffortUpdates: { enabled: false },
  });
});

test("TUI fuzzy search filters summary models by name", async () => {
  const current = await fixture(["high"], model, true, [{ ...model, id: "aaa-unrelated", name: "Unrelated" }]);
  driveTui(current, [["\u001b[B", "\u001b[B", "\r"], ["CheapModel", "\u001b[B", "\r"], ["\u001b"]]);
  await current.run();
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
    version: 2, remoteCompaction: { enabled: true }, reasoningEffortUpdates: { enabled: false }, summaryModel: { provider: model.provider, model: model.id, thinkingLevel: "high" },
  });
});

test("TUI model selector forwards PageDown and PageUp without resetting the selection", async () => {
  const extraModels = Array.from({ length: 12 }, (_, index) => ({
    ...model,
    id: `model-${String(index + 1).padStart(2, "0")}`,
    name: `Model ${String(index + 1).padStart(2, "0")}`,
  }));
  const current = await fixture(["high", "low"], extraModels[0], true, extraModels.slice(1));
  driveTui(current, [
    ["\u001b[B", "\u001b[B", "\r"],
    ["\u001b[6~", "\r"],
    ["\r"],
    ["\u001b[6~", "\u001b[6~", "\u001b[5~", "\r"],
    ["\u001b"],
  ]);
  await current.run();
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
    version: 2,
    remoteCompaction: { enabled: true },
    reasoningEffortUpdates: { enabled: false },
    summaryModel: { provider: model.provider, model: "model-02", thinkingLevel: "low" },
  });
  assert.match(current.notices[0]?.message ?? "", /cheap\/model-10 \(high\)/);
  assert.match(current.notices[1]?.message ?? "", /cheap\/model-02 \(low\)/);
});

test("TUI model selector keeps the selection on non-editing keys", async () => {
  const extraModels = [
    { ...model, id: "model-01", name: "Model 01" },
    { ...model, id: "model-02", name: "Model 02" },
  ];
  const current = await fixture(["high"], extraModels[0], true, extraModels.slice(1));
  driveTui(current, [
    ["\u001b[B", "\u001b[B", "\r"],
    ["\u001b[B", "\u001b[B", "\u001b[D", "\u001b[C", "\u007f", "\r"],
    ["\u001b"],
  ]);
  await current.run();
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
    version: 2,
    remoteCompaction: { enabled: true },
    reasoningEffortUpdates: { enabled: false },
    summaryModel: { provider: model.provider, model: "model-02", thinkingLevel: "high" },
  });
});

test("TUI cancelling an unmatched search leaves settings unchanged", async () => {
  const current = await fixture([]);
  driveTui(current, [["\u001b[B", "\u001b[B", "\r"], ["no-such-model", "\u001b"], ["\u001b"]]);
  await current.run();
  await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
  assert.deepEqual(current.notices, []);
});

test("RPC model search filters the offered choices", async () => {
  const current = await fixture([modelChoice, undefined]);
  current.ctx.ui.input = async () => "no-such-model";
  await current.run();
  assert.deepEqual(current.dialogs[1].options, ["Use the chat model"]);
  await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
});

test("RPC V2 toggle saves the switch and preserves the summary model", async () => {
  await writeSettings();
  const current = await fixture([firstChoice]);
  await current.run();
  assert.equal(current.dialogs.length, 1);
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
    version: 2, remoteCompaction: { enabled: false }, reasoningEffortUpdates: { enabled: false },
    summaryModel: { provider: model.provider, model: model.id, thinkingLevel: "low" },
  });

  const enabled = await fixture([firstChoice]);
  await enabled.run();
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
    version: 2, remoteCompaction: { enabled: true }, reasoningEffortUpdates: { enabled: false },
    summaryModel: { provider: model.provider, model: model.id, thinkingLevel: "low" },
  });
});

test("TUI V2 Enter toggles twice on the same row without opening a secondary screen", async () => {
  await writeSettings();
  const current = await fixture([]);
  driveTui(current, [["\r"], ["\r"], ["\u001b"]]);
  await current.run();
  assert.equal(current.notices.length, 2);


  assert.equal(current.dialogs.length, 0);
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
    version: 2, remoteCompaction: { enabled: true }, reasoningEffortUpdates: { enabled: false }, summaryModel: { provider: model.provider, model: model.id, thinkingLevel: "low" },
  });
});

test("changing the summary model preserves the V2 off switch", async () => {
  await writeSettings(JSON.stringify({ version: 2, remoteCompaction: { enabled: false } }));
  const current = await fixture([modelChoice, availableModelChoice, "high"]);
  await current.run();
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
    version: 2, remoteCompaction: { enabled: false }, reasoningEffortUpdates: { enabled: false },
    summaryModel: { provider: model.provider, model: model.id, thinkingLevel: "high" },
  });
});

test("choosing the chat model preserves the V2 off switch", async () => {
  await writeSettings(JSON.stringify({ version: 2, remoteCompaction: { enabled: false }, summaryModel: { provider: model.provider, model: model.id, thinkingLevel: "low" } }));
  const current = await fixture([modelChoice, firstChoice]);
  await current.run();
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
    version: 2, remoteCompaction: { enabled: false }, reasoningEffortUpdates: { enabled: false },
  });
});

test("V2 switch saves reject intervening edits without replacing the new settings", async () => {
  await writeSettings();
  const edited = JSON.stringify({ version: 2, remoteCompaction: { enabled: false }, summaryModel: { provider: "edited", model: "new-model", thinkingLevel: "off" } });
  const current = await fixture([async (options) => {
    await writeFile(settingsPath, edited);
    return options[0];
  }]);
  await current.run();
  assert.equal(await readFile(settingsPath, "utf8"), edited);
  assert.equal(current.notices[0].level, "error");

  assert.deepEqual(await readdir(settingsDirectory), ["config.json"]);
});

test("an invalid V2 switch prevents menu edits without exposing file contents", async () => {
  const invalid = JSON.stringify({ version: 2, remoteCompaction: { enabled: "private-file-value" } });
  await writeSettings(invalid);
  const current = await fixture([modelChoice]);
  await current.run();
  assert.equal(await readFile(settingsPath, "utf8"), invalid);
  assert.equal(current.dialogs.length, 0);
  assert.equal(current.notices[0].level, "error");
  assert.doesNotMatch(current.notices[0].message, /private-file-value/);
});

const invalidSummary = { provider: "x" };
const invalidSummarySettings = `\uFEFF{\r\n  "version": 2,\r\n  "summaryModel": ${JSON.stringify(invalidSummary)}\r\n}\r\n`;
test("RPC opens an invalid summary-model menu and leaves cancellation unchanged", async () => {
  await writeSettings(invalidSummarySettings);
  const current = await fixture([undefined]);
  await current.run();
  assert.equal(current.dialogs.length, 1);
  assert.equal(current.dialogs[0].options.length, 3);
  assert.match(current.dialogs[0].options[2], /Summary model.*Invalid/);
  assert.deepEqual(current.notices, []);
  assert.equal(await readFile(settingsPath, "utf8"), invalidSummarySettings);
});

test("TUI opens an invalid summary-model menu and leaves cancellation unchanged", async () => {
  await writeSettings(invalidSummarySettings);
  const current = await fixture([]);
  driveTui(current, [["\u001b[B", "\u001b[B", "\u001b"]]);
  await current.run();
  assert.deepEqual(current.notices, []);
  assert.equal(await readFile(settingsPath, "utf8"), invalidSummarySettings);
});

for (const mode of ["rpc", "tui"] as const) {
  for (const enabled of [true, false]) {
    test(`${mode} toggles V2 from ${enabled} while preserving the invalid summary model`, async () => {
      await writeSettings(JSON.stringify({ version: 2, remoteCompaction: { enabled }, summaryModel: invalidSummary }));
      const current = await fixture(mode === "rpc" ? [firstChoice] : []);
      if (mode === "tui") driveTui(current, [["\r"], ["\u001b[B", "\u001b"]]);
      await current.run();
      assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
        version: 2, remoteCompaction: { enabled: !enabled }, reasoningEffortUpdates: { enabled: false }, summaryModel: invalidSummary,
      });
      assert.equal(current.notices.length, 1);
      assert.equal(current.notices[0].level, "info");
    });
  }

  test(`${mode} clears an invalid summary model and keeps the selected row open in TUI`, async () => {
    await writeSettings(invalidSummarySettings);
    const current = await fixture(mode === "rpc" ? [modelChoice, firstChoice] : []);
    if (mode === "tui") driveTui(current, [["\u001b[B", "\u001b[B", "\r"], ["\r"], ["\r"], ["\u001b"], ["\u001b"]]);
    await current.run();
    assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
      version: 2, remoteCompaction: { enabled: true }, reasoningEffortUpdates: { enabled: false },
    });
    assert.deepEqual(await readdir(settingsDirectory), ["config.json"]);
    assert.deepEqual(current.notices.map((notice) => notice.level), ["info"]);
  });

  test(`${mode} replaces an invalid summary model while preserving V2 Off`, async () => {
    await writeSettings(JSON.stringify({ version: 2, remoteCompaction: { enabled: false }, summaryModel: invalidSummary }));
    const current = await fixture(mode === "rpc" ? [modelChoice, availableModelChoice, "high"] : ["high"]);
    if (mode === "tui") driveTui(current, [["\u001b[B", "\u001b[B", "\r"], ["CheapModel", "\u001b[B", "\r"], ["\u001b"]]);
    await current.run();
    assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
      version: 2, remoteCompaction: { enabled: false }, reasoningEffortUpdates: { enabled: false },
      summaryModel: { provider: model.provider, model: model.id, thinkingLevel: "high" },
    });
    assert.equal(current.notices.length, 1);
    assert.equal(current.notices[0].level, "info");
  });

  test(`${mode} toggling V2 migrates a valid legacy fallback to the summary model`, async () => {
    await writeSettings(JSON.stringify({ version: 1, fallback: { enabled: true, provider: model.provider, model: model.id, thinkingLevel: "low" } }));
    const current = await fixture(mode === "rpc" ? [firstChoice] : []);
    if (mode === "tui") driveTui(current, [["\r"], ["\u001b"]]);
    await current.run();
    assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
      version: 2, remoteCompaction: { enabled: false }, reasoningEffortUpdates: { enabled: false },
      summaryModel: { provider: model.provider, model: model.id, thinkingLevel: "low" },
    });
    assert.equal(current.notices[0].level, "info");
  });
}

test("TUI effort switch toggles on the same row, preserves other settings, and reports each value", async () => {
  await writeSettings(JSON.stringify({
    version: 2, remoteCompaction: { enabled: false }, summaryModel: invalidSummary,
  }));
  const current = await fixture([]);
  driveTui(current, [["\u001b[B", "\r"], ["\r"], ["\r"], ["\u001b"]]);
  await current.run();
  assert.deepEqual(current.effortChanges, [true, false, true]);
  assert.deepEqual(current.notices, [
    { message: "Codex reasoning effort updates are On for chat requests and V2.", level: "info" },
    { message: "Codex reasoning effort updates are Off in this extension.", level: "info" },
    { message: "Codex reasoning effort updates are On for chat requests and V2.", level: "info" },
  ]);
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
    version: 2, remoteCompaction: { enabled: false }, reasoningEffortUpdates: { enabled: true }, summaryModel: invalidSummary,
  });
});

test("RPC V2 switch preserves enabled effort updates and reports the saved effort value", async () => {
  await writeSettings(JSON.stringify({ version: 2, reasoningEffortUpdates: { enabled: true } }));
  const current = await fixture([firstChoice]);
  await current.run();
  assert.deepEqual(current.dialogs[0]?.options, [
    "Remote Compaction V2: On", "Codex reasoning effort updates: On", "Summary model: Chat model",
  ]);
  assert.deepEqual(current.effortChanges, [true]);
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
    version: 2, remoteCompaction: { enabled: false }, reasoningEffortUpdates: { enabled: true },
  });
});
