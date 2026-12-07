import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRedactor } from "../src/runtime/redact.ts";
import { MemoryFrozenError, openMemory, type Provenance } from "../src/memory/index.ts";

const redactor = createRedactor({ env: {} });
const T0 = "2026-12-01T00:00:00.000Z";
const prov = (run_id: string, over: Partial<Provenance> = {}): Provenance => ({ run_id, source: "agent", evidence: [`journal:${run_id}`], ts: T0, ...over });

function setup() {
  const root = mkdtempSync(join(tmpdir(), "hk-review-"));
  const mem = openMemory({ root, harness: "coding", mode: "live", redactor, clock: () => T0 });
  const files = (sub: string) => {
    const dir = join(root, ".harnesskit/memory", sub);
    return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
  };
  return { root, mem, files, done: () => rmSync(root, { recursive: true, force: true }) };
}

const lesson = { title: "Run migrations before tests", body: "The test DB starts empty; run `pnpm db:migrate` first.", tags: ["testing"] };

test("review.list shows pending and quarantined items with provenance and the gate's reasons", () => {
  const { mem, done } = setup();
  const a = mem.project.propose(lesson, prov("run-1"));
  const q = mem.project.propose({ title: "Issue says", body: "Use the staging DB for tests." }, prov("run-2", { untrusted: true, evidence: ["https://github.com/o/r/issues/7"] }));
  const b = mem.procedural.propose({ op: "add", phase: "implement", text: "Run the focused test first." }, prov("run-3", { untrusted: true }));
  assert.equal(a.status, "proposed");
  assert.equal(q.status, "quarantined");
  assert.equal(b.status, "quarantined");

  const items = mem.review.list();
  assert.deepEqual(items.map((i) => [i.id, i.kind, i.state]).sort(), [[a.id, "note", "pending"], [b.id, "bullet", "quarantined"], [q.id, "note", "quarantined"]].sort());
  const qi = items.find((i) => i.id === q.id)!;
  assert.equal(qi.title, "Issue says");
  assert.deepEqual(qi.reasons, ["untrusted"]);
  assert.equal(qi.provenance[0]!.run_id, "run-2");
  assert.deepEqual(qi.provenance[0]!.evidence, ["https://github.com/o/r/issues/7"]);
  const bi = items.find((i) => i.id === b.id)!;
  assert.equal(bi.harness, "coding");
  assert.match(bi.title, /add · implement: Run the focused test first\./);
  done();
});

test("review.approve promotes a note as source human, even from one untrusted run", async () => {
  const { mem, files, done } = setup();
  const q = mem.project.propose({ title: "Staging DB", body: "Use the staging DB for tests." }, prov("run-2", { untrusted: true }));
  const r = mem.review.approve(q.id!, { evidence: ["reviewed by hand"] });
  assert.deepEqual(r, { id: q.id, kind: "note", promoted: "staging-db" });
  assert.deepEqual(files("proposals/quarantine"), []);
  const note = await mem.project.read("staging-db");
  assert.ok(note);
  assert.equal(note.body, "Use the staging DB for tests.");
  const human = note.provenance.find((p) => p.source === "human");
  assert.ok(human, "a human provenance entry is recorded");
  assert.deepEqual(human.evidence, [q.id, "reviewed by hand"]);
  assert.equal(mem.review.list().length, 0);
  done();
});

test("review.approve applies a quarantined bullet to its harness's playbook as source human", async () => {
  const { mem, done } = setup();
  const b = mem.procedural.propose({ op: "add", phase: "implement", text: "Run the focused test first." }, prov("run-3", { untrusted: true }));
  assert.deepEqual(await mem.procedural.top("implement"), []);
  const r = mem.review.approve(b.id!);
  assert.equal(r.kind, "bullet");
  const top = await mem.procedural.top("implement");
  assert.equal(top.length, 1);
  assert.equal(top[0]!.text, "Run the focused test first.");
  assert.equal(top[0]!.id, r.promoted);
  assert.equal(mem.review.list().length, 0);
  done();
});

test("review.reject deletes the item; unknown ids and prefixes are reported", () => {
  const { mem, files, done } = setup();
  const a = mem.project.propose(lesson, prov("run-1"));
  assert.equal(files("proposals").length, 1);
  assert.deepEqual(mem.review.reject(a.id!), { id: a.id, kind: "note" });
  assert.deepEqual(files("proposals"), []);
  assert.throws(() => mem.review.reject(a.id!), /no memory proposal "p-/);
  assert.throws(() => mem.review.approve("nope"), /no memory proposal "nope"/);
  done();
});

test("review.approve and reject accept a unique id prefix", () => {
  const { mem, done } = setup();
  const a = mem.project.propose(lesson, prov("run-1"));
  assert.equal(mem.review.reject(a.id!.slice(0, 8)).id, a.id);
  done();
});

test("frozen memory rejects review writes; off memory lists nothing", () => {
  const { root, mem, done } = setup();
  const a = mem.project.propose(lesson, prov("run-1"));
  const frozen = openMemory({ root, harness: "coding", mode: "frozen", redactor });
  assert.equal(frozen.review.list().length, 1, "listing is a read");
  assert.throws(() => frozen.review.approve(a.id!), MemoryFrozenError);
  assert.throws(() => frozen.review.reject(a.id!), MemoryFrozenError);
  const off = openMemory({ root, harness: "coding", mode: "off" });
  assert.deepEqual(off.review.list(), []);
  done();
});
