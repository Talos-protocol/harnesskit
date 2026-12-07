import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FixtureSources } from "../src/harnesses/research/sources.ts";
import { minimalFromSchema, NullAdapter } from "../src/evals/adapters.ts";
import { crashEverywhere } from "../src/evals/components/durable.ts";
import { runComponentEvals } from "../src/evals/components/index.ts";
import { frozenManifest, sha256 } from "../src/evals/components/types.ts";
import { COMPONENTS_DIR } from "../src/evals/paths.ts";
import { checkAgainstBaseline } from "../src/evals/regression.ts";
import { execGrade, factIn, matchGrade, numbersIn, researchGrade, tapCounts } from "../src/evals/graders.ts";
import { listSuites, renderReport, runSuite } from "../src/evals/index.ts";
import { costOf } from "../src/evals/pricing.ts";
import { choose, confusion, passAtK, passHatK, perTaskMean, wilson } from "../src/evals/stats.ts";

const CLI = join(import.meta.dirname, "..", "src", "evals", "cli.ts");
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

/* ---------------------------------- stats ---------------------------------- */

test("wilson interval matches reference values", () => {
  assert.deepEqual(wilson(8, 8), [0.6756, 1]);
  assert.deepEqual(wilson(0, 8), [0, 0.3244]);
  const [lo, hi] = wilson(50, 100)!;
  assert.ok(Math.abs(lo - 0.4038) < 1e-3 && Math.abs(hi - 0.5962) < 1e-3);
  assert.equal(wilson(0, 0), null);
});

test("pass@k and pass^k unbiased estimators", () => {
  assert.equal(choose(5, 2), 10);
  assert.equal(passAtK(5, 2, 1), 0.4);
  assert.ok(Math.abs(passAtK(5, 2, 2) - 0.7) < 1e-12);
  assert.equal(passAtK(5, 4, 2), 1);
  assert.ok(Math.abs(passHatK(5, 2, 2) - 0.1) < 1e-12);
  assert.equal(passHatK(5, 5, 5), 1);
  assert.equal(passHatK(5, 4, 5), 0);
  assert.throws(() => passAtK(2, 1, 3), RangeError);
  assert.equal(perTaskMean([{ n: 3, c: 3 }, { n: 3, c: 0 }], 1, passAtK), 0.5);
  assert.equal(perTaskMean([{ n: 1, c: 1 }], 3, passAtK), null, "k beyond trials is undefined, not guessed");
});

test("confusion metrics with counts", () => {
  const m = confusion([
    { expected: true, predicted: true },
    { expected: true, predicted: false },
    { expected: false, predicted: true },
    { expected: false, predicted: false },
  ]);
  assert.deepEqual([m.tp, m.fn, m.fp, m.tn, m.precision, m.recall, m.accuracy], [1, 1, 1, 1, 0.5, 0.5, 0.5]);
  assert.equal(confusion([{ expected: false, predicted: false }]).precision, null, "0/0 precision is null, not 0 or 1");
});

test("cost uses dated prices and refuses to guess unknown ones", () => {
  const c = costOf("anthropic:claude-opus-5-5", { input_tokens: 1_000_000, output_tokens: 100_000, cache_read_tokens: 0, cache_write_tokens: 0 });
  assert.equal(c.usd, 6);
  assert.equal(c.as_of, "2026-11-03");
  assert.equal(costOf("anthropic:claude-opus-5-5", { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 10 }).usd, null, "no cache-write price recorded");
  assert.equal(costOf("anthropic:not-a-model", { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0 }).usd, null);
});

/* --------------------------------- adapters -------------------------------- */

