import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { call } from "../src/evals/adapters.ts";
import { TriageBenchmark } from "../src/evals/external/process-bench.ts";
import { PhaseScriptAdapter } from "../src/kernel/index.ts";
import { runTriageAgent } from "../src/recipes/triage/index.ts";
import { LocalIssueTracker } from "../src/recipes/triage/tracker.ts";

/*
 * Triage, adaptive strategy: one investigate conversation (duplicate
 * candidates, code, production data when recorded) ending in one submission:
 * ranked root-cause locations and the decision. Code still checks that every
 * location exists, a duplicate names a real issue, a claimed reproduction
 * really fails, and impact numbers trace to recorded queries.
 */

const bench = new TriageBenchmark();
const tmp = () => mkdtempSync(join(tmpdir(), "hk-ta-"));
async function setup(id: string) {
  const task = (await bench.tasks()).find((t) => t.id === id)!;
  const ws = await bench.prepare(task, tmp());
  const trackerPath = join(ws, ".harnesskit/issues/issues.json");
  const issueId = (bench.harnessFor(task).input as { issue: string }).issue;
  return { ws, trackerPath, issue: new LocalIssueTracker(trackerPath).get(issueId)! };
}
const decision = (over: object = {}) => ({ category: "bug", state: "ready-for-human", severity: "s2", component: "export", owner: "@reports-team", confidence: { severity: 0.8, component: 0.9 }, evidence: ["src/export/report.js:2"], rationale: "empty rows are not handled", ...over });
const hyp = (loc: string) => ({ summary: "summarize reads rows[0] without a guard", locations: [loc], mechanism: "undefined.total", prediction: "an empty report throws", confidence: 0.85, evidence: [loc] });

test("adaptive triage: one investigate phase; root-cause locations are checked; the decision is applied to the tracker", async () => {
  const { ws, trackerPath, issue } = await setup("empty-report-crash");
  const adapter = new PhaseScriptAdapter({
    investigate: [
      call("code_view", { path: "src/export/report.js" }),
      call("submit_triage", { ...decision(), hypotheses: [hyp("src/export/nope.js:1")], reproduced: false, repro_command: null }),
      (req) => (assert.match(JSON.stringify(req.messages.at(-1)), /nope\.js[\s\S]*does not exist/), call("submit_triage", { ...decision(), hypotheses: [hyp("src/export/report.js:2")], reproduced: false, repro_command: null })),
    ],
  });
  const out = await runTriageAgent({ repo: ws, issue, trackerPath, models: { main: "scripted:oracle" }, adapter, runId: "ta1", strategy: "adaptive" });
  assert.equal(out.outcome, "success", out.reason);
  assert.equal(out.decision?.component, "export");
  assert.equal(out.case.root_cause?.[0]?.locations[0], "src/export/report.js:2");
  assert.deepEqual([...new Set(adapter.seen.map((r) => /^\[phase:([\w.-]+)\]/.exec(r.system)![1]))], ["investigate"]);
  assert.ok(JSON.parse(readFileSync(trackerPath, "utf8")).comments.length === 1, "the triage comment is posted");
});

test("adaptive triage: a duplicate must name an issue in the tracker; a claimed reproduction must actually fail", async () => {
  const { ws, trackerPath, issue } = await setup("duplicate-empty-report");
  const dup = (id: string) => call("submit_triage", { ...decision({ state: "wontfix", duplicate_of: id, confidence: { severity: 0.5, component: 0.5, duplicate: 0.95 } }), hypotheses: [], reproduced: false, repro_command: null });
  const adapter = new PhaseScriptAdapter({ investigate: [dup("9999"), (req) => (assert.match(JSON.stringify(req.messages.at(-1)), /9999[\s\S]*not an issue in the tracker/), dup("#101"))] });
  const out = await runTriageAgent({ repo: ws, issue, trackerPath, models: { main: "scripted:oracle" }, adapter, runId: "ta2", strategy: "adaptive" });
  assert.equal(out.outcome, "success", out.reason);
  assert.equal(out.decision?.duplicate_of, "101");

  const b = await setup("empty-report-crash");
  const claim = (cmd: string) => call("submit_triage", { ...decision({ state: "ready-for-agent" }), hypotheses: [hyp("src/export/report.js:2")], reproduced: true, repro_command: cmd });
  const adapter2 = new PhaseScriptAdapter({ investigate: [claim("true"), (req) => (assert.match(JSON.stringify(req.messages.at(-1)), /exited 0/), claim("node -e \"process.exit(3)\""))] });
  const out2 = await runTriageAgent({ repo: b.ws, issue: b.issue, trackerPath: b.trackerPath, models: { main: "scripted:oracle" }, adapter: adapter2, runId: "ta3", strategy: "adaptive" });
  assert.equal(out2.outcome, "success", out2.reason);
  assert.equal(out2.case.repro?.status, "yes");
  assert.equal(out2.decision?.state, "ready-for-agent", "reproduced with a confident root cause");
});
