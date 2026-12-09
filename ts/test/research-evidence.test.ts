import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { call } from "../src/evals/adapters.ts";
import { PhaseScriptAdapter } from "../src/kernel/index.ts";
import { runResearchAgent } from "../src/recipes/research/index.ts";
import { FixtureSources } from "../src/recipes/research/sources.ts";
import type { StepRequest } from "../src/core/types.ts";

/*
 * Research, evidence strategy (doc 24 §6): hop by hop on the evidence engine. The register is
 * written first; search works on the active hop and carries the answers it depends on; a hop
 * resolves only with passages that were read; the answer is due when nothing is open and must be
 * the last hop's answer. On the three-hop MuSiQue question whose last paragraph shares no words
 * with the question.
 */

const fx = JSON.parse(readFileSync(join(import.meta.dirname, "../../rust/crates/hk-evidence/tests/al_aqsa.json"), "utf8")) as { question: string; docs: { url: string; title: string; text: string }[] };
const DOCS = fx.docs.map((d) => ({ ...d, type: "primary" as const }));
const run = (adapter: PhaseScriptAdapter, runId: string, workdir = mkdtempSync(join(tmpdir(), "hk-rev-"))) =>
  runResearchAgent({ workdir, question: fx.question, sources: new FixtureSources(DOCS), models: { main: "scripted:oracle" }, adapter, runId, today: "2026-12-09", strategy: "evidence" });
const last = (req: StepRequest) => JSON.stringify(req.messages.at(-1));
const PLAN = call("plan_requirements", {
  sub_questions: [
    { text: "Which country is Vasilopita from?" },
    { text: "From which city did Christianity spread to Rome, Egypt, Judea and that country?", depends_on: ["R1"] },
    { text: "Which great mosque was built on the site of the old temple in that city?", depends_on: ["R2"] },
  ],
});

test("evidence research: plan, search with carried answers, resolve on read passages, answer the last hop", async () => {
  const adapter = new PhaseScriptAdapter({
    investigate: [
      PLAN,
      (req) => (assert.match(last(req), /\[ \] R1 Which country is Vasilopita from\?/), call("search", {})),
      (req) => (assert.match(last(req), /<passage id=\\"p18#0\\" title=\\"Vasilopita\\"/), call("resolve", { id: "R1", answer: "Greece", evidence: ["p18#0"] })),
      (req) => (assert.match(last(req), /carry: Greece/), call("search", {})),
      (req) => (assert.match(last(req), /p5#0/), call("resolve", { id: "R2", answer: "Jerusalem", evidence: ["p5#0"] })),
      // Hop 3 searches with Jerusalem carried: Al-Aqsa is the first passage shown.
      (req) => (assert.match(last(req), /carry: Jerusalem/), call("search", {})),
      (req) => {
        const m = /<passage id=\\"(p\d+#\d)\\" title=\\"([^"\\]+)/.exec(last(req))!;
        assert.equal(m[2], "Al-Aqsa Mosque", "the first passage shown for hop 3");
        return call("resolve", { id: "R3", answer: "Al-Aqsa Mosque", evidence: [m[1]] });
      },
      (req) => (assert.match(last(req), /Every requirement is resolved/), call("submit_answer", { answer: "Al-Aqsa Mosque", confidence: 0.9, explanation: "Vasilopita is Greek; Christianity spread from Jerusalem; Al-Aqsa stands on the temple site." })),
    ],
  });
  const out = await run(adapter, "rev1");
  assert.equal(out.outcome, "success", out.reason);
  assert.equal(out.case.answer, "Al-Aqsa Mosque");
  assert.equal(out.case.answer_support, "verified");
  assert.equal(out.case.claims?.length, 3);
  assert.equal(out.case.claims?.[2]?.evidence[0]?.url, "p17");
  assert.match(out.report!, /R2 .* → Jerusalem/);
});

test("evidence research: citing an unread passage is refused; answering with open hops or an intermediate answer gets feedback, then the best attempt", async () => {
  const adapter = new PhaseScriptAdapter({
    investigate: [
      PLAN,
      call("resolve", { id: "R1", answer: "Greece", evidence: ["p18#0"] }),
      (req) => (assert.match(last(req), /not read yet/), call("read", { ids: ["p18"] })),
      call("resolve", { id: "R1", answer: "Greece", evidence: ["p18#0"] }),
      call("submit_answer", { answer: "Greece", confidence: 0.5, explanation: "x" }),
      (req) => (assert.match(last(req), /2 requirement\(s\) are still open/), call("read", { ids: ["p5"] })),
      call("resolve", { id: "R2", answer: "Jerusalem", evidence: ["p5#0"] }),
      call("read", { ids: ["p17"] }),
      call("resolve", { id: "R3", answer: "Al-Aqsa Mosque", evidence: ["p17#0"] }),
      // The intermediate hop's answer is not the answer.
      call("submit_answer", { answer: "Jerusalem", confidence: 0.5, explanation: "x" }),
      (req) => (assert.match(last(req), /not the answer of the last hop \(R3: Al-Aqsa Mosque\)/), call("submit_answer", { answer: "Al-Aqsa Mosque", confidence: 0.8, explanation: "x" })),
    ],
  });
  const out = await run(adapter, "rev2");
  assert.equal(out.outcome, "success", out.reason);
  assert.equal(out.case.answer, "Al-Aqsa Mosque");
});

