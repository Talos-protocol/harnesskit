import assert from "node:assert/strict";
import { test } from "node:test";
import { DurableContext } from "../src/durable/context.ts";
import { MemoryJournalStore } from "../src/durable/journal.ts";
import { PlanFailed, executePlan } from "../src/orchestrate/index.ts";
import type { Plan, PlanEvent, PlanNode, ReplanArgs, RunNode, StepCatalog } from "../src/orchestrate/index.ts";

const catalog: StepCatalog = {
  fetch: { inputs: [], outputs: ["data"], description: "fetch data", estimateMs: 10 },
  parse: { inputs: ["data"], outputs: ["rows"], description: "parse data", estimateMs: 10 },
  parse_lenient: { inputs: ["data"], outputs: ["rows"], description: "parse data, tolerating junk", estimateMs: 20 },
  report: { inputs: ["rows"], outputs: ["text"], description: "write a report", estimateMs: 10 },
};
const ctx = () => new DurableContext(new MemoryJournalStore(), { runId: "run" });
const node = (id: string, step: string, inputs: Record<string, string> = {}): PlanNode => ({ id, kind: "task", step, inputs });

const plan: Plan = {
  id: "etl",
  goal: "summarise the data",
  nodes: [node("fetch", "fetch"), node("parse", "parse", { data: "fetch.data" }), node("report", "report", { rows: "parse.rows" })],
};

const calls: string[] = [];
const runner: RunNode = async (n, inputs) => {
  calls.push(n.id);
  if (n.step === "fetch") return { outputs: { data: "a,b,junk" } };
  if (n.step === "parse") throw new Error("junk on line 3");
  if (n.step === "parse_lenient") return { outputs: { rows: String(inputs["data"]).split(",").slice(0, 2) } };
  return { outputs: { text: `${(inputs["rows"] as string[]).length} rows` } };
};

test("a failed node is replanned; finished work is kept", async () => {
  calls.length = 0;
  const seen: ReplanArgs[] = [];
  const events: PlanEvent[] = [];
  const res = await executePlan(plan, {
    ctx: ctx(),
    catalog,
    runNode: runner,
    onEvent: (e) => events.push(e),
    replan: async (args) => {
      seen.push(structuredClone(args));
      return [node("parse2", "parse_lenient", { data: "fetch.data" }), node("report", "report", { rows: "parse2.rows" })];
    },
  });
  assert.equal(res.status, "succeeded");
  assert.deepEqual(res.output, { text: "2 rows" });
  assert.deepEqual(calls, ["fetch", "parse", "parse2", "report"], "fetch ran once; report ran once, after the replan");
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0]!.failed, [{ nodeId: "parse", error: "junk on line 3" }]);
  assert.equal(seen[0]!.state.nodes["fetch"]!.status, "done");
  assert.deepEqual(seen[0]!.unfinished, ["parse", "report"]);
  assert.deepEqual(res.plan.nodes.map((n) => n.id), ["fetch", "parse2", "report"]);
  assert.equal(res.state.nodes["parse"]!.status, "replanned");
  assert.equal(res.state.nodes["parse2"]!.generation, 1);
  assert.equal(res.state.replans, 1);
  const applied = events.find((e) => e.type === "replan.applied");
  assert.deepEqual(applied && { added: applied.added, removed: applied.removed }, { added: ["parse2"], removed: ["parse"] });
});

test("a replan may not rewrite finished nodes", async () => {
  let attempts = 0;
  const res = await executePlan(plan, {
    ctx: ctx(),
    catalog,
    runNode: runner,
    replan: async ({ problems }) => {
      attempts++;
      if (attempts === 1) return [node("fetch", "fetch"), node("parse", "parse_lenient", { data: "fetch.data" }), node("report", "report", { rows: "parse.rows" })];
      assert.equal(problems[0]!.code, "duplicate_id", "the second attempt sees why the first was rejected");
      return [node("parse", "parse_lenient", { data: "fetch.data" }), node("report", "report", { rows: "parse.rows" })];
    },
  });
  assert.equal(attempts, 2);
  assert.equal(res.status, "succeeded");
});

test("two invalid replans fall back", async () => {
  let replans = 0;
  const events: PlanEvent[] = [];
  const res = await executePlan(plan, {
    ctx: ctx(),
    catalog,
    runNode: runner,
    onEvent: (e) => events.push(e),
    replan: async () => {
      replans++;
      return [node("x", "no_such_step")];
    },
    fallback: async ({ reason, state }) => {
      assert.match(reason, /2 replans failed/);
      assert.equal(state.nodes["fetch"]!.status, "done");
      return "single-agent answer";
    },
  });
  assert.equal(replans, 2);
  assert.equal(res.status, "fallback");
  assert.equal(res.output, "single-agent answer");
  assert.equal(events.filter((e) => e.type === "replan.rejected").length, 2);
  assert.ok(events.some((e) => e.type === "fallback.started"));
});