test("null model submits the emptiest schema-valid output", async () => {
  assert.deepEqual(minimalFromSchema({ type: "object", properties: { a: { type: "string" }, b: { enum: ["x", "y"] }, c: { type: ["string", "null"] }, d: { type: "array" }, e: { type: "number" } }, required: ["a", "b", "c", "d"] }), { a: "", b: "x", c: null, d: [] });
  const r = await new NullAdapter().step({ model: "m", system: "", messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }], tools: [{ name: "submit_x", description: "", input_schema: { type: "object", properties: { s: { type: "string" } }, required: ["s"] }, annotations: { read_only: true, destructive: false, idempotent: true, open_world: false }, permission: "read" }], max_output_tokens: 10 });
  assert.deepEqual(r.message.parts[0], { type: "tool_call", id: r.message.parts[0]!.type === "tool_call" ? r.message.parts[0]!.id : "", name: "submit_x", input: { s: "" } });
  assert.equal(r.usage.input_tokens, 0, "scripted stand-ins never report tokens");
});

/* ---------------------------------- graders -------------------------------- */

test("tapCounts reads node:test TAP summaries", () => {
  assert.deepEqual(tapCounts("TAP version 13\n# tests 3\n# pass 2\n# fail 1\n"), { passed: 2, failed: 1 });
  assert.deepEqual(tapCounts("ok 1 - __hidden__/a.test.js\n# pass 1\n# fail 0\n# cancelled 0\n"), { passed: 0, failed: 0 }, "an empty test file is not a passing test");
  assert.deepEqual(tapCounts("# pass 3\n# fail 0\n# cancelled 1\n"), { passed: 3, failed: 1 }, "cancelled (e.g. timed out) counts as failed");
  assert.equal(tapCounts("no summary"), null);
});

function gradeFixture(tests: Record<string, string>, src = "export const f = () => 1;\n") {
  const dir = tmp("hk-grade-test-");
  const tree = join(dir, "tree");
  const hidden = join(dir, "hidden");
  mkdirSync(join(tree, "src"), { recursive: true });
  mkdirSync(hidden, { recursive: true });
  writeFileSync(join(tree, "package.json"), '{"type":"module"}');
  writeFileSync(join(tree, "src/f.js"), src);
  for (const [p, c] of Object.entries(tests)) writeFileSync(join(hidden, p), c);
  return { dir, tree, hidden };
}
const CMD = 'node --test --test-reporter=tap "__hidden__/*.test.js"';
const T = (body: string) => `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { f } from "../src/f.js";\n${body}\n`;

test("exec grader: pass, partial credit, and zero tests never passes", async () => {
  let fx = gradeFixture({ "a.test.js": T('test("one", () => assert.equal(f(), 1));') });
  let g = await execGrade({ tree: fx.tree, hiddenTests: fx.hidden, command: CMD });
  assert.equal(g.pass, true);
  assert.equal(g.score, 1);
  rmSync(fx.dir, { recursive: true, force: true });

  fx = gradeFixture({ "a.test.js": T('test("one", () => assert.equal(f(), 1));\ntest("two", () => assert.equal(f(), 2));') });
  g = await execGrade({ tree: fx.tree, hiddenTests: fx.hidden, command: CMD });
  assert.equal(g.pass, false);
  assert.equal(g.score, 0.5);
  rmSync(fx.dir, { recursive: true, force: true });

  fx = gradeFixture({ "a.test.js": T("") });
  g = await execGrade({ tree: fx.tree, hiddenTests: fx.hidden, command: CMD });
  assert.equal(g.pass, false, "a hidden suite in which no test ran must not pass");
  rmSync(fx.dir, { recursive: true, force: true });

  fx = gradeFixture({ "a.test.js": T('test("one", () => assert.equal(f(), 1));') });
  g = await execGrade({ tree: fx.tree, hiddenTests: fx.hidden, command: "true" });
  assert.equal(g.pass, false, "exit 0 without a test summary must not pass");
  rmSync(fx.dir, { recursive: true, force: true });
});

