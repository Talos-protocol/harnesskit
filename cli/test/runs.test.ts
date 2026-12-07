import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { runCodingAgent } from "../../ts/src/harnesses/coding/index.ts";
import { MODELS, TASK, cleanup, cli, codingScript, fixtureRepo, recordCassette, tempDir } from "./helpers.ts";

/**
 * Journals come from real offline runs: the Coding Agent driven by a
 * PhaseScriptAdapter (as in ts/test), and the same script recorded to a
 * cassette and replayed through `harnesskit run`.
 */
let repo: string;
let scratch: string;
let cassette: string;

before(async () => {
  repo = fixtureRepo();
  const out = await runCodingAgent({ repo, task: TASK, models: { main: "scripted:test" }, adapter: codingScript(), runId: "scripted-run" });
  assert.equal(out.outcome, "success", out.reason);
  scratch = tempDir("cassette");
  cassette = join(scratch, "fix.cassette");
  await recordCassette(cassette);
});

after(() => cleanup(repo, scratch));

test("runs ls lists runs with status and totals (human and --json)", () => {
  const r = cli(["runs", "ls", "--cwd", repo]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /RUN\s+HARNESS\s+STATUS/);
  assert.match(r.stdout, /scripted-run\s+coding\s+✓ success/);
  assert.equal(cli(["runs", "--cwd", repo]).stdout, r.stdout, "`runs` defaults to `runs ls`");

  const j = JSON.parse(cli(["runs", "ls", "--json", "--cwd", repo]).stdout);
  const run = j.runs.find((x: { id: string }) => x.id === "scripted-run");
  assert.equal(run.harness, "coding");
  assert.equal(run.status, "success");
  assert.equal(run.phases, 5);
  assert.equal(run.steps, 14);
  assert.deepEqual(run.gates, [{ gate: "intake.mentioned-files-exist", pass: true }, { gate: "spec", pass: true }, { gate: "localize.paths-exist", pass: true }, { gate: "readonly.diff-empty", pass: true }, { gate: "implementation", pass: true }, { gate: "review.evidence", pass: true }, { gate: "finalize.tests", pass: true }, { gate: "finalize.probes", pass: true }]);
  assert.equal(run.resumable, false);

  const empty = tempDir("empty");
  assert.match(cli(["runs", "ls", "--cwd", empty]).stdout, /No runs in/);
  cleanup(empty);
});

test("runs show prints the timeline; --type filters; --json carries events and the case file", () => {
  const r = cli(["runs", "show", "scripted", "--cwd", repo]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /scripted-run\s+✓ success/);
  assert.match(r.stdout, /gates\s+✓ intake\.mentioned-files-exist\s+✓ spec\s+✓ localize\.paths-exist\s+✓ readonly\.diff-empty\s+✓ implementation\s+✓ review\.evidence\s+✓ finalize\.tests\s+✓ finalize\.probes/);
  assert.match(r.stdout, /phase\.started\s+intake/);
  assert.match(r.stdout, /tool\.result\s+error: Denied: In the specify phase/);
  assert.match(r.stdout, /events hidden; --all shows them/);

  const verify = cli(["runs", "show", "scripted-run", "--type", "verify", "--cwd", repo]).stdout;
  assert.equal((verify.match(/verify\.result/g) ?? []).length, 8, "every gate the coding skills promise is recorded");

  const j = JSON.parse(cli(["runs", "show", "scripted-run", "--json", "--all", "--cwd", repo]).stdout);
  const journal = readFileSync(join(repo, ".harness/runs/scripted-run/journal.jsonl"), "utf8").trim().split("\n");
  assert.equal(j.events.length, journal.length);
  assert.equal(j.case.result.outcome, "success");
  assert.equal(j.invocation, null, "not started by the CLI");

  const missing = cli(["runs", "show", "nope", "--cwd", repo]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /No run "nope"/);
  assert.match(missing.stderr, /harnesskit runs ls/);
});

test("runs replay re-renders the journal as the live progress log", () => {
  const r = cli(["runs", "replay", "scripted-run", "--cwd", repo]);
  assert.equal(r.code, 0, r.stderr);
  const out = r.stdout;
  for (const re of [/replaying scripted-run/, /● intake/, /› code_search\s+"export function add" ✓/, /› code_create\s+src\/hack\.js ✗ denied:/, /✓ gate spec passed · exit 1,1/, /✓ gate implementation passed · spec 0 · full 0 · lint 0/, /› commit [0-9a-f]{7}/, /✓ Succeeded in .* · 5 phases · 14 steps · 14 tool calls/]) {
    assert.match(out, re);
  }
  // Phases appear in order.
  const order = ["● intake", "● specify", "● localize", "● implement", "● review.skeptic"].map((p) => out.indexOf(p));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
});

test("runs resume refuses finished runs and runs it did not start", () => {
  const r = cli(["runs", "resume", "scripted-run", "--cwd", repo]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /already finished \(success\)/);
  assert.match(r.stderr, /runs replay scripted-run/);
});