test("a replan that throws counts as failed", async () => {
  await assert.rejects(
    executePlan(plan, {
      ctx: ctx(),
      catalog,
      runNode: runner,
      replan: async () => {
        throw new Error("planner unavailable");
      },
    }),
    (err: unknown) => {
      assert.ok(err instanceof PlanFailed);
      assert.equal(err.code, "replan_exhausted");
      assert.match(err.message, /planner unavailable/);
      assert.equal(err.state.nodes["report"]!.status, "skipped");
      return true;
    },
  );
});

test("a replanned node that fails again counts against the limit", async () => {
  let replans = 0;
  await assert.rejects(
    executePlan(plan, {
      ctx: ctx(),
      catalog,
      runNode: runner,
      replan: async () => {
        replans++;
        return [node(`p${replans}`, "parse", { data: "fetch.data" }), node("report", "report", { rows: `p${replans}.rows` })];
      },
    }),
    (err: unknown) => err instanceof PlanFailed && err.code === "replan_exhausted",
  );
  assert.equal(replans, 2);
});

test("without replan, a failure goes straight to the fallback", async () => {
  const res = await executePlan(plan, { ctx: ctx(), catalog, runNode: runner, fallback: async () => 42 });
  assert.equal(res.status, "fallback");
  assert.equal(res.output, 42);
});

test("without replan or fallback, a failure is a clear PlanFailed", async () => {
  await assert.rejects(executePlan(plan, { ctx: ctx(), catalog, runNode: runner }), (err: unknown) => {
    assert.ok(err instanceof PlanFailed);
    assert.equal(err.code, "node_failed");
    assert.match(err.message, /parse failed: junk on line 3/);
    assert.deepEqual(err.failed, [{ nodeId: "parse", error: "junk on line 3" }]);
    return true;
  });
});

test("a failing fallback is reported", async () => {
  await assert.rejects(
    executePlan(plan, {
      ctx: ctx(),
      catalog,
      runNode: runner,
      fallback: async () => {
        throw new Error("also broken");
      },
    }),
    (err: unknown) => err instanceof PlanFailed && err.code === "fallback_failed" && /also broken/.test(err.message),
  );
});

test("nodes already running finish all their units before the replan; new ones do not start", async () => {
  const cat: StepCatalog = {
    ...catalog,
    list: { inputs: [], outputs: ["items"], listOutputs: ["items"], description: "list things", estimateMs: 1 },
    each: { inputs: ["item"], outputs: ["out"], description: "per item", estimateMs: 100 },
    flaky: { inputs: [], outputs: ["data"], description: "fails", estimateMs: 1 },
    both: { inputs: ["a", "b"], outputs: ["text"], description: "join", estimateMs: 1 },
  };
  const p: Plan = {
    id: "drain",
    goal: "g",
    nodes: [
      node("list", "list"),
      { id: "each", kind: "map", step: "each", over: "list.items", inputs: { item: "$item" } },
      node("flaky", "flaky"),
      node("after", "parse", { data: "flaky.data" }),
      { id: "end", kind: "join", step: "both", inputs: { a: "each.out", b: "after.rows" } },
    ],
  };
  const ran: string[] = [];
  const res = await executePlan(p, {
    ctx: ctx(),
    catalog: cat,
    concurrency: 2,
    runNode: async (n, inputs, _s, info) => {
      ran.push(info.unit);
      await new Promise((r) => setTimeout(r, n.step === "each" ? 5 : 1));
      if (n.id === "flaky") throw new Error("flaked");
      if (n.step === "list") return { outputs: { items: [1, 2, 3, 4, 5] } };
      if (n.step === "each") return { outputs: { out: Number(inputs["item"]) * 10 } };
      if (n.step === "fetch") return { outputs: { data: "ok" } };
      if (n.step === "parse") return { outputs: { rows: ["r"] } };
      return { outputs: { text: `${(inputs["a"] as number[]).join(",")}|${inputs["b"]}` } };
    },
    replan: async ({ state, unfinished }) => {
      assert.equal(state.nodes["each"]!.status, "done", "the running map finished every item first");
      assert.deepEqual(unfinished, ["flaky", "after", "end"]);
      return [node("fetch", "fetch"), node("after", "parse", { data: "fetch.data" }), { id: "end", kind: "join", step: "both", inputs: { a: "each.out", b: "after.rows" } }];
    },
  });
  assert.deepEqual(res.output, { text: "10,20,30,40,50|r" });
  assert.equal(ran.filter((u) => u === "after").length, 1, "the failed node's consumer started only after the replan");
  assert.equal(ran.filter((u) => u.startsWith("each[")).length, 5, "no item ran twice");
});
