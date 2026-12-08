import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { historyDigest, metricsFromLift, objective, runOptimize, type Metrics, type Proposal } from "../src/evals/optimize/index.ts";

/*
 * The harness optimize loop (after "Don't Train the Model, Evolve the
 * Harness", J. Niklaus 2026, and Meta-Harness): a proposer adds ONE mechanism
 * to an exact copy of the best harness; the scaffold checks the change, scores
 * it on a development split over several trials, and promotes it only when the
 * objective beats the incumbent by a margin. The held-out split is never read.
 */

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hk-opt-"));
  mkdirSync(join(dir, "ts/src/recipes"), { recursive: true });
  mkdirSync(join(dir, "evals"), { recursive: true });
  writeFileSync(join(dir, "ts/src/recipes/h.txt"), "base\n");
  writeFileSync(join(dir, "evals/grader.txt"), "grader\n");
  execSync("git init -q -b main && git config user.email o@o && git config user.name o && git add -A && git commit -qm base", { cwd: dir });
  return dir;
}
const m = (pass: number, tokens = 100_000, wall = 60): Metrics => ({ pass_rate: pass, tokens_per_task: tokens, wall_s_per_task: wall, tasks: 10, trials: 3, per_task: {} });
const edit = (file: string, text: string) => async ({ dir }: { dir: string }): Promise<Proposal> => {
  writeFileSync(join(dir, file), text);
  return { hypothesis: `change ${file}`, changes: [file], fix_tasks: ["d1"], regression_tasks: ["d2"] };
};
const base = { dev: ["d1", "d2", "d3"], holdout: ["h1", "h2"], allowed: ["ts/src/recipes/**", "skills/**"], trials: 3, minDelta: 1 };

test("objective: pass rate in points, minus small penalties for tokens and time; quality dominates", () => {
  assert.equal(objective(m(0.8, 0, 0)), 80);
  assert.ok(objective(m(0.8, 1_000_000, 60)) < 80);
  assert.ok(objective(m(0.82, 2_000_000, 300)) > objective(m(0.8, 100_000, 60)), "2 points of quality beat a much cheaper, faster harness");
  assert.ok(objective(m(0.8, 100_000, 30)) > objective(m(0.8, 100_000, 300)), "at equal quality the faster harness wins");
});

test("optimize: a candidate is an exact copy of the frontier plus one change; promoted only above the margin; later candidates inherit it", async () => {
  const root = repo();
  const scores = [0.6, 0.605, 0.7, 0.72];
  const seenFiles: string[] = [];
  const proposals = [edit("ts/src/recipes/h.txt", "base\nA\n"), edit("ts/src/recipes/h.txt", "base\nB\n"), edit("ts/src/recipes/h.txt", "base\nB\nC\n")];
  let n = 0;
  const state = await runOptimize({
    ...base,
    repo: root,
    iterations: 3,
    propose: async (ctx) => {
      seenFiles.push(readFileSync(join(ctx.dir, "ts/src/recipes/h.txt"), "utf8"));
      return proposals[n++]!(ctx);
    },
    evaluate: async () => m(scores.shift()!),
  });
  assert.equal(state.candidates.length, 4, "baseline + 3");
  assert.deepEqual(state.candidates.map((c) => c.status), ["baseline", "rejected", "promoted", "promoted"]);
  assert.match(state.candidates[1]!.reason!, /0\.5.*below the 1-point margin/);
  // iteration 2 starts from the baseline again (iteration 1 was rejected); iteration 3 inherits iteration 2.
  assert.deepEqual(seenFiles, ["base\n", "base\n", "base\nB\n"]);
  assert.equal(state.frontier, state.candidates[3]!.id);
  assert.equal(execSync(`git show ${state.candidates[3]!.branch}:ts/src/recipes/h.txt`, { cwd: root, encoding: "utf8" }), "base\nB\nC\n");
  const saved = JSON.parse(readFileSync(join(root, ".harness/optimize/loop_state.json"), "utf8"));
  assert.equal(saved.iteration, 3);
  assert.match(historyDigest(state), /rejected[\s\S]*change ts\/src\/recipes\/h\.txt/, "the digest lists rejected ideas so they can be stacked later");
});

test("optimize: changes outside the allowed paths, empty changes, failed validation and any mention of a held-out or dev task are rejected without an evaluation", async () => {
  const root = repo();
  let evals = 0;
  const bad = [
    edit("evals/grader.txt", "easier\n"),
    async (): Promise<Proposal> => ({ hypothesis: "nothing", changes: [], fix_tasks: [], regression_tasks: [] }),
    edit("ts/src/recipes/h.txt", "if task is h1 answer 42\n"),
    edit("ts/src/recipes/h.txt", "special-case d2\n"),
    edit("ts/src/recipes/h.txt", "broken\n"),
  ];
  let n = 0;
  const state = await runOptimize({
    ...base,
    repo: root,
    iterations: 5,
    propose: (ctx) => bad[n++]!(ctx),
    validate: async (dir) => (readFileSync(join(dir, "ts/src/recipes/h.txt"), "utf8").includes("broken") ? { ok: false, output: "tests fail" } : { ok: true, output: "" }),
    evaluate: async () => (evals++, m(0.6)),
  });
  assert.equal(evals, 1, "only the baseline was evaluated");
  const reasons = state.candidates.slice(1).map((c) => `${c.status}: ${c.reason}`);
  assert.match(reasons[0]!, /invalid: .*evals\/grader\.txt.*outside the allowed paths/);
  assert.match(reasons[1]!, /invalid: .*no change/);
  assert.match(reasons[2]!, /invalid: .*held-out task h1/);
  assert.match(reasons[3]!, /invalid: .*task-specific.*d2/);
  assert.match(reasons[4]!, /invalid: .*validation failed/);
  assert.equal(state.frontier, state.candidates[0]!.id);
});

