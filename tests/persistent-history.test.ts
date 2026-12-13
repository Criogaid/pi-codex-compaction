import assert from "node:assert/strict";
import { test } from "node:test";
import codexCompaction from "../src/index.js";
import { isObject, isObjectArray, type JsonObject } from "../src/protocol.js";
import { astraModel, codexWebSocketPayload, isolateAgentConfig, sessionFixture, sseResponse, textEvents } from "./helpers.js";

isolateAgentConfig();
const start = Date.UTC(2026, 11, 10, 12);
const hour = 3_600_000;
const websocket = {
  settings: { transport: "websocket-cached" },
  serializePayload: codexWebSocketPayload,
} satisfies Partial<Parameters<typeof sessionFixture>[0]>;

function input(payload: JsonObject) {
  assert.ok(isObjectArray(payload.input));
  return payload.input;
}

function updates(items: JsonObject[]) {
  return items.flatMap((item) => item.type === "configuration_update" && isObject(item.reasoning) ? [item.reasoning.effort] : []);
}

test("Codex preserves each sampled prefix when enabling, continuing and restoring the selected effort", async (t) => {
  const f = await sessionFixture({ ...websocket, extensions: [codexCompaction], models: (base) => [astraModel(base)] });
  t.after(() => f.close());
  t.mock.timers.enable({ apis: ["Date"], now: start });
  await f.session.prompt("First task.");
  await f.session.prompt("/persistent");
  await f.session.prompt("Second task.");
  t.mock.timers.tick(2 * hour);
  await f.session.prompt("Third task.");
  f.session.setThinkingLevel("high");
  await f.session.prompt("/persistent");
  await f.session.prompt("Normal task.");
  await f.session.prompt("Another normal task.");
  await f.session.prompt("/persistent");
  await f.session.prompt("Resume persistent mode.");
  const frames = f.requests.map(({ payload }) => input(payload));
  assert.equal(frames.length, 6);
  for (const [i, frame] of frames.entries()) {
    const { reasoning } = f.requests[i].payload;
    assert.ok(isObject(reasoning));
    if (i > 0) assert.equal(reasoning.effort, "low");
    if (i) assert.deepEqual(frame.slice(0, frames[i - 1].length), frames[i - 1]);
  }
  assert.deepEqual(updates(frames[2]), ["low", "disabled"]);
  assert.deepEqual(updates(frames[4]), ["low", "disabled", "high"]);
  assert.deepEqual(updates(frames[5]), ["low", "disabled", "high", "disabled"]);
  const active = JSON.stringify(frames[2]);
  assert.equal(active.split("<persistent_mode>").length - 1, 1);
  assert.equal(active.split("<developer_instructions>").length - 1, 2);
  assert.match(active, /2026-12-11 12:00:00 UTC/);
  assert.match(active, /2026-12-11 14:00:00 UTC/);
  assert.equal(f.session.thinkingLevel, "high");
  assert.deepEqual(f.errors, []);
});

// With an unchanged Pi level the WebSocket adapter pins it and emits no per-output changes.
function pinnedLow(payload: Parameters<typeof codexWebSocketPayload>[0]) {
  return codexWebSocketPayload({
    ...payload, reasoning: { effort: "low" }, input: payload.input.filter((item) => item.type !== "configuration_update"),
  });
}

test("re-enabling after reload preserves the ordinary prefix without exposing historical clock executors", async (t) => {
  const f = await sessionFixture({
    settings: websocket.settings, serializePayload: pinnedLow, models: (base) => [astraModel(base)],
    extensions: [codexCompaction, (pi) => {
      pi.registerTool({ name: "sleep", label: "Sleep", description: "Another extension's tool.",
        parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }) });
    }],
  });
  t.after(() => f.close());
  await f.session.prompt("Start.");
  await f.session.prompt("/persistent");
  await f.session.prompt("Keep working.");
  await f.session.reload();
  await f.session.prompt("After reload.");
  await f.session.prompt("/persistent");
  await f.session.prompt("Continue.");
  const [ordinary, enabled] = f.requests.slice(-2).map(({ payload }) => input(payload));
  assert.deepEqual(enabled.slice(0, ordinary.length), ordinary);
  assert.doesNotMatch(JSON.stringify(ordinary), /curr_time|<persistent_mode>/);
  assert.match(JSON.stringify(ordinary), /Another extension's tool/);
  assert.deepEqual(updates(enabled.slice(ordinary.length)), ["disabled"]);
  assert.deepEqual(f.errors, []);
});

