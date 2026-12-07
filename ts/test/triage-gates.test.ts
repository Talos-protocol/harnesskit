import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { StepRequest } from "../src/core/types.ts";
import { FileJournalStore } from "../src/durable/journal.ts";
import { PhaseScriptAdapter, turn } from "../src/kernel/index.ts";
import { runTriageAgent } from "../src/recipes/triage/index.ts";
import type { Issue } from "../src/recipes/triage/tracker.ts";

/** Triage records the gate ids its skills list: repro / repro.red / repro.symptom-match, dedupe.evidence, observe.queries, root_cause.grounded, grounding. */

const TRACE = "TypeError: Cannot read properties of undefined (reading 'total')\n    at summarize (src/report.js:2:22)\n    at main (src/cli.js:3:3)";
const ISSUE: Issue = { id: "42", title: "Exporting an empty report crashes", body: `Exporting a report with no rows crashes. Error rate spiked after the deploy.\n\n${TRACE}`, labels: [], state: "open" };

function fixture(extra: Issue[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "hk-triage-gates-"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fx", type: "module" }));
  writeFileSync(join(dir, "src/report.js"), "export function summarize(rows) {\n  return { total: rows[0].total, count: rows.length };\n}\n");
  writeFileSync(join(dir, "src/cli.js"), 'import { summarize } from "./report.js";\nexport function main(rows) {\n  return summarize(rows);\n}\n');
  execSync("git init -q -b main && git -c user.email=t@t -c user.name=t add -A && git -c user.email=t@t -c user.name=t commit -q -m init", { cwd: dir });
  const tracker = join(dir, "tracker.json");
  writeFileSync(tracker, JSON.stringify({ issues: [ISSUE, ...extra], comments: [] }));
  const hourly = (f: (h: number) => number) => Array.from({ length: 9 }, (_, i) => ({ t: `2026-12-01T${String(6 + i).padStart(2, "0")}:00:00Z`, v: f(6 + i) }));
  writeFileSync(join(dir, "obs.json"), JSON.stringify({ metrics: { "export.error_rate": hourly((h) => (h >= 10 ? 0.2 : 0.01)) }, logs: [], changes: [{ t: "2026-12-01T09:58:00Z", kind: "deploy", ref: "v1.4.0", service: "export" }] }));
  return { dir, tracker, obs: join(dir, "obs.json") };
}

const REPRO = 'import { summarize } from "../../../src/report.js";\nsummarize([]);\n';
const hypothesis = (location: string) => ({ summary: "summarize() reads rows[0] without a guard", locations: [location], mechanism: "rows[0] is undefined for []", prediction: "summarize([]) throws", confidence: 0.9, evidence: ["capsule fails"] });
const decision = (metrics: unknown[]) =>
  turn.call("d", "submit_decision", { category: "bug", state: "ready-for-agent", severity: "s2", component: "export", confidence: { severity: 0.85, component: 0.9 }, impact: { summary: "errors", metrics }, evidence: ["repro"], rationale: "rows[0]" });
const errorRate = (req: StepRequest, value?: number) => {
  const text = req.messages[0]!.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
  const [, id, json] = /^query_id (\S+): .*"metric":"export\.error_rate".* → (\{.*\})$/m.exec(text)!;
  return [{ name: "export.error_rate.current_mean", value: value ?? JSON.parse(json!)["current_mean"], unit: "ratio", query_id: id, field: "/current_mean" }];
};

const verdicts = (runDir: string) =>
  new FileJournalStore(join(runDir, "journal.jsonl"))
    .load()
    .filter((e) => e.type === "verify.result")
    .map((e) => `${e.data["gate"]} ${e.data["pass"]}`);

const models = { main: "scripted:test" };

test("triage: the repro verdict is split into repro.red and repro.symptom-match; observe, root cause and classify record their gates", async () => {
  const fx = fixture();
  const adapter = new PhaseScriptAdapter({
    reproduce: [
      turn.call("r1", "code_create", { path: ".harness/capsules/42/repro.mjs", content: REPRO }),
      turn.call("r2", "submit_repro", { reproduced: true, command: "node .harness/capsules/42/repro.mjs", files: [".harness/capsules/42/repro.mjs"], expected_signature: "Cannot read properties of undefined", notes: "" }),
    ],
    observe: [turn.call("o1", "obs_metrics_query", { metric: "export.error_rate" }), turn.call("o2", "submit_observation", { summary: "Error rate stepped up at 10:00.", onset: "2026-12-01T10:00:00Z", candidate_changes: [] })],
    root_cause: [
      turn.call("h1", "submit_root_cause", { hypotheses: [hypothesis("src/reporting.js:2")] }), // no such file
      turn.call("h2", "submit_root_cause", { hypotheses: [hypothesis("src/report.js:2")] }),
    ],
    classify: [(req) => decision(errorRate(req, 0.25)), (req) => decision(errorRate(req))],
  });
  const out = await runTriageAgent({ repo: fx.dir, issue: ISSUE, trackerPath: fx.tracker, observabilityFixture: fx.obs, models, adapter, runId: "g1" });
  assert.equal(out.outcome, "success", out.reason);
  assert.equal(out.case.repro?.status, "yes");
  assert.deepEqual(verdicts(out.runDir), [
    "repro true",
    "repro.red true",
    "repro.symptom-match true",
    "observe.queries true",
    "root_cause.grounded false",
    "root_cause.grounded true",
    "grounding false",
    "grounding true",
  ]);
  const feedback = adapter.seen.find((r) => r.system.startsWith("[phase:root_cause]") && JSON.stringify(r.messages).includes("src/reporting.js"));
  assert.ok(feedback && JSON.stringify(feedback.messages).includes("does not exist"), "the missing location goes back as feedback");
  rmSync(fx.dir, { recursive: true, force: true });
});

test("triage: a red repro without the reported symptom fails repro.symptom-match and stays a finding", async () => {
  const fx = fixture();
  const adapter = new PhaseScriptAdapter({
    reproduce: [
      turn.call("r1", "code_create", { path: ".harness/capsules/42/repro.mjs", content: REPRO }),
      turn.call("r2", "submit_repro", { reproduced: true, command: "node .harness/capsules/42/repro.mjs", files: [".harness/capsules/42/repro.mjs"], expected_signature: "RangeError: invalid date", notes: "" }),
    ],
    root_cause: [turn.call("h", "submit_root_cause", { hypotheses: [hypothesis("src/report.js")] })],
    classify: [decision([])],
  });
  const out = await runTriageAgent({ repo: fx.dir, issue: ISSUE, trackerPath: fx.tracker, models, adapter, runId: "g2" });
  assert.equal(out.outcome, "success", out.reason);
  assert.equal(out.case.repro?.status, "no");
  assert.deepEqual(verdicts(out.runDir).slice(0, 3), ["repro false", "repro.red true", "repro.symptom-match false"]);
  rmSync(fx.dir, { recursive: true, force: true });
});

test("triage: dedupe.evidence sends a duplicate verdict without evidence back", async () => {
  const fx = fixture([{ id: "12", title: "Crash when report is empty", body: `Crashes on export.\n${TRACE.replace("2:22", "2:9")}`, labels: ["bug"], state: "open" }]);
  const adapter = new PhaseScriptAdapter({
    dedupe: [
      turn.call("u1", "submit_dedupe", { verdicts: [{ issue_id: "12", verdict: "same_root_cause", evidence: [] }, { issue_id: "99", verdict: "different", evidence: [] }] }),
      turn.call("u2", "submit_dedupe", { verdicts: [{ issue_id: "12", verdict: "same_root_cause", evidence: ["identical frames summarize@src/report.js"] }] }),
    ],
  });
  const out = await runTriageAgent({ repo: fx.dir, issue: ISSUE, trackerPath: fx.tracker, models, adapter, runId: "g3" });
  assert.equal(out.outcome, "success", out.reason);
  assert.equal(out.decision?.duplicate_of, "12");
  assert.deepEqual(verdicts(out.runDir), ["dedupe.evidence false", "dedupe.evidence true"]);
  const feedback = JSON.stringify(adapter.seen.at(-1)!.messages);
  assert.match(feedback, /issue 12: a same_root_cause verdict needs evidence/);
  assert.match(feedback, /issue 99 is not a candidate/);
  rmSync(fx.dir, { recursive: true, force: true });
});
