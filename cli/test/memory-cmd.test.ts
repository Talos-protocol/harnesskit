import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { openMemory, type Provenance } from "../../ts/src/memory/index.ts";
import { cleanup, cli, tempDir } from "./helpers.ts";

/** `harnesskit memory review | approve | reject | consolidate` over a project's .harnesskit/memory. */

const prov = (run_id: string, over: Partial<Provenance> = {}): Provenance => ({ run_id, source: "agent", evidence: [`journal:${run_id}`], ts: new Date().toISOString(), ...over });

function project() {
  const repo = tempDir("memory");
  const mem = openMemory({ root: repo, harness: "coding", mode: "live" });
  const pending = mem.project.propose({ title: "Run migrations before tests", body: "The test DB starts empty; run `pnpm db:migrate` first." }, prov("coding-1"));
  const quarantined = mem.project.propose({ title: "Staging DB", body: "Use the staging DB for tests." }, prov("triage-7", { untrusted: true, evidence: ["https://github.com/o/r/issues/7"] }));
  const bullet = mem.procedural.propose({ op: "add", phase: "implement", text: "Run the focused test first." }, prov("coding-2", { untrusted: true }));
  mem.close();
  return { repo, ids: { pending: pending.id!, quarantined: quarantined.id!, bullet: bullet.id! } };
}

test("memory review lists proposals and quarantined items with provenance and the gate's reason", () => {
  const { repo, ids } = project();
  const r = cli(["memory", "review", "--cwd", repo]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`${ids.pending}\\s+note\\s+pending`));
  assert.match(r.stdout, new RegExp(`${ids.quarantined}\\s+note\\s+quarantined`));
  assert.match(r.stdout, new RegExp(`${ids.bullet}\\s+bullet\\s+quarantined`));
  assert.match(r.stdout, /Staging DB/);
  assert.match(r.stdout, /gate\s+untrusted/);
  assert.match(r.stdout, /from\s+agent triage-7 \(untrusted\) · https:\/\/github\.com\/o\/r\/issues\/7/);
  assert.match(r.stdout, /harnesskit memory approve <id>/);

  const j = JSON.parse(cli(["memory", "review", "--json", "--cwd", repo]).stdout);
  assert.equal(j.items.length, 3);
  const q = j.items.find((i: { id: string }) => i.id === ids.quarantined);
  assert.deepEqual(q.reasons, ["untrusted"]);
  assert.equal(q.provenance[0].run_id, "triage-7");
  assert.equal(cli(["memory", "--cwd", repo]).stdout, r.stdout, "`memory` defaults to `memory review`");
  cleanup(repo);
});

test("memory approve promotes as source human; reject deletes; unknown ids fail", () => {
  const { repo, ids } = project();
  const a = cli(["memory", "approve", ids.quarantined, "--cwd", repo]);
  assert.equal(a.code, 0, a.stderr);
  assert.match(a.stdout, /Approved .* → note staging-db/);
  const note = readFileSync(join(repo, ".harnesskit/memory/notes/staging-db.md"), "utf8");
  assert.match(note, /"source": ?"human"/);

  const b = JSON.parse(cli(["memory", "approve", ids.bullet, "--json", "--cwd", repo]).stdout);
  assert.equal(b.kind, "bullet");
  assert.ok(existsSync(join(repo, ".harnesskit/memory/playbooks/coding.jsonl")));

  const rj = cli(["memory", "reject", ids.pending.slice(0, 8), "--cwd", repo]);
  assert.equal(rj.code, 0, rj.stderr);
  assert.match(rj.stdout, new RegExp(`Rejected ${ids.pending}`));
  assert.match(cli(["memory", "review", "--cwd", repo]).stdout, /No memory proposals/);

  const missing = cli(["memory", "reject", "p-nope", "--cwd", repo]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /No memory proposal "p-nope"/);
  assert.match(missing.stderr, /harnesskit memory review/);
  assert.equal(cli(["memory", "approve", "--cwd", repo]).code, 2, "the id is required");
  cleanup(repo);
});

test("memory consolidate runs consolidation and prints the report", () => {
  const { repo, ids } = project();
  const mem = openMemory({ root: repo, harness: "coding", mode: "live" });
  mem.project.propose({ title: "Run migrations before tests", body: "The test DB starts empty; run `pnpm db:migrate` first." }, prov("coding-9"));
  mem.close();
  const r = cli(["memory", "consolidate", "--cwd", repo]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /promoted\s+1/);
  assert.match(r.stdout, /run-migrations-before-tests \(independent_runs\)/);
  assert.match(r.stdout, /quarantined\s+2/);
  const j = JSON.parse(cli(["memory", "consolidate", "--json", "--cwd", repo]).stdout);
  assert.deepEqual(j.promoted, []);
  assert.equal(j.quarantined, 2);
  assert.ok(!JSON.stringify(j).includes(ids.pending));
  cleanup(repo);
});
