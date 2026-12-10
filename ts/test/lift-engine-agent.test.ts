import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { repoRustDir } from "../src/engine/binary.ts";
import { MusiqueAns } from "../src/evals/external/public-bench.ts";
import { EngineAgent, engineTask } from "../src/evals/lift/agents/engine.ts";
import { validateExperiment } from "../src/evals/lift/preregistration.ts";
import { makeAgent } from "../src/evals/lift/runner.ts";
import type { Experiment } from "../src/evals/lift/types.ts";

/*
 * The Rust harness engine (`harnesskit`, doc 25) as a lift agent: the runner
 * starts the binary in the benchmark's prepared workspace, and the benchmark's
 * own collector and grader read what the engine landed. The model is scripted
 * (`scripted:<file>`), so this runs offline; it needs cargo or a built binary.
 */

const rust = repoRustDir();
const canRun = !!process.env["HK_HARNESS_BIN"] || (!!rust && (spawnSync("cargo", ["--version"], { stdio: "ignore" }).status === 0 || existsSync(join(rust, "target", "release", "harnesskit"))));
const tmp = (p: string) => mkdtempSync(join(tmpdir(), `hk-engine-${p}-`));

test("engine agent: the task is the question or the report, not the plain agent's file-writing prompt", () => {
  const ws = tmp("task");
  assert.equal(engineTask("answer", "Question: X\n\nWrite only the final short answer to ANSWER.txt.", ws, { name: "research", input: { question: 'Who founded X? Answer only from the given paragraphs, and state the final short answer on its own line as "Answer: <short answer>".' } }), "Who founded X?");
  assert.equal(engineTask("solve", "Fix add().", ws, { name: "coding", input: {} }), "Fix add().");
  // No tracker file: the prompt is the fallback.
  assert.equal(engineTask("locate", "Issue text", ws, { name: "triage", input: { issue: "i-1" } }), "Issue text");
});

test("engine agent: experiments name it with kind engine; plan and review need an advisor", () => {
  const base = { schema: "harnesskit-evals/experiment/0.1", id: "x", registered_at: "2026-12-10", benchmark: { id: "musique-ans", version: "v", split: "dev", task_selection: { method: "all" } }, models: ["scripted:m"], hypotheses: [] } as unknown as Experiment;
  const ok = { ...base, agents: [{ id: "hk-engine", kind: "engine", conditions: ["bare", "harnessed"], engine: { harness: "answer", advisor: "anthropic:claude-opus-5-5", review: true } }] } as unknown as Experiment;
  assert.deepEqual(validateExperiment(ok).filter((p) => /engine/.test(p)), []);
  const bad = { ...base, agents: [{ id: "hk-engine", kind: "engine", conditions: ["harnessed"], engine: { plan: true } }] } as unknown as Experiment;
  assert.ok(validateExperiment(bad).some((p) => /plan and review need an advisor/.test(p)));
  const agent = makeAgent(ok.agents[0]!) as EngineAgent;
  assert.equal(agent.kind, "engine");
  assert.equal(agent.harnessFor("bare"), "bare");
  assert.equal(agent.harnessFor("harnessed", { name: "research", input: {} }), "answer");
  assert.equal(new EngineAgent({ id: "a" }).harnessFor("harnessed", { name: "triage", input: {} }), "locate");
});

test("engine agent: a MuSiQue task runs through the binary and is graded by the benchmark's own grader", { skip: !canRun && "needs cargo or HK_HARNESS_BIN" }, async () => {
  const bench = new MusiqueAns(30);
  const task = (await bench.tasks())[0]!;
  const ws = await bench.prepare(task, tmp("mq"));
  const gold = (await bench.oracle!([task]))[0]!.payload as { answer: string };

  // A scripted model: one non-answer (rejected by the harness), then the gold answer in lower case with a marker.
  const script = join(tmp("script"), "model.json");
  writeFileSync(
    script,
    JSON.stringify([
      { call: { name: "answer", input: { steps: [], answer: "Not specified in the passages." } } },
      { call: { name: "answer", input: { steps: [{ fact: "the final fact", answer: gold.answer }], answer: `${gold.answer.toLowerCase()} [P1].` } } },
    ]),
  );
  const agent = new EngineAgent({ id: "hk-engine" });
  await agent.check("harnessed", `scripted:${script}`);
  const run = await agent.run({ task, workspace: ws, condition: "harnessed", model: `scripted:${script}`, seed: 1, runDir: tmp("run"), timeoutMs: 120_000, harness: bench.harnessFor(task) });

  assert.equal(run.error, undefined);
  assert.equal(run.exit, "success");
  assert.match(run.final_text, /^Answer: /);
  // Usage and gate events come from the engine's journal, read by the same code as every other agent.
  assert.equal(run.usage.input_tokens, 200);
  assert.ok(run.trajectory.some((t) => t.endsWith("journal.jsonl")));
  assert.deepEqual(
    run.gate_events.map((g) => `${g.gate}:${g.blocked}`),
    ["answer.given:true", "answer.given:false", "answer.in_passages:false", "steps.chain:false"],
  );
  assert.match(run.agent_version ?? "", /^harnesskit\//);

  // The benchmark's collector finds the landed answer; its grader passes it by exact match.
  assert.ok(existsSync(join(ws, "ANSWER.txt")));
  const prediction = await bench.collect(task, ws, run.final_text);
  assert.equal((prediction!.payload as { source: string }).source, "harness");
  const [grade] = await bench.grade([prediction!], { runId: "t", outDir: tmp("out") });
  assert.equal(grade!.pass, true, JSON.stringify(grade));
  // The first message carried every passage of the question (the corpus fits).
  const journal = readFileSync(join(ws, ".harness", "runs", `lift-${task.id}-harnessed-s1`.replace(/[^\w.-]+/g, "_"), "journal.jsonl"), "utf8");
  assert.match(journal, /"provider:Passages"/);
});
