import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { call } from "../src/evals/adapters.ts";
import { PhaseScriptAdapter } from "../src/kernel/index.ts";
import { runResearchAgent } from "../src/recipes/research/index.ts";
import { FixtureSources } from "../src/recipes/research/sources.ts";

/*
 * Research, adaptive strategy: one conversation that searches, reads and
 * answers. The harness still verifies every quote in code, but an unverified
 * claim is dropped and reported, never a reason to withhold the answer; the
 * short answer is recorded on its own (no citation markers) for callers that
 * need the answer rather than the report.
 */

const DOCS = [
  { url: "https://d/kay", title: "Ulysses Kay", text: "Ulysses Simpson Kay (January 7, 1917 in Tucson, Arizona) was an American composer.", type: "primary" as const },
  { url: "https://d/tucson", title: "Tucson, Arizona", text: "Tracks include Tucson Raceway Park and Rillito Downs. Tucson Raceway Park hosts NASCAR-sanctioned auto racing events.", type: "primary" as const },
];
const Q = "Where does Ulysses Kay's birth city hold NASCAR races?";
const run = (adapter: PhaseScriptAdapter, runId: string) =>
  runResearchAgent({ workdir: mkdtempSync(join(tmpdir(), "hk-ra-")), question: Q, sources: new FixtureSources(DOCS), models: { main: "scripted:oracle" }, adapter, runId, today: "2026-12-08", strategy: "adaptive" });

const good = { url: "https://d/tucson", quote: "Tucson Raceway Park hosts NASCAR-sanctioned auto racing events." };

test("adaptive research: one answer phase; the short answer is recorded without markers; quotes are verified in code", async () => {
  const adapter = new PhaseScriptAdapter({
    answer: [
      call("web_search", { query: "Ulysses Kay" }),
      call("web_fetch", { url: "https://d/kay" }),
      call("web_fetch", { url: "https://d/tucson" }),
      call("submit_answer", { answer: "Tucson Raceway Park [c2]", confidence: 0.9, claims: [{ text: "Kay was born in Tucson", evidence: [{ url: "https://d/kay", quote: "January 7, 1917 in Tucson, Arizona" }] }, { text: "NASCAR events are at Tucson Raceway Park", evidence: [good] }], explanation: "Kay was born in Tucson [c1]; its NASCAR venue is Tucson Raceway Park [c2]." }),
    ],
  });
  const out = await run(adapter, "ra1");
  assert.equal(out.outcome, "success", out.reason);
  assert.equal(out.case.answer, "Tucson Raceway Park");
  assert.equal(out.case.claims?.length, 2);
  assert.match(out.report!, /Answer: Tucson Raceway Park\n/);
  assert.deepEqual([...new Set(adapter.seen.map((r) => /^\[phase:([\w.-]+)\]/.exec(r.system)![1]))], ["answer"]);
});

test("adaptive research: a made-up quote is sent back once; if it stays unverified the answer is still given, flagged, never withheld", async () => {
  const bad = { answer: "Tucson Raceway Park", confidence: 0.6, claims: [{ text: "NASCAR at Tucson Raceway Park", evidence: [{ url: "https://d/tucson", quote: "NASCAR races are held at Tucson Raceway Park every week." }] }], explanation: "See [c1]." };
  const adapter = new PhaseScriptAdapter({
    answer: [call("web_fetch", { url: "https://d/tucson" }), call("submit_answer", bad), (req) => (assert.match(JSON.stringify(req.messages.at(-1)), /quote not found verbatim/), call("submit_answer", { ...bad, confidence: 0.5 }))],
  });
  const out = await run(adapter, "ra2");
  assert.equal(out.outcome, "success", out.reason);
  assert.equal(out.case.answer, "Tucson Raceway Park");
  assert.equal(out.case.claims?.length, 0);
  assert.equal(out.case.answer_support, "unverified");

  const empty = new PhaseScriptAdapter({ answer: Array.from({ length: 4 }, (_, i) => call("submit_answer", { answer: " ", confidence: 0, claims: [], explanation: `x${i}` })) });
  assert.equal((await run(empty, "ra3")).outcome, "failed", "an empty answer is never accepted");
});