test("evidence research: a resumed run restores the collection, what was read and the register from the run directory", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "hk-rev-"));
  const first = new PhaseScriptAdapter({ investigate: [PLAN, call("read", { ids: ["p18"] }), call("resolve", { id: "R1", answer: "Greece", evidence: ["p18#0"] }), call("unknown_tool_to_stop", {})] });
  await run(first, "rev3", workdir).catch(() => undefined);
  const reg = JSON.parse(readFileSync(join(workdir, ".harness/runs/rev3/evidence/register.json"), "utf8")) as { items: { id: string; status: string }[] };
  assert.equal(reg.items.find((i) => i.id === "R1")?.status, "resolved");
  assert.match(readFileSync(join(workdir, ".harness/runs/rev3/evidence/read.jsonl"), "utf8"), /p18#0/);
});

test("answer landing: the source's wording for dates, joiners and trailing qualifiers; never an added fact, a lost head or a scrambled span", async () => {
  const { landAnswer } = await import("../src/recipes/research/evidence.ts");
  const land = (a: string, p: string) => landAnswer(a, [p]).answer;
  assert.equal(land("February 11, 1929", "The Lateran Treaty was signed on 11 February 1929 in Rome."), "11 February 1929");
  assert.equal(land("1898 or 1959", "The club won the FA Cup in 1898 and 1959."), "1898 and 1959");
  assert.equal(land("La Goulette, Tunis", "Cardinale was born in La Goulette, Tunisia, to Sicilian parents."), "La Goulette");
  // Verbatim answers stand.
  assert.equal(land("Canyon County", "Notus is a small rural city in Canyon County, Idaho."), "Canyon County");
  // Never add a number, drop the head, or take a scrambled window.
  assert.equal(land("January 2015", "served from January 3, 2015, to January 3, 2021"), "January 2015");
  assert.equal(land("Saint Joseph", "Joseph, the husband of Mary"), "Saint Joseph");
  // Long phrases are not landed.
  assert.equal(land("He left for the conclave in Rome to become pope", "Roncalli left Venice for the conclave in Rome well aware"), "He left for the conclave in Rome to become pope");
});

test("terminals: a plan without dependencies is a sequence, so only its last resolved hop is the answer", async () => {
  const { terminals } = await import("../src/recipes/research/evidence.ts");
  const seq = { question: "q", items: [
    { id: "R1", text: "who", status: "resolved" as const, answer: "Saint Joseph", evidence: ["a#0"] },
    { id: "R2", text: "where", status: "resolved" as const, answer: "Nazareth", evidence: ["b#0"] },
  ] };
  assert.deepEqual(terminals(seq).map((t) => t.answer), ["Nazareth"]);
  const dag = { question: "q", items: [
    { id: "R1", text: "a", status: "resolved" as const, answer: "A", evidence: [] },
    { id: "R2", text: "b", status: "resolved" as const, answer: "B", evidence: [] },
    { id: "R3", text: "compare", status: "resolved" as const, answer: "C", depends_on: ["R1", "R2"], evidence: [] },
  ] };
  assert.deepEqual(terminals(dag).map((t) => t.answer), ["C"]);
});

test("compound hops are flagged when a sub-question hides an identification, chains two relations, or joins two facts", async () => {
  const { compoundHop } = await import("../src/recipes/research/evidence.ts");
  assert.ok(compoundHop("In which city did a person who went there during the gold rush work?"));
  assert.ok(compoundHop("What is the region home to Israel and the location of Operation Earnest Will?"));
  assert.ok(compoundHop("Where did the man who wanted the church which ruled Madagascar to reform preach?"));
  // One hop each: a definite description of a named relation, or "that" as a determiner.
  assert.equal(compoundHop("What is the name of the company that preceded Metalmark Capital?"), null);
  assert.equal(compoundHop("Where is that river located?"), null);
  assert.equal(compoundHop("Which country is Vasilopita from?"), null);
});

test("evidence research: the plan warns about compound hops and is capped; a mid-chain 'not found' gets the linked unread passages", async () => {
  const adapter = new PhaseScriptAdapter({
    investigate: [
      call("plan_requirements", { sub_questions: [{ text: "Which country is Vasilopita from?" }, { text: "Which great mosque was built where someone who spread Christianity to that country came from?", depends_on: ["R1"] }] }),
      (req) => (assert.match(last(req), /R2 looks like two hops/), call("plan_requirements", { sub_questions: Array.from({ length: 7 }, (_, i) => ({ text: `extra ${i}` })) })),
      (req) => (assert.match(last(req), /At most 8 sub-questions/), call("read", { ids: ["p18"] })),
      call("resolve", { id: "R1", answer: "Greece", evidence: ["p18#0"] }),
      call("read", { ids: ["p5"] }),
      call("submit_answer", { answer: "not found in the sources", confidence: 0.1, explanation: "x" }),
      (req) => {
        // The feedback offers unread passages linked to the resolved hop's evidence.
        assert.match(last(req), /the chain is not finished/);
        assert.match(last(req), /Unread passages linked to what you found/);
        return call("submit_answer", { answer: "Al-Aqsa Mosque", confidence: 0.5, explanation: "x" });
      },
      call("submit_answer", { answer: "Al-Aqsa Mosque", confidence: 0.5, explanation: "x" }),
      call("submit_answer", { answer: "Al-Aqsa Mosque", confidence: 0.5, explanation: "x" }),
    ],
  });
  const out = await run(adapter, "rev4");
  assert.equal(out.outcome, "success", out.reason);
});
