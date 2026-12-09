import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ContextEngine } from "../src/context/index.ts";
import type { Message } from "../src/core/types.ts";
import { call } from "../src/evals/adapters.ts";
import { RuleDecider } from "../src/kernel/decisions.ts";
import { PhaseScriptAdapter } from "../src/kernel/index.ts";
import { runResearchAgent } from "../src/recipes/research/index.ts";
import { FixtureSources } from "../src/recipes/research/sources.ts";
import { rankFiles } from "../src/recipes/triage/localize.ts";
import { LocalSandbox } from "../src/sandbox/sandbox.ts";

/*
 * Loop decisions (design doc 19): decision points answered by rules, batched stubbing,
 * research landing and claim repair, and the triage localization pre-pass.
 */

test("RuleDecider: nudges at the listed steps, one retry for listed gate kinds, fresh attempts on doubt", () => {
  const d = new RuleDecider({ nudgeAt: [8], retryKinds: ["non_answer"], maxRetries: 1, freshAttempt: { maxAttempts: 3, minConfidence: 0.7 } });
  assert.equal(d.decide("step", { phase: "p", step: 7, maxSteps: 30, calls: {}, errors: 0 }), undefined);
  assert.equal(d.decide("step", { phase: "p", step: 8, maxSteps: 30, calls: {}, errors: 0 })?.action, "nudge");
  assert.equal(d.decide("gate", { phase: "p", gate: "g", attempt: 1, maxAttempts: 3, evidence: { kind: "non_answer" } })?.action, "retry");
  assert.equal(d.decide("gate", { phase: "p", gate: "g", attempt: 2, maxAttempts: 3, evidence: { kind: "non_answer" } })?.action, "accept");
  assert.equal(d.decide("gate", { phase: "p", gate: "g", attempt: 1, maxAttempts: 3, evidence: { kind: "unverified" } })?.action, "accept");
  const strict = new RuleDecider({ neverAccept: ["empty"] });
  assert.equal(strict.decide("gate", { phase: "p", gate: "g", attempt: 3, maxAttempts: 3, evidence: { kind: "empty" } })?.action, "retry", "the kernel then fails the run: attempts are exhausted");
  assert.equal(d.decide("attempt", { phase: "p", attempts: 1, confidence: 0.95, failedChecks: 0, nonAnswer: false })?.action, "stop");
  assert.equal(d.decide("attempt", { phase: "p", attempts: 1, confidence: 0.3, failedChecks: 0, nonAnswer: false })?.action, "fresh_attempt");
  assert.equal(d.decide("attempt", { phase: "p", attempts: 3, confidence: 0.3, failedChecks: 0, nonAnswer: false })?.action, "stop");
});

test("batched stubbing: the cutoff moves every N turns, so the messages before it stay identical between batches", async () => {
  const turn = (i: number): Message[] => [
    { role: "assistant", parts: [{ type: "tool_call", id: `c${i}`, name: "code_view", input: { path: `f${i}` } }] },
    { role: "tool", parts: [{ type: "tool_result", call_id: `c${i}`, content: [{ type: "text", text: `body ${i}` }], is_error: false }] },
  ];
  const history = (n: number): Message[] => [{ role: "user", parts: [{ type: "text", text: "task" }] }, ...Array.from({ length: n }, (_, i) => turn(i + 1)).flat()];
  const stubbed = async (n: number, batch: number) => {
    const c = await new ContextEngine({ budgetTokens: 1e6, clearAfterTurns: 10, clearBatch: batch }).compile({ pinned: "p", skillIndex: "", history: history(n) });
    return c.messages.filter((m) => m.role === "tool" && JSON.stringify(m).includes("[cleared: ")).length;
  };
  assert.deepEqual(await Promise.all([11, 12, 17, 18, 25, 26].map((n) => stubbed(n, 1))), [1, 2, 7, 8, 15, 16], "rolling: one more stub every turn");
  assert.deepEqual(await Promise.all([11, 12, 17, 18, 25, 26].map((n) => stubbed(n, 8))), [0, 0, 0, 8, 8, 16], "batched: eight at a time");
});

const DOCS = [
  { url: "https://d/kay", title: "Ulysses Kay", text: "Ulysses Simpson Kay (January 7, 1917 in Tucson, Arizona) was an American composer.", type: "primary" as const },
  { url: "https://d/tucson", title: "Tucson, Arizona", text: "Tracks include Tucson Raceway Park and Rillito Downs. Tucson Raceway Park hosts NASCAR-sanctioned auto racing events.", type: "primary" as const },
];
const Q = "Where does Ulysses Kay's birth city hold NASCAR races?";
const run = (adapter: PhaseScriptAdapter, runId: string) =>
  runResearchAgent({ workdir: mkdtempSync(join(tmpdir(), "hk-v2-")), question: Q, sources: new FixtureSources(DOCS), models: { main: "scripted:oracle" }, adapter, runId, today: "2026-12-08", strategy: "adaptive" });
const claim = (quote: string) => [{ text: "t", evidence: [{ url: "https://d/tucson", quote }] }];

test("adaptive research: a low-confidence answer stands; no fresh attempt is started", async () => {
  const adapter = new PhaseScriptAdapter({
    answer: [call("web_fetch", { url: "https://d/tucson" }), call("submit_answer", { answer: "Rillito Downs", confidence: 0.3, claims: claim("Tracks include Tucson Raceway Park and Rillito Downs."), explanation: "[c1]" })],
  });
  const out = await run(adapter, "v2a");
  assert.equal(out.outcome, "success", out.reason);
  assert.equal(out.case.answer, "Rillito Downs");
  assert.deepEqual([...new Set(adapter.seen.map((r) => /^\[phase:([\w.-]+)\]/.exec(r.system)![1]))], ["answer"]);
});

