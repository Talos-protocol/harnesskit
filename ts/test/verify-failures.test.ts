import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { classifyFailure, failedTests, parseFrames } from "../src/verify/failures.ts";
import { diffRanges, resolveLocation } from "../src/verify/engine-checks.ts";

/* Failure classification on real runner output (Python unittest, node:test) and on pytest's documented format. */

const PY = process.env["PYTHON"] ?? "python3";
const hasPython = spawnSync(PY, ["--version"]).status === 0;

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "hk-fail-"));
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(join(dir, p, ".."), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  return dir;
}

function run(dir: string, cmd: string, args: string[]) {
  const r = spawnSync(cmd, args, { cwd: dir, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", HOME: dir } });
  return { exit_code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timed_out: false };
}

const local = (dir: string) => (m: string) => existsSync(join(dir, `${m}.py`)) || existsSync(join(dir, m));

test("python unittest: an assertion is evidence about the code; an exception in the code is placed there", { skip: !hasPython }, () => {
  const dir = project({
    "calc.py": "def add(a, b):\n    return a - b\n\ndef div(a, b):\n    return a / b\n",
    "test_calc.py": "import unittest\nfrom calc import add, div\n\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n",
    "test_div.py": "import unittest\nfrom calc import div\n\nclass D(unittest.TestCase):\n    def test_div(self):\n        self.assertEqual(div(1, 0), 0)\n",
  });
  const a = classifyFailure(run(dir, PY, ["-m", "unittest", "test_calc"]), { root: dir, isLocalModule: local(dir) });
  assert.equal(a.class, "assertion");
  assert.equal(a.exception, "AssertionError");
  assert.deepEqual(a.failed_files, ["test_calc.py"]);
  const e = classifyFailure(run(dir, PY, ["-m", "unittest", "test_div"]), { root: dir, isLocalModule: local(dir) });
  assert.equal(e.class, "error_in_code");
  assert.equal(e.exception, "ZeroDivisionError");
  assert.deepEqual(e.frames.at(-1), { path: "calc.py", line: 5, fn: "div" });
  rmSync(dir, { recursive: true, force: true });
});

test("python unittest: broken tests (a local module misnamed, an undefined name) versus a missing dependency", { skip: !hasPython }, () => {
  const dir = project({
    "calc.py": "def add(a, b):\n    return a + b\n",
    "test_wrong_module.py": "import unittest\nfrom calcs import add\n\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n",
    "test_name.py": "import unittest\nfrom calc import add\n\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(ad(2, 3), 5)\n",
    "test_dep.py": "import unittest\nimport numpy_not_installed_xyz\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        pass\n",
    "test_syntax.py": "import unittest\nclass T(unittest.TestCase):\n    def test_x(self)\n        pass\n",
    "broken.py": "def f(:\n    pass\n",
    "test_uses_broken.py": "import unittest\nfrom broken import f\n\nclass T(unittest.TestCase):\n    def test_f(self):\n        f()\n",
  });
  const opts = { root: dir, isLocalModule: (m: string) => m === "calc" || m === "calcs" || m === "broken" };
  assert.equal(classifyFailure(run(dir, PY, ["-m", "unittest", "test_wrong_module"]), opts).class, "broken_test");
  assert.equal(classifyFailure(run(dir, PY, ["-m", "unittest", "test_name"]), opts).class, "broken_test");
  const dep = classifyFailure(run(dir, PY, ["-m", "unittest", "test_dep"]), opts);
  assert.deepEqual([dep.class, dep.inconclusive], ["missing_dependency", true]);
  assert.equal(classifyFailure(run(dir, PY, ["-m", "unittest", "test_syntax"]), opts).class, "broken_test");
  assert.equal(classifyFailure(run(dir, PY, ["-m", "unittest", "test_uses_broken"]), opts).class, "syntax_error_in_code");
  rmSync(dir, { recursive: true, force: true });
});

test("couldn't run: no tests, an unknown command, a timeout are inconclusive", { skip: !hasPython }, () => {
  const dir = project({ "calc.py": "x = 1\n" });
  const none = classifyFailure(run(dir, PY, ["-m", "unittest", "discover", "-p", "nothing_*.py"]));
  // Python 3.12+ exits 5 when no tests ran; older versions exit 0 (and are never classified).
  if (none.class !== "no_tests") assert.fail(`expected no_tests, got ${none.class}`);
  assert.equal(none.inconclusive, true);
  const cmd = classifyFailure({ exit_code: 127, stdout: "", stderr: "sh: no-such-runner: command not found", timed_out: false });
  assert.deepEqual([cmd.class, cmd.inconclusive], ["command_error", true]);
  assert.equal(classifyFailure({ exit_code: 1, stdout: "", stderr: "", timed_out: true }).class, "timeout");
  rmSync(dir, { recursive: true, force: true });
});

test("pytest output: E-lines, the failing node ids and fixture errors", () => {
  const out = [
    "============================= FAILURES =============================",
    "_____________________________ test_add _____________________________",
    "",
    "    def test_add():",
    ">       assert add(2, 3) == 5",
    "E       assert -1 == 5",
    "E        +  where -1 = add(2, 3)",
    "",
    "tests/test_calc.py:4: AssertionError",
    "=========================== short test summary info ===========================",
    "FAILED tests/test_calc.py::test_add - assert -1 == 5",
    "1 failed in 0.01s",
  ].join("\n");
  const f = classifyFailure({ exit_code: 1, stdout: out, stderr: "" });
  assert.equal(f.class, "assertion");
  assert.deepEqual(f.failed_files, ["tests/test_calc.py"]);
  assert.deepEqual(f.failed_tests, ["tests/test_calc.py::test_add"]);
  const fx = classifyFailure({ exit_code: 1, stdout: "E       fixture 'db' not found\nERROR tests/test_db.py::test_q\n", stderr: "" });
  assert.equal(fx.class, "broken_test");
  assert.deepEqual(failedTests("ERROR tests/test_db.py::test_q\n").files, ["tests/test_db.py"]);
  assert.equal(classifyFailure({ exit_code: 5, stdout: "collected 0 items\n", stderr: "" }).class, "no_tests");
});

test("node:test output: assertion, the failing file, and an import of a name the module does not export", () => {
  const dir = project({
    "package.json": JSON.stringify({ type: "module" }),
    "src/math.js": "export function add(a, b) { return a - b; }\n",
    "test/add.test.js": 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/math.js";\ntest("sum", () => assert.equal(add(2, 3), 5));\n',
    "test/plus.test.js": 'import { test } from "node:test";\nimport { plus } from "../src/math.js";\ntest("plus", () => plus());\n',
  });
  const a = classifyFailure(run(dir, process.execPath, ["--test", "test/add.test.js"]), { root: dir });
  assert.equal(a.class, "assertion");
  assert.deepEqual(a.failed_files, ["test/add.test.js"]);
  const b = classifyFailure(run(dir, process.execPath, ["--test", "test/plus.test.js"]), { root: dir });
  assert.equal(b.class, "broken_test");
  rmSync(dir, { recursive: true, force: true });
});

test("parseFrames keeps the last python traceback, innermost last", () => {
  const text = 'Traceback (most recent call last):\n  File "/r/a.py", line 1, in <module>\nValueError: x\nTraceback (most recent call last):\n  File "/r/t.py", line 3, in test\n  File "/r/b.py", line 9, in f\nKeyError: k\n';
  assert.deepEqual(parseFrames(text, "/r"), [
    { path: "t.py", line: 3, fn: "test" },
    { path: "b.py", line: 9, fn: "f" },
  ]);
});

test("diffRanges reads git diff -U0 hunks per file", () => {
  const diff = "diff --git a/src/a.py b/src/a.py\n--- a/src/a.py\n+++ b/src/a.py\n@@ -3 +3 @@ def f():\n-x\n+y\n@@ -10,0 +11,3 @@\n+a\n+b\n+c\ndiff --git a/new.py b/new.py\n--- /dev/null\n+++ b/new.py\n@@ -0,0 +1,2 @@\n+1\n+2\n";
  assert.deepEqual([...diffRanges(diff)], [
    ["src/a.py", [[3, 3], [11, 13]]],
    ["new.py", [[1, 2]]],
  ]);
});

test("resolveLocation: a path suffix, a dotted module and a symbol each resolve to the one file they mean", async () => {
  const dir = project({
    "django/db/models/base.py": "class Model:\n    def save(self):\n        pass\n",
    "django/db/models/query.py": "class QuerySet:\n    def filter(self):\n        pass\n",
    "django/forms/models.py": "def model_to_dict(instance):\n    return {}\n",
    "django/contrib/admin/models.py": "class LogEntry:\n    pass\n",
  });
  const exists = (p: string) => existsSync(join(dir, p));
  assert.deepEqual((await resolveLocation(dir, "models/base.py:12", exists))?.resolved, { from: "models/base.py:12", to: "django/db/models/base.py:12", via: "suffix" });
  assert.deepEqual((await resolveLocation(dir, "django.db.models.query", exists))?.resolved, { from: "django.db.models.query", to: "django/db/models/query.py", via: "module" });
  assert.deepEqual((await resolveLocation(dir, "QuerySet.filter", exists))?.resolved?.to, "django/db/models/query.py");
  assert.deepEqual((await resolveLocation(dir, "model_to_dict", exists))?.resolved?.to, "django/forms/models.py");
  // Ambiguous: two files are named models.py, so nothing is guessed; both are offered.
  const amb = await resolveLocation(dir, "models.py", exists);
  assert.equal(amb?.resolved, undefined);
  assert.deepEqual(amb?.candidates.sort(), ["django/contrib/admin/models.py", "django/forms/models.py"]);
  assert.equal((await resolveLocation(dir, "admin/models.py", exists))?.resolved?.to, "django/contrib/admin/models.py");
  rmSync(dir, { recursive: true, force: true });
});
