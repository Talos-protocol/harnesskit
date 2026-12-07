import assert from "node:assert/strict";
import { test } from "node:test";
import { DurableContext } from "../src/durable/context.ts";
import { MemoryJournalStore } from "../src/durable/journal.ts";
import { PlanFailed, executePlan } from "../src/orchestrate/index.ts";
import type { NodeRunResult, Plan, PlanEvent, PlanNode, RunNode, StepCatalog } from "../src/orchestrate/index.ts";

const catalog: StepCatalog = {
  split: { inputs: ["goal"], outputs: ["questions"], listOutputs: ["questions"], description: "split a goal", estimateMs: 10 },
  search: { inputs: ["question"], outputs: ["notes"], description: "search one question", estimateMs: 50 },
  write: { inputs: ["notes"], outputs: ["report"], description: "write a report", estimateMs: 20 },
  work: { inputs: [], outputs: ["out"], description: "generic work", estimateMs: 10 },
  slow: { inputs: [], outputs: ["out"], description: "slow work", estimateMs: 1000 },
  mid: { inputs: [], outputs: ["out"], description: "medium work", estimateMs: 500 },
  after: { inputs: ["x"], outputs: ["out"], description: "depends on x", estimateMs: 2000 },
  merge: { inputs: ["a", "b"], outputs: ["out"], description: "merge two", estimateMs: 10 },
  patch: { inputs: ["issue"], outputs: ["patch", "score"], description: "candidate patch", estimateMs: 100 },
};

const ctx = () => new DurableContext(new MemoryJournalStore(), { runId: "run" });
const node = (id: string, step: string, inputs: Record<string, string> = {}, extra: Partial<PlanNode> = {}): PlanNode => ({ id, kind: "task", step, inputs, ...extra });
const tick = () => new Promise<void>((r) => setImmediate(r));

const researchPlan: Plan = {
  id: "research",
  goal: "Compare engines",
  inputs: ["goal"],
  nodes: [
    node("split", "split", { goal: "$input.goal" }),
    node("search", "search", { question: "$item" }, { kind: "map", over: "split.questions", role: "worker" }),
    node("write", "write", { notes: "search.notes" }),
  ],
};

const researchRunner: RunNode = async (n, inputs) => {
  await tick();
  if (n.step === "split") return { outputs: { questions: [`${inputs["goal"]}: temporal`, `${inputs["goal"]}: restate`, `${inputs["goal"]}: dbos`] }, costUsd: 0.01 };
  if (n.step === "search") return { outputs: { notes: `notes on ${inputs["question"]}` }, costUsd: 0.02 };
  return { outputs: { report: (inputs["notes"] as string[]).join(" | ") }, costUsd: 0.03 };
};

test("runs a map plan end to end with per-item results", async () => {
  const events: PlanEvent[] = [];
  const res = await executePlan(researchPlan, { ctx: ctx(), catalog, runNode: researchRunner, input: { goal: "G" }, onEvent: (e) => events.push(e) });
  assert.equal(res.status, "succeeded");
  assert.deepEqual(res.output, { report: "notes on G: temporal | notes on G: restate | notes on G: dbos" });
  assert.deepEqual(Object.keys(res.outputs), ["write"]);
  const search = res.state.nodes["search"]!;
  assert.equal(search.status, "done");
  assert.equal(search.items!.length, 3);
  assert.ok(search.items!.every((it) => it?.ok));
  assert.deepEqual(search.outputs, { notes: ["notes on G: temporal", "notes on G: restate", "notes on G: dbos"] });
  assert.equal(Math.round(res.state.costUsd * 100), 1 + 6 + 3);
  assert.equal(events[0]!.type, "plan.started");
  assert.equal(events.at(-1)!.type, "plan.completed");
  assert.equal(events.filter((e) => e.type === "unit.completed" && e.nodeId === "search").length, 3);
  assert.deepEqual(
    events.filter((e) => e.type === "node.completed").map((e) => (e as { nodeId: string }).nodeId),
    ["split", "search", "write"],
  );
});

test("a map over an empty list completes with empty outputs", async () => {
  const res = await executePlan(researchPlan, {
    ctx: ctx(),
    catalog,
    input: { goal: "G" },
    runNode: async (n, inputs) => (n.step === "split" ? { outputs: { questions: [] } } : researchRunner(n, inputs, new AbortController().signal, undefined as never)),
  });
  assert.deepEqual(res.output, { report: "" });
  assert.deepEqual(res.state.nodes["search"]!.items, []);
});

