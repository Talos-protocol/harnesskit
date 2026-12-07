import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { citationProblems, numberProblems } from "../src/verify/index.ts";

/**
 * Skill-pack scripts are what a host agent runs before it submits; the server
 * gates decide. They must agree: `cite-check.mjs` mirrors `citationProblems`
 * and `numberProblems` (verify/citations.ts) on the same report and claims.
 */
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CITE_CHECK = join(REPO, "skills/research/research-synthesise-with-citations/scripts/cite-check.mjs");
const dir = mkdtempSync(join(tmpdir(), "hk-cite-"));
after(() => rmSync(dir, { recursive: true, force: true }));

type ClaimFixture = { id: string; text: string; evidence: { quote: string; url: string }[] };

const QUESTION = "How did ingest throughput change between the 2.0 and 3.0 releases?";
const CLAIMS: ClaimFixture[] = [
  { id: "c1", text: "The new ingest pipeline processes 1,200 events per second on the reference box.", evidence: [{ quote: "The new pipeline sustained 1,200 events/s with p99 latency of 45 ms.", url: "https://example.com/a" }] },
  { id: "c2", text: "The old pipeline processed 900 events per second on the same box.", evidence: [{ quote: "The old pipeline topped out at 900 events/s.", url: "https://example.com/b" }] },
  { id: "c3", text: "The release shipped in March.", evidence: [{ quote: "Released March 2026.", url: "https://example.com/c" }] },
];

function run(report: string, opts: { claims?: unknown; question?: string } = {}) {
  const r = join(dir, `r-${Math.random().toString(36).slice(2)}.md`);
  const c = join(dir, `c-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(r, report);
  writeFileSync(c, JSON.stringify(opts.claims ?? CLAIMS));
  const args = [CITE_CHECK, r, c, ...(opts.question !== undefined ? ["--question", opts.question] : [])];
  const p = spawnSync(process.execPath, args, { encoding: "utf8" });
  const lines = p.stdout.trim().split("\n").filter(Boolean);
  return { code: p.status, lines, stderr: p.stderr };
}

/** What the server gates say about the same input. */
function server(report: string, question = QUESTION): string[] {
  const ids = new Set(CLAIMS.map((c) => c.id));
  const texts = new Map(CLAIMS.map((c) => [c.id, c.text]));
  const evidence = new Map(CLAIMS.map((c) => [c.id, c.evidence.map((e) => e.quote)]));
  return [...citationProblems(report, ids), ...numberProblems(report, texts, { evidence, given: question })];
}

const CASES: Record<string, string> = {
  clean: "# Ingest\n\nThe new pipeline processes 1,200 events per second [c1], up from 900 [c2].\n\n- Open question: cost per event.\n",
  evidence: "Its p99 latency is 45 ms [c1].\n",
  given: "Between 2.0 and 3.0 throughput rose [c1][c2].\n",
  derived: "That is 300 more events per second, a 33% increase, or 1.33 times the old rate; 2,100 combined [c1][c2].\n",
  precision: "That is a 33.0% increase [c1][c2].\n",
  ungrounded: "It handles about 2,000 events per second [c1].\n",
  unrelated: "The release shipped in March 2026 with 1,200 events per second [c3].\n",
  markers: "Throughput doubled to 1,800 [c9].\n\nIn 2026 the team grew.\n",
};

test("cite-check.mjs: a clean report passes, with numbers from claims, evidence, the question and arithmetic", () => {
  for (const name of ["clean", "evidence", "given", "derived"]) {
    const r = run(CASES[name]!, { question: QUESTION });
    assert.deepEqual(r.lines, ["citations ok"], `${name}: ${r.lines.join(" | ")}`);
    assert.equal(r.code, 0, name);
  }
});

test("cite-check.mjs: ungrounded numbers, unknown markers and uncited paragraphs fail", () => {
  const r = run(CASES["ungrounded"]!, { question: QUESTION });
  assert.equal(r.code, 1);
  assert.deepEqual(r.lines, ["number 2000 is not in the claims this paragraph cites (c1)"]);
  const p = run(CASES["precision"]!, { question: QUESTION });
  assert.deepEqual(p.lines, ["number 33.0 is not in the claims this paragraph cites (c1, c2)"], "33.33… is not 33.0 at one decimal");
  const m = run(CASES["markers"]!, { question: QUESTION });
  assert.equal(m.code, 1);
  assert.ok(m.lines.includes("unknown claim marker [c9]"), m.lines.join("\n"));
  assert.ok(m.lines.some((l) => l.startsWith('uncited factual paragraph: "In 2026 the team grew.')), m.lines.join("\n"));
});

test("cite-check.mjs: without the question, the question's numbers are not given", () => {
  assert.deepEqual(run(CASES["given"]!).lines, ["number 2.0 is not in the claims this paragraph cites (c1, c2)", "number 3.0 is not in the claims this paragraph cites (c1, c2)"]);
  assert.deepEqual(run(CASES["given"]!, { claims: { question: QUESTION, claims: CLAIMS } }).lines, ["citations ok"], "a case file carries its own question");
});

test("cite-check.mjs agrees with the server gates on every fixture", () => {
  for (const [name, report] of Object.entries(CASES)) {
    const r = run(report, { question: QUESTION });
    const expected = server(report);
    const got = r.lines.filter((l) => l !== "citations ok");
    // The script prints "..." where the server prints "…" in truncated paragraph quotes.
    assert.deepEqual(got.map((l) => l.replace(/\.\.\.$/, "…")).sort(), expected.sort(), name);
    assert.equal(r.code, expected.length ? 1 : 0, name);
  }
});

test("cite-check.mjs: usage errors exit 2", () => {
  const p = spawnSync(process.execPath, [CITE_CHECK], { encoding: "utf8" });
  assert.equal(p.status, 2);
  assert.match(p.stderr, /usage: cite-check\.mjs <report\.md> <claims\.json>/);
});
