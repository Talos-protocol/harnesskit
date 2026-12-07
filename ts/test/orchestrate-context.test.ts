import assert from "node:assert/strict";
import { test } from "node:test";
import type { Event } from "../src/core/types.ts";
import { Crash, DurableContext } from "../src/durable/context.ts";
import { MemoryJournalStore } from "../src/durable/journal.ts";
import { executePlan } from "../src/orchestrate/index.ts";
import type { ExecuteOptions, Plan, PlanContext, StepCatalog } from "../src/orchestrate/index.ts";

/**
 * A recipe only has a kernel `SessionContext`, whose `step` is the run's
 * `DurableContext.activity`. `PlanContext` lets it pass that, with
 * `replaying: true` (units then start in the next live activity).
 */

const catalog: StepCatalog = {
  a: { inputs: [], outputs: ["x"], description: "a", estimateMs: 10 },
  b: { inputs: [], outputs: ["x"], description: "b", estimateMs: 20 },
  c: { inputs: ["l", "r"], outputs: ["y"], description: "c", estimateMs: 5 },
};
const plan: Plan = {
  id: "ctx",
  goal: "two branches and a join",
  nodes: [
    { id: "left", kind: "task", step: "a", inputs: {} },
    { id: "right", kind: "task", step: "b", inputs: {} },
    { id: "join", kind: "join", step: "c", inputs: { l: "left.x", r: "right.x" } },
  ],
};

function options(ctx: PlanContext, calls: string[], concurrency: number): ExecuteOptions {
  let clock = 0;
  return {
    ctx,
    catalog,
    concurrency,
    now: () => (clock += 3),
    runNode: async (n, inputs, _signal, info) => {
      calls.push(info.unit);
      for (let i = 0; i < n.id.length; i++) await Promise.resolve();
      return n.step === "c" ? { outputs: { y: `${inputs["l"]}+${inputs["r"]}` } } : { outputs: { x: n.id } };
    },
  };
}

const shim = (ctx: DurableContext): PlanContext => ({ runId: ctx.runId, replaying: true, activity: (name, input, fn, opts) => ctx.activity(name, input, fn, opts) });
const lines = (events: Event[]) => events.map((e) => `${e.type} ${JSON.stringify(e.data, (k, v) => (k === "startedAtMs" || k === "durationMs" ? undefined : v))}`);

for (const concurrency of [1, 2]) {
  test(`a session-style context gives the journal a DurableContext gives (concurrency ${concurrency})`, async () => {
    const real = new MemoryJournalStore();
    const viaCtx = await executePlan(plan, options(new DurableContext(real, { runId: "r" }), [], concurrency));
    const store = new MemoryJournalStore();
    const viaShim = await executePlan(plan, options(shim(new DurableContext(store, { runId: "r" })), [], concurrency));
    assert.deepEqual(viaShim.output, viaCtx.output);
    assert.deepEqual(lines(store.events), lines(real.events));
  });
}

test("a session-style context resumes after a crash without re-running finished units", async () => {
  const store = new MemoryJournalStore();
  const first: string[] = [];
  await assert.rejects(executePlan(plan, options(shim(new DurableContext(store, { runId: "r", crashAfterAppends: 3 })), first, 1)), Crash);
  const second: string[] = [];
  const out = await executePlan(plan, options(shim(new DurableContext(store, { runId: "r" })), second, 1));
  assert.deepEqual(out.output, { y: "left+right" });
  assert.ok(!second.includes(first[0]!), `${first[0]} finished before the crash and did not run again`);
});