test("a registered clock from another extension stays visible even with the same declaration", async (t) => {
  const f = await sessionFixture({
    extensions: [(pi) => {
      pi.registerTool({ name: "curr_time", label: "Read time", description: "Return the current time in UTC.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        execute: async () => ({ content: [], details: {} }) });
    }, codexCompaction],
    settings: websocket.settings, serializePayload: pinnedLow, models: (base) => [astraModel(base)],
  });
  t.after(() => f.close());
  await f.session.prompt("First.");
  await f.session.prompt("/persistent");
  await f.session.prompt("Second.");
  const [first, second] = f.requests.map(({ payload }) => input(payload));
  assert.ok(first.some((item) => item.type === "additional_tools" && isObjectArray(item.tools) &&
    item.tools.some((tool) => tool.name === "curr_time")));
  assert.deepEqual(second.slice(0, first.length), first);
  assert.deepEqual(f.errors, []);
});

test("V2 after reload keeps local clock functions out of the transcript without a chat snapshot", async (t) => {
  let compacting = false;
  const f = await sessionFixture({
    extensions: [codexCompaction], models: (base) => [astraModel(base)], settings: websocket.settings,
    serializePayload: (payload) => compacting ? payload : pinnedLow(payload),
  });
  t.after(() => f.close());
  await f.session.prompt("Start. ".repeat(100));
  await f.session.prompt("/persistent");
  await f.session.prompt("Do more. ".repeat(100));
  await f.session.prompt("/persistent");
  await f.session.prompt("Finish. ".repeat(100));
  await f.session.reload();
  compacting = true;
  await f.session.compact();
  const v2 = f.requests.at(-1)?.payload;
  assert.ok(v2);
  assert.deepEqual(input(v2).at(-1), { type: "compaction_trigger" });
  assert.doesNotMatch(JSON.stringify(v2), /curr_time|duration_ms/);
  assert.deepEqual(f.errors, []);
});

test("Codex keeps a checkpoint and carried tasks in the prefix across tool, instruction and persistent changes", async (t) => {
  const task = "Resume the carried task.";
  const saved = "Keep the saved task too.";
  const update = "Follow the updated project instructions.";
  let compacting = false;
  const f = await sessionFixture({
    ...websocket, models: (base) => [astraModel(base)],
    serializePayload: (payload) => compacting ? payload : pinnedLow(payload),
    extensions: [codexCompaction, (pi) => {
      pi.on("context", ({ messages }) => {
        const summary = messages.findIndex((message) => message.role === "compactionSummary");
        if (summary < 0) return;
        messages.splice(summary + 1, 0, { role: "custom", customType: "tasks", content: task, display: false, timestamp: 1 });
        return { messages };
      });
      pi.on("before_agent_start", (event) => {
        if (!("prompt" in event) || event.prompt !== "Continue.") return;
        event.systemPromptOptions.sections.project = update;
        pi.registerTool({ name: "late_read", label: "Read", description: "Read the project.",
          parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }) });
        pi.setActiveTools([...new Set([...pi.getActiveTools(), "late_read"])]);
      });
    }],
  });
  t.after(() => f.close());
  for (let i = 0; i < 3; i++) await f.session.prompt(`Task ${i}. ${"Keep the project constraints. ".repeat(80)}`);
  compacting = true;
  await f.session.compact();
  compacting = false;
  await f.session.sendCustomMessage({ customType: "tasks", content: saved, display: false }, { triggerTurn: false });
  await f.session.prompt("Start.");
  await f.session.prompt("/persistent");
  await f.session.prompt("Continue.");
  await f.session.prompt("/persistent");
  await f.session.prompt("Finish.");
  const [first, enabled, disabled] = f.requests.slice(-3).map(({ payload }) => input(payload));
  assert.ok(first.some((item) => item.type === "compaction"));
  assert.ok(first.some((item) => JSON.stringify(item.content)?.includes(task)));
  assert.ok(first.some((item) => JSON.stringify(item.content)?.includes(saved)));
  assert.deepEqual(enabled.slice(0, first.length), first);
  assert.deepEqual(disabled.slice(0, enabled.length), enabled);
  const changes = enabled.slice(first.length);
  assert.ok(changes.some((item) => item.type === "additional_tools" && JSON.stringify(item.tools).includes("late_read")));
  assert.ok(changes.some((item) => item.role === "developer" && JSON.stringify(item.content)?.includes(update)));
  assert.deepEqual(updates(changes), ["disabled"]);
  assert.deepEqual(updates(disabled.slice(enabled.length)), ["low"]);
  assert.deepEqual(f.errors, []);
});

