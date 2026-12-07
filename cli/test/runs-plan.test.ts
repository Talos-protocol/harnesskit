import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { cleanup, cli, tempDir } from "./helpers.ts";

/**
 * `runs show <id> --plan`: the run's plan view from its case file, through
 * the recipes' `planOf(case)` and orchestrate's `renderPlan` / `planToJson`.
 */
let repo: string;

function writeRun(id: string, harness: string, kase: Record<string, unknown> | undefined, finished = true): void {
  const dir = join(repo, ".harness/runs", id);
  mkdirSync(dir, { recursive: true });
  const ev = (seq: number, type: string, data: Record<string, unknown>) => JSON.stringify({ v: "harnesskit/0.1", run_id: id, seq, ts: `2026-12-06T10:00:0${seq}.000Z`, type, data });
  const lines = [ev(0, "run.started", { harness, version: "0.2.0", profile: "standard" })];
  if (finished) lines.push(ev(1, "run.finished", { outcome: "success" }));
  writeFileSync(join(dir, "journal.jsonl"), `${lines.join("\n")}\n`);
  if (kase) writeFileSync(join(dir, "case.json"), JSON.stringify(kase, null, 2));
}

const researchCase = {
  question: "How fast is the ingest service after the 3.0 release?",
  scope: { tier: "standard", assumptions: [], boundaries: [], date: "2026-12-06" },
  plan: [{ id: "q1", text: "Ingest 3.0 throughput" }, { id: "q2", text: "Ingest 2.0 throughput" }],
  waves: [
    {
      n: 1,
      sub_questions: ["q1", "q2"],
      accepted: 3,
      rejected: [],
      items: [
        { id: "q1", status: "done", accepted: 2 },
        { id: "q2", status: "done", accepted: 1 },
      ],
      done: true,
    },
  ],
  gaps: [{ wave: 1, saturated: true, next: [] }],
  report: "# Report\n",
};

before(() => {
  repo = tempDir("plan");
  writeRun("research-1a2b", "research", researchCase);
  writeRun("research-empty", "research", { question: "What is new in Node 26?" }, false);
  writeRun("multi-early", "multi", { goal: "add CSV and JSON exporters" }, false);
  writeRun("coding-1", "coding", { task: "fix add()" });
});

after(() => cleanup(repo));

test("runs show --plan renders a research run's plan from its case file", () => {
  const r = cli(["runs", "show", "research-1a2b", "--plan", "--cwd", repo]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /╭─ research /);
  assert.match(r.stdout, /succeeded · 5\/5/);
  assert.match(r.stdout, /How fast is the ingest service after the 3\.0 release\?/);
  for (const node of ["scope", "plan", "w1", "gaps1", "write"]) assert.match(r.stdout, new RegExp(`\\b${node}\\b`), node);
  assert.match(r.stdout, /map 2\/2/);
  assert.doesNotMatch(r.stdout, /SEQ\s+T\+/, "--plan replaces the event timeline");
});

test("runs show --plan on an unfinished research run shows pending nodes", () => {
  const r = cli(["runs", "show", "research-empty", "--plan", "--cwd", repo]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /pending · 0\/4/);
  assert.match(r.stdout, /○ 4 pending/);
});

test("runs show --plan --json prints planToJson", () => {
  const r = cli(["runs", "show", "research-1a2b", "--plan", "--json", "--cwd", repo]);
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.version, 1);
  assert.equal(j.id, "research");
  assert.equal(j.status, "succeeded");
  assert.deepEqual(j.nodes.map((n: { id: string }) => n.id).sort(), ["gaps1", "plan", "scope", "w1", "write"]);
  assert.ok(Array.isArray(j.edges));
});

test("runs show --plan explains when there is no plan to show", () => {
  const coding = cli(["runs", "show", "coding-1", "--plan", "--cwd", repo]);
  assert.equal(coding.code, 1);
  assert.match(coding.stderr, /coding run/);
  assert.match(coding.stderr, /multi and research/);
  assert.match(coding.stderr, /harnesskit runs show coding-1/);

  const early = cli(["runs", "show", "multi-early", "--plan", "--cwd", repo]);
  assert.equal(early.code, 1);
  assert.match(early.stderr, /no accepted task plan yet/);

  const json = cli(["runs", "show", "coding-1", "--plan", "--json", "--cwd", repo]);
  assert.equal(json.code, 1);
  assert.equal(JSON.parse(json.stdout).error.code, "no_plan");
});
