import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import codexCompaction from "../src/index.js";
import { isObjectArray } from "../src/protocol.js";
import { astraModel, codexWebSocketPayload, isolateAgentConfig, sessionFixture, sseResponse } from "./helpers.js";

isolateAgentConfig();

function clockCall(name: "curr_time" | "sleep", args: object, index: number) {
  return {
    type: "function_call", id: `fc_${index}`, call_id: `call_${index}`, namespace: "clock", name,
    arguments: JSON.stringify(args), status: "completed",
  };
}

async function clockFixture(t: TestContext, calls: ReturnType<typeof clockCall>[], beforeCalls?: () => Promise<void>) {
  let sent = false;
  const fixture = await sessionFixture({
    extensions: [codexCompaction], models: (base) => [astraModel(base)],
    settings: { transport: "websocket-cached" },
    serializePayload: codexWebSocketPayload,
    async respond() {
      if (sent) return;
      sent = true;
      await beforeCalls?.();
      return sseResponse([
        { type: "response.created", response: { id: "resp_clock" } },
        ...calls.map((item, output_index) => ({ type: "response.output_item.done", output_index, item })),
        { type: "response.completed", response: { id: "resp_clock", status: "completed", output: calls,
          usage: { input_tokens: 500, output_tokens: 20, total_tokens: 520 } } },
      ]);
    },
  });
  t.after(() => fixture.close());
  await fixture.session.prompt("/persistent");
  return fixture;
}

type ClockFixture = Awaited<ReturnType<typeof clockFixture>>;

function clockResults({ session }: ClockFixture) {
  return session.messages.filter((message) => message.role === "toolResult").map((message) => ({
    name: message.toolName, isError: message.isError,
    text: message.content.map((part) => part.type === "text" ? part.text : "").join("\n"),
  }));
}

async function duringSleep(fixture: ClockFixture, action: () => Promise<unknown>) {
  const started = Promise.withResolvers<void>();
  const unsubscribe = fixture.session.subscribe((event) => {
    if (event.type === "tool_execution_start" && event.toolName === "sleep") started.resolve();
  });
  try {
    const prompt = fixture.session.prompt("Wait for me.");
    assert.equal(await Promise.race([started.promise.then(() => "started"), prompt.then(() => "finished")]), "started");
    // Pi emits the start event before validating and executing the tool.
    await setImmediate();
    await action();
    await prompt;
  } finally {
    unsubscribe();
  }
}

test("the local clock namespace reads UTC and reports measured sleep time", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 10, 12, 34, 56, 789) });
  const fixture = await clockFixture(t, [clockCall("curr_time", {}, 0), clockCall("sleep", { duration_ms: 30 }, 1)]);
  await fixture.session.prompt("Check the time and wait briefly.");

  const { input, tools } = fixture.requests[0].payload;
  assert.ok(isObjectArray(input));
  const declaration = input.find((item) => item.type === "additional_tools" && item.role === "developer");
  assert.ok(declaration && isObjectArray(declaration.tools));
  const namespace = declaration.tools.find((tool) => tool.type === "namespace" && tool.name === "clock");
  assert.ok(namespace && isObjectArray(namespace.tools));
  assert.deepEqual(namespace.tools.map(({ type, name }) => [type, name]).sort(), [["function", "curr_time"], ["function", "sleep"]]);
  assert.ok(tools === undefined || isObjectArray(tools) && !tools.some((tool) =>
    tool.name === "curr_time" || tool.name === "sleep" || tool.name === "clock" || tool.type === "clock"));

  const results = clockResults(fixture);
  assert.deepEqual(results.map(({ name, isError }) => [name, isError]), [["curr_time", false], ["sleep", false]]);
  assert.equal(results[0].text, "It is 2026-12-10 12:34:56 UTC.");
  const elapsed = /^Wall time: (\d+\.\d{4}) seconds\nSleep completed\.$/.exec(results[1].text);
  assert.ok(elapsed, results[1].text);
  assert.ok(Number(elapsed[1]) >= 0.015, results[1].text);
  assert.deepEqual(fixture.errors, []);
});

