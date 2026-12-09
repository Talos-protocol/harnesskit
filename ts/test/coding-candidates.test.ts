import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PhaseScriptAdapter, turn } from "../src/kernel/index.ts";
import { runCodingCandidates } from "../src/recipes/coding/candidates.ts";

/*
 * Parallel candidates with test-agreement selection (after CodeT's dual
 * execution agreement): N adaptive coding runs in their own git worktrees at
 * once; every candidate's tests are run against every candidate's code; the
 * code that passes the most candidates' tests wins and is applied to the repo.
 * A wrong solution that only satisfies its own weak test loses.
 */

function fixtureRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hk-cand-"));
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test" } }, null, 2));
  writeFileSync(join(dir, "src/math.js"), "export function add(a, b) {\n  return a - b;\n}\n");
  writeFileSync(join(dir, "test/base.test.js"), 'import { test } from "node:test";\ntest("base", () => {});\n');
  execSync("git init -q -b main && git -c user.email=t@t -c user.name=t add -A && git -c user.email=t@t -c user.name=t commit -q -m init && git config user.email t@t && git config user.name t", { cwd: dir });
  return dir;
}

const candidate = (expr: string, a: number, b: number, want: number, file: string) =>
  new PhaseScriptAdapter({
    solve: [
      turn.call("v", "code_view", { path: "src/math.js" }),
      turn.call("t", "code_create", { path: `test/${file}.test.js`, content: `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/math.js";\ntest("add ${a} ${b}", () => assert.equal(add(${a}, ${b}), ${want}));\n` }),
      turn.call("e", "code_edit", { path: "src/math.js", old: "return a - b;", new: `return ${expr};` }),
      turn.call("s", "submit_solution", { summary: `add returns ${expr}`, requirements: [{ requirement: "add sums", test: `add ${a} ${b}` }], test_files: [`test/${file}.test.js`], command: `node --test test/${file}.test.js` }),
    ],
  });

test("candidates: the wrong solution that passes only its own weak test loses to the one the other candidates' tests agree with", async () => {
  const repo = fixtureRepo();
  // c1 is wrong (a * b) but its own test add(3, 3) = 9 passes; c2 and c3 are right with tests that expose c1.
  const adapters = [candidate("a * b", 3, 3, 9, "c1"), candidate("a + b", 2, 3, 5, "c2"), candidate("a + b", 1, 1, 2, "c3")];
  const out = await runCodingCandidates({ repo, task: "add(2, 3) returns -1 instead of 5. Fix it.", models: { main: "scripted:test" }, adapter: adapters[0]!, adapters, candidates: 3, runId: "cand", commit: false });
  assert.equal(out.outcome, "success", out.reason);
  assert.equal(out.selection!.winner, "c2");
  // c1's test passes only on c1's code (weight 1); c2's and c3's pass on both right solutions (weight 2 each).
  assert.deepEqual(out.selection!.weights, { c1: 1, c2: 2, c3: 2 });
  assert.deepEqual(out.selection!.scores, { c1: 1, c2: 4, c3: 4 });
  assert.match(readFileSync(join(repo, "src/math.js"), "utf8"), /return a \+ b;/, "the winner's code is applied to the repository");
  assert.ok(existsSync(join(repo, "test/c2.test.js")), "with its tests");
  assert.ok(existsSync(join(repo, "test/c3.test.js")), "and the other candidates' tests that pass on it");
  assert.ok(!existsSync(join(repo, "test/c1.test.js")), "but not a test the winner fails");
  assert.equal(execSync("git worktree list", { cwd: repo, encoding: "utf8" }).trim().split("\n").length, 1, "candidate worktrees are removed");
  assert.equal(JSON.parse(readFileSync(join(repo, ".harness/runs/cand/candidates.json"), "utf8")).winner, "c2");
  for (const id of ["c1", "c2", "c3"]) assert.ok(existsSync(join(repo, `.harness/runs/cand-${id}/journal.jsonl`)), "each candidate's journal is kept for trajectories and token accounting");
});

test("candidates: failed candidates are ignored; if every candidate fails the run fails; one candidate is just an adaptive run", async () => {
  const repo = fixtureRepo();
  const dud = () => new PhaseScriptAdapter({ solve: Array.from({ length: 12 }, (_, i) => turn.say(`no ${i}`)) });
  const adapters = [dud(), candidate("a + b", 2, 3, 5, "ok")];
  const out = await runCodingCandidates({ repo, task: "Fix add.", models: { main: "scripted:test" }, adapter: adapters[0]!, adapters, candidates: 2, runId: "one-ok", commit: false });
  assert.equal(out.outcome, "success", out.reason);
  assert.equal(out.selection!.winner, "c2");

  const repo2 = fixtureRepo();
  const none = await runCodingCandidates({ repo: repo2, task: "Fix add.", models: { main: "scripted:test" }, adapter: dud(), adapters: [dud(), dud()], candidates: 2, runId: "none", commit: false });
  assert.equal(none.outcome, "failed");
  assert.match(readFileSync(join(repo2, "src/math.js"), "utf8"), /return a - b;/, "nothing is applied");
});
