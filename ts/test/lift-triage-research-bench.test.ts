import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BENCHMARKS } from "../src/evals/external/index.ts";
import { ResearchBenchmark, TriageBenchmark } from "../src/evals/external/process-bench.ts";

/*
 * Triage and research suites served to the lift runner, so Claude Code (or any
 * CLI agent) can be compared bare vs. harnessed. Both arms get the same
 * repository, the same recorded data and the same written output contract;
 * the grader is the suite's own (field match against human labels; facts
 * backed by re-verified quotes). Predictions are inline, so they grade after
 * the runner deletes the checkout.
 */

const tmp = (p: string) => mkdtempSync(join(tmpdir(), `hk-${p}-`));
const out = () => ({ runId: "t", outDir: tmp("out") });

/* --------------------------------- triage --------------------------------- */

const triage = new TriageBenchmark("triage-labelled");

test("triage bench: registered; the prompt names the issue, the tracker, the policy and the output file", async () => {
  assert.ok(BENCHMARKS["hk-triage-labelled"]);
  const tasks = await triage.tasks();
  assert.equal(tasks.length, 8);
  const t = tasks.find((x) => x.id === "empty-report-crash")!;
  assert.match(t.prompt, /#\d+/);
  assert.match(t.prompt, /\.harnesskit\/issues\/issues\.json/);
  assert.match(t.prompt, /\.harnesskit\/observability\.json/, "tasks with recorded data say so");
  assert.match(t.prompt, /TRIAGE\.md/);
  assert.match(t.prompt, /triage\.json/);
  const plain = tasks.find((x) => x.id === "vague-its-broken")!;
  assert.doesNotMatch(plain.prompt, /observability\.json/);
  assert.deepEqual(triage.harnessFor(t), { name: "triage", input: { issue: JSON.parse(readFileSync(join(import.meta.dirname, "../../evals/suites/triage-labelled/tasks/empty-report-crash/task.json"), "utf8")).issue.id } });
  assert.match(triage.version, /^triage-labelled@/);
});

test("triage bench: the workspace holds the app, the tracker, recorded observability, the policy; a git repo with no remote", async () => {
  const t = (await triage.tasks()).find((x) => x.id === "empty-report-crash")!;
  const ws = await triage.prepare(t, tmp("tr"));
  const store = JSON.parse(readFileSync(join(ws, ".harnesskit/issues/issues.json"), "utf8"));
  assert.ok(store.issues.length >= 2, "the issue plus the existing tracker");
  assert.deepEqual(store.comments, []);
  assert.ok(existsSync(join(ws, ".harnesskit/observability.json")));
  assert.ok(existsSync(join(ws, "src/export/report.js")));
  assert.match(readFileSync(join(ws, "TRIAGE.md"), "utf8"), /ready-for-agent/);
  assert.equal(execSync("git remote", { cwd: ws, encoding: "utf8" }).trim(), "");
  assert.equal(execSync("git log --format=%s", { cwd: ws, encoding: "utf8" }).trim(), "task");
});

test("triage bench: triage.json is graded against the labels; '#101' and '101' are the same issue; no file fails", async () => {
  const t = (await triage.tasks()).find((x) => x.id === "duplicate-empty-report")!;
  const ws = await triage.prepare(t, tmp("tr"));
  const none = await triage.collect(t, ws, "");
  const [g0] = await triage.grade([none!], out());
  assert.equal(g0!.pass, false);

  writeFileSync(join(ws, "triage.json"), JSON.stringify({ category: "bug", state: "wontfix", severity: "s3", component: "export", owner: "@reports-team", duplicate_of: "#101" }));
  const pred = await triage.collect(t, ws, "");
  rmSync(ws, { recursive: true, force: true });
  const [g] = await triage.grade([JSON.parse(JSON.stringify(pred))], out());
  assert.equal(g!.pass, true, JSON.stringify(g!.details));
  assert.equal(g!.status, "resolved");
});

test("triage bench: a HarnessKit run's recorded decision is the harnessed prediction", async () => {
  const t = (await triage.tasks()).find((x) => x.id === "duplicate-empty-report")!;
  const ws = await triage.prepare(t, tmp("tr"));
  writeFileSync(join(ws, "triage.json"), JSON.stringify({ category: "enhancement" }));
  mkdirSync(join(ws, ".harness/runs/r1"), { recursive: true });
  writeFileSync(join(ws, ".harness/runs/r1/case.json"), JSON.stringify({ issue_id: "118", decision: { category: "bug", state: "wontfix", severity: "s3", component: "unknown", duplicate_of: "101", confidence: { severity: 0.5, component: 0.3 }, evidence: [], rationale: "" } }));
  const pred = await triage.collect(t, ws, "");
  assert.equal((pred!.payload as { source: string }).source, "harness");
  const [g] = await triage.grade([pred!], out());
  assert.equal(g!.pass, true, JSON.stringify(g!.details));
});

test("triage bench: the oracle (the human labels) passes every task", async () => {
  const tasks = await triage.tasks();
  const grades = await triage.grade(await triage.oracle(tasks), out());
  assert.equal(grades.length, 8);
  assert.deepEqual(grades.filter((g) => !g.pass).map((g) => g.task), []);
});

/* -------------------------------- research -------------------------------- */

const research = new ResearchBenchmark("research-qa");

test("research bench: registered; the prompt carries the question, the date, the sources dir and the output contract", async () => {
  assert.ok(BENCHMARKS["hk-research-qa"]);
  const tasks = await research.tasks();
  assert.equal(tasks.length, 7);
  const t = tasks.find((x) => x.id === "team-sla")!;
  assert.match(t.prompt, /Team plan/);
  assert.match(t.prompt, /2026-12-07/);
  for (const s of ["sources/", "REPORT.md", "CLAIMS.json", "verbatim"]) assert.ok(t.prompt.includes(s), s);
  assert.deepEqual(research.harnessFor(t), { name: "research", input: { question: JSON.parse(readFileSync(join(import.meta.dirname, "../../evals/suites/research-qa/tasks/team-sla/task.json"), "utf8")).question, today: "2026-12-07" } });
});

test("research bench: the workspace holds the corpus twice: .harnesskit/corpus.json for the server, sources/*.md verbatim for reading", async () => {
  const t = (await research.tasks()).find((x) => x.id === "team-sla")!;
  const ws = await research.prepare(t, tmp("rs"));
  const corpus = JSON.parse(readFileSync(join(ws, ".harnesskit/corpus.json"), "utf8")) as { url: string; text: string }[];
  assert.equal(corpus.length, 11);
  const md = readdirSync(join(ws, "sources")).map((f) => readFileSync(join(ws, "sources", f), "utf8"));
  assert.equal(md.length, 11);
  for (const d of corpus) assert.ok(md.some((m) => m.includes(d.url) && m.includes(d.text)), d.url);
  assert.equal(execSync("git log --format=%s", { cwd: ws, encoding: "utf8" }).trim(), "task");
});

const SLA_QUOTE = "Team plan: Northwind commits to a monthly uptime of 99.9%. If monthly uptime falls below 99.9%, the customer receives a service credit of 10% of the monthly fee; below 99.0%, the credit is 25%.";

test("research bench: REPORT.md + CLAIMS.json are graded by re-verifying quotes; a made-up quote fails", async () => {
  const t = (await research.tasks()).find((x) => x.id === "team-sla")!;
  const ws = await research.prepare(t, tmp("rs"));
  writeFileSync(join(ws, "REPORT.md"), "The Team plan commits to 99.9% monthly uptime; below it the credit is 10% of the monthly fee [c1].\n");
  writeFileSync(join(ws, "CLAIMS.json"), JSON.stringify([{ id: "c1", text: "Team plan: 99.9% uptime, 10% credit", evidence: [{ url: "https://northwind.example/legal/sla", quote: SLA_QUOTE }] }]));
  const good = await research.collect(t, ws, "");
  writeFileSync(join(ws, "CLAIMS.json"), JSON.stringify([{ id: "c1", text: "Team plan: 99.9% uptime, 10% credit", evidence: [{ url: "https://northwind.example/legal/sla", quote: "Northwind guarantees 99.9% uptime and a 10% credit." }] }]));
  const bad = await research.collect(t, ws, "");
  rmSync(ws, { recursive: true, force: true });
  const [g1, g2] = await research.grade([JSON.parse(JSON.stringify(good)), bad!], out());
  assert.equal(g1!.pass, true, JSON.stringify(g1!.details));
  assert.equal(g2!.pass, false);
});

test("research bench: a HarnessKit run's report and claims are the harnessed prediction", async () => {
  const t = (await research.tasks()).find((x) => x.id === "team-sla")!;
  const ws = await research.prepare(t, tmp("rs"));
  mkdirSync(join(ws, ".harness/runs/r1"), { recursive: true });
  writeFileSync(
    join(ws, ".harness/runs/r1/case.json"),
    JSON.stringify({ question: "q", report: "Team plan: 99.9% monthly uptime, 10% credit [c1].\n\n## Claims\n- c1", claims: [{ id: "c1", text: "t", sub_question: "s1", evidence: [{ url: "https://northwind.example/legal/sla", quote: SLA_QUOTE }], sources: [], confidence: 0.9 }] }),
  );
  const pred = await research.collect(t, ws, "");
  assert.equal((pred!.payload as { source: string }).source, "harness");
  const [g] = await research.grade([pred!], out());
  assert.equal(g!.pass, true, JSON.stringify(g!.details));
});

test("research bench: the oracle (recorded findings and report) passes every task", async () => {
  const tasks = await research.tasks();
  const grades = await research.grade(await research.oracle(tasks), out());
  assert.equal(grades.length, 7);
  assert.deepEqual(grades.filter((g) => !g.pass).map((g) => `${g.task}: ${JSON.stringify(g.details).slice(0, 300)}`), []);
});
