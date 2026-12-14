import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const git = (...args) => execFileSync("git", args, { cwd: new URL("../../", import.meta.url), encoding: "utf8" });
const sha256 = value => createHash("sha256").update(value).digest("hex");
const read = file => readFileSync(file, "utf8");
const load = file => JSON.parse(read(new URL(file, import.meta.url)));
const plan = load("plan.json");
const inventory = load("inventory.json");
const result = load("results.json");
const { rows, scores, observations } = result;
const arms = Object.keys(plan.conditions);
const registered = git("show", result.registration + ":audit/agent-context/plan.json");
assert.deepEqual(plan, JSON.parse(registered));
const registeredAt = Number(git("show", "-s", "--format=%ct", result.registration)) * 1000;
assert.equal(inventory.revision, plan.source);
const files = git("ls-tree", "-r", "--name-only", plan.source).trim().split("\n");
assert.deepEqual(files.filter(path => /\.(?:md|mdc)$|\.cursorrules$/i.test(path)).sort(),
  inventory.files.map(entry => entry.file).sort());

for (const entry of inventory.files) {
  const text = git("show", plan.source + ":" + entry.file);
  assert.equal(sha256(text), entry.sha256);
  assert.equal(Buffer.byteLength(text), entry.gitBytes);
  assert.equal(Buffer.byteLength(text.replaceAll("\n", "\r\n")), entry.windowsBytes);
  const lines = text.split("\n");
  const required = new Set(lines.flatMap((line, i) => line.trim() ? [i + 1] : []));
  assert.equal(required.size, entry.nonblank);
  const counts = { R: 0, E: 0, J: 0 };
  for (const [range, category, subjects, evidence] of entry.claims) {
    const [start, end] = range.split("-").map(Number);
    assert.ok(start >= 1 && start <= end && end <= lines.length);
    assert.ok(Object.hasOwn(counts, category) && inventory.evidence[evidence] && subjects);
    counts[category] += subjects.split(" / ").length;
    for (let line = start; line <= end; line++) required.delete(line);
  }
  assert.deepEqual(counts, entry.counts);
  assert.equal(required.size, 0, entry.file + " uncovered lines " + [...required].join(", "));
}

const common = git("ls-tree", "-r", plan.taskBase, "--", "src", "tests", "LICENSE",
  "tsconfig.json", "package.json", "package-lock.json", ".gitignore").trim();
const probes = plan.grading.cases.map((_, i) => "P" + String(i + 1).padStart(2, "0"));
assert.equal(sha256(JSON.stringify(plan.grading.cases)), plan.sealed["cases.json"].sha256);
assert.equal(plan.grading.build + probes.length + plan.grading.judge.length, plan.grading.total);
assert.deepEqual(rows.map(row => row.arm), plan.order);
assert.equal(new Set(rows.map(row => row.ticket)).size, rows.length);
assert.equal(new Set(rows.map(row => row.transcriptHash)).size, rows.length);
for (const row of rows) {
  assert.ok(Date.parse(row.start) > registeredAt && Date.parse(row.end) >= Date.parse(row.start));
  assert.equal(row.rootInjected, plan.sealed[row.arm].bytes > 0);
  assert.ok(!row.opened.includes("AGENTS.md") || row.rootInjected);
  const seen = [...row.opened, ...Object.keys(row.grepLines)];
  assert.ok(seen.every(file => files.includes(file) &&
    (!file.endsWith(".md") || file === "AGENTS.md" && row.rootInjected || row.arm === "A" && file.startsWith("docs/"))));
  assert.ok(row.misses.every(id => probes.includes(id)));
  assert.equal(row.auto, row.build ? plan.grading.build + probes.length - new Set(row.misses).size : 0);
  assert.equal(row.judge.length, plan.grading.judge.length);
  assert.ok(row.judge.every(point => point === 0 || point === 1));
  assert.equal(row.score, row.judge.reduce((sum, point) => sum + point, row.auto));
}

const median = values => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
for (const arm of arms) {
  const trials = rows.filter(row => row.arm === arm);
  const score = scores[arm];
  assert.equal(trials.length, plan.replicates);
  assert.equal(score.common, sha256(common));
  assert.equal(score.initialRootBytes, plan.sealed[arm].bytes);
  assert.deepEqual(score.points, trials.map(row => row.score));
  assert.equal(score.median, median(score.points));
  assert.equal(score.completeBuilds, trials.filter(row => row.build).length);
  assert.equal(score.inputMedian, median(trials.map(row => row.firstInput)));
  assert.equal(score.readRoot, trials.filter(row => row.opened.includes("AGENTS.md")).length);
  assert.equal(observations.sensitivityMediansWithoutFirstCriterion[arm], median(trials.map(row => row.score - row.judge[0])));
}
const winner = arms.find((arm, index) => scores[arm].completeBuilds === plan.replicates &&
  arms.slice(index + 1).every(other => scores[arm].median >= scores[other].median + 2));