test("sleep rejects invalid durations", async (t) => {
  const invalid = [0, 43_200_001, 1.5, "1", null];
  const fixture = await clockFixture(t, invalid.map((duration_ms, index) => clockCall("sleep", { duration_ms }, index)), async () => {
    // Keep the test bounded even if the upper-bound validation regresses.
    await fixture.session.steer("Continue after testing the arguments.");
  });
  await fixture.session.prompt("Check sleep argument validation.");
  const results = clockResults(fixture);
  assert.equal(results.length, invalid.length);
  for (const result of results) {
    assert.equal(result.isError, true);
    assert.match(result.text, /duration_ms/);
  }
  assert.deepEqual(fixture.errors, []);
});

const steeringMethods = {
  "session.steer": (session: ClockFixture["session"], text: string) => session.steer(text),
  "session.prompt": (session: ClockFixture["session"], text: string) => session.prompt(text, { streamingBehavior: "steer" }),
};

for (const [method, steer] of Object.entries(steeringMethods)) {
  test(`${method} interrupts a sleep in progress and delivers steering to the model`, async (t) => {
    const fixture = await clockFixture(t, [clockCall("sleep", { duration_ms: 2000 }, 0)]);
    await duringSleep(fixture, () => steer(fixture.session, "Stop waiting and continue."));
    const [result] = clockResults(fixture);
    assert.equal(result.isError, false);
    assert.match(result.text, /^Wall time: \d+\.\d{4} seconds\nSleep interrupted by new input\.$/);
    assert.match(JSON.stringify(fixture.requests[1].payload.input), /Stop waiting and continue\./);
    assert.deepEqual(fixture.errors, []);
  });
}

test("sleep notices steering already queued before the model finishes issuing the call", async (t) => {
  const fixture = await clockFixture(t, [clockCall("sleep", { duration_ms: 2000 }, 0)], async () => {
    assert.equal(await fixture.session.steer("Already waiting in the queue."), "queued");
  });
  await fixture.session.prompt("Wait unless there is queued input.");
  const [result] = clockResults(fixture);
  assert.equal(result.isError, false);
  assert.match(result.text, /^Wall time: \d+\.\d{4} seconds\nSleep interrupted by new input\.$/);
  assert.match(JSON.stringify(fixture.requests[1].payload.input), /Already waiting in the queue\./);
  assert.deepEqual(fixture.errors, []);
});

test("cancelling the session aborts sleep and leaves it ready for the next prompt", async (t) => {
  const fixture = await clockFixture(t, [clockCall("sleep", { duration_ms: 2000 }, 0)]);
  await duringSleep(fixture, () => fixture.session.abort());
  const [result] = clockResults(fixture);
  assert.equal(result.isError, true);
  assert.match(result.text, /abort/i);
  assert.equal(fixture.requests.length, 1);
  await fixture.session.prompt("Resume with a new request.");
  assert.equal(fixture.requests.length, 2);
  assert.deepEqual(fixture.errors, []);
});

test("a deferred follow-up does not interrupt sleep or repeatedly wake the tool loop", async (t) => {
  const fixture = await clockFixture(t, [clockCall("sleep", { duration_ms: 40 }, 0)], async () => {
    assert.equal(await fixture.session.followUp("Use this after the task."), "queued");
  });
  await fixture.session.prompt("Wait first.");
  assert.match(clockResults(fixture)[0].text, /Sleep completed/);
  assert.doesNotMatch(JSON.stringify(fixture.requests[1].payload.input), /Use this after the task/);
  assert.match(JSON.stringify(fixture.requests[2].payload.input), /Use this after the task/);
  assert.deepEqual(fixture.errors, []);
});

test("a follow-up queued during sleep waits for the current task to finish", async (t) => {
  const fixture = await clockFixture(t, [clockCall("sleep", { duration_ms: 60 }, 0)]);
  await duringSleep(fixture, () => fixture.session.followUp("Keep waiting for now."));
  assert.match(clockResults(fixture)[0].text, /Sleep completed/);
  assert.deepEqual(fixture.errors, []);
});
