import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import codexCompaction from "../src/index.js";
import { isObject, type JsonObject } from "../src/protocol.js";
import { astraModel, isolateAgentConfig, sessionFixture } from "./helpers.js";

isolateAgentConfig();

async function observeUI(fixture: Awaited<ReturnType<typeof sessionFixture>>) {
  const statuses = new Map<string, string | undefined>();
  const notices: { message: string; level: string | undefined }[] = [];
  await fixture.session.bindExtensions({ mode: "rpc", uiContext: {
    ...fixture.session.extensionRunner.getUIContext(),
    setStatus(key, value) { statuses.set(key, value); },
    notify(message, level) { notices.push({ message, level }); },
  } });
  return { statuses, notices };
}

function persistentStatus(statuses: Map<string, string | undefined>) {
  return [...statuses].filter(([key]) => /persistent/i.test(key));
}

function deadline(payload: JsonObject | undefined): unknown {
  const reasoning = payload?.reasoning;
  if (!isObject(reasoning) || !isObject(reasoning.experimental) || !isObject(reasoning.experimental.persistent)) return undefined;
  return reasoning.experimental.persistent.deadline;
}

async function startFixture(t: TestContext) {
  const fixture = await sessionFixture({ extensions: [codexCompaction], models: (base) => [
    astraModel(base), base,
  ] });
  t.after(() => fixture.close());
  return fixture;
}

test("persistent toggles per session without traffic or changing thinking", { timeout: 20_000 }, async (t) => {
  const fixture = await startFixture(t);
  const { statuses } = await observeUI(fixture);
  const thinking = fixture.session.thinkingLevel;
  await fixture.session.prompt("First ordinary request.");
  assert.equal(deadline(fixture.requests.at(-1)?.payload), undefined);
  assert.ok(persistentStatus(statuses).every(([, value]) => value === undefined));

  await fixture.session.prompt("/persistent");
  assert.equal(fixture.requests.length, 1);
  assert.equal(fixture.session.thinkingLevel, thinking);
  const active = persistentStatus(statuses);
  assert.equal(active.length, 1);
  assert.match(active[0][1] ?? "", /Persistent/);
  await fixture.session.prompt("Request with persistence enabled.");
  assert.equal(deadline(fixture.requests.at(-1)?.payload), "24h");

  await fixture.session.prompt("/persistent");
  assert.equal(fixture.requests.length, 2);
  assert.equal(fixture.session.thinkingLevel, thinking);
  assert.equal(statuses.get(active[0][0]), undefined);
  await fixture.session.prompt("Request after persistence is disabled.");
  assert.equal(deadline(fixture.requests.at(-1)?.payload), undefined);
  assert.equal(fixture.requests.length, 3);
  assert.deepEqual(fixture.errors, []);
});

test("a provider that omits the deadline triggers a single warning without a countdown", async (t) => {
  const fixture = await startFixture(t);
  const { statuses, notices } = await observeUI(fixture);
  await fixture.session.prompt("/persistent");
  await fixture.session.prompt("First turn without timing data.");
  await fixture.session.prompt("Another turn without timing data.");
  assert.equal(notices.filter(({ level, message }) => level === "warning" && /deadline/i.test(message)).length, 1);
  assert.equal(statuses.get("codex-persistent"), "Persistent");
  assert.deepEqual(fixture.errors, []);
});

for (const api of ["openai-responses", "openai-codex-responses"] as const) {
  test(`${api} rejects persistent on an incompatible model or API`, { timeout: 20_000 }, async (t) => {
    const fixture = await sessionFixture({ api, extensions: [codexCompaction], models: (base) => [
      api === "openai-responses" ? base : astraModel(base),
    ] });
    t.after(() => fixture.close());
    const { statuses, notices } = await observeUI(fixture);
    await fixture.session.prompt("/persistent");
    assert.equal(fixture.requests.length, 0);
    assert.ok(notices.some(({ level, message }) => level === "warning" && message.length > 0));
    assert.ok(persistentStatus(statuses).every(([, value]) => value === undefined));
    await fixture.session.prompt("Continue normally.");
    assert.equal(deadline(fixture.requests.at(-1)?.payload), undefined);
    assert.deepEqual(fixture.errors, []);
  });
}

test("incompatible model selection clears persistence and switching back stays off", { timeout: 20_000 }, async (t) => {
  const fixture = await startFixture(t);
  const { statuses } = await observeUI(fixture);
  await fixture.session.prompt("/persistent");
  const active = persistentStatus(statuses);
  assert.equal(active.length, 1);
  assert.match(active[0][1] ?? "", /Persistent/);
  await fixture.session.setModel(fixture.models[1]);
  assert.equal(statuses.get(active[0][0]), undefined);
  await fixture.session.prompt("Continue on the incompatible model.");
  assert.equal(deadline(fixture.requests.at(-1)?.payload), undefined);
  await fixture.session.setModel(fixture.model);
  assert.equal(statuses.get(active[0][0]), undefined);
  await fixture.session.prompt("Return to the supported model.");
  assert.equal(deadline(fixture.requests.at(-1)?.payload), undefined);
  assert.deepEqual(fixture.errors, []);
});

test("reopening a session resets persistence", { timeout: 20_000 }, async (t) => {
  const fixture = await startFixture(t);
  const { statuses } = await observeUI(fixture);
  await fixture.session.prompt("/persistent");
  const active = persistentStatus(statuses);
  assert.equal(active.length, 1);
  assert.match(active[0][1] ?? "", /Persistent/);
  await fixture.session.prompt("Create a session with persistence enabled.");
  assert.equal(deadline(fixture.requests.at(-1)?.payload), "24h");
  await fixture.reopen();
  await fixture.session.prompt("Continue the reopened session.");
  assert.equal(deadline(fixture.requests.at(-1)?.payload), undefined);
  assert.deepEqual(fixture.errors, []);
});
