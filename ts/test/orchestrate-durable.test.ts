import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Crash, DurableContext } from "../src/durable/context.ts";
import { FileJournalStore, MemoryJournalStore } from "../src/durable/journal.ts";
import { executePlan } from "../src/orchestrate/index.ts";
import type { ExecuteOptions, Plan, PlanNode, PlanResult, StepCatalog } from "../src/orchestrate/index.ts";
import type { Event } from "../src/core/types.ts";

const catalog: StepCatalog = {
  split: { inputs: ["goal"], outputs: ["questions"], listOutputs: ["questions"], description: "split", estimateMs: 10 },
  search: { inputs: ["question"], outputs: ["notes"], description: "search", estimateMs: 50 },
  fetch: { inputs: [], outputs: ["data"], description: "fetch", estimateMs: 30 },
  parse: { inputs: ["data"], outputs: ["rows"], description: "parse", estimateMs: 10 },
  patch: { inputs: ["notes", "rows"], outputs: ["patch"], description: "candidate patch", estimateMs: 100 },
  write: { inputs: ["patch"], outputs: ["report"], description: "write", estimateMs: 20 },
};
const node = (id: string, step: string, inputs: Record<string, string> = {}, extra: Partial<PlanNode> = {}): PlanNode => ({ id, kind: "task", step, inputs, ...extra });

/** Every node kind, plus a failure that is replanned. */
const plan: Plan = {
  id: "durable",
  goal: "exercise every kind",
  inputs: ["goal"],
  nodes: [
    node("split", "split", { goal: "$input.goal" }),
    node("search", "search", { question: "$item" }, { kind: "map", over: "split.questions" }),
    node("fetch", "fetch"),
    node("parse", "parse", { data: "fetch.data" }),
    node("patch", "patch", { notes: "search.notes", rows: "parse.rows" }, { kind: "fanout_select", k: 3 }),
    node("write", "write", { patch: "patch.patch" }),
  ],
};

type Harness = { calls: string[]; replans: number; selects: number; fallbacks: number };

function options(h: Harness, ctx: DurableContext, concurrency = 2): ExecuteOptions {
  let clock = 1_000;
  return {
    ctx,
    catalog,
    concurrency,
    input: { goal: "g" },
    now: () => (clock += 7),
    runNode: async (n, inputs, _signal, info) => {
      h.calls.push(info.unit);
      // A few microtask hops of different lengths: concurrent, but deterministic.
      for (let i = 0; i < (n.id.length % 3) + 1; i++) await Promise.resolve();
      if (n.step === "split") return { outputs: { questions: ["q1", "q2", "q3"] }, costUsd: 0.01 };
      if (n.step === "search") return { outputs: { notes: `n:${inputs["question"]}` }, costUsd: 0.02 };
      if (n.step === "fetch") return { outputs: { data: "d" }, costUsd: 0 };
      if (n.id === "parse") throw new Error("parse failed");
      if (n.step === "parse") return { outputs: { rows: ["r"] } };
      if (n.step === "patch") return { outputs: { patch: `p${info.candidate}` }, costUsd: 0.1 };
      return { outputs: { report: `report(${inputs["patch"]})` } };
    },
    select: async () => {
      h.selects++;
      return { index: 1, reason: "best" };
    },
    replan: async () => {
      h.replans++;
      return [
        node("parse2", "parse", { data: "fetch.data" }),
        node("patch", "patch", { notes: "search.notes", rows: "parse2.rows" }, { kind: "fanout_select", k: 3 }),
        node("write", "write", { patch: "patch.patch" }),
      ];
    },
    fallback: async () => {
      h.fallbacks++;
      return "fallback";
    },
  };
}

const fresh = (): Harness => ({ calls: [], replans: 0, selects: 0, fallbacks: 0 });
/** Journal lines without wall-clock fields (unit timings are measured live, so a resumed unit's differ). */
const strip = (events: Event[]) =>
  events.map((e) => `${e.seq} ${e.type} ${JSON.stringify(e.data, (k, v) => (k === "startedAtMs" || k === "durationMs" ? undefined : v))}`);
const completedUnits = (events: Event[]) =>
  events.filter((e) => e.type === "activity.completed" && typeof (e.data["result"] as { unit?: string })?.unit === "string").map((e) => (e.data["result"] as { unit: string }).unit);

async function uninterrupted(concurrency = 2): Promise<{ events: Event[]; result: PlanResult; h: Harness }> {
  const store = new MemoryJournalStore();
  const h = fresh();
  const result = await executePlan(plan, options(h, new DurableContext(store, { runId: "r" }), concurrency));
  return { events: store.events, result, h };
}

