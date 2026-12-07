import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelAdapter, StepRequest, StepResult } from "../src/core/types.ts";
import { FileJournalStore } from "../src/durable/journal.ts";
import { HarnessSession, PhaseScriptAdapter, turn } from "../src/kernel/index.ts";
import { codingHarness, runCodingAgent } from "../src/recipes/coding/index.ts";
import { runMultiAgent } from "../src/recipes/multi/index.ts";
import { runResearchAgent } from "../src/recipes/research/index.ts";
import { FixtureSources } from "../src/recipes/research/sources.ts";
import { runTriageAgent } from "../src/recipes/triage/index.ts";
import type { Issue } from "../src/recipes/triage/tracker.ts";

/**
 * One scripted run (or two) per harness that exercises every gate it records,
 * for `skills-gate-coverage.test.ts`. Each returns the gate ids of the
 * `verify.result` events in the harness's own journal(s).
 */

const models = { main: "scripted:test" };
const T = (body: string) => `import { test } from "node:test";\nimport assert from "node:assert/strict";\n${body}\n`;
const text = (req: StepRequest) => req.messages[0]?.parts.map((p) => (p.type === "text" ? p.text : "")).join("") ?? "";
const gatesIn = (runDir: string) => new FileJournalStore(join(runDir, "journal.jsonl")).load().filter((e) => e.type === "verify.result").map((e) => String(e.data["gate"]));
const git = (dir: string) => execSync("git init -q -b main && git -c user.email=t@t -c user.name=t add -A && git -c user.email=t@t -c user.name=t commit -q -m init && git config user.email t@t && git config user.name t", { cwd: dir });
const tmp = (name: string) => mkdtempSync(join(tmpdir(), `hk-gates-${name}-`));

/* --------------------------------- coding ---------------------------------- */

function codingRepo(): string {
  const dir = tmp("coding");
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fx", type: "module", scripts: { test: "node --test" } }));
  writeFileSync(join(dir, "src/math.js"), "export function add(a, b) {\n  return a - b;\n}\n");
  git(dir);
  return dir;
}

const intake = turn.call("i", "submit_intake", { task_type: "bugfix", summary: "add() subtracts", requirements: ["add(a, b) returns a + b"], mentioned_files: ["src/math.js"], difficulty: "low", intent: "add sums", assumptions: [] });

/** A bugfix whose first commit a pre-commit hook rejects once (git_hooks), plus `verify()` in service mode (integrity.protected_files). */
export async function codingGates(): Promise<string[]> {
  const repo = codingRepo();
  const hook = join(repo, ".git/hooks/pre-commit");
  writeFileSync(hook, "#!/bin/sh\nif [ ! -f .git/hk-hook-ran ]; then touch .git/hk-hook-ran; echo 'lint: first commit rejected' >&2; exit 1; fi\n");
  chmodSync(hook, 0o755);
  const adapter = new PhaseScriptAdapter({
    intake: [intake],
    specify: [
      turn.call("s1", "code_create", { path: "test/add.test.js", content: T('import { add } from "../src/math.js";\ntest("add", () => assert.equal(add(2, 3), 5));') }),
      turn.call("s2", "submit_spec", { test_files: ["test/add.test.js"], command: "node --test test/add.test.js", rationale: "add(2,3) is -1" }),
    ],
    localize: [turn.call("l", "submit_localization", { hypotheses: [{ summary: "add uses -", locations: [{ path: "src/math.js", symbol: "add", lines: "1-3" }], confidence: 0.9 }], related_tests: ["test/add.test.js"] })],
    implement: [
      turn.call("m0", "code_view", { path: "src/math.js" }),
      turn.call("m1", "code_edit", { path: "src/math.js", old: "a - b", new: "a + b" }),
      turn.call("m2", "submit_implementation", { summary: "add() returns a + b" }),
      turn.call("m3", "submit_implementation", { summary: "the hook passes now" }), // after the hook's feedback
    ],
    "review.skeptic": [() => turn.call("r", "submit_review", { verdict: "approve", issues: [] })],
  });
  const out = await runCodingAgent({ repo, task: "add(2, 3) returns -1. Fix it.", models, adapter, runId: "gates" });
  if (out.outcome !== "success") throw new Error(`coding scenario: ${out.reason}`);
  const ids = gatesIn(out.runDir);

  const svc = codingRepo();
  const s = await HarnessSession.open(codingHarness, { repo: svc, input: { task: "add(2, 3) returns -1. Fix it." } });
  await s.submit(intake.message.parts.find((p) => p.type === "tool_call")!.input, { requestId: "intake" });
  await s.verify({ requestId: "verify" });
  ids.push(...s.status().gates.map((g) => g.gate));
  rmSync(repo, { recursive: true, force: true });
  rmSync(svc, { recursive: true, force: true });
  return ids;
}

