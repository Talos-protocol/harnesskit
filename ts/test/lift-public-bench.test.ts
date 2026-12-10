import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BENCHMARKS } from "../src/evals/external/index.ts";
import { AiderPolyglotPython, ClassEval, MusiqueAns, answerScores, cleanAnswer, SweBenchLiteLoc } from "../src/evals/external/public-bench.ts";

/*
 * Public benchmarks served to the lift runner, one per harness, runnable on a
 * CPU box with no Docker (Kaggle): Aider Polyglot Python (coding), SWE-bench
 * Lite file localization (triage), MuSiQue-Ans (research), ClassEval (multi).
 * Each grader is checked both ways: the reference passes and the untouched
 * starting point fails.
 */

const tmp = (p: string) => mkdtempSync(join(tmpdir(), `hk-pub-${p}-`));
const out = () => ({ runId: "t", outDir: tmp("out") });
const git = (ws: string, cmd: string) => execSync(`git ${cmd}`, { cwd: ws, encoding: "utf8" }).trim();

/* ------------------------------ Aider Polyglot ----------------------------- */

const poly = new AiderPolyglotPython();

test("polyglot: 34 Python exercises; Aider's prompt; the workspace has the stub and a pyproject, never the tests", async () => {
  assert.ok(BENCHMARKS["aider-polyglot-python"]);
  const tasks = await poly.tasks();
  assert.equal(tasks.length, 34);
  const t = tasks.find((x) => x.id === "affine-cipher")!;
  assert.match(t.prompt, /Use the above instructions to modify the supplied files: affine_cipher\.py/);
  assert.match(t.prompt, /Only use standard libraries/);
  assert.deepEqual(poly.harnessFor(t), { name: "coding", input: {} });
  const ws = await poly.prepare(t, tmp("poly"));
  assert.ok(existsSync(join(ws, "affine_cipher.py")));
  assert.ok(existsSync(join(ws, "pyproject.toml")));
  assert.ok(!readdirSync(ws).some((f) => /_test\.py$/.test(f)), "hidden tests stay hidden");
  assert.equal(git(ws, "log --format=%s"), "task");
  const [g] = await poly.grade([(await poly.collect(t, ws))!], out());
  assert.equal(g!.pass, false, "the stub fails");
});

test("polyglot: the prediction is the solution files inline; the example solution passes the hidden tests for every exercise", async () => {
  const tasks = await poly.tasks();
  const t = tasks.find((x) => x.id === "affine-cipher")!;
  const ws = await poly.prepare(t, tmp("poly"));
  const ex = readFileSync(join(import.meta.dirname, "../../evals/external/data/aider-polyglot-python/affine-cipher/.meta/example.py"), "utf8");
  writeFileSync(join(ws, "affine_cipher.py"), ex);
  const pred = await poly.collect(t, ws);
  rmSync(ws, { recursive: true, force: true });
  const [g1] = await poly.grade([JSON.parse(JSON.stringify(pred))], out());
  assert.equal(g1!.pass, true, JSON.stringify(g1!.details));
  const grades = await poly.grade(await poly.oracle(tasks), out());
  assert.deepEqual(grades.filter((g) => !g.pass).map((g) => `${g.task}: ${JSON.stringify(g.details).slice(0, 200)}`), []);
});

/* --------------------------- SWE-bench Lite (loc) -------------------------- */

const fakeRepo = async (_repo: string, _sha: string, dest: string) => {
  mkdirSync(join(dest, "src"), { recursive: true });
  writeFileSync(join(dest, "src", "a.py"), "def f():\n    return 1\n");
};
const swe = new SweBenchLiteLoc({ fetchRepo: fakeRepo });

test("swe-bench-lite-loc: 300 issues; the workspace is the repo at its base commit with the issue in the local tracker", async () => {
  assert.ok(BENCHMARKS["swe-bench-lite-loc"]);
  const tasks = await swe.tasks();
  assert.equal(tasks.length, 300);
  const t = tasks.find((x) => x.id === "django__django-11099")!;
  assert.match(t.prompt, /localization\.json/);
  assert.match(t.prompt, /UsernameValidator|username/i);
  assert.deepEqual(swe.harnessFor(t), { name: "triage", input: { issue: "django__django-11099" } });
  const ws = await swe.prepare(t, tmp("swe"));
  const store = JSON.parse(readFileSync(join(ws, ".harnesskit/issues/issues.json"), "utf8"));
  assert.equal(store.issues[0].id, "django__django-11099");
  assert.equal(git(ws, "remote"), "");
});