test("the plan runs, replans once and journals one activity per unit", async () => {
  const { events, result, h } = await uninterrupted();
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.output, { report: "report(p1)" });
  assert.equal(h.replans, 1);
  assert.equal(h.selects, 1);
  const units = completedUnits(events);
  // split, 3 items, fetch, parse (failed), parse2, 3 candidates, select, write
  assert.equal(units.length, 12);
  assert.equal(new Set(units).size, 12, "each unit journaled once");
  assert.ok(events.every((e) => e.type === "activity.started" || e.type === "activity.completed"), "no new journal event types");
});

test("the same plan and results give the same journal", async () => {
  const a = await uninterrupted();
  const b = await uninterrupted();
  assert.deepEqual(strip(a.events), strip(b.events));
});

/**
 * Kill the run after every journal append in turn, then resume in a "new
 * process" (fresh context and runner over the same file). Units whose
 * completion was journaled before the crash must never run again, the replan
 * must happen exactly once across both processes, and the journal written
 * before the crash must be kept as is. With one unit in flight the resumed
 * journal equals the uninterrupted one; with several, units that were in
 * flight at the crash restart together and may legitimately finish in another
 * order, so only the prefix and the result are compared.
 */
async function crashEverywhere(concurrency: number): Promise<number> {
  const golden = await uninterrupted(concurrency);
  const total = golden.events.length;
  for (let n = 1; n < total; n++) {
    const dir = mkdtempSync(join(tmpdir(), "hk-orch-"));
    const path = join(dir, "j.jsonl");
    const first = fresh();
    await assert.rejects(executePlan(plan, options(first, new DurableContext(new FileJournalStore(path), { runId: "r", crashAfterAppends: n }), concurrency)), Crash, `crash after ${n}`);
    const before = new FileJournalStore(path).load();
    const done = new Set(completedUnits(before));
    const replansBefore = before.filter((e) => e.type === "activity.completed" && Array.isArray((e.data["result"] as { nodes?: unknown } | null)?.nodes)).length;

    const second = fresh();
    const result = await executePlan(plan, options(second, new DurableContext(new FileJournalStore(path), { runId: "r" }), concurrency));
    const after = new FileJournalStore(path).load();
    assert.deepEqual(result.output, golden.result.output, `output after crash at ${n}`);
    const rerun = second.calls.filter((u) => done.has(u));
    assert.deepEqual(rerun, [], `crash at ${n}: completed units re-ran: ${rerun.join(", ")}`);
    assert.equal(second.replans + replansBefore, 1, `crash at ${n}: the replan ran exactly once across both processes`);
    assert.deepEqual(strip(after.slice(0, before.length)), strip(before), `crash at ${n}: the journal before the crash is kept`);
    assert.equal(new Set(completedUnits(after)).size, completedUnits(after).length, `crash at ${n}: each unit journaled once`);
    if (concurrency === 1) assert.deepEqual(strip(after), strip(golden.events), `journal after crash at ${n}`);
    rmSync(dir, { recursive: true, force: true });
  }
  return total;
}

test("crash after every journal append, resume (one unit in flight): identical journal", async () => {
  assert.ok((await crashEverywhere(1)) > 20);
});

test("crash after every journal append, resume (three in flight): exactly once, same result", async () => {
  assert.ok((await crashEverywhere(3)) > 20);
});

test("a unit in flight at the crash runs again; nothing else does", async () => {
  const store = new MemoryJournalStore();
  const h1 = fresh();
  // 3 appends: started(split), completed(split), started(next unit) → crash.
  await assert.rejects(executePlan(plan, options(h1, new DurableContext(store, { runId: "r", crashAfterAppends: 3 }), 1)), Crash);
  const h2 = fresh();
  await executePlan(plan, options(h2, new DurableContext(store, { runId: "r" }), 1));
  assert.ok(h1.calls.includes("split") && !h2.calls.includes("split"), "split finished before the crash and is not re-run");
  assert.equal(h2.calls[0], h1.calls.at(-1), "the unit in flight at the crash is the first to run again");
});

test("a resumed run with a complete journal runs nothing at all", async () => {
  const store = new MemoryJournalStore();
  await executePlan(plan, options(fresh(), new DurableContext(store, { runId: "r" })));
  const h = fresh();
  const again = await executePlan(plan, options(h, new DurableContext(store, { runId: "r" })));
  assert.deepEqual(h, fresh());
  assert.deepEqual(again.output, { report: "report(p1)" });
});

test("replayed events are flagged", async () => {
  const store = new MemoryJournalStore();
  await executePlan(plan, options(fresh(), new DurableContext(store, { runId: "r" })));
  const flags: boolean[] = [];
  await executePlan(plan, { ...options(fresh(), new DurableContext(store, { runId: "r" })), onEvent: (e) => flags.push(e.replayed) });
  assert.ok(flags.length > 10);
  assert.ok(flags.every(Boolean), "every event comes from recorded results");
});