/* ---------------------------------- multi ---------------------------------- */

/** One task: the DAG is first rejected for an acceptance command that already passes, then runs, merges and is accepted. */
export async function multiGates(): Promise<string[]> {
  const dir = tmp("multi");
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fx", type: "module", scripts: { test: "node --test" } }));
  writeFileSync(join(dir, "test/base.test.js"), T('test("base", () => {});'));
  git(dir);
  const task = { id: "a", title: "a", objective: "Add a() in src/a.js with a test.", depends_on: [], acceptance_command: "node --test test/a.test.js", area: ["src/a.js", "test/a.test.js"], do_not_modify: [], mechanical: false };
  const parent = new PhaseScriptAdapter({
    decompose: [
      turn.call("d1", "submit_dag", { tasks: [{ ...task, acceptance_command: "node --test test/base.test.js" }], global_acceptance: "node --test", assumptions: [] }),
      turn.call("d2", "submit_dag", { tasks: [task], global_acceptance: "node --test", assumptions: [] }),
    ],
  });
  const child = new PhaseScriptAdapter({
    intake: [turn.call("i", "submit_intake", { task_type: "feature", summary: "add a", requirements: ["a"], mentioned_files: [], difficulty: "low", intent: "a", assumptions: [] })],
    localize: [turn.call("l", "submit_localization", { hypotheses: [{ summary: "new", locations: [{ path: "src/a.js" }], confidence: 0.9 }], related_tests: [] })],
    implement: [
      turn.call("a", "code_create", { path: "src/a.js", content: "export const a = () => 1;\n" }),
      turn.call("b", "code_create", { path: "test/a.test.js", content: T('import { a } from "../src/a.js";\ntest("a", () => assert.equal(a(), 1));') }),
      turn.call("c", "submit_implementation", { summary: "a()" }),
    ],
  });
  const adapter: ModelAdapter = { provider: "scripted", step: (req): Promise<StepResult> => (/\[task:a attempt:1\]/.test(text(req)) ? child : parent).step(req) };
  const out = await runMultiAgent({ repo: dir, goal: "a", models, adapter, taskProfile: "fast", runId: "gates" });
  if (out.outcome !== "success") throw new Error(`multi scenario: ${out.reason}`);
  const ids = gatesIn(out.runDir);
  rmSync(dir, { recursive: true, force: true });
  return ids;
}

/* --------------------------------- research -------------------------------- */

const RFC = "https://www.rfc-editor.org/rfc/rfc9114";
const corpus = new FixtureSources([
  { url: RFC, title: "RFC 9114: HTTP/3", type: "primary", publisher: "IETF", text: "This document defines HTTP/3. RFC 9114 was published in June 2022 as a Proposed Standard." },
  { url: "https://example.org/quic", title: "QUIC explained", type: "secondary", text: "QUIC runs over UDP rather than TCP." },
]);
const sq = (id: string, question: string) => ({ id, question, boundaries: "-", angle: id });
const findings = (claim: string, url: string, quote: string) => turn.call("f", "submit_findings", { findings: [{ text: claim, evidence: [{ url, quote }], confidence: 0.9 }], leads: [], dead_ends: [] });

/** A survey: two waves with a gap analysis between them, then the report. */
export async function researchGates(): Promise<string[]> {
  const dir = tmp("research");
  const adapter = new PhaseScriptAdapter({
    scope: [turn.call("s", "submit_scope", { tier: "survey", assumptions: [], boundaries: [] })],
    plan: [turn.call("p", "submit_plan", { sub_questions: [sq("s1", "When was HTTP/3 standardized?"), sq("s2", "What does QUIC run on?")] })],
    "research.w1.s1": [turn.call("a", "web_fetch", { url: RFC }), findings("HTTP/3 was published as RFC 9114 in June 2022.", RFC, "RFC 9114 was published in June 2022 as a Proposed Standard.")],
    "research.w1.s2": [turn.call("b", "web_fetch", { url: "https://example.org/quic" }), findings("QUIC runs over UDP rather than TCP.", "https://example.org/quic", "QUIC runs over UDP rather than TCP.")],
    "gaps.w1": [turn.call("g", "submit_gaps", { saturated: false, next: [sq("s3", "What does the standard define?")], contradictions: [] })],
    "research.w2.s3": [turn.call("c", "web_fetch", { url: RFC }), findings("This document defines HTTP/3.", RFC, "This document defines HTTP/3.")],
    write: [turn.call("w", "submit_report", { report: "HTTP/3 was published as RFC 9114 in June 2022 [c1] [c3]. QUIC runs over UDP [c2].", open_questions: [] })],
  });
  const out = await runResearchAgent({ workdir: dir, question: "What is HTTP/3?", sources: corpus, models, adapter, runId: "gates", today: "2026-12-07" });
  if (out.outcome !== "success") throw new Error(`research scenario: ${out.reason}`);
  const ids = gatesIn(out.runDir);
  rmSync(dir, { recursive: true, force: true });
  return ids;
}

