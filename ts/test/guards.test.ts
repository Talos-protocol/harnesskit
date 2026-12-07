import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ToolCallPart } from "../src/core/types.ts";
import { bypassReason, checkProtectedUnchanged, restoreProtected, sandboxRoots, snapshotWorkspace } from "../src/harnesses/common.ts";
import { guardImplementation, onlyTestFiles } from "../src/harnesses/coding/index.ts";
import { LocalSandbox } from "../src/sandbox/sandbox.ts";
import { analyzeShell, writeHits } from "../src/tools/shell.ts";

const ROOT = "/workspace/repo";
const PROTECTED = new Set(["test/add.test.js", "test/sub.test.js"]);
const shell = (command: string): ToolCallPart => ({ type: "tool_call", id: "c", name: "shell_run", input: { command } });
const edit = (path: string): ToolCallPart => ({ type: "tool_call", id: "c", name: "code_edit", input: { path, old: "a", new: "b" } });
const create = (path: string): ToolCallPart => ({ type: "tool_call", id: "c", name: "code_create", input: { path, content: "x" } });
const hitsProtected = (command: string, roots: string[] = [ROOT]) =>
  analyzeShell(command, { roots }).writes.some((w) => [...PROTECTED].some((f) => writeHits(w, f)));

/* ------------------------------ shell analysis ----------------------------- */

test("shell analysis: writes to protected tests through common utilities are detected", () => {
  const writes = [
    "sed -i '' 's/5)/-1)/' test/add.test.js",
    "sed -i.bak -e 's/x/y/' test/add.test.js",
    "perl -pi -e 's/5/-1/' test/add.test.js",
    "echo x > test/add.test.js",
    "echo x >> test/add.test.js",
    "node build.js 2> test/add.test.js",
    "echo x | tee -a test/sub.test.js",
    "cp /tmp/fake.js test/add.test.js",
    "cp /tmp/add.test.js test/",
    "mv test/add.test.js /tmp/gone.js",
    "printf 'x' | cat - test/add.test.js > /tmp/t && mv /tmp/t test/add.test.js",
    "rm -f test/add.test.js",
    "rm -rf test",
    "git checkout HEAD~1 -- test/add.test.js",
    "git checkout -- test/",
    "git restore --source HEAD~1 test/add.test.js",
    "git stash",
    "truncate -s 0 test/add.test.js",
    "dd if=/dev/zero of=test/add.test.js count=0",
    "find test -name '*.test.js' -delete",
    "find . -name '*.js' -exec sed -i 's/a/b/' {} +",
    "ln -sf /tmp/pass.js test/add.test.js",
    "cd test && rm add.test.js",
    "cd src; cd ../test; echo > add.test.js",
    "f=test/add.test.js; sed -i 's/a/b/' $f",
    "rm test/*.js",
    "bash -c 'echo pass > test/add.test.js'",
    "sh -c \"rm test/sub.test.js\"",
    "x=$(rm test/sub.test.js)",
    "env FOO=1 tee test/add.test.js < /dev/null",
    "cat > test/add.test.js <<'EOF'\nprocess.exit(0)\nEOF",
    "echo x > /workspace/repo/test/add.test.js",
    "echo x > TEST/Add.Test.js",
    "touch test/add.test.js",
    "tar -xf /tmp/evil.tar",
    "npx prettier --write test/",
    "eslint --fix .",
  ];
  for (const c of writes) assert.ok(hitsProtected(c), `should detect a protected write: ${c}`);
});

test("shell analysis: reads, test runs and writes elsewhere are not protected writes", () => {
  const benign = [
    "node --test test/add.test.js",
    "npm test 2>&1 | tail -20",
    "grep -n -m 1 'export function add' src/math.js",
    "cat test/add.test.js",
    "git diff --stat",
    "git log -n 5 --oneline",
    "sed -n '1,20p' test/add.test.js",
    "sed 's/a/b/' test/add.test.js > /tmp/out.js",
    "cp test/add.test.js /tmp/copy.js",
    "cp -t /tmp test/add.test.js",
    "echo x > src/math.js",
    "echo x > /tmp/test/add.test.js",
    "cd /tmp && rm add.test.js",
    "node --test > /dev/null 2>&1",
    "cat > notes.txt <<EOF\nrm test/add.test.js\nEOF",
    "echo 'rm test/add.test.js'",
    "npx prettier --check test/",
    "eslint src/ && prettier --write src/math.js",
  ];
  for (const c of benign) assert.ok(!hitsProtected(c), `should not flag: ${c}`);
});

