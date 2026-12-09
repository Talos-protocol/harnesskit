/**
 * Test-failure classification (doc 22 §3): read a test command's output and say what the failure is
 * evidence of. A failing test is only evidence against the code when the failure is the code's: an
 * assertion about its behaviour, or an exception raised inside it. A test that cannot import, names
 * something undefined, or needs a fixture that does not exist is a broken test. A command that could
 * not run at all (missing dependency, unknown command, timeout, no tests collected) says nothing
 * about the work: that is inconclusive.
 *
 * Deterministic and language-aware where it matters (Python tracebacks, pytest and unittest
 * summaries, Node/Jest/Vitest stacks), with a conservative `unknown` otherwise.
 */

import { realpathSync } from "node:fs";

export type Frame = { path: string; line: number; fn?: string };

export type FailureClass =
  /** An assertion about the code's behaviour failed. */
  | "assertion"
  /** An exception was raised inside the code under test (not in a test file). */
  | "error_in_code"
  /** The code under test does not parse. */
  | "syntax_error_in_code"
  /** The test itself is broken: it cannot import, names something undefined, needs a missing fixture, or does not parse. */
  | "broken_test"
  /** A third-party module is not installed. */
  | "missing_dependency"
  /** The command ran no tests. */
  | "no_tests"
  /** The command could not be started (not found, not executable). */
  | "command_error"
  | "timeout"
  | "unknown";

export type FailureReport = {
  class: FailureClass;
  /** The class says nothing about the work (it could not run). */
  inconclusive: boolean;
  /** The exception type, when one was found (`AssertionError`, `ModuleNotFoundError`, …). */
  exception?: string;
  message?: string;
  /** Innermost last. */
  frames: Frame[];
  /** Failing tests as their files (repository-relative where the runner says so). */
  failed_files: string[];
  /** Failing test ids as the runner printed them. */
  failed_tests: string[];
};

export type ClassifyOptions = {
  /** Is this path a test file? Default: the usual test naming (`test_*.py`, `*_test.go`, `*.test.ts`, `tests/` …). */
  isTest?: (path: string) => boolean;
  /** Is this module name part of the repository (so a failed import of it is the test's fault, not a missing dependency)? */
  isLocalModule?: (name: string) => boolean;
  /** Strip this prefix from absolute paths in frames (the checkout root). */
  root?: string;
};

export type ExecLike = { exit_code: number; stdout: string; stderr: string; timed_out?: boolean };

const TEST_PATH = /(^|\/)(tests?|__tests__|spec)\/|(^|\/)test_[^/]*\.py$|_test\.(py|go)$|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)conftest\.py$/;
export const defaultIsTest = (p: string): boolean => TEST_PATH.test(p.replace(/^\.\//, ""));

const PY_FRAME = /^\s*File "([^"]+)", line (\d+)(?:, in (\S+))?/;
const PYTEST_LOC = /^([\w./-]+\.py):(\d+): (?:in \S+|(\w+(?:\.\w+)*))/;
const JS_FRAME = /^\s*at (?:(.+?) \()?((?:file:\/\/)?[^\s()]+?):(\d+):(\d+)\)?\s*$/;
const EXC_LINE = /^(?:E\s+)?([A-Za-z_][\w.]*(?:Error|Exception|Exit|Failure|Interrupt|Warning|Fault))(?:\s*\[[A-Z_]+\])?(?::\s*(.*))?$/;
/** Node prints a module's load error location alone on a line: `file:///…/x.test.js:3`. */
const JS_ERRLOC = /^((?:file:\/\/)?\/?[\w./@-]+\.[cm]?[jt]sx?):(\d+)$/;
const PY_SITE = /(^|\/)(site-packages|dist-packages|lib\/python\d[\d.]*|node_modules|node:internal)(\/|$)|^<frozen |^<string>$/;

/** The root as given and as the OS resolves it (macOS reports /var/… as /private/var/…). */
function roots(root?: string): string[] {
  if (!root) return [];
  const out = [root.replace(/\/+$/, "")];
  try {
    const real = realpathSync(root).replace(/\/+$/, "");
    if (real !== out[0]) out.push(real);
  } catch {
    // a root that does not exist here (a container path): keep it as given
  }
  return out;
}

