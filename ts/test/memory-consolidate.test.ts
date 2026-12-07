import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRedactor } from "../src/runtime/redact.ts";
import { openMemory, type Provenance } from "../src/memory/index.ts";

const redactor = createRedactor({ env: {} });
const DAY = 86_400_000;
const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const prov = (run_id: string, over: Partial<Provenance> = {}): Provenance => ({ run_id, source: "agent", evidence: [`journal:${run_id}`], ts: iso(T0), ...over });

function setup() {
  const root = mkdtempSync(join(tmpdir(), "hk-cons-"));
  let now = T0;
  const mem = openMemory({ root, harness: "coding", mode: "live", redactor, clock: () => iso(now), ttlDays: 30 });
  const pending = () => {
    const dir = join(root, ".harnesskit/memory/proposals");
    return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
  };
  return { root, mem, pending, at: (ms: number) => (now = ms), done: () => rmSync(root, { recursive: true, force: true }) };
}

const lesson = { title: "Run migrations before tests", body: "The test DB starts empty; run `pnpm db:migrate` first.", tags: ["testing"] };

test("a single-run proposal stays pending; a second independent run promotes it", async () => {
  const { root, mem, pending, at, done } = setup();
  mem.project.propose(lesson, prov("run-1"));
  mem.project.propose(lesson, prov("run-1")); // same run again: still one proposal
  let report = mem.consolidate();
  assert.deepEqual(report.promoted, []);
  assert.equal(report.pending, 1);
  assert.equal(await mem.project.index(), "");

  at(T0 + DAY);
  // Same lesson, different whitespace and case, from another run.
  mem.project.propose({ ...lesson, body: "The test DB starts empty;  run `pnpm db:migrate` FIRST." }, prov("run-2"));
  assert.equal(pending().length, 2);
  report = mem.consolidate();
  assert.equal(report.deduped, 1);
  assert.equal(report.promoted.length, 1);
  assert.deepEqual(report.promoted[0]!.note, "run-migrations-before-tests");
  assert.equal(report.promoted[0]!.reason, "independent_runs");
  assert.equal(report.pending, 0);
  assert.deepEqual(pending(), []);

  const note = await mem.project.read("run-migrations-before-tests");
  assert.ok(note);
  assert.equal(note.body, lesson.body);
  assert.deepEqual(
    note.provenance.map((p) => `${p.source}:${p.run_id}`),
    ["agent:run-1", "agent:run-2", "consolidation:consolidation"],
  );
  assert.equal(note.created, iso(T0 + DAY), "created when promoted");
  assert.ok(existsSync(join(root, ".harnesskit/memory/notes/run-migrations-before-tests.md")));
  assert.match(await mem.project.index(), /\[run-migrations-before-tests\] Run migrations before tests/);

  // Idempotent: nothing left to do.
  assert.deepEqual(mem.consolidate(), { deduped: 0, promoted: [], expired: [], stale: [], pending: 0, quarantined: 0 });
  done();
});

test("a human-sourced proposal is promoted on its own", async () => {
  const { mem, done } = setup();
  const r = mem.project.propose({ title: "Release process", body: "Tag, then the workflow publishes." }, prov("review-7", { source: "human", evidence: ["PR #12 review"] }));
  const report = mem.consolidate();
  assert.deepEqual(report.promoted, [{ proposal: r.id, note: "release-process", reason: "human" }]);
  assert.ok(await mem.project.read("release-process"));
  done();
});

test("re-promoting an existing note updates it in place and keeps created", async () => {
  const { mem, at, done } = setup();
  mem.project.propose(lesson, prov("h1", { source: "human" }));
  mem.consolidate();
  at(T0 + 2 * DAY);
  mem.project.propose({ ...lesson, body: "Run `pnpm db:reset` before tests." }, prov("h2", { source: "human" }));
  mem.consolidate();
  const n = (await mem.project.read("run-migrations-before-tests"))!;
  assert.equal(n.body, "Run `pnpm db:reset` before tests.");
  assert.equal(n.created, iso(T0));
  assert.equal(n.updated, iso(T0 + 2 * DAY));
  assert.ok(n.provenance.some((p) => p.run_id === "h1") && n.provenance.some((p) => p.run_id === "h2"));
  done();
});

test("proposals older than the TTL are dropped, including quarantined ones", () => {
  const { mem, pending, at, done } = setup();
  const old = mem.project.propose(lesson, prov("run-1")).id!;
  const q = mem.project.propose({ title: "Flaky", body: "Retry once." }, prov("run-1", { untrusted: true }));
  assert.equal(q.status, "quarantined");
  at(T0 + 10 * DAY);
  const fresh = mem.project.propose({ title: "Other", body: "Something else." }, prov("run-3")).id!;

  at(T0 + 29 * DAY);
  let report = mem.consolidate();
  assert.deepEqual(report.expired, []);
  assert.equal(report.pending, 2);
  assert.equal(report.quarantined, 1);

  at(T0 + 31 * DAY);
  report = mem.consolidate();
  assert.deepEqual(report.expired, [old, q.id].sort());
  assert.equal(report.pending, 1);
  assert.equal(report.quarantined, 0);
  assert.deepEqual(pending(), [`${fresh}.json`]);
  done();
});

test("consolidate flags notes whose anchors went stale", async () => {
  const { root, mem, done } = setup();
  writeFileSync(join(root, "schema.sql"), "create table a (id int);\n");
  mem.project.propose({ ...lesson, anchors: ["schema.sql"] }, prov("h", { source: "human" }));
  assert.deepEqual(mem.consolidate().stale, []);
  writeFileSync(join(root, "schema.sql"), "create table a (id bigint);\n");
  assert.deepEqual(mem.consolidate().stale, [{ id: "run-migrations-before-tests", anchors: ["schema.sql"] }]);
  assert.equal((await mem.project.read("run-migrations-before-tests"))!.stale, true);
  // The note file itself is unchanged: staleness is computed, so a fix to schema.sql's note is a normal reviewed edit.
  assert.doesNotMatch(readFileSync(join(root, ".harnesskit/memory/notes/run-migrations-before-tests.md"), "utf8"), /stale/);
  done();
});