test("exec grader ignores the harness's .harness and .git directories", async () => {
  const fx = gradeFixture({ "a.test.js": T('test("one", () => assert.equal(f(), 1));') });
  mkdirSync(join(fx.tree, ".harness"), { recursive: true });
  writeFileSync(join(fx.tree, ".harness", "evil.test.js"), 'import { test } from "node:test";\ntest("x", () => { throw new Error("should not be copied"); });\n');
  const g = await execGrade({ tree: fx.tree, hiddenTests: fx.hidden, command: 'node --test --test-reporter=tap "**/*.test.js"' });
  assert.equal(g.pass, true);
  rmSync(fx.dir, { recursive: true, force: true });
});

test("match grader: field-level, case-insensitive, weighted, null-equivalent", () => {
  const g = matchGrade({ category: "bug", severity: "s2", duplicate_of: null }, { category: "Bug", severity: "s3", duplicate_of: undefined }, { severity: 3 });
  assert.equal(g.pass, false);
  assert.equal(g.score, 0.4, "(1 + 0 + 1) / (1 + 3 + 1)");
  assert.equal(matchGrade({ component: "export" }, { component: " export " }).pass, true);
  assert.equal(matchGrade({ duplicate_of: null }, { duplicate_of: "" }).pass, true);
  const none = matchGrade({ category: "bug" }, undefined);
  assert.equal(none.pass, false);
  assert.equal(none.score, 0);
});

const corpus = new FixtureSources([{ url: "u1", title: "t", type: "primary", text: "The limit is 1,500 events. Released on 14 March 2026." }]);
const claim = (id: string, quote: string) => ({ id, text: "x", sub_question: "s", evidence: [{ url: "u1", quote }], sources: [], confidence: 1 });

test("research grader: facts must sit in cited, re-verified paragraphs", async () => {
  const answer = { required: [{ id: "limit", number: 1500 }, { id: "date", any: ["14 March 2026"] }], forbidden: ["unlimited"] };
  const ok = await researchGrade({ report: "# Q\n\nThe limit is 1,500 events [c1].\n\nIt shipped on 14 March 2026 [c2].\n\n## Claims\n- unlimited", claims: [claim("c1", "The limit is 1,500 events."), claim("c2", "Released on 14 March 2026.")], sources: corpus, answer });
  assert.equal(ok.pass, true, JSON.stringify(ok.details));

  const uncited = await researchGrade({ report: "The limit is 1,500 events [c1].\n\nIt shipped in March [c2]. Date: 14 March 2026", claims: [claim("c1", "The limit is 1,500 events."), claim("c2", "Released on 14 March 2026.")], sources: corpus, answer });
  assert.equal(uncited.pass, true, "fact and marker in the same paragraph count");

  const missing = await researchGrade({ report: "The limit is 1,500 events [c1].", claims: [claim("c1", "The limit is 1,500 events.")], sources: corpus, answer });
  assert.equal(missing.pass, false);
  assert.equal(missing.score, 0.5);

  const fabricated = await researchGrade({ report: "The limit is 1,500 events [c1].\n\nIt shipped on 14 March 2026 [c2].", claims: [claim("c1", "The limit is 1,500 events."), claim("c2", "Released on 1 April 2026.")], sources: corpus, answer });
  assert.equal(fabricated.pass, false, "a cited claim whose quote does not re-verify fails");

  const forbidden = await researchGrade({ report: "The limit is 1,500 events [c1], effectively unlimited.\n\nIt shipped on 14 March 2026 [c2].", claims: [claim("c1", "The limit is 1,500 events."), claim("c2", "Released on 14 March 2026.")], sources: corpus, answer });
  assert.equal(forbidden.pass, false);
  assert.equal(forbidden.score, 0);

  assert.equal((await researchGrade({ report: undefined, claims: [], sources: corpus, answer })).pass, false);
});

