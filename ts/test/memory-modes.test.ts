import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRedactor } from "../src/runtime/redact.ts";
import { MemoryFrozenError, openMemory, type Episode, type MemoryOptions, type Provenance } from "../src/memory/index.ts";

const redactor = createRedactor({ env: {} });
const prov = (run_id: string, over: Partial<Provenance> = {}): Provenance => ({ run_id, source: "agent", evidence: [`journal:${run_id}`], ts: "2026-12-01T00:00:00.000Z", ...over });
const ep = (run_id: string, symptom: string): Episode => ({ run_id, harness: "coding", symptom, cause: "c", fix: "f", links: [], ts: "2026-12-01T00:00:00.000Z" });

function seeded(episodic: "fts5" | "bm25" = "fts5") {
  const root = mkdtempSync(join(tmpdir(), "hk-mode-"));
  writeFileSync(join(root, "schema.sql"), "v1\n");
  const base: MemoryOptions = { root, harness: "coding", mode: "live", redactor, episodic, clock: () => "2026-12-01T00:00:00.000Z" };
  const live = openMemory(base);
  live.project.propose({ title: "Schema notes", body: "Migrations live in db/.", anchors: ["schema.sql"] }, prov("h", { source: "human" }));
  live.consolidate();
  const bullet = live.procedural.propose({ op: "add", phase: "fix", text: "Run the failing test first." }, prov("r1")).id!;
  live.episodic.record(ep("r1", "timeout in payment webhook"));
  return { root, live, base, bullet, done: () => rmSync(root, { recursive: true, force: true }) };
}

for (const backend of ["fts5", "bm25"] as const) {
  test(`frozen (${backend}): serves the snapshot taken at open even after files change`, async () => {
    const { root, live, base, bullet, done } = seeded(backend);
    const frozen = openMemory({ ...base, mode: "frozen" });
    const before = {
      index: await frozen.project.index(),
      read: await frozen.project.read("schema-notes"),
      search: await frozen.project.search("migrations", 5),
      top: await frozen.procedural.top("fix", 5),
      episodes: await frozen.episodic.search("payment timeout", 5),
    };
    assert.match(before.index, /schema-notes/);
    assert.equal(before.top[0]!.id, bullet);
    assert.equal(before.episodes.length, 1);

    // Change everything underneath it.
    live.project.propose({ title: "Another", body: "Migrations are slow." }, prov("h2", { source: "human" }));
    live.consolidate();
    writeFileSync(join(root, ".harnesskit/memory/notes/schema-notes.md"), "---\ntitle: \"Rewritten\"\n---\nmigrations changed\n");
    writeFileSync(join(root, "schema.sql"), "v2\n");
    live.procedural.propose({ op: "tag_harmful", id: bullet }, prov("r2"));
    live.procedural.propose({ op: "add", phase: "fix", text: "New bullet." }, prov("r3"));
    live.episodic.record(ep("r9", "payment timeout again"));

    assert.deepEqual(
      {
        index: await frozen.project.index(),
        read: await frozen.project.read("schema-notes"),
        search: await frozen.project.search("migrations", 5),
        top: await frozen.procedural.top("fix", 5),
        episodes: await frozen.episodic.search("payment timeout", 5),
      },
      before,
    );
    assert.equal((await live.episodic.search("payment timeout", 5)).length, 2);
    live.close();
    frozen.close();
    done();
  });
}

test("frozen: every write is rejected with a clear error", () => {
  const { base, live, bullet, done } = seeded();
  const frozen = openMemory({ ...base, mode: "frozen" });
  const writes: Array<[string, () => unknown]> = [
    ["project.propose", () => frozen.project.propose({ title: "x", body: "y" }, prov("r"))],
    ["procedural.propose", () => frozen.procedural.propose({ op: "tag_helpful", id: bullet }, prov("r"))],
    ["episodic.record", () => frozen.episodic.record(ep("r", "s"))],
    ["consolidate", () => frozen.consolidate()],
  ];
  for (const [op, fn] of writes) {
    assert.throws(fn, (e: unknown) => {
      assert.ok(e instanceof MemoryFrozenError, op);
      assert.match(e.message, new RegExp(`memory is frozen \\(snapshot sha256:[0-9a-f]{64}\\): ${op.replace(".", "\\.")} rejected`));
      return true;
    });
  }
  live.close();
  frozen.close();
  done();
});

test("frozen: the snapshot id is a content hash, stable across opens and pinned by expectSnapshot", () => {
  const { root, base, live, done } = seeded();
  const a = openMemory({ ...base, mode: "frozen" });
  const b = openMemory({ ...base, mode: "frozen" });
  assert.match(a.snapshot(), /^sha256:[0-9a-f]{64}$/);
  assert.equal(a.snapshot(), b.snapshot());
  assert.equal(live.snapshot(), a.snapshot(), "live snapshot() hashes the same content");
  // Pending proposals are not served, so they do not change the snapshot.
  live.project.propose({ title: "Pending", body: "Not yet a note." }, prov("r5"));
  assert.equal(openMemory({ ...base, mode: "frozen" }).snapshot(), a.snapshot());
  assert.doesNotThrow(() => openMemory({ ...base, mode: "frozen", expectSnapshot: a.snapshot() }));
  // A changed anchor changes what is served (stale flag), so it changes the snapshot.
  writeFileSync(join(root, "schema.sql"), "v2\n");
  const c = openMemory({ ...base, mode: "frozen" });
  assert.notEqual(c.snapshot(), a.snapshot());
  assert.throws(() => openMemory({ ...base, mode: "frozen", expectSnapshot: a.snapshot() }), /snapshot mismatch/);
  for (const m of [a, b, c, live]) m.close();
  done();
});

test("off: reads are empty, writes are no-ops that touch no files, and no tools are offered", async () => {
  const root = mkdtempSync(join(tmpdir(), "hk-off-"));
  const mem = openMemory({ root, harness: "coding", mode: "off", redactor });
  assert.equal(mem.project.propose({ title: "x", body: "y" }, prov("r")).status, "skipped");
  assert.equal(mem.procedural.propose({ op: "add", phase: "fix", text: "t" }, prov("r")).status, "skipped");
  assert.equal(mem.episodic.record(ep("r", "s")).status, "skipped");
  assert.deepEqual(mem.consolidate(), { deduped: 0, promoted: [], expired: [], stale: [], pending: 0, quarantined: 0 });
  assert.equal(existsSync(join(root, ".harnesskit")), false);
  assert.equal(existsSync(join(root, ".harness")), false);
  assert.equal(mem.snapshot(), "off");
  mem.close();

  // Even over a populated memory dir, off reads nothing.
  const { base, live, done } = seeded();
  const off = openMemory({ ...base, mode: "off" });
  assert.equal(await off.project.index(), "");
  assert.equal(await off.project.read("schema-notes"), undefined);
  assert.deepEqual(await off.project.search("migrations", 5), []);
  assert.deepEqual(await off.procedural.top("fix", 5), []);
  assert.deepEqual(await off.episodic.search("payment", 5), []);
  assert.deepEqual(off.tools(), []);
  live.close();
  done();
  rmSync(root, { recursive: true, force: true });
});