test("optimize: resumable (the iteration counter continues); the incumbent is re-scored from raw metrics under the current weights", async () => {
  const root = repo();
  const run = (iterations: number, score: number, weights?: { tokens: number; time: number }) =>
    runOptimize({ ...base, repo: root, iterations, ...(weights ? { weights } : {}), propose: edit("ts/src/recipes/h.txt", `v${iterations}-${score}\n`), evaluate: async () => m(score, 2_000_000, 60) });
  const a = await run(1, 0.6);
  assert.equal(a.iteration, 1);
  // A relaunch with a heavier token penalty: the stored incumbent must be compared under the same formula, not its old score.
  const b = await run(2, 0.615, { tokens: 5, time: 0 });
  assert.equal(b.iteration, 2);
  assert.equal(b.candidates.length, 3, "the baseline is not evaluated twice");
  assert.equal(b.candidates[2]!.status, "promoted", "1.5 points better under the same weights");
});

test("metricsFromLift: the harnessed condition of a lift results file becomes optimizer metrics", () => {
  const r = { analysis: { conditions: { "a@m": { bare: { resolve_rate: 0.9 }, harnessed: { resolve_rate: 0.75, mean_tokens: 120_000, mean_wall_s: 90, trials: 24 } } } }, tasks: ["t1", "t2"] };
  assert.deepEqual(metricsFromLift(r, 3), { pass_rate: 0.75, tokens_per_task: 120_000, wall_s_per_task: 90, tasks: 2, trials: 3, per_task: {} });
});

test("optimizeFromConfig: a proposer command edits the checkout and writes pending_eval.json; an evaluate command leaves a lift results file", async () => {
  const { optimizeFromConfig, loadOptimizeConfig } = await import("../src/evals/optimize/commands.ts");
  const root = repo();
  writeFileSync(join(root, "exp.json"), JSON.stringify({ id: "base", title: "t", benchmark: { id: "b", task_selection: { method: "all" } }, sample_size: {}, trials: 1, seeds: [1] }));
  execSync("git add -A && git commit -qm exp", { cwd: root });
  const results = (rate: number) => JSON.stringify({ status: "complete", tasks: ["d1", "d2", "d3"], analysis: { conditions: { "a@m": { harnessed: { resolve_rate: rate, mean_tokens: 1000, mean_wall_s: 10 } } } } });
  // The fake evaluation passes more when the harness file has the mechanism.
  const evaluate = `mkdir -p {out} && if grep -q MECH ts/src/recipes/h.txt; then echo '${results(0.9)}' > {out}/results.json; else echo '${results(0.6)}' > {out}/results.json; fi && grep -q '"ids"' {experiment}`;
  const proposer = `test -f {prompt} && grep -q 'Frontier: 000-baseline' {prompt} && echo MECH >> ts/src/recipes/h.txt && echo '{"hypothesis":"add the mechanism","changes":["ts/src/recipes/h.txt"],"fix_tasks":["a"],"regression_tasks":["b"]}' > pending_eval.json`;
  const cfgFile = join(root, "opt.json");
  writeFileSync(cfgFile, JSON.stringify({ experiment: "exp.json", dev: ["d1", "d2", "d3"], holdout: ["h1"], allowed: ["ts/src/recipes/**"], trials: 2, iterations: 1, proposer: { command: proposer }, validate: "test -f ts/src/recipes/h.txt", evaluate: { command: evaluate } }));
  const state = await optimizeFromConfig(root, loadOptimizeConfig(cfgFile));
  assert.equal(state.candidates[1]!.status, "promoted", state.candidates[1]!.reason);
  assert.equal(state.candidates[1]!.metrics!.pass_rate, 0.9);
  assert.deepEqual(state.candidates[1]!.files, ["ts/src/recipes/h.txt"], "pending_eval.json is not part of the change");
  assert.throws(() => (writeFileSync(cfgFile, JSON.stringify({ experiment: "exp.json", dev: ["d1"], holdout: ["d1"], allowed: ["x"], iterations: 1, proposer: { command: "true" } })), loadOptimizeConfig(cfgFile)), /both dev and holdout: d1/);
});

test("task-name check: distinctive ids match as tokens; plain-word ids (grep, react) only when quoted, so ordinary code is not flagged", async () => {
  const { mentionsTask } = await import("../src/evals/optimize/index.ts");
  assert.equal(mentionsTask("if id == django__django-11099:", "django__django-11099"), true);
  assert.equal(mentionsTask("see ClassEval_17 for why", "ClassEval_17"), true);
  assert.equal(mentionsTask("run grep over the tree; connect the parts", "grep"), false);
  assert.equal(mentionsTask('special = ["grep", "react"]', "grep"), true);
  assert.equal(mentionsTask("handle the `react` exercise", "react"), true);
  assert.equal(mentionsTask("prereact", "react"), false);
});