test("research grader does not fail correct answers on formatting", () => {
  assert.deepEqual(numbersIn("1,500 events and 3.5% of 20"), [1500, 3.5, 20]);
  assert.equal(factIn("Released on 14 March   2026", { id: "d", any: ["14 March 2026"] }), true);
  assert.equal(factIn("the CLI’s flag", { id: "q", any: ["CLI's flag"] }), true);
  assert.equal(factIn("about 47 minutes [c12]", { id: "n", number: 12 }), false, "citation markers are not numbers in the text");
  assert.equal(factIn("99.99%", { id: "n", any: ["99.9%"] }), false);
});

/* ------------------------------- sanity runs ------------------------------- */

for (const s of listSuites()) {
  test(`sanity: ${s.id} oracle scores 100% and null ~0%`, async () => {
    const out = tmp(`hk-sanity-${s.id}-`);
    const oracle = await runSuite({ suite: s.id, sanity: "oracle", out: join(out, "oracle") });
    assert.equal(oracle.is_sanity, true);
    assert.equal(oracle.summary.harness_errors, 0, JSON.stringify(oracle.tasks.flatMap((t) => t.trials.filter((x) => x.error).map((x) => `${t.id}: ${x.error}`))));
    assert.equal(oracle.summary.pass_rate, 1, oracle.tasks.filter((t) => !t.passes).map((t) => `${t.id}: ${JSON.stringify(t.trials[0]?.grade).slice(0, 400)}`).join("\n"));
    assert.equal(oracle.summary.tokens, null, "sanity runs report no tokens");
    assert.equal(oracle.summary.cost_usd, null, "sanity runs report no cost");
    const nul = await runSuite({ suite: s.id, sanity: "null", out: join(out, "null") });
    assert.ok((nul.summary.pass_rate ?? 1) <= 0.05, `null model passed ${nul.summary.passed}/${nul.summary.runs}`);
    assert.match(renderReport(oracle), /SANITY RUN/);
    rmSync(out, { recursive: true, force: true });
  });
}

test("runSuite: trials > 1 produce pass@k and pass^k; split filters tasks", async () => {
  const out = tmp("hk-trials-");
  const r = await runSuite({ suite: "research-qa", sanity: "oracle", trials: 2, split: "dev", out });
  assert.equal(r.tasks.every((t) => t.split === "dev"), true);
  assert.equal(r.summary.runs, r.tasks.length * 2);
  assert.deepEqual(r.summary.pass_at_k, { "1": 1, "2": 1 });
  assert.deepEqual(r.summary.pass_hat_k, { "1": 1, "2": 1 });
  assert.equal(new Set(r.provenance.trial_seeds).size, r.summary.runs, "one distinct seed per trial");
  for (const k of ["git_sha", "spec_version", "suite_version", "harness", "model", "adapter", "date", "node_version"] as const) assert.ok(r.provenance[k], `provenance.${k}`);
  assert.ok(r.tasks[0]!.trials[0]!.journals.length > 0, "each result links to its journal");
  rmSync(out, { recursive: true, force: true });
});

/* -------------------------------- components ------------------------------- */

test("component evals produce measured metrics with counts on both splits", async () => {
  const run = await runComponentEvals({ only: ["triage", "research", "coding.code", "multi", "hooks"] });
  assert.equal(run.results.length, 8, "test split (headline)");
  assert.equal(run.dev_results.length, 8, "dev split");
  for (const r of [...run.results, ...run.dev_results]) {
    const main = Object.values(r.metrics)[0] as { n: number; tp: number; fp: number; tn: number; fn: number };
    assert.equal(main.tp + main.fp + main.tn + main.fn, main.n, r.id);
    assert.ok(main.n >= (r.split === "test" ? 90 : 12), `${r.id} [${r.split}] has a real fixture set (n=${main.n})`);
  }
  for (const r of run.results) {
    assert.equal(r.split, "test");
    assert.equal(r.frozen, true, `${r.id}: test fixtures match FROZEN.md`);
  }
  assert.ok(run.dev_results.every((r) => r.split === "dev" && !r.frozen));
});

