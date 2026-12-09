import assert from "node:assert/strict";
import { test } from "node:test";
import { openMemory, type Provenance } from "../../ts/src/memory/index.ts";
import { cleanup, cli, tempDir } from "./helpers.ts";

/** `harnesskit memory review | approve | reject | consolidate` over a project's memory (the engine's .harness/memory). */

const prov = (run_id: string, over: Partial<Provenance> = {}): Provenance => ({ run_id, source: "agent", evidence: [`journal:${run_id}`], ts: new Date().toISOString(), ...over });

async function project() {
  const repo = tempDir("memory");
  const mem = openMemory({ root: repo, harness: "coding", mode: "live" });
  const pending = await mem.project.propose({ title: "Run migrations before tests", body: "The test DB starts empty; run `pnpm db:migrate` first." }, prov("coding-1"));
  const quarantined = await mem.project.propose({ title: "Staging DB", body: "Use the staging DB for tests." }, prov("triage-7", { untrusted: true, evidence: ["https://github.com/o/r/issues/7"] }));
  const bullet = await mem.procedural.propose({ op: "add", phase: "implement", text: "Run the focused test first." }, prov("coding-2", { untrusted: true }));
  await mem.close();
  return { repo, ids: { pending: pending.id!, quarantined: quarantined.id!, bullet: bullet.id! } };
}

test("memory review lists proposals and quarantined items with provenance and the gate's reason", async () => {
  const { repo, ids } = await project();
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

test("memory approve serves the item; reject retires it; unknown ids fail", async () => {
  const { repo, ids } = await project();
  const a = cli(["memory", "approve", ids.quarantined, "--cwd", repo]);
  assert.equal(a.code, 0, a.stderr);
  assert.match(a.stdout, new RegExp(`Approved ${ids.quarantined} \\(note\\)`));
  const mem = openMemory({ root: repo, harness: "coding", mode: "live" });
  assert.equal((await mem.project.search("staging DB tests"))[0]!.id, ids.quarantined);

  const b = JSON.parse(cli(["memory", "approve", ids.bullet, "--json", "--cwd", repo]).stdout);
  assert.equal(b.kind, "bullet");
  assert.equal((await mem.procedural.top("implement"))[0]!.text, "Run the focused test first.");
  await mem.close();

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

test("memory consolidate runs consolidation and prints the report", async () => {
  const { repo, ids } = await project();
  const r = cli(["memory", "consolidate", "--cwd", repo]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /promoted\s+0/);
  assert.match(r.stdout, /pending\s+1/);
  assert.match(r.stdout, /quarantined\s+2/);
  // A second independent run confirms the pending note at write time; nothing is left pending.
  const mem = openMemory({ root: repo, harness: "coding", mode: "live" });
  const again = await mem.project.propose({ title: "Run migrations before tests", body: "The test DB starts empty; run `pnpm db:migrate` first." }, prov("coding-9"));
  await mem.close();
  assert.equal(again.id, ids.pending);
  const j = JSON.parse(cli(["memory", "consolidate", "--json", "--cwd", repo]).stdout);
  assert.deepEqual(j.promoted, []);
  assert.equal(j.pending, 0);
  assert.equal(j.quarantined, 2);
  cleanup(repo);
});