test("adaptive research: a non-answer gets one corrective message in the same conversation; unverified quotes are not retried", async () => {
  const adapter = new PhaseScriptAdapter({
    answer: [
      call("web_fetch", { url: "https://d/tucson" }),
      call("submit_answer", { answer: "Not specified in the sources", confidence: 0.2, claims: [], explanation: "-" }),
      (req) => (assert.match(JSON.stringify(req.messages.at(-1)), /never accepted as an answer/), call("submit_answer", { answer: "Tucson Raceway Park", confidence: 0.9, claims: claim("NASCAR races weekly at Tucson Raceway Park."), explanation: "[c1]" })),
    ],
  });
  const out = await run(adapter, "v2b");
  assert.equal(out.outcome, "success", out.reason);
  assert.equal(out.case.answer, "Tucson Raceway Park");
  assert.equal(out.case.answer_support, "unverified", "the made-up quote is accepted without a retry and flagged");
});

test("triage pre-pass: files the issue names and files defining its symbols rank first; tests are demoted", async () => {
  const root = mkdtempSync(join(tmpdir(), "hk-loc-"));
  const put = (p: string, s: string) => (mkdirSync(join(root, p, ".."), { recursive: true }), writeFileSync(join(root, p), s));
  put("pkg/db/query.py", "class QuerySet:\n    def bulk_update(self):\n        pass\n");
  put("pkg/forms/fields.py", "class CharField:\n    def clean(self):\n        pass\n");
  put("tests/test_query.py", "def test_bulk_update():\n    pass\n");
  execSync("git init -q && git add -A", { cwd: root });
  const top = await rankFiles(new LocalSandbox(root), "QuerySet.bulk_update() returns None instead of the row count", 3);
  assert.equal(top[0]!.path, "pkg/db/query.py");
  assert.deepEqual(top[0]!.symbols, ["QuerySet", "QuerySet.bulk_update"]);
  const named = await rankFiles(new LocalSandbox(root), "Crash in pkg.forms.fields when cleaning", 3);
  assert.equal(named[0]!.path, "pkg/forms/fields.py");
});

test("adaptive triage: candidates in the brief, package installs denied; a missing file is hard, escalates, and is never accepted", async () => {
  const { TriageBenchmark } = await import("../src/evals/external/process-bench.ts");
  const { runTriageAgent } = await import("../src/recipes/triage/index.ts");
  const { LocalIssueTracker } = await import("../src/recipes/triage/tracker.ts");
  const bench = new TriageBenchmark();
  const task = (await bench.tasks()).find((t) => t.id === "empty-report-crash")!;
  const ws = await bench.prepare(task, mkdtempSync(join(tmpdir(), "hk-t2-")));
  const trackerPath = join(ws, ".harnesskit/issues/issues.json");
  const issue = new LocalIssueTracker(trackerPath).get((bench.harnessFor(task).input as { issue: string }).issue)!;
  const decision = { category: "bug", state: "ready-for-human", severity: "s2", component: "export", owner: "@reports-team", confidence: { severity: 0.8, component: 0.9 }, evidence: ["x"], rationale: "r" };
  const bad = call("submit_triage", { ...decision, hypotheses: [{ summary: "s", locations: ["src/export/nope.js"], confidence: 0.5 }], reproduced: false, repro_command: null });
  const adapter = new PhaseScriptAdapter({
    investigate: [
      (req) => (assert.match(JSON.stringify(req.messages[0]), /Candidate files ranked by the issue's words[\s\S]*src\/export\/report\.js/), call("shell_run", { command: "pip install requests" })),
      (req) => (assert.match(JSON.stringify(req.messages.at(-1)), /Installing packages is not possible here/), bad),
      (req) => (assert.match(JSON.stringify(req.messages.at(-1)), /does not exist/), bad),
      // Doc 22: a path that does not exist is objective evidence, so the decider never accepts it; the second
      // same-kind rejection escalates to a different action (locate with the code index).
      (req) => (assert.match(JSON.stringify(req.messages.at(-1)), /code_index with command locate/), call("submit_triage", { ...decision, hypotheses: [{ summary: "s", locations: ["src/export/report.js:2"], confidence: 0.8 }], reproduced: false, repro_command: null })),
    ],
  });
  const out = await runTriageAgent({ repo: ws, issue, trackerPath, models: { main: "scripted:oracle" }, adapter, runId: "t2", strategy: "adaptive" });
  assert.equal(out.outcome, "success", out.reason);
  assert.equal(out.case.root_cause?.[0]?.locations[0], "src/export/report.js:2");
});

test("adaptive research: claims sent as plain strings are kept as unverified claims, not rejected; no nudges", async () => {
  const adapter = new PhaseScriptAdapter({
    answer: [call("web_fetch", { url: "https://d/tucson" }), call("submit_answer", { answer: "Tucson Raceway Park", confidence: 0.8, claims: "['Tucson Raceway Park hosts NASCAR events', 'Kay was born in Tucson']", explanation: "x" })],
  });
  const out = await run(adapter, "v2c");
  assert.equal(out.outcome, "success", out.reason);
  assert.equal(out.case.answer, "Tucson Raceway Park");
  assert.equal(out.case.answer_support, "unverified");
});
