import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionContext } from "../src/kernel/index.ts";
import { GATE_IDS, gates, numberProblems, PENDING_GATES } from "../src/verify/index.ts";

const s = {} as SessionContext;
const claims = new Map([
  ["c1", "HTTP/3 was published as RFC 9114 in June 2022."],
  ["c2", "Batches hold at most 1,000 events."],
]);

test("numberProblems: every number in a paragraph appears in a claim that paragraph cites", () => {
  assert.deepEqual(numberProblems("HTTP/3 became RFC 9114 in 2022 [c1].\n\nA batch holds 1000 events [c2].", claims), []);
  assert.deepEqual(numberProblems("# 2026 report\n\n- Open question: adoption in 2027?\n\nIt is fast [c1].", claims), [], "headings, open questions and number-free paragraphs are not checked");
  assert.deepEqual(numberProblems("RFC 9114 shipped in 2023 [c1].", claims), ["number 2023 is not in the claims this paragraph cites (c1)"]);
  assert.deepEqual(numberProblems("A batch holds 1,000 events and RFC 9114 [c2].", claims), ["number 9114 is not in the claims this paragraph cites (c2)"], "cite the claim that has the number");
  assert.deepEqual(numberProblems("Uncited 42.", claims), [], "an uncited paragraph is the citations gate's finding");
});

test("gates.numbersCited: grounding.numbers for a report against its claims", async () => {
  const g = gates.numbersCited<{ report: string }>({ report: (_s, p) => p.report, claims: () => [...claims].map(([id, text]) => ({ id, text })) });
  assert.equal(g.id, "grounding.numbers");
  assert.equal(GATE_IDS.numbersCited, "grounding.numbers");
  assert.deepEqual(await g.check(s, { report: "RFC 9114 in 2022 [c1]." }), { pass: true, evidence: { problems: [] } });
  const bad = await g.check(s, { report: "RFC 9114 in 2021 [c1]." });
  assert.equal(bad.pass, false);
  assert.match(bad.pass ? "" : bad.feedback, /^Number check failed:\n- number 2021 is not in the claims this paragraph cites \(c1\)/);
});

test("PENDING_GATES: a one-line reason per pending gate id, keyed by harness", () => {
  for (const [harness, ids] of Object.entries(PENDING_GATES))
    for (const [id, reason] of Object.entries(ids)) {
      assert.match(id, /^[a-z_]+(\.[a-z_-]+)*$/, `${harness}: ${id}`);
      assert.ok(reason.length > 10 && !reason.includes("\n"), `${harness}: ${id} needs a one-line reason`);
    }
});

test("numberProblems: numbers in a cited claim's verified evidence quotes are grounded (names like 'Ingest 3.0')", () => {
  const claims = new Map([["c2", "The launch post's 99.99% figure is one quarter's measured uptime."]]);
  const evidence = new Map([["c2", ["Ingest 3.0 launch: we measured 99.99% uptime last quarter."]]]);
  const p = "The 99.99% figure in the Ingest 3.0 launch post is measured uptime [c2].";
  assert.deepEqual(numberProblems(p, claims), ["number 3.0 is not in the claims this paragraph cites (c2)"], "without evidence the name looks like a number");
  assert.deepEqual(numberProblems(p, claims, { evidence }), []);
});

test("numberProblems: a difference, sum or percent change of cited numbers is grounded; an invented one is not", () => {
  const claims = new Map([["c1", "3.0 allows at most 500 events per batch."], ["c2", "2.9 allowed at most 200 events per batch."]]);
  assert.deepEqual(numberProblems("The limit grew by 300 events, to 700 combined, a 150% increase [c1][c2].", claims), []);
  assert.deepEqual(numberProblems("The limit grew by 300 events [c2].", claims), ["number 300 is not in the claims this paragraph cites (c2)"], "derive only from what the paragraph cites");
  assert.deepEqual(numberProblems("The limit grew by 350 events [c1][c2].", claims), ["number 350 is not in the claims this paragraph cites (c1, c2)"]);
});

test("numberProblems: numbers in the research question itself are given, not claims", () => {
  const claims = new Map([["c1", "The batch limit is 500 events."]]);
  assert.deepEqual(numberProblems("In Ingest 3.0 the batch limit is 500 events [c1].", claims, { given: "What changed in Ingest 3.0?" }), []);
});
