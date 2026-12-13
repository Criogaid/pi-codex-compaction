import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { FooterComponent, initTheme, type ExtensionUIContext, type ReadonlyFooterDataProvider } from "@earendil-works/pi-coding-agent";
import { Container, ProcessTerminal, stripTerminalSequences, TuiAltScreen, TuiMainScreen, visibleWidth, type Component } from "@earendil-works/pi-tui";
import codexCompaction from "../src/index.js";
import { astraModel, isolateAgentConfig, sessionFixture, sseResponse, textEvents } from "./helpers.js";

isolateAgentConfig();
initTheme("dark");

const statusKey = "codex-persistent";
const wide = 120;
const modelLabel = "gpt-6.3-astra • ";
const activeLabel = `${modelLabel}Persistent`;
const countdownLabel = `${activeLabel} · 23h 42m remaining`;
const start = Date.UTC(2026, 11, 10, 12);

async function bindTerminal(fixture: Awaited<ReturnType<typeof sessionFixture>>, fullscreen: boolean) {
  const terminal = new ProcessTerminal();
  terminal.hideCursor = () => {};
  terminal.write = () => {};
  const tui = fullscreen ? new TuiAltScreen(terminal, false) : new TuiMainScreen(terminal, false);
  const footer = new Container();
  const widgets = new Container();
  tui.addChild(widgets);
  tui.addChild(footer);
  const statuses = new Map([["another-extension", "Another status"]]);
  const footerData: ReadonlyFooterDataProvider = {
    getGitBranch: () => "fixture-branch",
    getExtensionStatuses: () => statuses,
    getAvailableProviderCount: () => 2,
    onBranchChange: () => () => {},
  };
  const native = new FooterComponent(fixture.session, footerData);
  footer.addChild(native);
  let custom: (Component & { dispose?(): void }) | undefined;
  const baseUI = fixture.session.extensionRunner.getUIContext();
  const ui: ExtensionUIContext = {
    ...baseUI,
    get theme() { return baseUI.theme; },
    setStatus(key, value) {
      if (value === undefined) statuses.delete(key);
      else statuses.set(key, value);
    },
    setWidget(_key, content) {
      widgets.clear();
      if (typeof content === "function") widgets.addChild(content(tui, ui.theme));
    },
    setFooter(factory) {
      // Match InteractiveMode's order so the factory cannot see the detached native footer.
      custom?.dispose?.();
      footer.clear();
      custom = factory?.(tui, ui.theme, footerData);
      footer.addChild(custom ?? native);
    },
  };
  await fixture.session.bindExtensions({ mode: "tui", uiContext: ui, onError: (error) => fixture.errors.push(error.error) });
  return { tui, ui, native, footer, widgets, statuses };
}

async function startFixture(t: TestContext, options: Pick<Parameters<typeof sessionFixture>[0], "extensions" | "respond">) {
  const fixture = await sessionFixture({ ...options, models: (base) => [astraModel(base)] });
  t.after(() => fixture.close());
  fixture.session.setThinkingLevel("xhigh");
  assert.equal(fixture.session.thinkingLevel, "xhigh");
  return fixture;
}

test("persistent replaces the native thinking label while a task is running", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: start });
  let capture: (() => void) | undefined;
  const fixture = await startFixture(t, {
    extensions: [codexCompaction, (pi) => {
      pi.on("message_end", ({ message }) => { if (message.role === "assistant") capture?.(); });
    }],
    respond() {
      if (fixture.requests.length !== 2) return;
      const [created, ...events] = textEvents(2, "Persistent reply.");
      const item = { type: "reasoning_deadline", id: "rd_1", deadline: new Date(start + (23 * 60 + 42) * 60_000).toISOString() };
      return sseResponse([created, { type: "response.output_item.done", output_index: 1, item }, ...events]);
    },
  });
  const { tui, native, footer, widgets, statuses } = await bindTerminal(fixture, true);
  await fixture.session.prompt("Seed footer usage.");
  const nativeWide = native.render(wide);
  assert.ok(stripTerminalSequences(nativeWide[1]).endsWith(`(openai) ${modelLabel}xhigh`));

  await fixture.session.prompt("/persistent");
  assert.ok(stripTerminalSequences(tui.render(wide)[1]).endsWith(`(openai) ${activeLabel}`));
  assert.deepEqual(widgets.children, []);
  assert.equal(statuses.has(statusKey), false);

  const duringTask: { width: number; rendered: string[]; native: string[] }[] = [];
  capture = () => {
    const left = stripTerminalSequences(native.render(wide)[1]).split(/ {2,}/)[0];
    const narrow = visibleWidth(left) + 2 + visibleWidth(activeLabel);
    for (const width of [wide, narrow + 7, narrow, 8]) {
      duringTask.push({ width, rendered: tui.render(width), native: native.render(width) });
    }
  };
  await fixture.session.prompt("Run a persistent task.");
  assert.equal(duringTask.length, 4);
  const [full, partial, narrow, tiny] = duringTask;
  assert.ok(stripTerminalSequences(full.rendered[1]).endsWith(`(openai) ${countdownLabel}`));
  assert.ok(stripTerminalSequences(partial.rendered[1]).endsWith(activeLabel));
  assert.ok(stripTerminalSequences(narrow.rendered[1]).endsWith(activeLabel));
  assert.deepEqual(tiny.rendered, tiny.native);
  for (const { width, rendered, native: ordinary } of duringTask) {
    assert.equal(rendered[0], ordinary[0]);
    assert.equal(rendered[2], ordinary[2]);
    assert.ok(rendered.every((line) => visibleWidth(line) <= width));
  }
  assert.equal(stripTerminalSequences(full.rendered[1]).split(/ {2,}/)[0], stripTerminalSequences(full.native[1]).split(/ {2,}/)[0]);
  assert.equal(fixture.session.thinkingLevel, "xhigh");

  await fixture.session.prompt("/persistent");
  assert.equal(footer.children[0], native);
  assert.deepEqual(tui.render(wide), native.render(wide));
  assert.equal(statuses.has(statusKey), false);
  assert.deepEqual(fixture.errors, []);
});

test("persistent preserves custom footers and uses extension status while they own the slot", async (t) => {
  const fixture = await startFixture(t, { extensions: [codexCompaction] });
  const { tui, ui, native, footer, statuses } = await bindTerminal(fixture, false);
  let customDisposals = 0;
  const custom = { render: () => ["Custom footer"], invalidate() {}, dispose() { customDisposals++; } };
  ui.setFooter(() => custom);

  await fixture.session.prompt("/persistent");
  assert.equal(statuses.get(statusKey), "Persistent");
  assert.deepEqual(tui.render(wide), ["Custom footer"]);
  await fixture.session.prompt("/persistent");
  assert.equal(statuses.has(statusKey), false);
  assert.equal(customDisposals, 0);

  ui.setFooter(undefined);
  await fixture.session.prompt("/persistent");
  assert.ok(stripTerminalSequences(tui.render(wide)[1]).endsWith(activeLabel));
  ui.setFooter(() => custom);
  assert.equal(statuses.get(statusKey), "Persistent");
  await fixture.session.prompt("/persistent");
  assert.equal(footer.children[0], custom);
  assert.equal(statuses.has(statusKey), false);
  assert.equal(customDisposals, 1);
  ui.setFooter(undefined);
  assert.equal(footer.children[0], native);
  assert.equal(statuses.get("another-extension"), "Another status");
  assert.deepEqual(fixture.errors, []);
});