/* ---------------------------------- triage --------------------------------- */

const TRACE = "TypeError: Cannot read properties of undefined (reading 'total')\n    at summarize (src/report.js:2:22)\n    at main (src/cli.js:3:3)";
const ISSUE: Issue = { id: "42", title: "Exporting an empty report crashes", body: `Exporting a report with no rows crashes. Error rate spiked after the deploy.\n\n${TRACE}`, labels: [], state: "open" };

function triageRepo(extra: Issue[]) {
  const dir = tmp("triage");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fx", type: "module" }));
  writeFileSync(join(dir, "src/report.js"), "export function summarize(rows) {\n  return { total: rows[0].total, count: rows.length };\n}\n");
  writeFileSync(join(dir, "src/cli.js"), 'import { summarize } from "./report.js";\nexport function main(rows) {\n  return summarize(rows);\n}\n');
  git(dir);
  writeFileSync(join(dir, "tracker.json"), JSON.stringify({ issues: [ISSUE, ...extra], comments: [] }));
  const points = Array.from({ length: 9 }, (_, i) => ({ t: `2026-12-01T${String(6 + i).padStart(2, "0")}:00:00Z`, v: 6 + i >= 10 ? 0.2 : 0.01 }));
  writeFileSync(join(dir, "obs.json"), JSON.stringify({ metrics: { "export.error_rate": points }, logs: [], changes: [] }));
  return { dir, tracker: join(dir, "tracker.json"), obs: join(dir, "obs.json") };
}

/** A full triage (reproduce, observe, root cause, classify), then a confirmed duplicate (dedupe). */
export async function triageGates(): Promise<string[]> {
  const full = triageRepo([]);
  const adapter = new PhaseScriptAdapter({
    reproduce: [
      turn.call("r1", "code_create", { path: ".harness/capsules/42/repro.mjs", content: 'import { summarize } from "../../../src/report.js";\nsummarize([]);\n' }),
      turn.call("r2", "submit_repro", { reproduced: true, command: "node .harness/capsules/42/repro.mjs", files: [".harness/capsules/42/repro.mjs"], expected_signature: "Cannot read properties of undefined", notes: "" }),
    ],
    observe: [turn.call("o1", "obs_metrics_query", { metric: "export.error_rate" }), turn.call("o2", "submit_observation", { summary: "Errors rose at 10:00.", onset: null, candidate_changes: [] })],
    root_cause: [turn.call("h", "submit_root_cause", { hypotheses: [{ summary: "rows[0] unguarded", locations: ["src/report.js:2"], mechanism: "m", prediction: "p", confidence: 0.9, evidence: ["e"] }] })],
    classify: [turn.call("d", "submit_decision", { category: "bug", state: "ready-for-agent", severity: "s2", component: "export", confidence: { severity: 0.9, component: 0.9 }, impact: { summary: "errors", metrics: [] }, evidence: ["repro"], rationale: "r" })],
  });
  const a = await runTriageAgent({ repo: full.dir, issue: ISSUE, trackerPath: full.tracker, observabilityFixture: full.obs, models, adapter, runId: "gates" });
  if (a.outcome !== "success") throw new Error(`triage scenario: ${a.reason}`);
  const dup = triageRepo([{ id: "12", title: "Crash when report is empty", body: `Crashes on export.\n${TRACE}`, labels: ["bug"], state: "open" }]);
  const dedupe = new PhaseScriptAdapter({ dedupe: [turn.call("u", "submit_dedupe", { verdicts: [{ issue_id: "12", verdict: "same_root_cause", evidence: ["identical frames"] }] })] });
  const b = await runTriageAgent({ repo: dup.dir, issue: ISSUE, trackerPath: dup.tracker, models, adapter: dedupe, runId: "gates-dup" });
  if (b.outcome !== "success") throw new Error(`triage duplicate scenario: ${b.reason}`);
  const ids = [...gatesIn(a.runDir), ...gatesIn(b.runDir)];
  rmSync(full.dir, { recursive: true, force: true });
  rmSync(dup.dir, { recursive: true, force: true });
  return ids;
}
