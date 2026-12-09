import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defineHarness, DONE, HarnessSession, type AgentPhase, type Gate, type GateResult } from "../src/kernel/index.ts";
import { openMemory, type Provenance } from "../src/memory/index.ts";

/*
 * The kernel's gate policy (doc 22): hard and soft failures, inconclusive checks, best-attempt
 * submission with a support label, escalation of repeated rejections, and calibration from memory.
 */

type P = { answer: string; score: number };
type Case = { answer?: string };

/** A gate scripted by the answer: `hard:…`, `soft:…`, `broken:…` (inconclusive) or anything else passes. */
const scripted: Gate<unknown, Case, unknown, P> = {
  id: "check",
  async check(_s, p): Promise<GateResult> {
    if (p.answer.startsWith("hard")) return { pass: false, kind: "wrong", hard: true, feedback: "objectively wrong" };
    if (p.answer.startsWith("soft")) return { pass: false, kind: "model_test", hard: false, feedback: `your own test fails (${p.answer})` };
    if (p.answer.startsWith("broken")) return { pass: false, kind: "timeout", inconclusive: true, feedback: "could not run" };
    return { pass: true, evidence: { ok: true } };
  },
};
const after: Gate<unknown, Case, unknown, P> = { id: "after", check: async () => ({ pass: true, evidence: { ran: true } }) };

function harness(phase: Partial<AgentPhase<unknown, Case, unknown, P>> = {}, extra: { memory?: boolean; checks?: false } = {}) {
  return defineHarness<unknown, Case, unknown>({
    name: "policy",
    version: "1.0.0",
    case: () => ({}),
    state: () => ({}),
    start: "answer",
    ...(extra.memory ? { memory: {} } : {}),
    ...(extra.checks === false ? { checks: false as const } : {}),
    phases: {
      answer: {
        instructions: "Answer.",
        brief: () => "Answer the question.",
        submit: { name: "submit_answer", description: "Submit.", schema: { properties: { answer: { type: "string" }, score: { type: "number" } }, required: ["answer", "score"] } },
        gates: [scripted, after],
        budgets: { maxSteps: 5, maxAttempts: 4 },
        accept: (s, p: P) => s.case.set("answer", p.answer),
        next: () => DONE,
        ...phase,
      },
    },
  });
}