test("schedules the longest remaining path first, ties by id", async () => {
  const plan: Plan = {
    id: "prio",
    goal: "g",
    nodes: [
      node("b", "work"),
      node("a", "work"),
      node("slow", "slow"),
      node("chain", "work"),
      node("tail", "after", { x: "chain.out" }),
      node("mid", "mid"),
      node("end", "merge", { a: "tail.out", b: "slow.out" }, { kind: "join" }),
      node("all", "merge", { a: "end.out", b: "mid.out" }, { kind: "join" }),
      node("z", "merge", { a: "a.out", b: "b.out" }, { kind: "join" }),
    ],
    terminals: ["all", "z"],
  };
  const started: string[] = [];
  await executePlan(plan, {
    ctx: ctx(),
    catalog,
    concurrency: 1,
    runNode: async (n) => {
      started.push(n.id);
      await tick();
      return { outputs: { out: n.id } };
    },
  });
  // Remaining estimated path: chain 2030, tail 2020, slow 1020, mid 510;
  // a, b and end tie at 20 and go by id; all and z tie at 10.
  assert.deepEqual(started, ["chain", "tail", "slow", "mid", "a", "b", "end", "all", "z"]);
});

test("never runs more than `concurrency` units at once", async () => {
  const plan: Plan = {
    id: "wide",
    goal: "g",
    nodes: [
      ...["n1", "n2", "n3", "n4", "n5", "n6"].map((id) => node(id, "work")),
      node("fan", "split", { goal: "$input.g" }),
      node("each", "search", { question: "$item" }, { kind: "map", over: "fan.questions" }),
    ],
    terminals: ["n1", "n2", "n3", "n4", "n5", "n6", "each"],
  };
  let inflight = 0;
  let peak = 0;
  const res = await executePlan(plan, {
    ctx: ctx(),
    catalog,
    concurrency: 3,
    input: { g: "x" },
    runNode: async (n) => {
      inflight++;
      peak = Math.max(peak, inflight);
      await new Promise((r) => setTimeout(r, 5));
      inflight--;
      if (n.step === "split") return { outputs: { questions: [1, 2, 3, 4, 5, 6, 7] } };
      return { outputs: n.step === "search" ? { notes: "n" } : { out: 1 } };
    },
  });
  assert.equal(res.status, "succeeded");
  assert.equal(peak, 3);
});

test("a node past its deadline is aborted and fails", async () => {
  const plan: Plan = { id: "dl", goal: "g", nodes: [node("hang", "work", {}, { budget: { deadlineMs: 30 } })] };
  let sawAbort = false;
  const events: PlanEvent[] = [];
  await assert.rejects(
    executePlan(plan, {
      ctx: ctx(),
      catalog,
      onEvent: (e) => events.push(e),
      runNode: (_n, _i, signal) =>
        new Promise<NodeRunResult>((_res, rej) => {
          signal.addEventListener("abort", () => {
            sawAbort = true;
            rej(signal.reason);
          });
        }),
    }),
    (err: unknown) => {
      assert.ok(err instanceof PlanFailed);
      assert.equal(err.code, "node_failed");
      assert.equal(err.state.nodes["hang"]!.status, "failed");
      assert.match(err.state.nodes["hang"]!.error!, /deadline of 30ms/);
      return true;
    },
  );
  assert.ok(sawAbort, "runNode saw the abort signal");
  assert.ok(events.some((e) => e.type === "node.failed" && e.nodeId === "hang"));
});

test("a runner that ignores the abort signal still times out", async () => {
  const plan: Plan = { id: "dl2", goal: "g", nodes: [node("deaf", "work", {}, { budget: { deadlineMs: 20 } })] };
  const t0 = Date.now();
  await assert.rejects(
    executePlan(plan, { ctx: ctx(), catalog, runNode: () => new Promise<NodeRunResult>((r) => setTimeout(() => r({ outputs: { out: 1 } }), 400)) }),
    /deadline/,
  );
  assert.ok(Date.now() - t0 < 300, "did not wait for the runner");
});

