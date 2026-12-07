import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileJournalStore } from "../src/durable/journal.ts";
import { HarnessSession, PhaseScriptAdapter, turn } from "../src/kernel/index.ts";
import { renderPlan, validatePlan } from "../src/orchestrate/index.ts";
import { planOf, researchHarness, runResearchAgent } from "../src/recipes/research/index.ts";
import { FixtureSources } from "../src/recipes/research/sources.ts";

/**
 * Research gates under the ids its skills list, and the run as a plan view:
 * scope → plan → map over the wave's sub-questions → gaps → next wave → write.
 */

const corpus = new FixtureSources([
  { url: "https://www.rfc-editor.org/rfc/rfc9114", title: "RFC 9114: HTTP/3", type: "primary", publisher: "IETF", text: "This document defines HTTP/3. RFC 9114 was published in June 2022 as a Proposed Standard." },
  { url: "https://example.org/quic-explained", title: "QUIC explained", type: "secondary", publisher: "Example Blog", text: "HTTP/3 uses QUIC as its transport protocol. QUIC runs over UDP rather than TCP." },
]);
const QUESTION = "What is HTTP/3, when was it standardized, and what does it run on?";
const RFC = "https://www.rfc-editor.org/rfc/rfc9114";
const sq = (id: string, question: string) => ({ id, question, boundaries: "-", angle: id });
const findings = (text: string, url: string, quote: string) => turn.call("f", "submit_findings", { findings: [{ text, evidence: [{ url, quote }], confidence: 0.9 }], leads: [], dead_ends: [] });

const script = () =>
  new PhaseScriptAdapter({
    scope: [turn.call("s", "submit_scope", { tier: "survey", assumptions: [], boundaries: [] })],
    plan: [
      turn.call("p1", "submit_plan", { sub_questions: [sq("s1", "When was HTTP/3 standardized?"), sq("s1", "What does HTTP/3 run on?")] }), // duplicate id
      turn.call("p2", "submit_plan", { sub_questions: [sq("s1", "When was HTTP/3 standardized?"), sq("s2", "What does HTTP/3 run on?")] }),
    ],
    "research.w1.s1": [turn.call("a", "web_fetch", { url: RFC }), findings("HTTP/3 was published as RFC 9114 in June 2022.", RFC, "RFC 9114 was published in June 2022 as a Proposed Standard.")],
    "research.w1.s2": [turn.call("b", "web_fetch", { url: "https://example.org/quic-explained" }), findings("HTTP/3 runs on QUIC, which runs over UDP instead of TCP.", "https://example.org/quic-explained", "QUIC runs over UDP rather than TCP.")],
    "gaps.w1": [
      turn.call("g1", "submit_gaps", { saturated: false, next: [], contradictions: [{ a: "c1", b: "c9", note: "?" }] }), // c9 does not exist
      turn.call("g2", "submit_gaps", { saturated: false, next: [sq("s3", "What does the HTTP/3 standard define?")], contradictions: [] }),
    ],
    "research.w2.s3": [turn.call("c", "web_fetch", { url: RFC }), findings("This document defines HTTP/3.", RFC, "This document defines HTTP/3.")],
    write: [
      turn.call("w1", "submit_report", { report: "HTTP/3 was published as RFC 9114 in June 2021 [c1].", open_questions: [] }), // 2021 is in no cited claim
      turn.call("w2", "submit_report", { report: "HTTP/3 was published as RFC 9114 in June 2022 [c1] [c3].\n\nIt runs on QUIC over UDP [c2].", open_questions: [] }),
    ],
  });

test("research records its skills' gate ids and a plan view of both waves", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-research-plan-"));
  const out = await runResearchAgent({ workdir: dir, question: QUESTION, sources: corpus, models: { main: "scripted:test" }, adapter: script(), runId: "rp", today: "2026-12-07" });
  assert.equal(out.outcome, "success", out.reason);
  const verdicts = new FileJournalStore(join(out.runDir, "journal.jsonl"))
    .load()
    .filter((e) => e.type === "verify.result")
    .map((e) => `${e.data["phase"]} ${e.data["gate"]} ${e.data["pass"]}`);
  assert.deepEqual(verdicts, [
    "plan plan.distinct false",
    "plan plan.distinct true",
    "research.w1.s1 research.quotes true",
    "research.w1.s1 research.primary-source true",
    "research.w1.s2 research.quotes true",
    "research.w1.s2 research.primary-source false",
    "gaps.w1 gaps.claims-exist false",
    "gaps.w1 gaps.claims-exist true",
    "research.w2.s3 research.quotes true",
    "research.w2.s3 research.primary-source true",
    "write citations true",
    "write grounding.numbers false",
    "write citations true",
    "write grounding.numbers true",
  ]);

  const view = planOf(out.case);
  assert.deepEqual(validatePlan(view.plan, view.catalog), []);
  assert.deepEqual(
    view.plan.nodes.map((n) => [n.id, n.kind, view.state.nodes[n.id]!.status]),
    [
      ["scope", "task", "done"],
      ["plan", "task", "done"],
      ["w1", "map", "done"],
      ["gaps1", "task", "done"],
      ["w2", "map", "done"],
      ["write", "join", "done"],
    ],
  );
  assert.deepEqual(view.state.nodes["w1"]!.items!.map((i) => i!.outputs), [{ claims: 1 }, { claims: 1 }]);
  const text = renderPlan(view.plan, view.state, { catalog: view.catalog });
  assert.match(text, /succeeded · 6\/6/);
  assert.match(text, /w1 +map 2\/2/);
  rmSync(dir, { recursive: true, force: true });
});

test("research plan view mid-run: the wave in progress is a running map with pending items", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-research-plan-"));
  const s = await HarnessSession.open(researchHarness, { repo: dir, input: { question: QUESTION, today: "2026-12-07" }, resources: { sources: corpus } });
  assert.equal((await s.submit({ tier: "comparison", assumptions: [], boundaries: [] }, { requestId: "a" })).status, "accepted");
  assert.deepEqual(Object.values(planOf(s.status().case).state.nodes).map((n) => n.status), ["done", "pending", "pending", "pending"], "before the plan: scope done, the rest predicted");
  assert.equal((await s.submit({ sub_questions: [sq("s1", "When?"), sq("s2", "On what?")] }, { requestId: "b" })).status, "accepted");
  await s.callTool("web_fetch", { url: RFC }, { requestId: "c" });
  const quote = "RFC 9114 was published in June 2022 as a Proposed Standard.";
  assert.equal((await s.submit({ findings: [{ text: "HTTP/3 was published as RFC 9114 in June 2022.", evidence: [{ url: RFC, quote }], confidence: 0.9 }], leads: [], dead_ends: [] }, { requestId: "d" })).status, "accepted");
  const view = planOf(s.status().case);
  const w1 = view.state.nodes["w1"]!;
  assert.equal(w1.status, "running");
  assert.deepEqual(w1.items!.map((i) => (i ? i.outputs : null)), [{ claims: 1 }, null]);
  assert.match(renderPlan(view.plan, view.state), /running · 2\/4/);
  rmSync(dir, { recursive: true, force: true });
});