const tmp = () => mkdtempSync(join(tmpdir(), "hk-policy-"));
const journal = (repo: string, run: string) =>
  readFileSync(join(repo, ".harness", "runs", run, "journal.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
const verdicts = (repo: string, run: string) => journal(repo, run).filter((e) => e.type === "verify.result").map((e) => e.data);

test("soft failures get feedback twice, then the best attempt is submitted as unverified; the run succeeds", async () => {
  const repo = tmp();
  const s = await HarnessSession.open(harness(), { repo, input: {}, runId: "r1", redaction: false });
  const a = await s.submit({ answer: "soft one fails twice", score: 1 }, { requestId: "1" });
  assert.equal(a.status, "feedback");
  assert.match(a.status === "feedback" ? a.feedback : "", /your own test fails[\s\S]*advisory: after 1 more failing attempt/);
  const b = await s.submit({ answer: "soft two", score: 2 }, { requestId: "2" });
  assert.equal(b.status, "feedback");
  assert.match(b.status === "feedback" ? b.feedback : "", /failed 2 times for the same reason \(model_test\)/, "the second same-kind rejection escalates");
  const c = await s.submit({ answer: "soft three", score: 3 }, { requestId: "3" });
  assert.equal(c.status, "accepted");
  assert.equal(s.status().state, "succeeded");
  // Equal soft failures: the latest wins.
  assert.equal(s.status().case.answer, "soft three");
  const v = verdicts(repo, "r1");
  assert.deepEqual(
    v.filter((d) => d["gate"] === "best_attempt").map((d) => [d["attempt"], d["of"]]),
    [[3, 3]],
  );
  assert.deepEqual(v.at(-1), { phase: "answer", gate: "support", pass: false, support: "unverified" });
  const fin = journal(repo, "r1").find((e) => e.type === "run.finished")!.data;
  assert.deepEqual(fin["support"], { answer: "unverified" });
  rmSync(repo, { recursive: true, force: true });
});

test("hard failures block; when attempts run out the best attempt with no hard failure is submitted", async () => {
  const repo = tmp();
  const s = await HarnessSession.open(harness({ budgets: { maxSteps: 5, maxAttempts: 3 } }), { repo, input: {}, runId: "r2", redaction: false });
  assert.equal((await s.submit({ answer: "soft but close", score: 1 }, { requestId: "1" })).status, "feedback");
  assert.equal((await s.submit({ answer: "hard miss", score: 2 }, { requestId: "2" })).status, "feedback");
  const end = await s.submit({ answer: "hard again", score: 3 }, { requestId: "3" });
  assert.equal(end.status, "accepted");
  assert.equal(s.status().case.answer, "soft but close", "the earlier soft-only attempt beats the hard failures");
  const best = verdicts(repo, "r2").find((d) => d["gate"] === "best_attempt")!;
  assert.equal(best["attempt"], 1);
  assert.deepEqual(best["rejected"], [{ gate: "check", kind: "model_test" }]);
  rmSync(repo, { recursive: true, force: true });
});

test("only hard failures: the run fails with the phase's message, as before", async () => {
  const repo = tmp();
  const s = await HarnessSession.open(harness({ budgets: { maxSteps: 5, maxAttempts: 2 }, exhausted: () => "still wrong" }), { repo, input: {}, runId: "r3", redaction: false });
  assert.equal((await s.submit({ answer: "hard 1", score: 1 }, { requestId: "1" })).status, "feedback");
  const end = await s.submit({ answer: "hard 2", score: 2 }, { requestId: "2" });
  assert.deepEqual(end, { status: "failed", phase: "answer", reason: "answer: still wrong" });
  // A failing hard gate stops the attempt: the later gate did not run.
  assert.ok(!verdicts(repo, "r3").some((d) => d["gate"] === "after"));
  rmSync(repo, { recursive: true, force: true });
});

test("an inconclusive check neither passes nor fails the work: later gates run and the support is partial", async () => {
  const repo = tmp();
  const s = await HarnessSession.open(harness(), { repo, input: {}, runId: "r4", redaction: false });
  const r = await s.submit({ answer: "broken runner", score: 1 }, { requestId: "1" });
  assert.equal(r.status, "accepted");
  const v = verdicts(repo, "r4");
  assert.deepEqual(v[0], { phase: "answer", gate: "check", pass: false, kind: "timeout", status: "inconclusive" });
  assert.deepEqual(v[1], { phase: "answer", gate: "after", pass: true, ran: true });
  assert.deepEqual(v[2], { phase: "answer", gate: "support", pass: true, support: "partial" });
  rmSync(repo, { recursive: true, force: true });
});

test("escalate: the phase supplies a different action from the second same-kind rejection", async () => {
  const repo = tmp();
  const seen: number[] = [];
  const h = harness({
    budgets: { maxSteps: 5, maxAttempts: 4 },
    escalate: (_s, e) => {
      seen.push(e.count);
      return `Switch strategy: re-localize (${e.gate}/${e.kind}).`;
    },
  });
  const s = await HarnessSession.open(h, { repo, input: {}, runId: "r5", redaction: false });
  const a = await s.submit({ answer: "hard x", score: 1 }, { requestId: "1" });
  assert.doesNotMatch(a.status === "feedback" ? a.feedback : "", /Switch strategy/);
  const b = await s.submit({ answer: "hard y", score: 1 }, { requestId: "2" });
  assert.match(b.status === "feedback" ? b.feedback : "", /^Switch strategy: re-localize \(check\/wrong\)\.\n\nobjectively wrong$/);
  assert.deepEqual(seen, [2]);
  rmSync(repo, { recursive: true, force: true });
});

test("submitBest: 'latest' cannot fall back to an earlier attempt; false keeps the old failure", async () => {
  const repo = tmp();
  let s = await HarnessSession.open(harness({ submitBest: "latest", budgets: { maxSteps: 5, maxAttempts: 2 } }), { repo, input: {}, runId: "r6", redaction: false });
  await s.submit({ answer: "soft a", score: 1 }, { requestId: "1" });
  assert.equal((await s.submit({ answer: "hard b", score: 1 }, { requestId: "2" })).status, "failed");
  s = await HarnessSession.open(harness({ submitBest: false, budgets: { maxSteps: 5, maxAttempts: 1 } }), { repo, input: {}, runId: "r7", redaction: false });
  assert.equal((await s.submit({ answer: "soft a", score: 1 }, { requestId: "1" })).status, "failed");
  rmSync(repo, { recursive: true, force: true });
});

test("replay: a resumed run reaches the same best attempt and support from the journal", async () => {
  const repo = tmp();
  const h = harness({ budgets: { maxSteps: 5, maxAttempts: 3 } });
  let s = await HarnessSession.open(h, { repo, input: {} as unknown, runId: "r8", redaction: false });
  await s.submit({ answer: "soft keep", score: 1 }, { requestId: "1" });
  await s.submit({ answer: "hard", score: 1 }, { requestId: "2" });
  await s.submit({ answer: "hard", score: 1 }, { requestId: "3" });
  const before = s.status();
  s = await HarnessSession.open(h, { repo, runId: "r8" });
  assert.deepEqual(s.status().case, before.case);
  assert.deepEqual(s.status().gates, before.gates);
  rmSync(repo, { recursive: true, force: true });
});

const prov = (run_id: string): Provenance => ({ run_id, source: "import", evidence: ["replay:test"], ts: "2026-12-01T00:00:00.000Z" });

test("calibration: a check whose rejections were mostly of right work is advisory; it neither blocks nor retries", async () => {
  const repo = tmp();
  const m = openMemory({ root: repo, harness: "policy", mode: "live" });
  await m.checks.record([{ gate: "check", kind: "wrong", rejections: 10, false_rejections: 7, source: "replay" }], prov("replay-1"));
  const cal = await m.checks.calibration();
  assert.deepEqual(cal["check|wrong"], { rejections: 10, false_rejections: 7, precision: 0.3 });
  assert.deepEqual(cal["check|*"], { rejections: 10, false_rejections: 7, precision: 0.3 });
  await m.close();

  const s = await HarnessSession.open(harness({}, { memory: true }), { repo, input: {}, runId: "c1", redaction: false });
  const r = await s.submit({ answer: "hard but the check is unreliable", score: 1 }, { requestId: "1" });
  assert.equal(r.status, "accepted");
  const v = verdicts(repo, "c1");
  assert.equal(v[0]!["status"], "advisory");
  assert.deepEqual(v[0]!["calibration"], { rejections: 10, false_rejections: 7, precision: 0.3 });
  assert.deepEqual(v.at(-1), { phase: "answer", gate: "support", pass: true, support: "partial" });
  await s.memory.close();

  // checks: false ignores calibration: the same failure blocks again.
  const t = await HarnessSession.open(harness({}, { memory: true, checks: false }), { repo, input: {}, runId: "c2", redaction: false });
  assert.equal((await t.submit({ answer: "hard", score: 1 }, { requestId: "1" })).status, "feedback");
  await t.finish({ requestId: "2" });
  await t.memory.close();
  rmSync(repo, { recursive: true, force: true });
});

test("calibration from runs: work rejected and later accepted unchanged with every gate passing counts as a false rejection", async () => {
  const repo = tmp();
  let flaky = 0;
  const flakyGate: Gate<unknown, Case, unknown, P> = {
    id: "flaky",
    check: async () => (flaky++ === 0 ? { pass: false, kind: "unverified", hard: false, feedback: "not yet" } : { pass: true }),
  };
  const h = harness({ gates: [flakyGate] }, { memory: true });
  const s = await HarnessSession.open(h, { repo, input: {}, runId: "k1", redaction: false });
  assert.equal((await s.submit({ answer: "same", score: 1 }, { requestId: "1" })).status, "feedback");
  assert.equal((await s.submit({ answer: "same", score: 1 }, { requestId: "2" })).status, "accepted");
  const rec = journal(repo, "k1").find((e) => e.type === "activity.started" && e.data["name"] === "checks.record");
  assert.ok(rec, "the tallies are written once, as a journaled activity");
  await s.memory.close();
  const m = openMemory({ root: repo, harness: "policy", mode: "live" });
  assert.deepEqual((await m.checks.calibration())["flaky|unverified"], { rejections: 1, false_rejections: 1, precision: 0 });
  // Frozen memory reads the calibration but writes nothing.
  await m.close();
  rmSync(repo, { recursive: true, force: true });
});

test("facts: a repository fact is set once and read back; a newer value supersedes it", async () => {
  const repo = tmp();
  const m = openMemory({ root: repo, harness: "coding", mode: "live" });
  assert.equal(await m.facts.get("test_command"), undefined);
  assert.equal((await m.facts.set("test_command", "python -m pytest -q", { ...prov("run-1"), source: "agent" })).status, "accepted");
  assert.equal(await m.facts.get("test_command"), "python -m pytest -q");
  await m.facts.set("test_command", "make test", { ...prov("run-2"), source: "agent" });
  assert.equal(await m.facts.get("test_command"), "make test");
  await m.close();
  const off = openMemory({ root: repo, harness: "coding", mode: "off" });
  assert.equal(await off.facts.get("test_command"), undefined);
  rmSync(repo, { recursive: true, force: true });
});