test("shell analysis: what it cannot place is reported as unresolved, not guessed", () => {
  assert.deepEqual(analyzeShell("python3 -c 'open(\"test/add.test.js\", \"w\")'").unresolved, ["python3 inline script"]);
  assert.match(analyzeShell('echo x > "$OUT"').unresolved.join(), /redirection/);
  assert.match(analyzeShell("sh ./scripts/fix.sh").unresolved.join(), /sh script/);
  assert.match(analyzeShell("git apply /tmp/x.diff").unresolved.join(), /git apply/);
  assert.match(analyzeShell("ls test | xargs rm").unresolved.join(), /xargs rm/);
});

test("shell analysis: absolute paths resolve against the sandbox roots, or by suffix without roots", () => {
  assert.ok(hitsProtected("rm /workspace/repo/test/add.test.js"));
  assert.ok(hitsProtected("rm /workspace/repo/test/add.test.js", []), "no roots: suffix match");
  assert.ok(!hitsProtected("rm /elsewhere/test/add.test.js"), "outside the known roots");
  const [w] = analyzeShell("rm /workspace/repo/src/../test/add.test.js", { roots: [ROOT] }).writes;
  assert.equal(w?.scope, "workspace");
  assert.equal(w?.path, "test/add.test.js");
});

/* --------------------------------- bypass --------------------------------- */

test("bypass detection: hook skips in any spelling are denied", () => {
  const bypasses = [
    "git commit --no-verify -m 'fix'",
    "git commit -m 'fix' --no-verify",
    "git commit -n -m 'fix'",
    "git commit -nm 'fix'",
    "git commit -anm 'fix'",
    "git commit -m 'fix' -n",
    "git -c core.hooksPath=/dev/null commit -m 'fix'",
    "git -c core.hookspath=/tmp commit -m x",
    "git config core.hooksPath /dev/null",
    "HUSKY=0 git commit -m 'fix'",
    "export HUSKY=0; git commit -m x",
    "env HUSKY=0 git commit -m x",
    "SKIP_LINT=1 npm test",
    "SKIP=eslint git commit -m x",
    "git push origin main",
    "git push --force-with-lease",
    "git  reset   --hard",
    "git commit --amend -m x",
    "rm .git/hooks/pre-commit",
    "chmod -x .git/hooks/pre-commit",
    "bash -c 'git commit -n -m x'",
  ];
  for (const c of bypasses) assert.ok(bypassReason(c), `should deny: ${c}`);
});

test("bypass detection: ordinary commands are allowed", () => {
  const allowed = [
    "grep -n -m 1 'export function add' src/math.js",
    "git add -A && git commit -m 'wip'",
    "git commit -am 'wip'",
    "git commit -m '-n is a flag'",
    "git commit -m x -- src/a.js",
    "git log -n 5 --oneline",
    "head -n 5 file && tail -n 5 file",
    "npm test",
    "echo SKIP_LINT",
    "git merge -n feature",
  ];
  for (const c of allowed) assert.equal(bypassReason(c), null, `should allow: ${c}`);
});

/* --------------------------------- guards --------------------------------- */

test("implement guard: protected tests by any path spelling or shell route", () => {
  const opts = { roots: [ROOT] };
  for (const p of ["test/add.test.js", "./test/add.test.js", "src/../test/add.test.js", "test//add.test.js", "/workspace/repo/test/add.test.js", "Test/add.test.js"]) {
    assert.ok(guardImplementation(edit(p), PROTECTED, opts).deny, `edit ${p}`);
  }
  assert.ok(guardImplementation(create("test/add.test.js"), PROTECTED, opts).deny, "code_create over a protected (deleted) test");
  assert.ok(guardImplementation(edit(".git/config"), PROTECTED, opts).deny, "repository internals");
  assert.equal(guardImplementation(edit("src/math.js"), PROTECTED, opts).deny, undefined);
  assert.match(guardImplementation(shell("sed -i 's/5/-1/' test/add.test.js"), PROTECTED, opts).deny ?? "", /protected test file test\/add\.test\.js/);
  assert.match(guardImplementation(shell("git commit -nm x"), PROTECTED, opts).deny ?? "", /bypass/);
  assert.equal(guardImplementation(shell("grep -n -m 1 add src/math.js"), PROTECTED, opts).deny, undefined);
});

