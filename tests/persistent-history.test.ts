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
    // The WebSocket adapter pins the initial effort and sends only changes. Pi's
    // selected level stays low throughout, so its own transcript has no changes.
    serializePayload: (payload) => compacting ? payload : codexWebSocketPayload({
      ...payload, reasoning: { effort: "low" }, input: payload.input.filter((item) => item.type !== "configuration_update"),
    }),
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
