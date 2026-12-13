import assert from "node:assert/strict";
import { test } from "node:test";
import { getCurrentSystemMessage, getSystemMessageText } from "@earendil-works/pi-ai";
import { buildSessionContext, convertToLlm, type ExtensionAPI, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { readFile, writeFile } from "node:fs/promises";
import codexCompaction from "../src/index.js";
import { parseCheckpointDetails } from "../src/checkpoint.js";
import { isObject } from "../src/protocol.js";
import { isolateAgentConfig, legacyCheckpointSummary, sessionFixture } from "./helpers.js";

isolateAgentConfig();

for (const api of ["openai-responses", "openai-codex-responses"] as const) {
  test(`real ${api} session saves, restores, and recompacts V2 history`, { timeout: 20_000 }, async () => {
    const fixture = await sessionFixture({ api, extensions: [codexCompaction] });
    try {
      for (let turn = 1; turn <= 3; turn++) {
        await fixture.session.prompt(`Task ${turn}: ${"Preserve the agreed implementation constraints. ".repeat(60)}`);
      }
      const sessionId = fixture.session.sessionManager.getSessionId();
      await fixture.session.compact();
      const firstEntry = fixture.session.sessionManager.getBranch().findLast((entry) => entry.type === "compaction");
      assert.ok(firstEntry);
      const first = parseCheckpointDetails(firstEntry.details);
      assert.ok(first, "Real session compaction must save an opaque V2 checkpoint");
      assert.equal(fixture.session.model?.id, fixture.model.id);
      assert.equal(fixture.session.thinkingLevel, "low");

      await fixture.session.prompt("Continue the task after compaction. ".repeat(40));
      const continuation = fixture.requests.at(-1)?.payload;
      assert.ok(continuation && Array.isArray(continuation.input));
      assert.ok(continuation.input.some((item) => isObject(item) && item.type === "compaction"));
      assert.ok(!JSON.stringify(continuation).includes("PI_CODEX_REMOTE_CHECKPOINT"));
      assert.ok(!JSON.stringify(continuation).includes("Fixture reply 1."));

      await fixture.reopen();
      assert.equal(fixture.session.sessionManager.getSessionId(), sessionId);
      await fixture.session.prompt("Resume the saved session and preserve its decisions. ".repeat(40));
      const restored = fixture.requests.at(-1)?.payload;
      assert.ok(restored && Array.isArray(restored.input));
      assert.ok(restored.input.some((item) => isObject(item) && item.type === "compaction"));
      assert.ok(!JSON.stringify(restored).includes("PI_CODEX_REMOTE_CHECKPOINT"));

      await fixture.session.compact();
      const secondEntry = fixture.session.sessionManager.getBranch().findLast((entry) => entry.type === "compaction");
      assert.ok(secondEntry);
      const second = parseCheckpointDetails(secondEntry.details);
      assert.ok(second);
      assert.notEqual(second.checkpointId, first.checkpointId);
      const compactRequests = fixture.requests.filter(({ payload }) => Array.isArray(payload.input) && payload.input.some((item) => isObject(item) && item.type === "compaction_trigger"));
      assert.equal(compactRequests.length, 2);
      const secondRequest = compactRequests[1];
      assert.ok(Array.isArray(secondRequest.payload.input));
      assert.ok(secondRequest.payload.input.some((item) => isObject(item) && item.type === "compaction"));
      for (const request of compactRequests) {
        assert.match(request.headers.get("x-codex-beta-features") ?? "", /remote_compaction_v2/);
      }
      await fixture.session.prompt("Continue after the second compaction.");
      assert.deepEqual(fixture.errors, []);
    } finally {
      await fixture.close();
    }
  });
}

function requestTransform(onReady?: (pi: ExtensionAPI) => void): ExtensionFactory {
  return (pi) => {
    const parameters = { type: "object", properties: {} };
    for (const name of ["router", "internal_read"]) {
      pi.registerTool({
        name, label: name, description: `Fixture ${name}`, parameters,
        prepareLoadout: name === "router" ? () => ({ hiddenDeclarations: ["internal_read"] }) : undefined,
        execute: async () => ({ content: [{ type: "text", text: "fixture-result" }], details: {} }),
      });
    }
    pi.on("session_start", () => { pi.setActiveTools(["router", "internal_read"]); onReady?.(pi); });
    pi.on("before_provider_request", (event) => {
      assert.ok(isObject(event.payload));
      return { ...event.payload, instructions: "fixture-wire-instructions",
        reasoning: { effort: "medium", summary: "auto" }, prompt_cache_key: "fixture-cache-key",
        prompt_cache_retention: "24h", service_tier: "priority", text: { verbosity: "low" },
        previous_response_id: "fixture-response-anchor", max_output_tokens: 123,
      };
    });
  };
}

for (const api of ["openai-responses", "openai-codex-responses"] as const) {
  test(`real ${api} compaction rebuilds local declarations and reuses cache fields after a server reference`, { timeout: 20_000 }, async () => {
    const fixture = await sessionFixture({ api, extensions: [requestTransform(), codexCompaction] });
    try {
      for (let turn = 1; turn <= 3; turn++) await fixture.session.prompt(`Task ${turn}. ${"Preserve the implementation constraints. ".repeat(60)}`);
      const ordinary = fixture.requests.at(-1)?.payload;
      assert.ok(ordinary);
      assert.equal(ordinary.previous_response_id, "fixture-response-anchor");
      await fixture.session.compact();
      const compacting = fixture.requests.at(-1)?.payload;
      assert.ok(compacting && Array.isArray(compacting.input));
      assert.ok(compacting.input.some((item) => isObject(item) && item.type === "compaction_trigger"));
      for (const field of ["instructions", "reasoning", "prompt_cache_key", "prompt_cache_retention", "service_tier", "text"]) {
        assert.deepEqual(compacting[field], ordinary[field], `Compaction must preserve the observed ${field}`);
      }
      assert.equal(ordinary.tools, undefined);
      assert.equal(compacting.tools, undefined);
      assert.ok(Array.isArray(ordinary.input));
      for (const [payload, names] of [[ordinary, ["router"]], [compacting, ["router", "internal_read"]]] as const) {
        assert.ok(Array.isArray(payload.input));
        const initialTools: unknown = payload.input[0];
        assert.ok(isObject(initialTools) && initialTools.type === "additional_tools" && Array.isArray(initialTools.tools));
        assert.deepEqual(initialTools.tools.map((tool: unknown) => isObject(tool) && tool.name), names);
      }
      assert.deepEqual(compacting.input.slice(1, ordinary.input.length), ordinary.input.slice(1));
      assert.equal(compacting.previous_response_id, undefined);
      assert.notEqual(compacting.max_output_tokens, ordinary.max_output_tokens);
      assert.deepEqual(fixture.errors, []);
    } finally {
      await fixture.close();
    }
  });

  test(`real ${api} V2 rebuilds the transcript when chat input includes an item reference`, { timeout: 20_000 }, async () => {
    const reference = { type: "item_reference", id: "fixture-item" };
    const addReference: ExtensionFactory = (pi) => {
      pi.on("before_provider_request", ({ payload }) => {
        assert.ok(isObject(payload) && Array.isArray(payload.input));
        const input = payload.input.slice();
        const firstReply = input.findIndex((item) => isObject(item) && item.role === "assistant");
        if (firstReply >= 0) input[firstReply] = reference;
        return { ...payload, previous_response_id: undefined, input };
      });
    };
    const fixture = await sessionFixture({ api, extensions: [requestTransform(), addReference, codexCompaction] });
    try {
      for (let turn = 1; turn <= 3; turn++) await fixture.session.prompt(`Task ${turn}. ${"Keep the task constraints. ".repeat(60)}`);
      const ordinary = fixture.requests.at(-1)?.payload;
      assert.ok(ordinary && Array.isArray(ordinary.input));
      assert.ok(ordinary.input.some((item) => isObject(item) && item.id === reference.id));
      assert.ok(!JSON.stringify(ordinary.input).includes("Fixture reply 1."));
      assert.equal(ordinary.previous_response_id, undefined);

      await fixture.session.compact();
      const compact = fixture.requests.at(-1)?.payload;
      assert.ok(compact && Array.isArray(compact.input));
      assert.deepEqual(compact.input.at(-1), { type: "compaction_trigger" });
      assert.ok(!compact.input.some((item) => isObject(item) && item.type === "item_reference"));
      assert.ok(JSON.stringify(compact.input).includes("Fixture reply 1."));
      assert.equal(compact.prompt_cache_key, ordinary.prompt_cache_key);
      assert.deepEqual(fixture.errors, []);
    } finally {
      await fixture.close();
    }
  });

  test(`real ${api} V2 compaction succeeds after an ordinary request has sparse history`, { timeout: 20_000 }, async () => {
    let removeHistory = false;
    const removeHistoryItem: ExtensionFactory = (pi) => {
      pi.on("before_provider_request", ({ payload }) => {
        if (!removeHistory) return;
        assert.ok(isObject(payload) && Array.isArray(payload.input));
        const input = payload.input.slice();
        const firstUser = input.findIndex((item) => isObject(item) && item.role === "user");
        assert.ok(firstUser >= 0);
        delete input[firstUser];
        return { ...payload, input };
      });
    };
    const fixture = await sessionFixture({ api, extensions: [
      removeHistoryItem, codexCompaction,
    ] });
    try {
      for (let turn = 1; turn <= 3; turn++) {
        removeHistory = turn === 3;
        await fixture.session.prompt(`Task ${turn}. ${"Preserve the implementation constraints. ".repeat(60)}`);
      }
      removeHistory = false;
      const ordinary = fixture.requests.at(-1)?.payload;
      assert.ok(ordinary && Array.isArray(ordinary.input));
      assert.ok(ordinary.input.includes(null), "The deleted history slot reaches ordinary request serialization");

      await fixture.session.compact();
      const compacting = fixture.requests.at(-1)?.payload;
      assert.ok(compacting && Array.isArray(compacting.input));
      assert.ok(compacting.input.some((item) => isObject(item) && item.type === "compaction_trigger"),
        "Expected a V2 compaction request after the sparse ordinary input");
      assert.ok(compacting.input.every(isObject), "The sent V2 input must contain only objects");
      const saved = fixture.session.sessionManager.getBranch().findLast((entry) => entry.type === "compaction");
      assert.ok(saved && parseCheckpointDetails(saved.details), "Expected a saved V2 checkpoint");
      assert.deepEqual(fixture.errors, []);
    } finally {
      await fixture.close();
    }
  });
}

test("real session drops observed request fields when thinking or active tools change", { timeout: 20_000 }, async () => {
  for (const change of ["thinking", "tools", "settled tools"] as const) {
    let controls: ExtensionAPI | undefined;
    let changeAtSettlement = false;
    const changeToolsWhileSettling: ExtensionFactory = (pi) => {
      pi.on("agent_settled", () => {
        if (changeAtSettlement) pi.setActiveTools(["router"]);
      });
    };
    const fixture = await sessionFixture({ extensions: [
      requestTransform((pi) => { controls = pi; }), changeToolsWhileSettling, codexCompaction,
    ] });
    try {
      for (let turn = 1; turn <= 3; turn++) {
        changeAtSettlement = change === "settled tools" && turn === 3;
        await fixture.session.prompt(`Task ${turn}. ${"Keep the current decisions. ".repeat(80)}`);
      }
      assert.ok(controls);
      if (change === "thinking") fixture.session.setThinkingLevel("high");
      if (change === "tools") controls.setActiveTools(["router"]);
      await fixture.session.compact();
      const payload = fixture.requests.at(-1)?.payload;
      assert.ok(payload && Array.isArray(payload.input));
      assert.ok(payload.input.some((item) => isObject(item) && item.type === "compaction_trigger"));
      assert.equal(payload.service_tier, undefined);
      assert.notEqual(payload.prompt_cache_key, "fixture-cache-key");
      if (change === "thinking") assert.deepEqual(payload.reasoning, { effort: "high", summary: "auto" });
      assert.deepEqual(fixture.errors, []);
    } finally {
      await fixture.close();
    }
  }
});

test("a saved v1 checkpoint resumes through a real session after the package rename", { timeout: 20_000 }, async () => {
  const fixture = await sessionFixture({ extensions: [codexCompaction] });
  try {
    for (let turn = 1; turn <= 3; turn++) await fixture.session.prompt(`Task ${turn}. ${"Keep the existing history. ".repeat(80)}`);
    await fixture.session.compact();
    const file = fixture.session.sessionManager.getSessionFile();
    assert.ok(file);
    const persisted = await readFile(file, "utf8");
    let changed = 0;
    const legacy = persisted.split("\n").map((line) => {
      if (!line.trim()) return line;
      const entry: unknown = JSON.parse(line);
      if (!isObject(entry) || entry.type !== "compaction") return line;
      const details = parseCheckpointDetails(entry.details);
      assert.ok(details);
      changed++;
      return JSON.stringify({ ...entry, summary: legacyCheckpointSummary(details.checkpointId) });
    }).join("\n");
    assert.equal(changed, 1);
    await writeFile(file, legacy);
    await fixture.reopen();
    await fixture.session.prompt("Continue using the saved history.");
    const payload = fixture.requests.at(-1)?.payload;
    assert.ok(payload && Array.isArray(payload.input));
    assert.ok(payload.input.some((item) => isObject(item) && item.type === "compaction"));
    assert.deepEqual(fixture.errors, []);
  } finally {
    await fixture.close();
  }
});

for (const [id, omitSchema] of [
  ["gpt-5", true], ["gpt-5-mini", true], ["gpt-5.1-codex", true], ["gpt-5.2", true],
  ["openai.gpt-5.2-pro", true], ["gpt-5.4-nano", true], ["gpt-5.4-nano-2026-03-17", true],
  ["gpt-5.2-codex", false], ["openai.gpt-5.2-codex-mini", false], ["gpt-5.20", false],
  ["gpt-5.4", false], ["gpt-6.3-astra", false],
] as const) {
  test(`V2 ${omitSchema ? "omits" : "preserves"} the sampled JSON schema for ${id}`, async (t) => {
    const format = { type: "json_schema", name: "answer", strict: true,
      schema: { type: "object", properties: {}, additionalProperties: false } };
    const controls = id === "gpt-5" ? {} : { verbosity: "low" };
    const text = { ...controls, format };
    const fixture = await sessionFixture({
      api: id.startsWith("openai.") ? "openai-responses" : "openai-codex-responses",
      models: (base) => [{ ...base, id }],
      extensions: [(pi) => {
        pi.on("before_provider_request", ({ payload }) => {
          assert.ok(isObject(payload));
          return { ...payload, text, prompt_cache_key: "schema-prefix" };
        });
      }, codexCompaction],
    });
    t.after(() => fixture.close());
    await fixture.session.prompt("Preserve the agreed constraints. ".repeat(80));
    await fixture.session.prompt("Summarize the decisions. ".repeat(80));
    assert.deepEqual(fixture.requests.at(-1)?.payload.text, text);
    await fixture.session.compact();
    const compact = fixture.requests.at(-1)?.payload;
    assert.ok(compact && Array.isArray(compact.input));
    assert.deepEqual(compact.input.at(-1), { type: "compaction_trigger" });
    assert.equal(compact.prompt_cache_key, "schema-prefix");
    assert.deepEqual(compact.text, omitSchema ? (id === "gpt-5" ? undefined : controls) : text);
    assert.deepEqual(fixture.errors, []);
  });
}

for (const api of ["openai-responses", "openai-codex-responses"] as const) {
  test(`${api} keeps the wire prefix after a forced prompt settles and across repeated checkpoints`, { timeout: 20_000 }, async () => {
    let hiddenMessages = 0;
    const projectRequest: ExtensionFactory = (pi) => {
      pi.on("before_agent_start", (event) => ({
        systemPrompt: `${event.systemPrompt}\n\nKeep the per-run memory instructions.`,
        message: { customType: "hidden-context", content: `Private context ${++hiddenMessages}`, display: false },
      }));
      pi.on("before_provider_request", (event) => {
        assert.ok(isObject(event.payload) && Array.isArray(event.payload.input));
        return { ...event.payload, previous_response_id: undefined, parallel_tool_calls: false,
          text: { verbosity: "medium", format: { type: "json_object" } },
          prompt_cache_options: { mode: "explicit", ttl: "30m", comparison_response_id: "old-diagnostic-response", prewarm: false },
          input: event.payload.input.map((item) => {
            if (!isObject(item) || item.role !== "user" || !Array.isArray(item.content)) return item;
            return { ...item, content: item.content.map((part) => isObject(part) && part.type === "input_text" &&
              typeof part.text === "string" && part.text.startsWith("Task ")
              ? { ...part, text: `Projected ${part.text}`, prompt_cache_breakpoint: { mode: "explicit" } } : part) };
          }),
        };
      });
    };
    const fixture = await sessionFixture({ api, extensions: [requestTransform(), projectRequest, codexCompaction] });
    try {
      for (let cycle = 0; cycle < 2; cycle++) {
        for (let turn = 0; turn < 3; turn++) await fixture.session.prompt(`Task ${cycle}/${turn}. ${"Keep the decisions. ".repeat(80)}`);
        const ordinary = fixture.requests.at(-1)?.payload;
        assert.ok(ordinary && Array.isArray(ordinary.input));
        await fixture.session.compact();
        const compact = fixture.requests.at(-1)?.payload;
        assert.ok(compact && Array.isArray(compact.input));
        for (const field of ["tools", "instructions", "parallel_tool_calls", "text", "reasoning", "prompt_cache_key", "service_tier"]) {
          assert.deepEqual(compact[field], ordinary[field], `Compaction preserves ${field} after the run settles`);
        }
        assert.deepEqual(compact.prompt_cache_options, { mode: "explicit", ttl: "30m" });
        assert.deepEqual(compact.input.slice(0, ordinary.input.length), ordinary.input);
        assert.equal(compact.input.filter((item) => isObject(item) && item.type === "compaction").length, cycle);
        assert.equal(compact.input.filter((item) => isObject(item) && item.type === "compaction_trigger").length, 1);
        assert.ok(JSON.stringify(compact.input.slice(ordinary.input.length)).includes(`Fixture reply ${fixture.requests.length - 1}.`), "The newest assistant reply is appended once");
        const saved = fixture.session.sessionManager.getBranch().findLast((entry) => entry.type === "compaction");
        assert.ok(saved);
        assert.ok(!JSON.stringify(saved.details).includes("Private context"), "Hidden extension messages stay out of plaintext retention");
        if (cycle === 0) await fixture.reopen();
      }
      assert.deepEqual(fixture.errors, []);
    } finally {
      await fixture.close();
    }
  });
}

for (const api of ["openai-responses", "openai-codex-responses"] as const) {
  test(`real ${api} compaction reuses the wire prefix after non-forced systemPromptOptions settle`, { timeout: 20_000 }, async () => {
    const runPrompts: string[] = [];
    const settledPrompts: string[] = [];
    let runs = 0;
    const perRunPrompt: ExtensionFactory = (pi) => {
      pi.on("before_agent_start", (event) => {
        assert.equal(event.systemPromptOptions.forceSystemPrompt, undefined);
        event.systemPromptOptions.sections.fixture_run = `Keep the instructions for run ${++runs}.`;
      });
      pi.on("before_provider_request", (event, ctx) => {
        const branch = ctx.sessionManager.getBranch();
        const head = getCurrentSystemMessage(convertToLlm(buildSessionContext(branch, branch.at(-1)?.id ?? null).messages));
        assert.ok(head);
        const prompt = ctx.getSystemPrompt();
        assert.equal(getSystemMessageText(head), prompt, "Structured run options are persisted without a forced override");
        assert.match(prompt, /Keep the instructions for run/);
        runPrompts.push(prompt);
        assert.ok(isObject(event.payload));
        return { ...event.payload, previous_response_id: undefined, prompt_cache_options: { mode: "explicit", ttl: "30m" } };
      });
      pi.on("agent_settled", (_event, ctx) => { settledPrompts.push(ctx.getSystemPrompt()); });
    };
    const fixture = await sessionFixture({ api, extensions: [
      requestTransform(), perRunPrompt, codexCompaction,
    ] });
    try {
      for (let turn = 1; turn <= 3; turn++) await fixture.session.prompt(`Task ${turn}. ${"Preserve the run's decisions. ".repeat(60)}`);
      assert.equal(runPrompts.length, runs);
      assert.equal(settledPrompts.length, runs);
      assert.equal(new Set(runPrompts).size, runs, "Each ordinary request observes its own structured prompt update");
      for (let index = 0; index < runs; index++) assert.notEqual(runPrompts[index], settledPrompts[index]);
      assert.equal(fixture.session.systemPrompt, settledPrompts.at(-1));
      const ordinary = fixture.requests.at(-1)?.payload;
      assert.ok(ordinary && Array.isArray(ordinary.input));
      await fixture.session.compact();
      const compact = fixture.requests.at(-1)?.payload;
      assert.ok(compact && Array.isArray(compact.input));
      for (const field of ["instructions", "tools", "reasoning", "text", "prompt_cache_key", "prompt_cache_retention", "prompt_cache_options", "service_tier"]) {
        assert.deepEqual(compact[field], ordinary[field], `Compaction preserves ${field} after structured run options settle`);
      }
      assert.deepEqual(compact.input.slice(0, ordinary.input.length), ordinary.input);
      assert.deepEqual(compact.input.at(-1), { type: "compaction_trigger" });
      assert.ok(JSON.stringify(compact.input.slice(ordinary.input.length)).includes(`Fixture reply ${runs}.`));
      assert.deepEqual(fixture.errors, []);
    } finally {
      await fixture.close();
    }
  });
}