test("fanout_select runs k candidates and keeps the selector's pick", async () => {
  const plan: Plan = {
    id: "fix",
    goal: "fix the bug",
    inputs: ["issue"],
    nodes: [{ id: "patch", kind: "fanout_select", step: "patch", inputs: { issue: "$input.issue" }, k: 3 }],
  };
  const events: PlanEvent[] = [];
  const res = await executePlan(plan, {
    ctx: ctx(),
    catalog,
    input: { issue: "#42" },
    onEvent: (e) => events.push(e),
    runNode: async (_n, inputs, _s, info) => {
      await tick();
      if (info.candidate === 1) throw new Error("candidate crashed");
      return { outputs: { patch: `${inputs["issue"]}-p${info.candidate}`, score: [0.4, 0, 0.9][info.candidate!] }, costUsd: 0.1 };
    },
    select: async (_n, candidates) => {
      let best = -1;
      candidates.forEach((c, i) => {
        if (c?.ok && (best < 0 || (c.outputs!["score"] as number) > (candidates[best]!.outputs!["score"] as number))) best = i;
      });
      return { index: best, reason: "highest verifier score", costUsd: 0.05 };
    },
  });
  const st = res.state.nodes["patch"]!;
  assert.deepEqual(res.output, { patch: "#42-p2", score: 0.9 });
  assert.equal(st.selected, 2);
  assert.equal(st.selectReason, "highest verifier score");
  assert.equal(st.candidates!.length, 3);
  assert.equal(st.candidates![1]!.ok, false);
  assert.equal(Math.round(st.costUsd * 100), 25);
  assert.ok(events.some((e) => e.type === "node.selected" && e.index === 2));
});

test("fanout_select without a selector keeps the first successful candidate", async () => {
  const plan: Plan = { id: "f2", goal: "g", nodes: [{ id: "p", kind: "fanout_select", step: "patch", inputs: { issue: "$input.i" }, k: 2 }] };
  const res = await executePlan(plan, {
    ctx: ctx(),
    catalog,
    input: { i: "x" },
    runNode: async (_n, _i, _s, info) => {
      if (info.candidate === 0) throw new Error("nope");
      return { outputs: { patch: "second", score: 1 } };
    },
  });
  assert.equal(res.state.nodes["p"]!.selected, 1);
});

test("joins see every producer's output", async () => {
  const plan: Plan = {
    id: "j",
    goal: "g",
    nodes: [node("x", "work"), node("y", "work"), node("m", "merge", { a: "x.out", b: "y.out" }, { kind: "join" })],
  };
  const res = await executePlan(plan, {
    ctx: ctx(),
    catalog,
    concurrency: 2,
    runNode: async (n, inputs) => ({ outputs: { out: n.id === "m" ? `${inputs["a"]}+${inputs["b"]}` : n.id } }),
  });
  assert.deepEqual(res.output, { out: "x+y" });
});

test("a runner that omits a declared output fails the node", async () => {
  const plan: Plan = { id: "o", goal: "g", nodes: [node("x", "work")] };
  await assert.rejects(executePlan(plan, { ctx: ctx(), catalog, runNode: async () => ({ outputs: {} }) }), /did not produce output "out"/);
});

test("a node over its cost cap fails", async () => {
  const plan: Plan = { id: "c", goal: "g", nodes: [node("x", "work", {}, { budget: { maxCostUsd: 0.1 } })] };
  await assert.rejects(executePlan(plan, { ctx: ctx(), catalog, runNode: async () => ({ outputs: { out: 1 }, costUsd: 0.5 }) }), /cost \$0\.50 over its cap \$0\.10/);
});

test("an invalid plan is refused before anything runs", async () => {
  let ran = 0;
  const plan: Plan = { id: "bad", goal: "g", nodes: [node("x", "nope")] };
  await assert.rejects(
    executePlan(plan, { ctx: ctx(), catalog, runNode: async () => (ran++, { outputs: {} }) }),
    (err: unknown) => err instanceof PlanFailed && err.code === "invalid_plan" && err.problems[0]!.code === "unknown_step",
  );
  assert.equal(ran, 0);
});

test("a missing plan input is refused before anything runs", async () => {
  await assert.rejects(executePlan(researchPlan, { ctx: ctx(), catalog, runNode: researchRunner }), /plan input "goal" was not provided/);
});
