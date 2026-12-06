import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DurableContext, NondeterminismError } from "../src/durable/context.ts";
import { FileJournalStore, MemoryJournalStore } from "../src/durable/journal.ts";
import { CONFORMANCE_DIR, loadCase, normalize, runCase } from "../src/conformance/runner.ts";

const cases = readdirSync(join(CONFORMANCE_DIR, "cases")).sort().map((f) => loadCase(join(CONFORMANCE_DIR, "cases", f)));
const golden = (name: string) => readFileSync(join(CONFORMANCE_DIR, "golden", `${name}.jsonl`), "utf8").trim().split("\n");
const tmp = () => mkdtempSync(join(tmpdir(), "hk-test-"));

for (const c of cases) {
  test(`conformance golden: ${c.name}`, async () => {
    const dir = tmp();
    const journal = join(dir, "j.jsonl");
    assert.equal(await runCase(c, { journal }), 0);
    assert.deepEqual(normalize(new FileJournalStore(journal).load()), golden(c.name));
    rmSync(dir, { recursive: true, force: true });
  });

  test(`crash at every journal position then resume: ${c.name}`, async () => {
    const expected = golden(c.name);
    for (let n = 1; n < expected.length; n++) {
      const dir = tmp();
      const journal = join(dir, "j.jsonl");
      const first = await runCase(c, { journal, crashAfter: n });
      assert.equal(first, 75, `crash-after ${n} should crash`);
      const second = await runCase(c, { journal });
      if (c.name === "unknown-outcome" && second === 76) {
        rmSync(dir, { recursive: true, force: true });
        continue; // crashed between started and completed of a non-reconcilable external effect
      }
      assert.equal(second, 0, `resume after crash-after ${n}`);
      assert.deepEqual(normalize(new FileJournalStore(journal).load()), expected, `trajectory after crash-after ${n}`);
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("external effect is reconciled, not repeated, after a crash inside the tool", async () => {
  const c = cases.find((x) => x.name === "external-reconcile")!;
  const dir = tmp();
  const journal = join(dir, "j.jsonl");
  assert.equal(await runCase(c, { journal, crashInTool: "post_comment" }), 75);
  assert.equal(await runCase(c, { journal }), 0);
  const events = new FileJournalStore(journal).load();
  assert.ok(events.some((e) => e.type === "activity.completed" && e.data["reconciled"] === true));
  const store = JSON.parse(readFileSync(`${journal}.external.json`, "utf8")) as Record<string, string>;
  assert.equal(Object.keys(store).length, 1, "comment posted exactly once");
  assert.deepEqual(normalize(events), golden(c.name));
  rmSync(dir, { recursive: true, force: true });
});

test("uncheckable external effect suspends with unknown outcome", async () => {
  const c = cases.find((x) => x.name === "unknown-outcome")!;
  const dir = tmp();
  const journal = join(dir, "j.jsonl");
  assert.equal(await runCase(c, { journal, crashInTool: "page_oncall" }), 75);
  assert.equal(await runCase(c, { journal }), 76);
  const last = new FileJournalStore(journal).load().at(-1)!;
  assert.equal(last.type, "run.suspended");
  assert.equal(last.data["reason"], "unknown_outcome");
  rmSync(dir, { recursive: true, force: true });
});

test("replay detects nondeterministic orchestration", async () => {
  const store = new MemoryJournalStore();
  const a = new DurableContext(store, { runId: "r" });
  a.emit("phase.started", { phase: "x" });
  const b = new DurableContext(store, { runId: "r" });
  assert.throws(() => b.emit("phase.started", { phase: "y" }), NondeterminismError);
});

test("completed activities are not re-executed on replay", async () => {
  const store = new MemoryJournalStore();
  let calls = 0;
  const work = async () => ++calls;
  const a = new DurableContext(store, { runId: "r" });
  assert.equal(await a.activity("work", { n: 1 }, work, { effect: "pure" }), 1);
  const b = new DurableContext(store, { runId: "r" });
  assert.equal(await b.activity("work", { n: 1 }, work, { effect: "pure" }), 1);
  assert.equal(calls, 1);
});
