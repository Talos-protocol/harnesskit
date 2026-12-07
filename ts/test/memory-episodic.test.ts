import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRedactor } from "../src/runtime/redact.ts";
import { fts5Available } from "../src/memory/episodic.ts";
import { openMemory, type Episode } from "../src/memory/index.ts";

const redactor = createRedactor({ env: {} });

const EPISODES: Episode[] = [
  {
    run_id: "run-a",
    harness: "triage",
    symptom: "login page returns 500 after upgrade",
    cause: "session store adapter renamed in v5",
    fix: "pin the session adapter and update config",
    links: ["https://github.com/org/app/issues/101"],
    ts: "2026-11-01T00:00:00.000Z",
  },
  {
    run_id: "run-b",
    harness: "coding",
    symptom: "e2e tests time out on CI",
    cause: "playwright browser download on cold runners",
    fix: "cache the browser directory",
    links: [],
    ts: "2026-11-02T00:00:00.000Z",
  },
  {
    run_id: "run-c",
    harness: "triage",
    symptom: "500 error on checkout",
    cause: "null price for free items",
    fix: "default price to zero",
    links: ["https://github.com/org/app/issues/120"],
    ts: "2026-11-03T00:00:00.000Z",
  },
];

test("this Node's bundled SQLite has FTS5", () => {
  // Recorded so a Node upgrade that drops FTS5 is noticed; the bm25 fallback still covers it.
  assert.equal(fts5Available(), true);
});

for (const backend of ["fts5", "bm25"] as const) {
  test(`episodic (${backend}): record and search with deterministic ranking`, async () => {
    const root = mkdtempSync(join(tmpdir(), "hk-ep-"));
    const mem = openMemory({ root, harness: "triage", mode: "live", redactor, episodic: backend });
    assert.equal(mem.episodic.backend, backend);
    for (const e of EPISODES) assert.equal(mem.episodic.record(e).status, "recorded");
    const hits = await mem.episodic.search("login 500 session", 5);
    assert.equal(hits[0]!.run_id, "run-a");
    assert.deepEqual(hits[0], EPISODES[0]);
    assert.deepEqual(
      (await mem.episodic.search("500", 5)).map((e) => e.run_id).sort(),
      ["run-a", "run-c"],
    );
    // Equal relevance: the more recent episode wins, whatever the insertion order.
    const twin = { ...EPISODES[1]!, symptom: "disk full on build agent", cause: "", fix: "", links: [] };
    mem.episodic.record({ ...twin, run_id: "run-old", ts: "2026-11-10T00:00:00.000Z" });
    mem.episodic.record({ ...twin, run_id: "run-new", ts: "2026-11-20T00:00:00.000Z" });
    assert.deepEqual(
      (await mem.episodic.search("disk full", 5)).map((e) => e.run_id),
      ["run-new", "run-old"],
    );
    assert.deepEqual(
      (await mem.episodic.search("playwright browser", 1)).map((e) => e.run_id),
      ["run-b"],
    );
    assert.deepEqual(await mem.episodic.search("kubernetes", 5), []);
    assert.deepEqual(await mem.episodic.search("", 5), []);
    assert.deepEqual(await mem.episodic.search(`"; DROP TABLE episodes; -- OR NEAR(`, 5), []);
    assert.equal((await mem.episodic.search("500 browser login", 1)).length, 1);
    mem.close();
    rmSync(root, { recursive: true, force: true });
  });

  test(`episodic (${backend}): persists across reopen, dedupes and redacts`, async () => {
    const root = mkdtempSync(join(tmpdir(), "hk-ep-"));
    const a = openMemory({ root, harness: "triage", mode: "live", redactor, episodic: backend });
    a.episodic.record(EPISODES[0]!);
    assert.equal(a.episodic.record(EPISODES[0]!).status, "duplicate");
    const token = "ghp_" + "b".repeat(36);
    a.episodic.record({ ...EPISODES[1]!, fix: `rotate ${token} and cache the browser` });
    a.close();
    assert.ok(existsSync(join(root, ".harness", backend === "fts5" ? "memory.db" : "memory-episodes.json")));
    const b = openMemory({ root, harness: "coding", mode: "live", redactor, episodic: backend });
    const all = await b.episodic.search("session browser", 10);
    assert.equal(all.length, 2);
    const leaked = all.find((e) => e.run_id === "run-b")!;
    assert.doesNotMatch(leaked.fix, /ghp_/);
    assert.match(leaked.fix, /\[REDACTED:github_token\]/);
    b.close();
    rmSync(root, { recursive: true, force: true });
  });
}

test("episodic: auto picks fts5 when available", () => {
  const root = mkdtempSync(join(tmpdir(), "hk-ep-"));
  const mem = openMemory({ root, harness: "triage", mode: "live", redactor });
  assert.equal(mem.episodic.backend, fts5Available() ? "fts5" : "bm25");
  mem.close();
  rmSync(root, { recursive: true, force: true });
});

test("episodic: both backends agree on the top hit for each probe", async () => {
  const roots = ["fts5", "bm25"].map(() => mkdtempSync(join(tmpdir(), "hk-ep-")));
  const mems = (["fts5", "bm25"] as const).map((episodic, i) => openMemory({ root: roots[i]!, harness: "t", mode: "live", redactor, episodic }));
  for (const m of mems) for (const e of EPISODES) m.episodic.record(e);
  for (const q of ["session store", "browser cache", "price zero", "checkout"]) {
    const [f, b] = await Promise.all(mems.map((m) => m.episodic.search(q, 1)));
    assert.equal(f![0]?.run_id, b![0]?.run_id, q);
  }
  for (const m of mems) m.close();
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