test("run coding: live progress from a replayed cassette, commits and exit 0", () => {
  const target = fixtureRepo();
  const r = cli(["run", "coding", "--repo", target, "--task", TASK, "--cassette", cassette, "--cassette-mode", "replay"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  for (const re of [/▲ HarnessKit · Coding Agent/, /cassette .*\(replay\)/, /● specify/, /✗ denied: test\/add\.test\.js is a protected test file/, /✓ gate implementation passed/, /✓ Succeeded in/, /commits\s+[0-9a-f]{7} test: reproduce add\(\) subtracts instead of adding/, /[0-9a-f]{7} fix: add\(\) subtracts instead of adding/]) {
    assert.match(r.stdout, re);
  }
  assert.match(readFileSync(join(target, "src/math.js"), "utf8"), /return a \+ b;/);
  const subjects = execSync("git log --format=%s", { cwd: target, encoding: "utf8" }).trim().split("\n");
  assert.deepEqual(subjects, ["fix: add() subtracts instead of adding", "test: reproduce add() subtracts instead of adding", "init"]);
  cleanup(target);
});

test("run --json, then crash (exit 75) and runs resume to success", () => {
  const target = fixtureRepo();
  const args = ["run", "coding", "--repo", target, "--task", TASK, "--model", MODELS.main, "--reviewer", MODELS.reviewer, "--cassette", cassette, "--cassette-mode", "replay", "--run-id", "crashy"];
  const crashed = cli([...args, "--crash-after", "60"]);
  assert.equal(crashed.code, 75, crashed.stdout + crashed.stderr);
  assert.match(crashed.stdout, /▲ Crashed after/);
  assert.match(crashed.stdout, /harnesskit runs resume crashy/);
  const inv = JSON.parse(readFileSync(join(target, ".harness/runs/crashy/invocation.json"), "utf8"));
  assert.equal(inv.harness, "coding");
  assert.equal(inv.flags["crash-after"], undefined, "testing hooks are not replayed on resume");
  assert.equal(inv.flags["worker"], "anthropic:claude-haiku-5-5", "resolved models are pinned for resume");

  const ls = JSON.parse(cli(["runs", "ls", "--json", "--cwd", target]).stdout);
  assert.equal(ls.runs[0].status, "incomplete");
  assert.equal(ls.runs[0].resumable, true);

  const resumed = cli(["runs", "resume", "crash", "--json", "--cwd", target]);
  assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
  const out = JSON.parse(resumed.stdout);
  assert.equal(out.outcome, "success");
  assert.equal(out.runId, "crashy");
  assert.equal(out.commits.length, 2);
  assert.equal(execSync("git log --format=%s", { cwd: target, encoding: "utf8" }).trim().split("\n").length, 3, "exactly two new commits across crash + resume");
  cleanup(target);
});

test("run: missing inputs, API key and unknown providers fail before anything starts", () => {
  const target = fixtureRepo();
  const noTask = cli(["run", "coding", "--repo", target]);
  assert.equal(noTask.code, 2);
  assert.match(noTask.stderr, /needs --task or --task-file/);

  const noKey = cli(["run", "coding", "--repo", target, "--task", "x"]);
  assert.equal(noKey.code, 1);
  assert.match(noKey.stderr, /ANTHROPIC_API_KEY is not set/);
  assert.match(noKey.stderr, /--cassette-mode replay/);
  assert.doesNotMatch(noKey.stdout + noKey.stderr, /sk-/);

  const provider = cli(["run", "coding", "--repo", target, "--task", "x", "--model", "mistral:large"]);
  assert.equal(provider.code, 2);
  assert.match(provider.stderr, /No adapter for provider "mistral"/);

  // Every built adapter checks its own key before the run starts, and never prints a value.
  for (const [model, msg] of [
    ["openai:gpt-6.2-sol", /OPENAI_API_KEY is not set/],
    ["gemini:gemini-4-hydrogen", /GEMINI_API_KEY is not set.*GOOGLE_API_KEY also works/],
    ["openai-compatible:openrouter/openai/gpt-6.2-sol", /OPENROUTER_API_KEY is not set/],
  ] as const) {
    const r = cli(["run", "coding", "--repo", target, "--task", "x", "--model", model, "--reviewer", model]);
    assert.equal(r.code, 1, model);
    assert.match(r.stderr, msg);
    assert.match(r.stderr, /--cassette-mode replay/);
  }
  const profile = cli(["run", "coding", "--repo", target, "--task", "x", "--model", "openai-compatible:nowhere/m"]);
  assert.equal(profile.code, 2);
  assert.match(profile.stderr, /unknown OpenAI-compatible profile "nowhere"/);

  const notGit = tempDir("nogit");
  const ng = cli(["run", "coding", "--repo", notGit, "--task", "x"]);
  assert.equal(ng.code, 1);
  assert.match(ng.stderr, /not a git repository/);
  assert.equal(existsSync(join(target, ".harness")), false, "nothing journaled");
  cleanup(target, notGit);
});