test("swe-bench-lite-loc: graded by Acc@1 against the gold patch's files, from localization.json or the triage run's root cause", async () => {
  const t = (await swe.tasks()).find((x) => x.id === "django__django-11099")!;
  const ws = await swe.prepare(t, tmp("swe"));
  const [none] = await swe.grade([(await swe.collect(t, ws))!], out());
  assert.equal(none!.pass, false);
  writeFileSync(join(ws, "localization.json"), JSON.stringify({ files: ["./django/contrib/auth/validators.py", "django/core/validators.py"] }));
  const [g] = await swe.grade([(await swe.collect(t, ws))!], out());
  assert.equal(g!.pass, true, JSON.stringify(g!.details));
  writeFileSync(join(ws, "localization.json"), JSON.stringify({ files: ["django/core/validators.py", "django/contrib/auth/validators.py"] }));
  const [g2] = await swe.grade([(await swe.collect(t, ws))!], out());
  assert.equal(g2!.pass, false, "Acc@1 counts only the first file");
  assert.equal((g2!.details as { acc_at_3: boolean }).acc_at_3, true);

  mkdirSync(join(ws, ".harness/runs/r1"), { recursive: true });
  writeFileSync(join(ws, ".harness/runs/r1/case.json"), JSON.stringify({ issue_id: t.id, root_cause: [{ summary: "s", locations: ["django/contrib/auth/validators.py:9-12"], confidence: 0.8 }, { summary: "t", locations: ["django/core/validators.py:1"], confidence: 0.2 }] }));
  const pred = await swe.collect(t, ws);
  assert.equal((pred!.payload as { source: string }).source, "harness");
  const [g3] = await swe.grade([pred!], out());
  assert.equal(g3!.pass, true, JSON.stringify(g3!.details));
  const oracle = await swe.grade(await swe.oracle([t]), out());
  assert.equal(oracle[0]!.pass, true);
});

/* -------------------------------- MuSiQue-Ans ------------------------------- */

const mq = new MusiqueAns();

test("musique: 30 pre-sampled questions; the 20 paragraphs are the offline corpus, as files and for the server", async () => {
  assert.ok(BENCHMARKS["musique-ans"]);
  const tasks = await mq.tasks();
  assert.equal(tasks.length, 30);
  const t = tasks[0]!;
  assert.match(t.prompt, /ANSWER\.txt/);
  assert.equal(mq.harnessFor(t).name, "research");
  assert.match(String((mq.harnessFor(t).input as { question: string }).question), /Answer: <short answer>/);
  const ws = await mq.prepare(t, tmp("mq"));
  const corpus = JSON.parse(readFileSync(join(ws, ".harnesskit/corpus.json"), "utf8")) as { url: string; text: string }[];
  assert.equal(corpus.length, 20);
  assert.equal(readdirSync(join(ws, "sources")).length, 20);
  assert.ok(corpus.every((d) => d.url.startsWith("https://")));
});