function relative(path: string, root?: string | string[]): string {
  let p = path.replace(/^file:\/\//, "");
  for (const r of Array.isArray(root) ? root : roots(root)) {
    if (p.startsWith(`${r}/`)) {
      p = p.slice(r.length + 1);
      break;
    }
  }
  return p.replace(/^\.\//, "");
}

/** Frames of the last traceback in the output, innermost last. */
export function parseFrames(text: string, rootDir?: string): Frame[] {
  const root = roots(rootDir);
  const lines = text.split("\n");
  let frames: Frame[] = [];
  let inPyTrace = false;
  for (const line of lines) {
    if (/^Traceback \(most recent call last\):/.test(line.trim())) {
      frames = [];
      inPyTrace = true;
      continue;
    }
    const py = PY_FRAME.exec(line);
    if (py) {
      if (!inPyTrace) frames = [];
      inPyTrace = true;
      frames.push({ path: relative(py[1]!, root), line: Number(py[2]), ...(py[3] ? { fn: py[3] } : {}) });
      continue;
    }
    const pt = PYTEST_LOC.exec(line);
    if (pt) {
      frames.push({ path: relative(pt[1]!, root), line: Number(pt[2]) });
      continue;
    }
    const loc = JS_ERRLOC.exec(line.trim());
    if (loc) {
      frames.push({ path: relative(loc[1]!, root), line: Number(loc[2]) });
      continue;
    }
    const js = JS_FRAME.exec(line);
    if (js) {
      frames.push({ path: relative(js[2]!, root), line: Number(js[3]), ...(js[1] ? { fn: js[1] } : {}) });
      continue;
    }
    if (inPyTrace && EXC_LINE.test(line.trim())) inPyTrace = false;
  }
  // Pytest prints the test frame first and the raising frame last; Node prints innermost first.
  if (frames.length && /^\s*at /m.test(text) && !/^Traceback/m.test(text)) frames.reverse();
  return frames.filter((f) => f.line > 0);
}

/** The last exception named in the output (pytest `E` lines and plain tracebacks). */
function lastException(text: string): { exception: string; message: string } | undefined {
  let found: { exception: string; message: string } | undefined;
  for (const raw of text.split("\n")) {
    const m = EXC_LINE.exec(raw.trim());
    if (m) found = { exception: m[1]!.split(".").pop()!, message: (m[2] ?? "").trim() };
  }
  return found;
}

/** Failing test ids and their files from pytest, unittest, Go and Node runners. */
export function failedTests(text: string): { ids: string[]; files: string[] } {
  const ids = new Set<string>();
  const files = new Set<string>();
  for (const line of text.split("\n")) {
    let m = /^(?:FAILED|ERROR) ([\w./-]+\.py)(::[^\s]+)?/.exec(line);
    if (m) {
      ids.add(`${m[1]}${m[2] ?? ""}`);
      files.add(m[1]!);
      continue;
    }
    // unittest: `FAIL: test_x (pkg.test_mod.Class)` before 3.11, `(pkg.test_mod.Class.test_x)` after.
    m = /^(?:FAIL|ERROR): (\w+) \(([\w.]+)\)/.exec(line);
    if (m) {
      const parts = m[2]!.split(".");
      if (parts.at(-1) === m[1]) parts.pop();
      if (parts.length > 1 && /^[A-Z_]/.test(parts.at(-1)!)) parts.pop();
      ids.add(`${parts.join(".")}.${m[1]}`);
      // A load failure is reported as unittest.loader._FailedTest: the module is the test name.
      files.add(parts[0] === "unittest" ? `${m[1]}.py` : `${parts.join("/")}.py`);
      continue;
    }
    // node:test (spec reporter): "test at test/x.test.js:4:1" under each failing test.
    m = /^\s*test at (?:file:\/\/)?(\S+?):\d+:\d+\s*$/.exec(line);
    if (m) {
      files.add(m[1]!.replace(/^\.\//, ""));
      continue;
    }
    m = /^--- FAIL: (\S+)/.exec(line);
    if (m) {
      ids.add(m[1]!);
      continue;
    }
    m = /^\s*(?:✖|FAIL|×)\s+(\S+\.(?:test|spec)\.[cm]?[jt]sx?)/.exec(line);
    if (m) {
      ids.add(m[1]!);
      files.add(m[1]!.replace(/^\.\//, ""));
    }
  }
  return { ids: [...ids], files: [...files] };
}

const NO_TESTS = /^Ran 0 tests?\b|\bno tests ran\b|collected 0 items|No tests found|no test files|\btests 0\b/m;
const NOT_FOUND = /: (?:command )?not found$|: No such file or directory$|is not recognized as an internal or external command|Permission denied$/m;

/**
 * Classify a test run. Exit 0 is never passed in (there is nothing to classify); callers check
 * `exit_code !== 0` first.
 */
export function classifyFailure(r: ExecLike, o: ClassifyOptions = {}): FailureReport {
  const isTest = o.isTest ?? defaultIsTest;
  const text = `${r.stdout}\n${r.stderr}`;
  const frames = parseFrames(text, o.root);
  const failed = failedTests(text);
  const exc = lastException(text);
  const base = { frames, failed_files: [...new Set(failed.files.map((f) => relative(f, o.root)))], failed_tests: failed.ids, ...(exc ? { exception: exc.exception, message: exc.message.slice(0, 300) } : {}) };
  const out = (c: FailureClass): FailureReport => ({ class: c, inconclusive: c === "missing_dependency" || c === "no_tests" || c === "command_error" || c === "timeout", ...base });

  if (r.timed_out) return out("timeout");
  if (r.exit_code === 126 || r.exit_code === 127 || (NOT_FOUND.test(r.stderr.trim()) && !frames.length && !failed.ids.length)) return out("command_error");
  // pytest exit 5 / unittest "Ran 0 tests": nothing was tested.
  if (r.exit_code === 5 || (NO_TESTS.test(text) && !failed.ids.length)) return out("no_tests");

  const user = frames.filter((f) => !PY_SITE.test(f.path));
  const inner = user.at(-1);
  const innerIsTest = inner ? isTest(inner.path) : false;
  const e = exc?.exception ?? "";
  const msg = exc?.message ?? "";

  if (/fixture '[^']+' not found/.test(text)) return out("broken_test");
  // ESM: the test imports a name the module does not export. The test is wrong about the module's API, or
  // the code is missing it; the import site decides: in a test file it is the test's problem first.
  if (/does not provide an export named/.test(text)) return out(inner && !innerIsTest ? "error_in_code" : "broken_test");
  if (e === "ModuleNotFoundError" || (e === "ImportError" && /No module named/.test(msg)) || /Cannot find (?:module|package) '([^']+)'/.test(text)) {
    const name = /No module named '([^']+)'/.exec(msg)?.[1] ?? /Cannot find (?:module|package) '([^']+)'/.exec(text)?.[1] ?? "";
    const top = name.replace(/^\.\//, "").split(/[./]/)[0] ?? "";
    if (name.startsWith(".") || (top && o.isLocalModule?.(top))) return out("broken_test");
    return out("missing_dependency");
  }
  if (e === "SyntaxError" || e === "IndentationError" || e === "TabError") {
    const before = text.slice(0, text.lastIndexOf(e));
    const where = [...before.matchAll(/File "([^"]+)", line \d+/g)].at(-1)?.[1];
    const path = where ? relative(where, o.root) : inner?.path;
    return out(path && isTest(path) ? "broken_test" : "syntax_error_in_code");
  }
  if ((e === "NameError" || e === "ReferenceError") && innerIsTest) return out("broken_test");
  if (e === "AssertionError" || /^E\s+assert\b/m.test(text) || /^AssertionError\b/m.test(text) || /\bexpect\(.*\)\.to/.test(text) || /^FAIL: /m.test(text)) return out("assertion");
  if (inner && !innerIsTest) return out("error_in_code");
  if (exc && innerIsTest) return out("assertion");
  return out("unknown");
}

/** A short human line for feedback and evidence. */
export function describeFailure(f: FailureReport): string {
  const where = f.frames.filter((x) => !PY_SITE.test(x.path)).at(-1);
  const exc = f.exception ? `${f.exception}${f.message ? `: ${f.message}` : ""}` : "";
  switch (f.class) {
    case "broken_test":
      return `the test itself is broken${exc ? ` (${exc}${where ? ` at ${where.path}:${where.line}` : ""})` : ""}: it fails before it checks the code`;
    case "missing_dependency":
      return `a dependency is not installed${exc ? ` (${exc})` : ""}, so the tests could not run`;
    case "no_tests":
      return "the command ran no tests";
    case "command_error":
      return "the command could not be started";
    case "timeout":
      return "the command timed out";
    case "syntax_error_in_code":
      return `the code does not parse${exc ? ` (${exc}${where ? ` at ${where.path}:${where.line}` : ""})` : ""}`;
    case "error_in_code":
      return `the code raised ${exc || "an exception"}${where ? ` at ${where.path}:${where.line}` : ""}`;
    case "assertion":
      return `an assertion failed${exc && f.exception !== "AssertionError" ? ` (${exc})` : f.message ? ` (${f.message})` : ""}`;
    default:
      return "the tests failed";
  }
}