assert.equal(winner, result.winner);
assert.equal(rows.reduce((sum, row) => sum + row.blocked, 0), observations.isolation.blockedExternalSearches);
assert.equal(rows.reduce((sum, row) => sum + row.requests, 0), observations.isolation.workerRequests);
assert.deepEqual(rows.flatMap(row => row.opened.filter(file => file.startsWith("docs/"))), observations.docReads);

// Raw tool results can contain local paths and source text. They stay outside the repository.
const raw = process.argv[2];
if (raw) {
  const lock = read(join(raw, "blind-lock.json"));
  assert.equal(sha256(lock), result.blindLockHash);
  const records = JSON.parse(lock);
  for (const name of ["holdout.mjs", "cases.json", "B", "C", "D"]) {
    const fixture = read(join(raw, "fixture", name.length === 1 ? name + ".txt" : name));
    assert.equal(sha256(fixture), plan.sealed[name].sha256);
  }
  for (const row of rows) {
    const record = records.find(entry => entry.ticket === row.ticket);
    const file = name => read(join(raw, "evidence", row.ticket, name));
    const events = file("events.jsonl");
    const exposure = file("exposure.jsonl");
    assert.equal(sha256(events + exposure), row.transcriptHash);
    const log = exposure.trim().split("\n").map(line => JSON.parse(line));
    const replies = new Map();
    for (const line of events.trim().split("\n")) {
      const event = JSON.parse(line);
      if (event.type === "tool_execution_end") replies.set(event.toolCallId, event);
    }
    const reads = new Set();
    const grepLines = {};
    for (const call of log.filter(event => event.kind === "call")) {
      const reply = replies.get(call.id);
      assert.equal(reply.toolName, call.tool);
      if (call.denied) {
        assert.ok(reply.isError);
        assert.deepEqual(reply.result.content, [{ type: "text", text: "Only repository reads and production TypeScript edits are available." }]);
      }
      if (reply.isError) continue;
      if (call.tool === "read") reads.add(call.path);
      if (call.tool === "grep") {
        for (const part of reply.result.content) {
          for (const [, path, number] of part.text.matchAll(/^(.+?\.md)[:-](\d+)[:-]/gm)) {
            (grepLines[path.replaceAll("\\", "/")] ??= []).push(Number(number));
          }
        }
      }
    }
    assert.deepEqual([...reads].sort(), row.opened);
    assert.deepEqual(grepLines, row.grepLines);
    assert.equal(sha256(file("packet.json")), row.packetHash);
    assert.equal(record.packet, row.packetHash);
    assert.equal(sha256(file("grade.json")), record.gradeHash);
    assert.deepEqual(JSON.parse(file("grade.json")).points, row.judge);
    assert.equal(sha256(file("probes.json")), record.probeHash);
    assert.deepEqual(JSON.parse(file("probes.json")), Object.fromEntries(probes.map(id => [id, !row.misses.includes(id)])));
    const worker = JSON.parse(file("status.json"));
    const judge = JSON.parse(file("judge/status.json"));
    assert.equal(worker.input, sha256(plan.task));
    assert.deepEqual(worker.wire, log.filter(event => event.kind === "request"));
    assert.deepEqual(worker.calls, log.filter(event => event.kind === "call"));
    const usage = worker.messages[0].usage;
    assert.equal(row.firstInput, usage.input + usage.cacheRead + usage.cacheWrite);
    assert.equal(row.toolCalls, replies.size);
    assert.equal(worker.wire.length, row.requests);
    assert.equal(worker.calls.length, row.toolCalls);
    assert.equal(worker.calls.filter(call => call.denied).length, row.blocked);
    assert.equal(judge.wire.length, 1);
    assert.deepEqual(judge.tools, []);
    for (const [run, role] of [[worker, "worker"], [judge, "judge"]]) {
      assert.ok(run.settled && run.code === 0 && run.messages.at(-1).stop === "stop");
      for (const request of run.wire) {
        assert.equal(run.provider + "/" + request.model, plan.models[role]);
        assert.equal(request.rootPresent, role === "worker" && row.rootInjected);
        assert.equal(request.changes.at(-1) ?? request.effort, plan.models.thinking);
        if (role === "worker") assert.equal(request.base, scores[row.arm].normalizedBase);
        assert.deepEqual(request.toolNames, observations.isolation[role + "Tools"]);
        assert.deepEqual(request.docLeak, []);
      }
    }
  }
}
console.table(arms.map(arm => {
  const { points, median, readRoot, inputMedian } = scores[arm];
  return { arm, points: points.join(", "), median, readRoot, inputMedian };
}));
console.log("Prune result", winner, raw ? "(including local evidence)" : "(public record)");
