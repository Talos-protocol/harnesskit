import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DurableContext, NondeterminismError } from "../src/durable/context.ts";
import { FileJournalStore } from "../src/durable/journal.ts";
import { createRedactor } from "../src/runtime/redact.ts";
import { openMemory, type Memory, type MemoryOptions, type Provenance } from "../src/memory/index.ts";

const redactor = createRedactor({ env: {} });
const prov = (run_id: string, over: Partial<Provenance> = {}): Provenance => ({ run_id, source: "agent", evidence: [`journal:${run_id}`], ts: "2026-12-01T00:00:00.000Z", ...over });

/** The orchestration under test: a fixed sequence of memory reads. */
async function readAll(mem: Memory) {
  return {
    index: await mem.project.index(),
    read: await mem.project.read("auth-flow"),
    missing: await mem.project.read("does-not-exist"),
    search: await mem.project.search("token refresh", 3),
    top: await mem.procedural.top("fix", 3),
    episodes: await mem.episodic.search("refresh token expired", 3),
  };
}

for (const backend of ["fts5", "bm25"] as const) {
  test(`replay (${backend}): recorded memory reads are returned even after files change`, async () => {
    const root = mkdtempSync(join(tmpdir(), "hk-replay-"));
    const journalPath = join(root, ".harness/runs/run-1.jsonl");
    writeFileSync(join(root, "auth.ts"), "export const ttl = 60;\n");
    const base: MemoryOptions = { root, harness: "coding", mode: "live", redactor, episodic: backend, clock: () => "2026-12-01T00:00:00.000Z" };
    const seed = openMemory(base);
    seed.project.propose({ title: "Auth flow", body: "Access tokens refresh 60s before expiry.", anchors: ["auth.ts"] }, prov("h", { source: "human" }));
    seed.consolidate();
    const bullet = seed.procedural.propose({ op: "add", phase: "fix", text: "Check token refresh timing first." }, prov("r0")).id!;
    seed.episodic.record({ run_id: "r0", harness: "coding", symptom: "refresh token expired early", cause: "clock skew", fix: "allow 30s skew", links: [], ts: "2026-11-01T00:00:00.000Z" });

    // Run 1: live, journaled.
    const ctx1 = new DurableContext(new FileJournalStore(journalPath), { runId: "run-1" });
    const first = await readAll(openMemory({ ...base, ctx: ctx1 }));
    assert.match(first.index, /\[auth-flow\]/);
    assert.equal(first.read!.stale, false);
    assert.equal(first.missing, undefined);
    assert.equal(first.top[0]!.id, bullet);
    assert.equal(first.episodes.length, 1);

    const events = new FileJournalStore(journalPath).load();
    const started = events.filter((e) => e.type === "activity.started").map((e) => [e.data["name"], e.data["effect"]]);
    assert.deepEqual(started, [
      ["memory.index", "pure"],
      ["memory.read", "pure"],
      ["memory.read", "pure"],
      ["memory.search", "pure"],
      ["memory.top", "pure"],
      ["memory.episodes.search", "pure"],
    ]);

    // Between runs, every memory source changes.
    writeFileSync(join(root, "auth.ts"), "export const ttl = 30;\n"); // anchor → stale
    writeFileSync(join(root, ".harnesskit/memory/notes/auth-flow.md"), '---\ntitle: "Auth flow v2"\n---\nRewritten: tokens refresh at 50%.\n');
    seed.procedural.propose({ op: "tag_harmful", id: bullet }, prov("r1"));
    seed.procedural.propose({ op: "tag_harmful", id: bullet }, prov("r2"));
    seed.procedural.propose({ op: "add", phase: "fix", text: "Token refresh is handled by the SDK." }, prov("r3"));
    seed.episodic.record({ run_id: "r9", harness: "coding", symptom: "refresh token expired on mobile", cause: "", fix: "", links: [], ts: "2026-11-05T00:00:00.000Z" });
    seed.close();

    // Run 2: resume from the same journal; the reads replay.
    const ctx2 = new DurableContext(new FileJournalStore(journalPath), { runId: "run-1" });
    assert.equal(ctx2.replaying, true);
    const mem2 = openMemory({ ...base, ctx: ctx2 });
    assert.deepEqual(await readAll(mem2), first);
    assert.equal(ctx2.replaying, false);

    // Past the end of the journal, reads are live again and see the changes.
    const live = await mem2.project.read("auth-flow");
    assert.equal(live!.title, "Auth flow v2");
    assert.notDeepEqual(await mem2.procedural.top("fix", 3), first.top);
    assert.equal((await mem2.episodic.search("refresh token expired", 3)).length, 2);
    mem2.close();
    rmSync(root, { recursive: true, force: true });
  });
}

test("replay: a read with different arguments than the journal is a nondeterminism error", async () => {
  const root = mkdtempSync(join(tmpdir(), "hk-replay-"));
  const journalPath = join(root, "j.jsonl");
  const base: MemoryOptions = { root, harness: "coding", mode: "live", redactor };
  await openMemory({ ...base, ctx: new DurableContext(new FileJournalStore(journalPath), { runId: "r" }) }).project.search("alpha", 3);
  const mem = openMemory({ ...base, ctx: new DurableContext(new FileJournalStore(journalPath), { runId: "r" }) });
  await assert.rejects(mem.project.search("beta", 3), NondeterminismError);
  rmSync(root, { recursive: true, force: true });
});

test("replay: without a context, reads are not journaled and always live", async () => {
  const root = mkdtempSync(join(tmpdir(), "hk-replay-"));
  const mem = openMemory({ root, harness: "coding", mode: "live", redactor });
  assert.equal(await mem.project.index(), "");
  mem.project.propose({ title: "X", body: "Y" }, prov("h", { source: "human" }));
  mem.consolidate();
  assert.match(await mem.project.index(), /\[x\] X/);
  rmSync(root, { recursive: true, force: true });
});
