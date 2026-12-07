import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolCallPart } from "../src/core/types.ts";
import { checkOnlyPaths, checkProtect, guards } from "../src/kernel/library/index.ts";
import type { Guard, SessionContext } from "../src/kernel/index.ts";

/* The guard library (doc 16 §1, kernel/library): reusable pre-tool policy built from the shell analysis and path helpers. */

const ROOT = "/workspace/repo";
const shell = (command: string): ToolCallPart => ({ type: "tool_call", id: "c", name: "shell_run", input: { command } });
const edit = (path: string): ToolCallPart => ({ type: "tool_call", id: "c", name: "code_edit", input: { path, old: "a", new: "b" } });
const create = (path: string): ToolCallPart => ({ type: "tool_call", id: "c", name: "code_create", input: { path, content: "x" } });
const view = (path: string): ToolCallPart => ({ type: "tool_call", id: "c", name: "code_view", input: { path } });
const ctx = (state: Record<string, unknown> = {}, input: Record<string, unknown> = {}) => ({ sandbox: { root: ROOT, driver: "local" }, state, input }) as unknown as SessionContext;
const deny = async (g: Guard, call: ToolCallPart, s = ctx()) => (await g(call, s)).deny;

test("guards.protect: literal files by any path spelling, code tool or shell route", async () => {
  const g = guards.protect(["test/add.test.js"]);
  assert.equal(g.id, "protect");
  for (const p of ["test/add.test.js", "./test/add.test.js", "src/../test/add.test.js", "/workspace/repo/test/add.test.js", "TEST/Add.test.js"]) assert.ok(await deny(g, edit(p)), `edit ${p}`);
  assert.ok(await deny(g, create("test/add.test.js")), "recreating a protected file");
  for (const c of ["rm -rf test", "echo x > test/add.test.js", "sed -i 's/5/-1/' test/add.test.js", "git checkout -- test/"]) assert.ok(await deny(g, shell(c)), c);
  assert.match((await deny(g, shell("rm test/add.test.js"))) ?? "", /protected file test\/add\.test\.js \(rm test\/add\.test\.js\)/);
  for (const c of ["cat test/add.test.js", "node --test", "echo x > src/a.js"]) assert.equal(await deny(g, shell(c)), undefined, c);
  assert.equal(await deny(g, edit("src/math.js")), undefined);
  assert.equal(await deny(g, view("test/add.test.js")), undefined, "reading is fine");
});

test("guards.protect: globs cover every file below them, case-insensitively", async () => {
  const g = guards.protect(["test/**", "*.lock"]);
  for (const call of [edit("test/unit/a.js"), edit("Test/a.js"), create("yarn.lock"), shell("sed -i 's/a/b/' test/x.js"), shell("rm -rf test"), shell("rm *.lock"), shell("rm -rf .")]) assert.ok(await deny(g, call), JSON.stringify(call.input));
  for (const call of [edit("src/test.js"), edit("src/a.lock.js"), shell("echo x > src/a.js"), shell("cat test/a.js")]) assert.equal(await deny(g, call), undefined, JSON.stringify(call.input));
});

test("guards.protect: the set may come from session state, and the wording is the recipe's", async () => {
  const g = guards.protect((s) => (s.state as { files: Set<string> }).files, { what: "protected test file", advice: "Change the implementation, not the tests." });
  const s = ctx({ files: new Set(["test/a.test.js"]) });
  assert.equal(await deny(g, edit("test/a.test.js"), ctx({ files: new Set() })), undefined);
  assert.equal(await deny(g, edit("test/a.test.js"), s), "test/a.test.js is a protected test file. Change the implementation, not the tests.");
  assert.equal(await deny(g, shell("rm test/a.test.js"), s), "This command would change the protected test file test/a.test.js (rm test/a.test.js). Change the implementation, not the tests.");
  // The pure form, for callers without a session.
  assert.ok(checkProtect(edit("/workspace/repo/test/a.test.js"), ["test/a.test.js"], { roots: [ROOT] }).deny);
});

test("guards.onlyPaths: globs or a predicate; outside, parent and .git paths are denied", async () => {
  const g = guards.onlyPaths([".harness/capsules/**"]);
  assert.equal(g.id, "only-paths");
  assert.equal(await deny(g, create(".harness/capsules/a/repro.mjs")), undefined);
  assert.equal(await deny(g, shell("echo x > .harness/capsules/a/out.txt")), undefined);
  assert.equal(await deny(g, shell("node --test > /tmp/log 2>&1")), undefined, "writes outside the workspace are not ours to police");
  for (const call of [create("src/fix.js"), edit("../elsewhere/a.js"), edit("/elsewhere/a.js"), edit(".git/config"), shell("echo x > src/a.js")]) assert.ok(await deny(g, call), JSON.stringify(call.input));
  const byState = guards.onlyPaths((p, s) => p.startsWith(`${(s.input as { dir: string }).dir}/`), {
    file: () => "files only under the capsule",
    shell: (w) => `this command writes ${w.path} (${w.via})`,
  });
  const s = ctx({}, { dir: "cap" });
  assert.equal(await deny(byState, create("cap/x.js"), s), undefined);
  assert.equal(await deny(byState, create("src/x.js"), s), "files only under the capsule");
  assert.equal(await deny(byState, shell("rm src/a.js"), s), "this command writes src/a.js (rm)");
  assert.ok(checkOnlyPaths(edit("src/a.js"), ["test/**"], { roots: [ROOT] }).deny);
});

test("guards.noBypass and guards.noGitInternals", async () => {
  const b = guards.noBypass();
  assert.equal(b.id, "no-bypass");
  for (const c of ["git commit -nm x", "HUSKY=0 git commit -m x", "git push", "git rebase -i HEAD~2", "rm .git/hooks/pre-commit"]) assert.match((await deny(b, shell(c))) ?? "", /not allowed \(.+\)\.$/, c);
  assert.equal(await deny(b, shell("git commit -m 'wip'")), undefined);
  assert.equal(await deny(b, edit(".git/config")), undefined, "code tools are noGitInternals' job");
  const gi = guards.noGitInternals();
  assert.equal(gi.id, "no-git-internals");
  assert.equal(await deny(gi, edit(".git/config")), ".git/config is inside .git/; repository internals are off limits.");
  assert.equal(await deny(gi, edit("src/.gitignore")), undefined);
});

test("guards.noSourceEdits: read-only phases, with optional exceptions", async () => {
  const g = guards.noSourceEdits();
  assert.equal(g.id, "no-source-edits");
  for (const call of [edit("src/a.js"), create("notes.md"), shell("sed -i 's/a/b/' src/a.js"), shell("rm -rf build")]) assert.match((await deny(g, call)) ?? "", /read-only/, JSON.stringify(call.input));
  for (const call of [view("src/a.js"), shell("node --test"), shell("grep -rn x src")]) assert.equal(await deny(g, call), undefined, JSON.stringify(call.input));
  const scratch = guards.noSourceEdits({ except: ["scratch/**"] });
  assert.equal(await deny(scratch, create("scratch/n.md")), undefined);
  assert.ok(await deny(scratch, create("src/n.md")));
});

test("guards.all: composes guards; the first denial wins", async () => {
  const g = guards.all(guards.noBypass(), guards.protect(["test/a.js"]));
  assert.match((await deny(g, shell("git commit -nm x && rm test/a.js"))) ?? "", /hooks/);
  assert.match((await deny(g, shell("rm test/a.js"))) ?? "", /protected file/);
  assert.equal(await deny(g, shell("ls")), undefined);
});