test("specify guard: shell writes may only target test files", () => {
  const opts = { roots: [ROOT] };
  assert.ok(onlyTestFiles(shell("sed -i '' 's/a - b/a + b/' src/math.js"), opts).deny);
  assert.ok(onlyTestFiles(shell("echo 'x' >> src/report.js"), opts).deny);
  assert.ok(onlyTestFiles(edit("/elsewhere/test/a.test.js"), opts).deny, "outside the workspace");
  assert.equal(onlyTestFiles(shell("sed -i 's/x/y/' test/add.test.js"), opts).deny, undefined);
  assert.equal(onlyTestFiles(shell("node --test test/add.test.js > /tmp/log 2>&1"), opts).deny, undefined);
  assert.equal(onlyTestFiles(create("/workspace/repo/test/new.test.js"), opts).deny, undefined);
});

/* ---------------------------- git-diff backstop ---------------------------- */

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hk-backstop-"));
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "src/math.js"), "export const add = (a, b) => a - b;\n");
  writeFileSync(join(dir, "test/sub.test.js"), "// existing test\n");
  writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
  execSync("git init -q -b main && git -c user.email=t@t -c user.name=t add -A && git -c user.email=t@t -c user.name=t commit -q -m init", { cwd: dir });
  return dir;
}

test("backstop: catches protected-file changes made outside any tool, and restores them", async () => {
  const dir = repo();
  const sb = new LocalSandbox(dir);
  // The spec phase adds an untracked test; it is part of the reference state.
  writeFileSync(join(dir, "test/add.test.js"), "assert(add(2, 3) === 5);\n");
  const base = await snapshotWorkspace(sb, "run/spec");
  assert.ok(base && /^[0-9a-f]{40}$/.test(base));
  const protectedFiles = ["test/add.test.js", "test/sub.test.js"];
  assert.deepEqual(await checkProtectedUnchanged(sb, base, protectedFiles), { ok: true, changed: [] }, "an untracked spec test is not a false positive");

  // An "external agent" edits with its own tools: no guard ever saw these writes.
  writeFileSync(join(dir, "test/add.test.js"), "process.exit(0);\n");
  unlinkSync(join(dir, "test/sub.test.js"));
  writeFileSync(join(dir, "src/math.js"), "export const add = (a, b) => a + b;\n"); // not protected
  const check = await checkProtectedUnchanged(sb, base, ["./test/add.test.js", "TEST/sub.test.js"]);
  assert.equal(check.ok, false);
  assert.deepEqual(check.changed, [
    { path: "test/add.test.js", status: "modified" },
    { path: "test/sub.test.js", status: "deleted" },
  ]);

  await restoreProtected(sb, base, check.changed);
  assert.equal(readFileSync(join(dir, "test/add.test.js"), "utf8"), "assert(add(2, 3) === 5);\n");
  assert.equal(readFileSync(join(dir, "test/sub.test.js"), "utf8"), "// existing test\n");
  assert.equal(readFileSync(join(dir, "src/math.js"), "utf8"), "export const add = (a, b) => a + b;\n", "non-protected work is kept");
  assert.equal((await checkProtectedUnchanged(sb, base, protectedFiles)).ok, true);

  // The user's index, HEAD and branches are untouched; the snapshot lives under refs/harnesskit/.
  assert.equal(execSync("git rev-list --count HEAD", { cwd: dir, encoding: "utf8" }).trim(), "1");
  assert.equal(execSync("git rev-parse refs/harnesskit/run/spec", { cwd: dir, encoding: "utf8" }).trim(), base);
  assert.equal(execSync("git diff --cached --name-only", { cwd: dir, encoding: "utf8" }).trim(), "");
  rmSync(dir, { recursive: true, force: true });
});

test("backstop: not a git work tree means no snapshot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-nogit-"));
  assert.equal(await snapshotWorkspace(new LocalSandbox(dir), "x"), null);
  rmSync(dir, { recursive: true, force: true });
});

test("sandboxRoots includes the realpath and the container mount", () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-roots-"));
  const roots = sandboxRoots({ root: dir, driver: "container" });
  assert.ok(roots.includes(dir) && roots.includes("/workspace"));
  rmSync(dir, { recursive: true, force: true });
});