test("Codex reminds before sampling and refreshes only at the first request after each half day", async (t) => {
  const elapsed = [500, 500, 12 * hour - 1001, 1, 25 * hour, 1000];
  let step = 0;
  const statuses: string[] = [];
  const f = await sessionFixture({
    ...websocket, models: (base) => [astraModel(base)],
    extensions: [codexCompaction, (pi) => {
      pi.registerTool({ name: "wait_test", label: "Wait", description: "Advance the local clock.",
        parameters: { type: "object", properties: {} }, execute: async () => {
          t.mock.timers.tick(elapsed[step++]);
          return { content: [{ type: "text", text: "done" }], details: {} };
        } });
    }],
    respond() {
      if (step >= elapsed.length) return;
      const id = "resp_wait_" + step;
      const item = { type: "function_call", id: "fc_" + step, call_id: "wait_" + step,
        name: "wait_test", arguments: "{}", status: "completed" };
      return sseResponse([
        { type: "response.created", response: { id } },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id, status: "completed", output: [item],
          usage: { input_tokens: 200, output_tokens: 20, total_tokens: 220 } } },
      ]);
    },
  });
  t.after(() => f.close());
  await f.session.bindExtensions({ mode: "rpc", uiContext: {
    ...f.session.extensionRunner.getUIContext(),
    setStatus(key, value) { if (key === "codex-persistent" && value) statuses.push(value); },
  } });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  await f.session.prompt("/persistent");
  await f.session.prompt("Wait and verify.");
  const frames = f.requests.map(({ payload }) => input(payload));
  assert.equal(step, elapsed.length);
  assert.equal(frames.length, 7);
  for (let i = 1; i < frames.length; i++) assert.deepEqual(frames[i].slice(0, frames[i - 1].length), frames[i - 1]);
  const count = (item: string) => frames.map((frame) => JSON.stringify(frame).split(item).length - 1);
  assert.deepEqual(count("<current_time_reminder>"), [1, 1, 2, 3, 3, 4, 5]);
  assert.deepEqual(count("The task deadline is"), [1, 1, 1, 1, 2, 3, 3]);
  assert.match(JSON.stringify(frames[4]), /2026-12-12 00:00:00 UTC/);
  assert.match(JSON.stringify(frames[5]), /2026-12-13 01:00:00 UTC/);
  assert.equal(statuses.filter((text) => text === "Persistent · 24h 0m remaining").length, 3);
  assert.equal(statuses.at(-1), "Persistent");
  assert.deepEqual(f.errors, []);
});

test("a pinned WebSocket prefix survives streamed-only outputs and returns to Pi effort on disable", async (t) => {
  let number = 0;
  let compacting = false;
  const fixture = await sessionFixture({
    ...websocket, extensions: [codexCompaction], models: (base) => [astraModel(base)],
    settings: { ...websocket.settings, compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 1 } },
    serializePayload: (payload) => compacting ? payload : pinnedLow(payload),
    respond() {
      if (compacting) return;
      const events = textEvents(++number, "done");
      const terminal = events.at(-1)?.response;
      assert.ok(isObject(terminal));
      delete terminal.output;
      return sseResponse(events);
    },
  });
  t.after(() => fixture.close());
  await fixture.session.prompt("Before enabling.");
  await fixture.session.prompt("/persistent");
  await fixture.session.prompt("First persistent turn.");
  await fixture.session.prompt("Another persistent turn.");
  await fixture.session.prompt("/persistent");
  await fixture.session.prompt("Normal again.");
  const frames = fixture.requests.map(({ payload }) => input(payload));
  assert.equal(frames.length, 4);
  for (const { payload } of fixture.requests) assert.deepEqual(payload.reasoning, { effort: "low" });
  for (let i = 1; i < frames.length; i++) assert.deepEqual(frames[i].slice(0, frames[i - 1].length), frames[i - 1]);
  assert.deepEqual(updates(frames[3]), ["disabled", "low"]);
  compacting = true;
  await fixture.session.compact();
  const v2 = input(fixture.requests[4].payload);
  assert.equal(v2.at(-1)?.type, "compaction_trigger");
  assert.deepEqual(updates(v2), ["disabled", "low"]);
  assert.deepEqual(v2.slice(0, frames[3].length), frames[3]);
  assert.deepEqual(fixture.errors, []);
});

test("switching to SSE cannot replay the previous Codex route after disabling Persistent", async (t) => {
  const f = await sessionFixture({
    ...websocket, extensions: [codexCompaction], models: (base) => [astraModel(base)],
    serializePayload: (payload) => f.session.settingsManager.getTransport() === "sse" ? payload : codexWebSocketPayload(payload),
  });
  t.after(() => f.close());
  await f.session.prompt("/persistent");
  await f.session.prompt("Persistent task.");
  await f.session.prompt("/persistent");
  f.session.settingsManager.setTransport("sse");
  await f.session.prompt("Regular HTTP request.");
  const next = input(f.requests[1].payload);
  assert.doesNotMatch(JSON.stringify(next), /<persistent_mode>|current_time_reminder|curr_time/);
  assert.ok(!updates(next).includes("disabled"));
  assert.deepEqual(f.errors, []);
});