test("musique: official answer normalization (EM over answer and aliases, token F1); ANSWER.txt or the report's 'Answer:' line", async () => {
  assert.deepEqual(answerScores("The Beatles!", ["the beatles"]), { em: 1, f1: 1 });
  assert.equal(answerScores("Beatles band", ["The Beatles"]).em, 0);
  assert.ok(answerScores("Beatles band", ["The Beatles"]).f1 > 0.6);
  const tasks = await mq.tasks();
  const t = tasks[0]!;
  const gold = JSON.parse(readFileSync(join(import.meta.dirname, "../../evals/external/data/musique-ans/tasks.jsonl"), "utf8").split("\n")[0]!).answer as string;
  const ws = await mq.prepare(t, tmp("mq"));
  writeFileSync(join(ws, "ANSWER.txt"), `${gold}\n`);
  const [g] = await mq.grade([(await mq.collect(t, ws))!], out());
  assert.equal(g!.pass, true, JSON.stringify(g!.details));
  mkdirSync(join(ws, ".harness/runs/r1"), { recursive: true });
  writeFileSync(join(ws, ".harness/runs/r1/case.json"), JSON.stringify({ question: "q", report: `Some reasoning [c1].\n\n**Answer:** ${gold}\n\n## Claims\n- c1`, claims: [] }));
  const pred = await mq.collect(t, ws);
  assert.equal((pred!.payload as { source: string; answer: string }).source, "harness");
  assert.equal((pred!.payload as { answer: string }).answer, gold);
  // The citations gate puts a marker on the Answer line too; it is not part of the answer.
  writeFileSync(join(ws, ".harness/runs/r1/case.json"), JSON.stringify({ question: "q", report: `Some reasoning [c1].\n\nAnswer: ${gold} [c2]\n`, claims: [] }));
  const cited = await mq.collect(t, ws);
  assert.equal((cited!.payload as { answer: string }).answer, gold);
  assert.equal((await mq.grade([cited!], out()))[0]!.pass, true);
  assert.equal(cleanAnswer("March 11, 2011 [c2][c3]"), "March 11, 2011");
  assert.equal(cleanAnswer("Lake Erie [c1, c4]"), "Lake Erie");
  assert.equal(cleanAnswer("Section [3] of the act"), "Section [3] of the act", "only citation markers go");
  const [none] = await mq.grade([{ task: t.id, payload: { source: "none", answer: null } }], out());
  assert.equal(none!.pass, false);
  const oracle = await mq.grade(await mq.oracle(tasks), out());
  assert.equal(oracle.filter((x) => x.pass).length, 30);
});

/* --------------------------------- ClassEval -------------------------------- */

const ce = new ClassEval();

test("classeval: stdlib-only classes minus three environment-dependent ones; the workspace holds the skeleton and a pyproject; the multi harness gets the goal", async () => {
  assert.ok(BENCHMARKS["classeval"]);
  const tasks = await ce.tasks();
  assert.equal(tasks.length, 85);
  const t = tasks.find((x) => x.id === "ClassEval_0")!;
  assert.match(t.prompt, /AccessGatewayFilter/);
  assert.equal(ce.harnessFor(t).name, "multi");
  const ws = await ce.prepare(t, tmp("ce"));
  assert.match(readFileSync(join(ws, "access_gateway_filter.py"), "utf8"), /class AccessGatewayFilter/);
  assert.ok(existsSync(join(ws, "pyproject.toml")));
  const [g] = await ce.grade([(await ce.collect(t, ws))!], out());
  assert.equal(g!.pass, false, "the skeleton fails");
});

test("classeval: a multi run's integration branch is the harnessed prediction; the reference solution passes", async () => {
  const tasks = await ce.tasks();
  const t = tasks.find((x) => x.id === "ClassEval_0")!;
  const ws = await ce.prepare(t, tmp("ce"));
  const sol = (JSON.parse(readFileSync(join(import.meta.dirname, "../../evals/external/data/classeval/tasks.jsonl"), "utf8").split("\n")[0]!) as { solution_code: string; import_statement: string[] });
  git(ws, "checkout -q -b hk/run1/integration");
  writeFileSync(join(ws, "access_gateway_filter.py"), `${sol.import_statement.join("\n")}\n\n${sol.solution_code}\n`);
  git(ws, "commit -qam merged");
  git(ws, "checkout -q -");
  const pred = await ce.collect(t, ws);
  assert.equal((pred!.payload as { source: string }).source, "integration-branch");
  const [g] = await ce.grade([JSON.parse(JSON.stringify(pred))], out());
  assert.equal(g!.pass, true, JSON.stringify(g!.details));
  const grades = await ce.grade(await ce.oracle(tasks.slice(0, 20)), out());
  assert.deepEqual(grades.filter((x) => !x.pass).map((x) => `${x.task}: ${JSON.stringify(x.details).slice(0, 300)}`), []);
});

test("musique: the registered 30-question sample is unchanged; musique-ans-200 serves 200 with those 30 first", async () => {
  const small = await new MusiqueAns().tasks();
  const big = await new MusiqueAns(200).tasks();
  assert.equal(small.length, 30);
  assert.equal(big.length, 200);
  assert.deepEqual(big.slice(0, 30).map((t) => t.id), small.map((t) => t.id));
  assert.equal(new MusiqueAns(200).id, "musique-ans-200");
  assert.ok(BENCHMARKS["musique-ans-200"]);
  const grades = await new MusiqueAns(200).grade(await new MusiqueAns(200).oracle(big), out());
  assert.equal(grades.filter((g) => g.pass).length, 200);
});