test("FROZEN.md pins every test split by sha256", () => {
  const m = frozenManifest();
  const names = ["code-edit", "hook-guards", "multi-dag", "multi-globs", "research-quotes", "triage-dedup", "triage-grounding"];
  assert.deepEqual([...m.keys()].sort(), names.map((n) => `test/${n}.json`));
  for (const [rel, { sha256: want }] of m) assert.equal(sha256(readFileSync(join(COMPONENTS_DIR, rel))), want, rel);
});

test("regression check flags any drop against the baseline", async () => {
  const run = await runComponentEvals({ only: ["multi.ownership_globs"] });
  assert.equal(checkAgainstBaseline(run, { results: run.results, dev_results: run.dev_results }).ok, true);
  const better = structuredClone(run);
  const m = better.results[0]!.metrics["main"] as { accuracy: number };
  m.accuracy = 1.01; // baseline claims more than the run achieves
  const report = checkAgainstBaseline(run, { results: better.results, dev_results: better.dev_results });
  assert.equal(report.ok, false);
  assert.equal(report.regressions[0]!.id, "multi.ownership_globs");
  assert.equal(report.regressions[0]!.split, "test");
});

test("durable component: crash points recover (sample of research positions)", async () => {
  const r = await crashEverywhere("research", { points: ["a:1", "a:25", "a:60", "a:99"], concurrency: 2 });
  assert.equal(r.rows.length, 4);
  for (const row of r.rows) assert.equal(row.recovered, true, `${row.point}: ${row.outcome} ${row.error ?? ""}`);
});

/* ----------------------------------- CLI ----------------------------------- */

const cli = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });

test("CLI contract: list --json, usage errors exit 2", () => {
  const list = cli("list", "--json");
  assert.equal(list.status, 0, list.stderr);
  const parsed = JSON.parse(list.stdout) as { suites: { id: string }[]; components: { id: string }[] };
  assert.deepEqual(parsed.suites.map((s) => s.id), ["coding-tasks", "orchestration-projects", "research-qa", "triage-labelled"]);
  assert.ok(parsed.components.length >= 8);
  assert.equal(cli().status, 2);
  assert.equal(cli("bogus").status, 2);
  assert.equal(cli("run", "no-such-suite", "--sanity", "oracle").status, 2);
  assert.equal(cli("run", "coding-tasks").status, 2, "needs --model or --sanity");
  assert.equal(cli("run", "coding-tasks", "--sanity", "maybe").status, 2);
  assert.equal(cli("run", "coding-tasks", "--model", "openai:gpt").status, 2);
  assert.equal(cli("list", "--no-such-flag").status, 2);
  assert.equal(cli("report", "/nonexistent/results.json").status, 2);
  const env = { ...process.env };
  delete env["ANTHROPIC_API_KEY"];
  const live = spawnSync(process.execPath, [CLI, "run", "coding-tasks", "--model", "anthropic:claude-opus-5-5"], { encoding: "utf8", env });
  assert.equal(live.status, 2, "live runs without a key are a usage error, never a fabricated score");
  assert.match(live.stderr, /ANTHROPIC_API_KEY/);
});

test("CLI run --json emits a sanity-labelled result and report renders it", () => {
  const out = tmp("hk-cli-");
  const r = cli("run", "research-qa", "--sanity", "oracle", "--task", "ingest3-release", "--json", "--out", out);
  assert.equal(r.status, 0, r.stderr);
  const run = JSON.parse(r.stdout) as { is_sanity: boolean; mode: string; summary: { pass_rate: number } };
  assert.equal(run.is_sanity, true);
  assert.equal(run.mode, "sanity:oracle");
  assert.equal(run.summary.pass_rate, 1);
  const rep = cli("report", join(out, "results.json"));
  assert.equal(rep.status, 0, rep.stderr);
  assert.match(rep.stdout, /SANITY RUN/);
  rmSync(out, { recursive: true, force: true });
});
