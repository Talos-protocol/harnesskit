import { join } from "node:path";
import { ADAPTIVE_ASSIST } from "../../runtime/loop.ts";
import { hash } from "../../core/jcs.ts";
import type { ModelAdapter, ToolCallPart } from "../../core/types.ts";
import { Crash, UnknownOutcome } from "../../durable/context.ts";
import {
  checkNoBypass,
  checkNoGitInternals,
  checkOnlyPaths,
  checkProtect,
  checkProtectedUnchanged,
  defineHarness,
  DONE,
  guards,
  HarnessSession,
  isTestPath,
  PhaseFailed,
  phases,
  restoreProtected,
  runEmbedded,
  shellArg,
  taskPathspec,
  unstageManaged,
  snapshotWorkspace,
  workspacePath,
  type AgentPhase,
  type Commands,
  type Gate,
  type GuardDecision,
  type GuardOptions,
  type Mode,
  type Models,
  type Next,
  type OnlyPathsText,
  type Profile,
  type ProtectedChange,
  type ProtectText,
  type SessionContext,
} from "../../kernel/index.ts";
import type { MemoryMode } from "../../memory/index.ts";
import type { Redactor } from "../../runtime/redact.ts";
import type { Sandbox } from "../../sandbox/sandbox.ts";
import { codeTools, tail, type ReadTracker } from "../../tools/code.ts";
import { citedPath, gates } from "../../verify/index.ts";
import { classifyFailure, describeFailure, type FailureReport } from "../../verify/failures.ts";
import { changedUnits, testReach, unitsAtFrames } from "../../verify/engine-checks.ts";
import { RECIPE_MEMORY_MODE } from "../platform.ts";
import * as P from "./prompts.ts";

/**
 * H.01 Coding Agent as a kernel recipe (design docs 05-harnesses/coding-agent.md
 * and 15 §7). Standard path:
 *
 *   setup: bootstrap (code)
 *   intake → specify ⇄ localize → protect (code) → implement → review (code) → review.<lens>… → finalize (code) → commit (code)
 *
 * Spec-first: bugs get a failing executable spec before localization.
 * Ground-truth gates end specify and implement; the implementation gate first
 * checks the protected tests against a git snapshot (the backstop that holds
 * whatever tool, or external agent, changed them) and restores them.
 * Guards deny non-test writes while specifying and protected-test writes,
 * hook bypasses and history rewrites while implementing. Commits are
 * bug-first; failing git hooks are gate feedback.
 *
 * The same definition runs under the embedded driver (`runCodingAgent`) and
 * under an external agent through HarnessSession (service mode).
 */

export const HARNESS_VERSION = "0.4.0";

/** The recipe's input: pure data, stored with the run. */
export type CodingInput = {
  task: string;
  mode?: Mode;
  commands?: { test?: string; lint?: string };
  maxVerifyAttempts?: number;
  reviewRounds?: number;
  commit?: boolean;
  /** See CodingConfig.gitHooks. */
  gitHooks?: "run" | "skip";
  /** See CodingConfig.stopAfter. */
  stopAfter?: "specify";
  /** See CodingConfig.strategy. */
  strategy?: Strategy;
};

/**
 * `"pipeline"` (default): intake → specify → localize → implement → review, each its own phase.
 * `"adaptive"`: one continuous solve conversation with every tool, checked by outcome (the tests
 * the change is mapped to pass, the suite and lint pass, the diff is real). Gate failures go
 * back into the same conversation; no separate intake, localization or model review.
 */
export type Strategy = "pipeline" | "adaptive";

export type CodingConfig = {
  repo: string;
  task: string;
  models: Models;
  adapter: ModelAdapter;
  reviewerAdapter?: ModelAdapter;
  profile?: Profile;
  mode?: Mode;
  commands?: { test?: string; lint?: string };
  runId?: string;
  sandbox?: Sandbox;
  maxVerifyAttempts?: number;
  reviewRounds?: number;
  crashAfterAppends?: number;
  commit?: boolean;
  /**
   * `"specify"`: stop once the executable spec is accepted (its gate saw the
   * test fail on the unchanged code), leaving the failing test in the work
   * tree: no localize, fix, review or commit. For reproduction tasks (write a
   * test that reproduces an issue), e.g. SWT-bench.
   */
  stopAfter?: "specify";
  /** How the work is organised (see Strategy). Default "pipeline". */
  strategy?: Strategy;
  /**
   * The repository's git hooks on the harness's own commits. `"run"` (default)
   * runs them like a developer's commit would; a failing hook goes back to the
   * model as gate feedback. `"skip"` commits with `core.hooksPath=/dev/null`.
   * Recorded in `run.started`.
   */
  gitHooks?: "run" | "skip";
  /** Secret redaction for tool output and gate output. Default: `createRedactor()` over the host environment; `false` disables. */
  redact?: Redactor | false;
  /** Default `RECIPE_MEMORY_MODE` (frozen: reads committed memory, writes none). */
  memoryMode?: MemoryMode;
};

type Intake = {
  task_type: "bugfix" | "feature" | "refactor" | "other";
  summary: string;
  requirements: string[];
  mentioned_files: string[];
  difficulty: "low" | "medium" | "high";
  intent: string;
  assumptions: string[];
};
type Spec = { test_files: string[]; command: string; rationale: string };
type Localization = { hypotheses: { summary: string; locations: { path: string; symbol?: string; lines?: string }[]; confidence: number }[]; related_tests: string[] };
type Issue = { severity: "blocking" | "non_blocking"; location: string; evidence: string; options: string[] };
type Review = { verdict: "approve" | "request_changes"; issues: Issue[] };

export type CodingCase = {
  task: string;
  profile: Profile;
  intake?: Intake;
  commands?: { test: string | null; lint: string | null };
  baseline?: { exit_code: number; output: string };
  localization?: Localization;
  spec?: Spec & { gate: string };
  implementation?: { summary: string; attempts: number; support?: string };
  /** Adaptive strategy: the tests the accepted change is mapped to, the command that runs them, and how well the checks support it. */
  solution?: { test_files: string[]; command: string; requirements: { requirement: string; test: string }[]; support?: string };
  reviews?: { round: number; lens: string; verdict: string; issues: Issue[] }[];
  result?: { outcome: "success" | "failed" | "abandoned"; reason?: string; commits: string[] };
};

export type CodingOutcome = {
  outcome: "success" | "failed" | "crashed" | "suspended";
  reason?: string;
  runId: string;
  runDir: string;
  case: CodingCase;
  commits: string[];
};

/** In-memory recipe state. Never persisted: replay rebuilds it (doc 15 §5). */
export type CodingState = {
  tracker: ReadTracker;
  commands: Commands;
  baseline: { exit_code: number; output: string };
  map: string;
  preexisting: string[];
  context: string;
  intake?: Intake;
  loc?: Localization;
  spec?: Spec & { gate: string };
  specExit?: number;
  protectedFiles: Set<string>;
  protectBase: string | null;
  /** The work tree as localize found it (`refs/harnesskit/<run>/localize`; null without git): what readonly.diff-empty compares with. */
  localizeBase: string | null;
  /** Files the change touches, as the current review round's diff shows them. */
  diffFiles: string[];
  implBase: string;
  implSummary: string;
  /** Implementation attempts across every entry into the implement phase. */
  attempts: number;
  /** Adaptive strategy: the work tree before the run (`refs/harnesskit/<run>/start`; null without git), what test validity runs against. */
  startRef: string | null;
  /** The last solution attempt's changed files and mapped-test result, shared by the solution gates of one attempt. */
  solution: { changed: string[]; diff: string; tests: Record<string, string>; mapped: { exit_code: number; output: string; failure?: FailureReport } | null };
  /** The test command came from memory (an earlier run), not from detection or the input. */
  rememberedTest: boolean;
  /** What follows an accepted implementation: the next review round, or another commit round after hook feedback. */
  resume: "review" | "commit";
  round: number;
  lenses: Lens[];
  lensIndex: number;
  reviews: NonNullable<CodingCase["reviews"]>;
  blocking: Issue[];
  reviewBrief: string;
  commitRound: number;
  commits: string[];
};

type Lens = keyof typeof P.LENSES;
type S = SessionContext<CodingInput, CodingCase, CodingState>;

const strArr = { type: "array", items: { type: "string" } };

/** The run id used when none is given: re-running the same task on the same repo resumes it. */
export function defaultRunId(cfg: Pick<CodingConfig, "task" | "repo">): string {
  return `coding-${hash({ task: cfg.task, repo: cfg.repo }).slice(0, 12)}`;
}

const maxVerify = (s: S) => s.input.maxVerifyAttempts ?? 3;
const reviewRounds = (s: S) => (s.profile === "fast" ? 0 : (s.input.reviewRounds ?? (s.profile === "elite" ? 2 : 1)));
/** Specify runs for bugs always, for other work unless the fast profile skips it; never for "other". */
const wantsSpec = (s: S) => {
  const t = s.state.intake!.task_type;
  return t !== "other" && (s.profile !== "fast" || t === "bugfix");
};

const tools = (readOnly: boolean) => (s: S) =>
  codeTools(s.sandbox, { readOnly, tracker: s.state.tracker, trustUnviewed: () => s.resumed, viewLog: join(s.runDir, "views.json") });

/*
 * Hook guards (E10). Layer (a): inspect each tool call before it runs,
 * including a best-effort parse of shell commands (tools/shell.ts). They give
 * the agent an immediate, specific denial, but parsing cannot be complete,
 * and an external agent's own tools never pass through them.
 * Layer (b), the guarantee: `checkProtectedUnchanged` at every implementation
 * gate (and on demand in `verify()`) compares protected files with the
 * post-spec snapshot, whatever tool or agent changed them.
 * The guards are the kernel library's (guards.*); the exported functions are
 * their pure forms, for callers without a session.
 */

const SPECIFY_TEXT: OnlyPathsText = {
  file: (path) => `In the specify phase you may only create or edit test files; ${path} is not a test file.`,
  shell: (w) => `In the specify phase shell commands may only write test files; this command writes ${w.path} (${w.via}). Use code_create or code_edit on test files.`,
};
const PROTECT_TEXT: ProtectText = { what: "protected test file", advice: "Change the implementation, not the tests." };

/** Specify-phase guard: only test files may be created or changed, by code tools or by shell commands. */
export function onlyTestFiles(call: ToolCallPart, opts: GuardOptions = {}): GuardDecision {
  const b = checkNoBypass(call);
  return b.deny !== undefined ? b : checkOnlyPaths(call, isTestPath, opts, SPECIFY_TEXT);
}

/** Implement-phase guard: protected tests stay untouched, by any route; no hook bypass, push or history rewrite. */
export function guardImplementation(call: ToolCallPart, protectedFiles: Set<string>, opts: GuardOptions = {}): GuardDecision {
  for (const d of [checkNoGitInternals(call, opts), checkNoBypass(call)]) if (d.deny !== undefined) return d;
  return checkProtect(call, protectedFiles, opts, PROTECT_TEXT);
}

/* ---------------------------------- gates ---------------------------------- */

/** The spec must fail on the current code (pass, for a refactor), the same way twice. */
const specGate: Gate<CodingInput, CodingCase, CodingState, Spec> = {
  id: "spec",
  async check(s, out) {
    const mustFail = s.state.intake!.task_type !== "refactor";
    const gate = await s.step(
      "gate.spec",
      { command: out.command, attempt: s.attempt },
      async () => {
        const a = await s.sandbox.exec(out.command);
        const b = await s.sandbox.exec(out.command);
        return { first: a.exit_code, second: b.exit_code, output: s.redact(tail(a.stdout + a.stderr, 2500)) };
      },
      { effect: "sandbox" },
    );
    const deterministic = (gate.first === 0) === (gate.second === 0);
    const ok = deterministic && (mustFail ? gate.first !== 0 : gate.first === 0);
    const evidence = { exit_codes: [gate.first, gate.second] };
    s.state.specExit = gate.first;
    if (ok) return { pass: true, evidence };
    return {
      pass: false,
      evidence,
      feedback: `The spec gate failed: the command must ${mustFail ? "FAIL" : "PASS"} on the current code${deterministic ? "" : " and give the same result every run"}. Exit codes: ${gate.first}, ${gate.second}.\nOutput:\n${gate.output}\nFix the tests, then submit again.`,
    };
  },
};

/**
 * Protected tests equal the spec snapshot (restored if not, whatever changed
 * them), then the spec, the full suite and lint pass.
 */
const implementationGate: Gate<CodingInput, CodingCase, CodingState, { summary: string }> = {
  id: "implementation",
  async check(s) {
    const st = s.state;
    st.attempts++;
    const { protectBase, protectedFiles, spec, commands, baseline } = st;
    const g = await s.step(
      "gate.implementation",
      { attempt: st.attempts },
      async () => {
        // Backstop first: protected tests must equal the spec snapshot, whatever changed them.
        // Changed ones are put back before the tests run, so the verdict is about the real tests.
        let tampered: ProtectedChange[] = [];
        if (protectBase) {
          const check = await checkProtectedUnchanged(s.sandbox, protectBase, protectedFiles);
          if (!check.ok) {
            tampered = check.changed;
            await restoreProtected(s.sandbox, protectBase, tampered);
          }
        }
        const none = { exit_code: 0, stdout: "", stderr: "", timed_out: false };
        const specRun = spec ? await s.sandbox.exec(spec.command) : none;
        const full = commands.test ? await s.sandbox.exec(commands.test) : none;
        const lint = commands.lint ? await s.sandbox.exec(commands.lint) : none;
        return {
          spec: specRun.exit_code,
          full: full.exit_code,
          lint: lint.exit_code,
          spec_failure: specRun.exit_code !== 0 ? classify(s, specRun) : null,
          full_failure: full.exit_code !== 0 ? classify(s, full) : null,
          output: s.redact(tail([specRun.stdout, specRun.stderr, full.stdout, full.stderr, lint.stdout, lint.stderr].join("\n"), 3000)),
          tampered,
        };
      },
      { effect: "sandbox" },
    );
    const tampered = g.tampered ?? [];
    const suite = judgeSuite({ baseline, preexisting: s.state.preexisting }, { exit_code: g.full, ...(g.full_failure ? { failure: g.full_failure } : {}) });
    const pass = tampered.length === 0 && g.spec === 0 && suite.ok && g.lint === 0;
    const evidence = { exit_codes: { spec: g.spec, full: g.full, lint: g.lint }, ...(tampered.length ? { tampered } : {}), ...(g.spec_failure ? { spec_failure: g.spec_failure.class } : {}), ...(!suite.ok ? { suite: suite.kind } : {}) };
    if (pass) return { pass: true, evidence };
    const tamperNote = tampered.length
      ? `Protected test files were changed (${tampered.map((t) => `${t.path}: ${t.status}`).join(", ")}). They have been restored to the spec version. Change the implementation, not the tests.\n`
      : "";
    const feedback = `${tamperNote}Verification failed (spec exit ${g.spec}, full suite exit ${g.full}, lint exit ${g.lint}).\nOutput:\n${g.output}\nFix the problem, then submit again.`;
    // Objective failures block: tampering, a regression in tests that passed before, code that does not parse.
    if (tampered.length) return { pass: false, hard: true, kind: "tampered", evidence, feedback };
    if (!suite.ok && suite.hard) return { pass: false, hard: true, kind: suite.kind, evidence, feedback };
    if (g.spec_failure?.class === "syntax_error_in_code") return { pass: false, hard: true, kind: "syntax_error_in_code", evidence, feedback };
    // The spec is the model's own test (checked to fail on the original code); lint may have failed before the run.
    if (g.spec !== 0) {
      if (g.spec_failure?.inconclusive) return { pass: false, inconclusive: true, kind: g.spec_failure.class, evidence, feedback };
      return { pass: false, hard: false, kind: g.spec_failure?.class === "broken_test" ? "broken_test" : "spec_fails", evidence, feedback };
    }
    if (!suite.ok) return suite.inconclusive ? { pass: false, inconclusive: true, kind: suite.kind, evidence, feedback } : { pass: false, hard: false, kind: suite.kind, evidence, feedback };
    return { pass: false, hard: false, kind: "lint", evidence, feedback };
  },
};

type Solution = { summary: string; requirements: { requirement: string; test: string }[]; test_files: string[]; command: string };

/** Classify a failing run for this workspace: local modules are the repository's own top-level files and packages. */
function classify(s: S, r: { exit_code: number; stdout: string; stderr: string; timed_out: boolean }): FailureReport {
  return classifyFailure(r, { isTest: isTestPath, isLocalModule: (m) => s.sandbox.exists(`${m}.py`) || s.sandbox.exists(m) || s.sandbox.exists(`src/${m}`), root: s.sandbox.root });
}

/**
 * Judge the full test command against the baseline. Only tests that existed before the run count
 * as objective: when they fail after passing at baseline, that is a regression (hard). Failures
 * only in tests the run added are the model's own tests (soft); a suite that could not run is
 * inconclusive. Without attribution (the runner names no failing files) the failure is soft.
 */
export function judgeSuite(
  st: Pick<CodingState, "baseline" | "preexisting">,
  r: { exit_code: number; failure?: FailureReport },
): { ok: true } | { ok: false; hard: boolean; inconclusive: boolean; kind: string; why: string } {
  if (r.exit_code === 0 || st.baseline.exit_code !== 0) return { ok: true };
  const f = r.failure;
  if (f?.inconclusive) return { ok: false, hard: false, inconclusive: true, kind: f.class, why: describeFailure(f) };
  if (f?.class === "syntax_error_in_code") return { ok: false, hard: true, inconclusive: false, kind: "syntax_error_in_code", why: describeFailure(f) };
  const pre = new Set(st.preexisting.map((p) => p.replace(/^\.\//, "")));
  const files = f?.failed_files ?? [];
  const regressed = files.filter((p) => pre.has(p) || [...pre].some((q) => q.endsWith(`/${p}`)));
  if (regressed.length) return { ok: false, hard: true, inconclusive: false, kind: "regression", why: `tests that passed before the change now fail: ${regressed.join(", ")}` };
  if (files.length) return { ok: false, hard: false, inconclusive: false, kind: "new_tests_fail", why: `only tests added in this run fail (${files.join(", ")})` };
  return { ok: false, hard: false, inconclusive: false, kind: "suite_fails", why: f ? describeFailure(f) : "the full suite fails" };
}

/** `solution.diff` (hard): the change is real, a non-empty diff outside harness files. */
const diffGate: Gate<CodingInput, CodingCase, CodingState, Solution> = {
  id: "solution.diff",
  hard: true,
  async check(s, out) {
    const st = s.state;
    st.attempts++;
    const g = await s.step(
      "gate.solution.diff",
      { attempt: st.attempts, test_files: out.test_files },
      async () => {
        const names = await s.sandbox.exec(`git add -A -N -- . && ${unstageManaged()} && git diff --name-only ${taskPathspec()}`);
        const diff = await s.sandbox.exec(`git diff -U0 ${taskPathspec()}`);
        const tests: Record<string, string> = {};
        for (const f of out.test_files) {
          try {
            tests[f] = s.sandbox.readText(workspacePath(f));
          } catch {
            tests[f] = "";
          }
        }
        return { changed: names.stdout.split("\n").filter(Boolean), diff: diff.stdout.slice(0, 200_000), tests };
      },
      { effect: "sandbox" },
    );
    st.solution = { changed: g.changed, diff: g.diff, tests: g.tests, mapped: null };
    if (g.changed.length === 0) return { pass: false, kind: "no_diff", evidence: { changed: 0 }, feedback: "Nothing changed: the work tree has no diff. Make the change, then submit." };
    return { pass: true, evidence: { changed: g.changed.length } };
  },
};

/** `solution.suite`: the repository's own tests (regressions are hard) and lint (soft: it may have failed before). */
const suiteGate: Gate<CodingInput, CodingCase, CodingState, Solution> = {
  id: "solution.suite",
  async check(s, out) {
    const st = s.state;
    const g = await s.step(
      "gate.solution.suite",
      { attempt: st.attempts },
      async () => {
        const none = { exit_code: 0, stdout: "", stderr: "", timed_out: false };
        const full = st.commands.test && st.commands.test !== out.command ? await s.sandbox.exec(st.commands.test) : none;
        const lint = st.commands.lint ? await s.sandbox.exec(st.commands.lint) : none;
        return {
          full: full.exit_code,
          lint: lint.exit_code,
          failure: full.exit_code !== 0 ? classify(s, full) : null,
          output: s.redact(tail([full.stdout, full.stderr, lint.stdout, lint.stderr].join("\n"), 3000)),
        };
      },
      { effect: "sandbox" },
    );
    const evidence = { exit_codes: { full: g.full, lint: g.lint }, ...(g.failure ? { failure: g.failure.class } : {}) };
    const j = judgeSuite(st, { exit_code: g.full, ...(g.failure ? { failure: g.failure } : {}) });
    // Failures only in the run's own tests are solution.tests' to judge, not a second verdict here.
    if (!j.ok && j.kind === "new_tests_fail") return { pass: true, evidence: { ...evidence, note: j.why } };
    if (!j.ok) {
      const feedback = `The full test suite fails: ${j.why}.\nOutput:\n${g.output}\nFix this, then call submit_solution again.`;
      if (j.inconclusive) return { pass: false, inconclusive: true, kind: j.kind, evidence, feedback };
      return { pass: false, hard: j.hard, kind: j.kind, evidence, feedback };
    }
    if (g.lint !== 0) return { pass: false, hard: false, kind: "lint", evidence, feedback: `Lint fails (exit ${g.lint}).\nOutput:\n${g.output}\nFix what your change introduced, then call submit_solution again.` };
    return { pass: true, evidence };
  },
};

/**
 * `solution.tests` (soft): the model's own tests. Every requirement names a test in the listed
 * files, and the mapped command passes. A failure is classified: a broken test (it cannot import,
 * names something undefined) is the test's fault; a failure inside the changed code is evidence
 * against the code. Both are soft, since the model wrote the tests; a command that cannot run is
 * inconclusive.
 */
const testsGate: Gate<CodingInput, CodingCase, CodingState, Solution> = {
  id: "solution.tests",
  hard: false,
  async check(s, out) {
    const st = s.state;
    const problems: string[] = [];
    const tests = st.solution.tests;
    const missingFiles = out.test_files.filter((f) => !tests[f]);
    if (out.test_files.length === 0) problems.push("test_files is empty: list the test files that check this change (write them if none exist).");
    if (missingFiles.length) problems.push(`These test files do not exist or are empty: ${missingFiles.join(", ")}.`);
    const allTests = Object.values(tests).join("\n");
    if (out.requirements.length === 0) problems.push("requirements is empty: list each requirement of the task with the test that checks it.");
    const unmapped = out.requirements.filter((r) => !r.test.trim() || !allTests.includes(r.test.trim()));
    if (unmapped.length) problems.push(`These requirements name a test that is not in the listed test files (give the test's exact name as written there, or write the test): ${unmapped.map((r) => `"${r.requirement}" → "${r.test}"`).join("; ")}.`);
    const g = await s.step(
      "gate.solution.tests",
      { attempt: st.attempts, command: out.command },
      async () => {
        const r = out.command.trim() ? await s.sandbox.exec(out.command) : { exit_code: 127, stdout: "", stderr: "no test command given", timed_out: false };
        const failure = r.exit_code !== 0 ? classify(s, r) : null;
        const frames = failure ? ((await unitsAtFrames(s.sandbox.root, failure.frames.slice(-6))) ?? null) : null;
        return { exit_code: r.exit_code, failure, frames: frames?.map((f) => ({ path: f.path, line: f.line, ...(f.unit ? { unit: f.unit.id } : {}) })) ?? null, output: s.redact(tail(r.stdout + r.stderr, 3000)) };
      },
      { effect: "sandbox" },
    );
    st.solution.mapped = { exit_code: g.exit_code, output: g.output, ...(g.failure ? { failure: g.failure } : {}) };
    const evidence = { exit_code: g.exit_code, requirements: out.requirements.length, unmapped: unmapped.length, ...(g.failure ? { failure: g.failure.class, frames: g.frames ?? [] } : {}) };
    if (g.failure?.inconclusive) {
      return { pass: false, inconclusive: true, kind: g.failure.class, evidence, feedback: `Your test command could not check the change: ${describeFailure(g.failure)}.` };
    }
    let kind = problems.length ? "unmapped" : "passed";
    if (g.failure) {
      const where = (g.frames ?? []).filter((f) => f.unit).at(-1);
      const place = where ? ` (in ${where.unit}${isTestPath(where.path) ? ", a test file" : ""})` : "";
      if (g.failure.class === "syntax_error_in_code") {
        return { pass: false, hard: true, kind: "syntax_error_in_code", evidence, feedback: `The code does not parse: ${describeFailure(g.failure)}.\nOutput:\n${g.output}\nFix it, then call submit_solution again.` };
      }
      kind = g.failure.class === "broken_test" ? "broken_test" : "model_tests_fail";
      problems.push(
        g.failure.class === "broken_test"
          ? `Your test is broken, not the code: ${describeFailure(g.failure)}${place}. Fix the test (imports, names, fixtures), not the implementation.\nOutput:\n${g.output}`
          : `Your tests fail: ${describeFailure(g.failure)}${place}. Check whether the code or the test's expectation is wrong before changing either.\nOutput:\n${g.output}`,
      );
    }
    if (problems.length === 0) return { pass: true, evidence };
    return { pass: false, kind, evidence, feedback: `${problems.join("\n")}\nFix this, then call submit_solution again.` };
  },
};

/**
 * `solution.validity` (inconclusive only, never blocks): tests that pass on the original code prove
 * nothing about the change, and tests that do not reach the changed code do not check it. Either
 * lowers the support label; the agent is told once.
 */
const validityGate: Gate<CodingInput, CodingCase, CodingState, Solution> = {
  id: "solution.validity",
  hard: false,
  async check(s, out) {
    const st = s.state;
    if (!st.solution.mapped || st.solution.mapped.exit_code !== 0 || !out.command.trim()) return { pass: true, evidence: { skipped: "tests do not pass yet" } };
    const testFiles = Object.keys(st.solution.tests).filter((f) => st.solution.tests[f]);
    const g = await s.step(
      "gate.solution.validity",
      { attempt: st.attempts, command: out.command, start: st.startRef },
      async () => {
        let original: { exit_code: number; failure: FailureReport | null } | null = null;
        if (st.startRef && testFiles.length) {
          // The model's tests on the code as it was before the run: a scratch copy of the start snapshot plus the test files.
          const files = testFiles.map(shellArg).join(" ");
          const r = await s.sandbox.exec(
            `d="$(mktemp -d)" && git archive ${shellArg(st.startRef)} | tar -x -C "$d" && tar -cf - -- ${files} | tar -x -C "$d" && (cd "$d" && ${out.command}); ec=$?; rm -rf "$d"; exit $ec`,
            { timeoutMs: 120_000 },
          );
          original = { exit_code: r.exit_code, failure: r.exit_code !== 0 ? classify(s, r) : null };
        }
        const changed = await changedUnits(s.sandbox.root, st.solution.diff, isTestPath);
        const reach = changed && changed.length ? await testReach(s.sandbox.root, changed, st.solution.tests) : undefined;
        return { original, reach: reach ?? null };
      },
      { effect: "sandbox" },
    );
    const evidence: Record<string, unknown> = { ...(g.original ? { original_exit: g.original.exit_code, ...(g.original.failure ? { original_failure: g.original.failure.class } : {}) } : {}), ...(g.reach ? { reach: g.reach } : {}) };
    if (g.original && g.original.exit_code === 0) {
      return { pass: false, inconclusive: true, kind: "vacuous_tests", evidence, feedback: "Your tests also pass on the original code, so they do not show that the change works." };
    }
    if (g.original?.failure?.inconclusive) return { pass: false, inconclusive: true, kind: `original_${g.original.failure.class}`, evidence, feedback: "Your tests could not run on the original code." };
    if (g.reach && g.reach.reached.length === 0 && g.reach.unreached.length > 0) {
      return { pass: false, inconclusive: true, kind: "uncovered_change", evidence, feedback: `Your tests do not reach the changed code (${g.reach.unreached.slice(0, 5).join(", ")}).` };
    }
    return { pass: true, evidence };
  },
};

/**
 * Classified escalation (doc 22 §5): from the second rejection of the same kind, a different action
 * instead of the same feedback again. After the soft retries, the latest attempt is submitted.
 */
const SOLVE_ESCALATION: Record<string, (s: S, count: number) => string> = {
  model_tests_fail: () =>
    "[harness] Your code and your own tests have disagreed twice. Stop editing the implementation for a moment: re-read the task statement and decide, for the failing assertion, whether the expected value follows from the task. If it does not, the test is wrong: fix the test. If it does, use code_index (command expand) on the function under test to see what it calls before changing it.",
  broken_test: () =>
    "[harness] Your test is still broken before it reaches the code. Run only that test file, read the first error, and fix the test's imports, names or fixtures. Do not change the implementation for this.",
  regression: () =>
    "[harness] Tests that passed before your change still fail. Use code_index (command expand, direction in) on what the failing test calls to see which of your edits it reaches, then redo that part differently; do not edit the existing tests.",
  unmapped: () =>
    "[harness] The requirement-to-test mapping is still off. Open each listed test file and copy the test function names exactly as defined there into `requirements[].test`.",
  no_diff: () => "[harness] You submitted twice without a change in the work tree. Make the edit with code_edit or code_create, then submit.",
  syntax_error_in_code: () => "[harness] The code still does not parse. View the file around the reported line and fix the syntax before anything else.",
};

/** The adaptive strategy's outcome checks, in order: the diff (hard), the repository's suite, the model's tests, their validity. */
const solutionGates = [diffGate, suiteGate, testsGate, validityGate];

/* --------------------------------- phases ---------------------------------- */

const reviewSubmit = {
  name: "submit_review",
  description: "Submit the review.",
  schema: {
    properties: {
      verdict: { enum: ["approve", "request_changes"] },
      issues: {
        type: "array",
        items: {
          type: "object",
          properties: { severity: { enum: ["blocking", "non_blocking"] }, location: { type: "string" }, evidence: { type: "string" }, options: strArr },
          required: ["severity", "location", "evidence", "options"],
        },
      },
    },
    required: ["verdict", "issues"],
  },
};

/** Why a blocking issue does not count, or null when it does: it needs evidence, and a location (`file:line`) in a file the diff touches. */
export function blockingProblem(issue: Pick<Issue, "location" | "evidence">, diffFiles: readonly string[]): string | null {
  if (!issue.evidence.trim()) return "no evidence";
  const path = citedPath(issue.location);
  const inDiff = path !== "" && diffFiles.some((f) => f === path || f.endsWith(`/${path}`));
  return inDiff ? null : "not in the diff";
}

/** Enter localize: pin the work tree as localize found it, for readonly.diff-empty. */
async function toLocalize(s: S): Promise<Next> {
  s.state.localizeBase = await s.step("localize.snapshot", null, async () => snapshotWorkspace(s.sandbox, `${s.runId}/localize`), { effect: "sandbox" });
  return "localize";
}

/** One single-lens reviewer with a fresh context (E6). The last lens of a round decides what happens next. */
function lensPhase(lens: Lens): AgentPhase<CodingInput, CodingCase, CodingState, Review> {
  return {
    role: "reviewer",
    instructions: `${P.REVIEW_BASE}\n\n${P.LENSES[lens]}`,
    brief: (s) => s.state.reviewBrief,
    tools: tools(true),
    submit: reviewSubmit,
    budgets: { maxSteps: 12 },
    accept(s, r) {
      s.state.reviews.push({ round: s.state.round, lens, verdict: r.verdict, issues: r.issues });
      // review.evidence (soft, coding-review): a blocking issue counts only with concrete evidence at a location
      // inside the diff; the rest are discarded, never a retry, and the verdict names them.
      const judged = r.issues.filter((i) => i.severity === "blocking").map((i) => ({ issue: i, problem: blockingProblem(i, s.state.diffFiles) }));
      const counted = judged.filter((j) => j.problem === null).map((j) => j.issue);
      const discarded = judged.filter((j) => j.problem !== null).map((j) => `${j.issue.location}: ${j.problem}`);
      s.state.blocking.push(...counted);
      s.verdict("review.evidence", discarded.length === 0, { counted: counted.length, discarded });
    },
    next(s): Next {
      const st = s.state;
      st.lensIndex++;
      if (st.lensIndex < st.lenses.length) return `review.${st.lenses[st.lensIndex]}`;
      s.case.set("reviews", [...st.reviews]);
      if (st.blocking.length === 0) return "finalize";
      const rounds = reviewRounds(s);
      if (st.round === rounds) throw new PhaseFailed("review", `${st.blocking.length} blocking issue(s) unresolved after ${rounds} round(s)`);
      st.resume = "review";
      return {
        to: "implement",
        brief: `${st.implBase}\n\nIndependent review found blocking issues. Address each one (or explain with evidence why it is wrong):\n${st.blocking.map((b, i) => `${i + 1}. [${b.location}] ${b.evidence}\n   options: ${b.options.join(" | ")}`).join("\n")}`,
      };
    },
  };
}

type CommitResult = { ok: true; sha: string } | { ok: false; exit_code: number; output: string; hooks: string[] };

/** Hooks git would run for `git commit`, honoring core.hooksPath. */
const COMMIT_HOOKS = `d="$(git config core.hooksPath || git rev-parse --git-path hooks)"; for h in pre-commit prepare-commit-msg commit-msg post-commit; do [ -x "$d/$h" ] && echo "$h"; done; true`;

/**
 * Idempotent commit: if a commit carrying this run's marker for `tag` exists, return it instead.
 * A failed commit is a result, not an exception, so the caller can treat hook failures as a gate.
 */
function commit(s: S, tag: string, files: string[] | null, subject: string, body: string, round: number): Promise<CommitResult> {
  const gitHooks = s.input.gitHooks ?? "run";
  return s.step<CommitResult>(
    `git.commit.${tag}`,
    { subject, files, ...(round > 1 ? { round } : {}) },
    async () => {
      const sb = s.sandbox;
      const marker = `Harness-Run: ${s.runId} (${tag})`;
      const prior = await sb.exec(`git log -n 20 --format=%H --fixed-strings --grep=${shellArg(marker)}`);
      const found = prior.stdout.trim().split("\n")[0];
      if (found) return { ok: true, sha: found };
      const add = files ? `git add -- ${files.map(shellArg).join(" ")}` : `git add -A -- . && ${unstageManaged()}`;
      const msg = [body.trim(), marker].filter(Boolean).join("\n\n");
      const skip = gitHooks === "skip" ? "-c core.hooksPath=/dev/null " : "";
      const r = await sb.exec(`${add} && git ${skip}commit -q -m ${shellArg(subject)} -m ${shellArg(msg)}`);
      if (r.exit_code !== 0) {
        const hooks = gitHooks === "run" ? (await sb.exec(COMMIT_HOOKS)).stdout.split("\n").filter(Boolean) : [];
        return { ok: false, exit_code: r.exit_code, output: s.redact(tail(`${r.stdout}\n${r.stderr}`.trim(), 4000)), hooks };
      }
      return { ok: true, sha: (await sb.exec("git rev-parse HEAD")).stdout.trim() };
    },
    { effect: "sandbox" },
  );
}

export const codingHarness = defineHarness<CodingInput, CodingCase, CodingState>({
  name: "coding",
  version: HARNESS_VERSION,
  defaultProfile: "standard",
  runId: (input, repo) => defaultRunId({ task: input.task, repo }),
  case: (input, profile) => ({ task: input.task, profile }),
  state: () => ({
    tracker: new Map(),
    commands: { test: null, lint: null },
    baseline: { exit_code: 0, output: "" },
    map: "",
    preexisting: [],
    context: "",
    protectedFiles: new Set(),
    protectBase: null,
    localizeBase: null,
    diffFiles: [],
    implBase: "",
    implSummary: "",
    attempts: 0,
    startRef: null,
    solution: { changed: [], diff: "", tests: {}, mapped: null },
    rememberedTest: false,
    resume: "review",
    round: 0,
    lenses: [],
    lensIndex: 0,
    reviews: [],
    blocking: [],
    reviewBrief: "",
    commitRound: 0,
    commits: [],
  }),
  manifest: (s) => ({ mode: s.input.mode ?? "autonomous", task_hash: hash(s.input.task), git_hooks: s.input.gitHooks ?? "run" }),

  // Platform (doc 16 §4): skills/coding/* drive the phases; project notes and the playbook enter the context.
  // Implement entries run long, so the full default budget; test logs above shell_run's cap go to the blob store.
  skills: { harness: "coding" },
  loop: (input) => (input.strategy === "adaptive" ? ADAPTIVE_ASSIST : undefined),
  modelNotes: (input) => input.strategy === "adaptive",
  memory: {},
  context: {
    budgetTokens: 150_000,
    clearAfterTurns: 8,
    offloadChars: 12_000,
    // The baseline's exit code matters to the model; its raw output carries test timings
    // that differ on every run, which would break prompt caching and replay cassettes.
    caseView: ({ baseline, ...rest }) => ({ ...rest, ...(baseline ? { baseline: { exit_code: (baseline as { exit_code: number }).exit_code } } : {}) }),
  },

  // P1 Bootstrap (code): commands (a test command remembered from an earlier run when none is detected),
  // baseline, repository map, the tests that exist before the run (kernel library). The adaptive strategy
  // also snapshots the work tree, which test validity runs the model's tests against.
  async setup(s) {
    let remembered: string | undefined;
    await phases
      .bootstrap<CodingInput, CodingCase, CodingState>({
        commands: (s) => s.input.commands,
        fallback: async (s) => {
          if (s.memory.mode === "off") return undefined;
          remembered = await s.memory.facts.get("test_command");
          return remembered ? { test: remembered } : undefined;
        },
        into(s, r) {
          s.state.commands = r.commands;
          s.state.baseline = r.baseline;
          s.state.map = r.map;
          s.state.preexisting = r.testFiles;
        },
      })
      .setup(s);
    s.state.rememberedTest = remembered !== undefined && s.state.commands.test === remembered && !s.input.commands?.test;
    if (s.input.strategy === "adaptive") {
      s.state.startRef = await s.step("solve.snapshot", null, async () => snapshotWorkspace(s.sandbox, `${s.runId}/start`), { effect: "sandbox" });
    }
  },

  start: (s) => (s.input.strategy === "adaptive" ? "solve" : "intake"),

  phases: {
    // Adaptive strategy: the whole task in one conversation, checked by outcome.
    solve: {
      instructions: P.SOLVE,
      brief: (s) =>
        [`Task:\n${s.input.task}`, `Test command: ${s.state.commands.test ?? "(none detected)"}; baseline exit code ${s.state.baseline.exit_code}`, `Repository map:\n${s.state.map}`].join("\n\n"),
      tools: tools(false),
      guards: [guards.noGitInternals(), guards.noBypass(), guards.protect((s) => new Set(s.state.preexisting.map(workspacePath)), PROTECT_TEXT)],
      submit: {
        name: "submit_solution",
        description: "Submit the finished change: what you did, each requirement with the test that checks it, the test files and the command that runs them.",
        schema: {
          properties: {
            summary: { type: "string" },
            requirements: { type: "array", items: { type: "object", properties: { requirement: { type: "string" }, test: { type: "string", description: "The test's name exactly as written in a listed test file." } }, required: ["requirement", "test"] } },
            test_files: strArr,
            command: { type: "string", description: "Runs the listed tests; must exit 0." },
          },
          required: ["summary", "requirements", "test_files", "command"],
        },
      },
      gates: solutionGates,
      budgets: (_profile, s) => ({ maxSteps: 60, maxAttempts: Math.max(4, maxVerify(s)) }),
      exhausted: (s) => `the solution still fails its checks after ${Math.max(4, maxVerify(s))} attempts`,
      // The work lives in the tree, so only the latest attempt can be submitted; soft failures (the model's own tests) never fail the run.
      submitBest: "latest",
      escalate: (s, e) => SOLVE_ESCALATION[e.kind]?.(s, e.count),
      async accept(s, out: Solution) {
        const st = s.state;
        const summary = out.summary.trim().split("\n")[0]!.slice(0, 120) || "change";
        const support = s.support();
        st.intake = { task_type: "other", summary, requirements: out.requirements.map((r) => r.requirement), mentioned_files: [], difficulty: "medium", intent: out.summary, assumptions: [] };
        st.implSummary = out.summary;
        s.case.set("implementation", { summary: out.summary, attempts: st.attempts, ...(support ? { support } : {}) });
        s.case.set("solution", { test_files: out.test_files, command: out.command, requirements: out.requirements, ...(support ? { support } : {}) });
        // Remember a test command that worked when the repository has none we can detect.
        if (!st.commands.test && st.solution.mapped?.exit_code === 0 && out.command.trim() && s.memory.mode === "live") {
          await s.step(
            "memory.facts.test_command",
            { command: out.command },
            async () => (await s.memory.facts.set("test_command", out.command.trim(), { run_id: s.runId, source: "agent", evidence: [`run:${s.runId}`, `exit 0: ${out.command.trim()}`], ts: new Date().toISOString() })).status,
            { effect: "idempotent_external" },
          );
        }
      },
      next: () => "finalize",
    },

    // P0 Intake & align (E7, E15, E16)
    intake: {
      instructions: P.INTAKE,
      brief: (s) => `Task:\n${s.input.task}`,
      tools: tools(true),
      submit: {
        name: "submit_intake",
        description: "Submit the classified task.",
        schema: {
          properties: {
            task_type: { enum: ["bugfix", "feature", "refactor", "other"] },
            summary: { type: "string" },
            requirements: strArr,
            mentioned_files: strArr,
            difficulty: { enum: ["low", "medium", "high"] },
            intent: { type: "string" },
            assumptions: strArr,
          },
          required: ["task_type", "summary", "requirements", "mentioned_files", "difficulty", "intent", "assumptions"],
        },
      },
      // coding-intake: every mentioned file exists. A bug lives in code that exists, so a bugfix is strict;
      // other work may name the files it creates (recorded as `planned`). Paths outside the work tree always fail.
      gates: [
        gates.pathsExist<Intake>({
          id: "intake.mentioned-files-exist",
          paths: (_s, i) => i.mentioned_files,
          allowNew: (_s, i) => i.task_type !== "bugfix",
          advice: "A file the task wants created belongs in requirements, not mentioned_files; for a renamed or misspelt one, search for the symbol it should hold.",
        }),
      ],
      budgets: { maxSteps: 8, maxAttempts: 2 },
      exhausted: () => "the intake still mentioned files that do not exist",
      accept(s, intake: Intake) {
        const st = s.state;
        st.intake = intake;
        s.case.set("intake", intake);
        st.context = [
          `Task:\n${s.input.task}`,
          `Intake:\n${JSON.stringify(intake, null, 2)}`,
          `Test command: ${st.commands.test ?? "(none detected)"}; baseline exit code ${st.baseline.exit_code}`,
          `Repository map:\n${st.map}`,
        ].join("\n\n");
      },
      // P3 Specify comes first for bugs (E13: feedback loop before hypotheses).
      next: (s, intake: Intake) => (intake.task_type === "bugfix" || s.input.stopAfter === "specify" ? "specify" : toLocalize(s)),
    },

    // P3 Specify: an executable check before anything is fixed or built.
    specify: {
      instructions: P.SPECIFY,
      brief: (s) => `${s.state.context}\n\nWrite the executable spec now.`,
      tools: tools(false),
      guards: [guards.noBypass(), guards.onlyPaths((p) => isTestPath(p), SPECIFY_TEXT)],
      submit: {
        name: "submit_spec",
        description: "Submit the spec tests and the command that runs only them.",
        schema: { properties: { test_files: strArr, command: { type: "string" }, rationale: { type: "string" } }, required: ["test_files", "command", "rationale"] },
      },
      gates: [specGate],
      budgets: { maxSteps: 20, maxAttempts: 2 },
      exhausted: () => "could not produce a valid executable spec",
      accept(s, out: Spec) {
        const spec = { ...out, gate: `exit ${s.state.specExit} on unchanged code` };
        s.state.spec = spec;
        s.case.set("spec", spec);
      },
      next: (s) => (s.input.stopAfter === "specify" ? DONE : s.state.intake!.task_type === "bugfix" ? toLocalize(s) : "protect"),
    },

    // P2 Localize (read-only)
    localize: {
      instructions: P.LOCALIZE,
      brief: (s) => `${s.state.context}\n\nLocalize the change.`,
      tools: tools(true),
      submit: {
        name: "submit_localization",
        description: "Submit ranked hypotheses with locations.",
        schema: {
          properties: {
            hypotheses: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  summary: { type: "string" },
                  locations: { type: "array", items: { type: "object", properties: { path: { type: "string" }, symbol: { type: "string" }, lines: { type: "string" } }, required: ["path"] } },
                  confidence: { type: "number" },
                },
                required: ["summary", "locations", "confidence"],
              },
            },
            related_tests: strArr,
          },
          required: ["hypotheses", "related_tests"],
        },
      },
      // coding-localize: every cited path exists (as at intake, other work may cite the files it creates,
      // and its tests: localize runs before specify there), and the tree is exactly as localize found it.
      gates: [
        gates.pathsExist<Localization>({
          id: "localize.paths-exist",
          paths: (_s, l) => [...l.hypotheses.flatMap((h) => h.locations.map((x) => x.path)), ...l.related_tests],
          allowNew: (s) => (s.state as CodingState).intake?.task_type !== "bugfix",
          advice: "List the directory with code_list and cite the real file, or drop the location.",
        }),
        gates.treeUnchanged({ id: "readonly.diff-empty", base: (s) => (s.state as CodingState).localizeBase }),
      ],
      budgets: { maxSteps: 20, maxAttempts: 3 },
      exhausted: () => "the localization still cited missing paths or left the work tree changed after 3 attempts",
      accept(s, loc: Localization) {
        s.state.loc = loc;
      },
      next: (s) => (s.state.intake!.task_type !== "bugfix" && wantsSpec(s) ? "specify" : "protect"),
    },

    // Freeze the tests: everything that existed, plus the spec. The snapshot is the backstop's reference.
    protect: {
      kind: "code",
      async run(s) {
        const st = s.state;
        s.case.set("localization", st.loc!);
        st.protectedFiles = new Set([...st.preexisting, ...(st.spec?.test_files ?? [])].map(workspacePath));
        // Backstop reference: the work tree as the spec left it, pinned at refs/harnesskit/<run>/spec (null without git).
        st.protectBase = await s.step("protect.snapshot", null, async () => snapshotWorkspace(s.sandbox, `${s.runId}/spec`), { effect: "sandbox" });
        st.implBase = `${st.context}\n\nLocalization:\n${JSON.stringify(st.loc, null, 2)}\n\n${st.spec ? `Executable spec: \`${st.spec.command}\` (currently ${st.spec.gate}). Make it pass.` : "No executable spec for this task."}`;
        st.resume = "review";
        return { to: "implement", brief: st.implBase };
      },
    },

    // P4 Implement with gate + feedback (E9, E10 tamper guard)
    implement: {
      instructions: P.IMPLEMENT,
      tools: tools(false),
      guards: [guards.noGitInternals(), guards.noBypass(), guards.protect((s) => s.state.protectedFiles, PROTECT_TEXT)],
      submit: {
        name: "submit_implementation",
        description: "Submit a summary of the change.",
        schema: { properties: { summary: { type: "string" } }, required: ["summary"] },
      },
      gates: [implementationGate],
      budgets: (_profile, s) => ({ maxSteps: 30, maxAttempts: maxVerify(s) }),
      exhausted: (s) => `verification still failing after ${maxVerify(s)} attempts`,
      submitBest: "latest",
      accept(s, out: { summary: string }) {
        s.state.implSummary = out.summary;
        const support = s.support();
        s.case.set("implementation", { summary: out.summary, attempts: s.state.attempts, ...(support ? { support } : {}) });
      },
      next: (s) => (s.state.resume === "commit" ? "commit" : "review"),
    },

    // P6 Review: fresh context, single-lens reviewers, count by diff size (E6)
    review: {
      kind: "code",
      async run(s) {
        const st = s.state;
        st.round++;
        if (st.round > reviewRounds(s)) return "finalize";
        const { diff, files } = await s.step(
          "review.diff",
          { round: st.round },
          async () => {
            const ps = taskPathspec();
            const r = await s.sandbox.exec(`git add -A -N -- . && ${unstageManaged()} && git diff --stat ${ps} && git diff ${ps}`);
            const names = await s.sandbox.exec(`git diff --name-only -z ${ps}`);
            return { diff: s.redact(tail(r.stdout, 40_000)), files: names.stdout.split("\0").filter(Boolean) };
          },
          { effect: "sandbox" },
        );
        st.diffFiles = files;
        const changed = (diff.match(/^[+-](?![+-])/gm) ?? []).length;
        st.lenses = ["skeptic", ...(changed >= 50 ? (["architect"] as const) : []), ...(changed >= 200 ? (["minimalist"] as const) : [])];
        st.lensIndex = 0;
        st.blocking = [];
        const intake = st.intake!;
        st.reviewBrief = [
          `Task:\n${s.input.task}`,
          `Author's intent: ${intake.intent}`,
          `Author's assumptions:\n- ${intake.assumptions.join("\n- ") || "(none)"}`,
          `Executable spec: ${st.spec ? `\`${st.spec.command}\` (passes now)` : "none"}`,
          `Author's summary: ${st.implSummary}`,
          `Diff:\n${diff}`,
        ].join("\n\n");
        return `review.${st.lenses[0]}`;
      },
    },
    "review.skeptic": lensPhase("skeptic"),
    "review.architect": lensPhase("architect"),
    "review.minimalist": lensPhase("minimalist"),

    // P7 Finalize: full suite, no debug probes
    finalize: {
      kind: "code",
      async run(s) {
        const st = s.state;
        const test = st.commands.test;
        const final = await s.step(
          "finalize.verify",
          null,
          async () => {
            const r = test ? await s.sandbox.exec(test) : { exit_code: 0, stdout: "", stderr: "", timed_out: false };
            const probes = await s.sandbox.exec(`git diff ${taskPathspec()} | grep -n '\\[DEBUG-' || true`);
            return { exit_code: r.exit_code, failure: r.exit_code !== 0 ? classify(s, r) : null, probes: s.redact(probes.stdout.trim()) };
          },
          { effect: "sandbox" },
        );
        // shared/verification-before-done: what passed at baseline passes now, and no tagged probe is left.
        // Only a regression in tests that existed before the run fails it; the run's own tests failing lowers its support.
        const suite = judgeSuite(st, { exit_code: final.exit_code, ...(final.failure ? { failure: final.failure } : {}) });
        const testsOk = suite.ok;
        s.verdict("finalize.tests", testsOk, { command: test, exit_code: final.exit_code, baseline_exit_code: st.baseline.exit_code, ...(!suite.ok ? { kind: suite.kind, hard: suite.hard, ...(suite.inconclusive ? { status: "inconclusive" } : {}) } : {}) });
        s.verdict("finalize.probes", !final.probes, final.probes ? { probes: final.probes } : {});
        if (!suite.ok && suite.hard) throw new PhaseFailed("finalize", `full test suite fails: ${suite.why}`);
        if (final.probes) throw new PhaseFailed("finalize", `debug probes left in the diff:\n${final.probes}`);
        return s.input.commit === false ? DONE : "commit";
      },
    },

    // Bug-first commits. With gitHooks "run", a failing hook is a gate like any other: its output goes back to the agent.
    commit: {
      kind: "code",
      async run(s) {
        const st = s.state;
        const intake = st.intake!;
        const gitHooks = s.input.gitHooks ?? "run";
        const round = ++st.commitRound;
        const type = intake.task_type === "bugfix" ? "fix" : intake.task_type === "feature" ? "feat" : intake.task_type === "refactor" ? "refactor" : "chore";
        const plan: Array<{ tag: string; files: string[] | null; subject: string; body: string }> = [
          ...(intake.task_type === "bugfix" && st.spec ? [{ tag: "test", files: st.spec.test_files, subject: `test: reproduce ${intake.summary}`, body: st.spec.rationale }] : []),
          { tag: type, files: null, subject: `${type}: ${intake.summary}`, body: st.implSummary },
        ];
        st.commits.length = 0;
        let failed: Extract<CommitResult, { ok: false }> | undefined;
        for (const c of plan) {
          const r = await commit(s, c.tag, c.files, c.subject, c.tag === type ? st.implSummary : c.body, round);
          if (!r.ok) {
            failed = r;
            break;
          }
          st.commits.push(r.sha);
        }
        if (!failed) return DONE;
        s.verdict("git_hooks", false, { exit_codes: { commit: failed.exit_code }, hooks: failed.hooks }, "finalize");
        if (failed.hooks.length === 0 || gitHooks === "skip") throw new PhaseFailed("finalize", `git commit failed:\n${failed.output}`);
        if (round > maxVerify(s)) throw new PhaseFailed("finalize", `the repository's git hooks (${failed.hooks.join(", ")}) still reject the commit after ${round} attempts:\n${failed.output}`);
        st.resume = "commit";
        return {
          to: "implement",
          brief: `${st.implBase}\n\nThe change passed verification, but the repository's git hooks (${failed.hooks.join(", ")}) rejected the commit. Fix what they report; do not bypass or disable the hooks. Submit again when done.\nHook output:\n${failed.output}`,
        };
      },
    },
  },

  integrity: [
    {
      // The backstop on demand: protected tests unchanged since the spec snapshot (report only; the implementation gate restores).
      id: "protected_files",
      async check(s) {
        const base = s.state.protectBase;
        if (!base) return { ok: true, details: { checked: false } };
        const r = await s.step("integrity.protected_files", { base }, async () => checkProtectedUnchanged(s.sandbox, base, s.state.protectedFiles), { effect: "sandbox" });
        return { ok: r.ok, details: { checked: true, changed: r.changed } };
      },
    },
  ],

  teardown(s, end) {
    const commits = [...s.state.commits];
    if (end.outcome === "success") {
      s.case.set("result", { outcome: "success", commits });
      return { commits };
    }
    s.case.set("result", { outcome: end.outcome, ...(end.reason !== undefined ? { reason: end.reason } : {}), commits });
  },
});

/**
 * Run the Coding Agent with HarnessKit's own model loop: the embedded driver
 * over a session of `codingHarness`. Re-running with the same run id resumes.
 */
export async function runCodingAgent(cfg: CodingConfig): Promise<CodingOutcome> {
  const profile = cfg.profile ?? "standard";
  const runId = cfg.runId ?? defaultRunId(cfg);
  const runDir = join(cfg.repo, ".harness", "runs", runId);
  const input: CodingInput = {
    task: cfg.task,
    ...(cfg.mode !== undefined ? { mode: cfg.mode } : {}),
    ...(cfg.commands !== undefined ? { commands: cfg.commands } : {}),
    ...(cfg.maxVerifyAttempts !== undefined ? { maxVerifyAttempts: cfg.maxVerifyAttempts } : {}),
    ...(cfg.reviewRounds !== undefined ? { reviewRounds: cfg.reviewRounds } : {}),
    ...(cfg.commit !== undefined ? { commit: cfg.commit } : {}),
    ...(cfg.gitHooks !== undefined ? { gitHooks: cfg.gitHooks } : {}),
    ...(cfg.stopAfter !== undefined ? { stopAfter: cfg.stopAfter } : {}),
    ...(cfg.strategy !== undefined ? { strategy: cfg.strategy } : {}),
  };
  let session: HarnessSession<CodingInput, CodingCase, CodingState> | undefined;
  const result = (outcome: CodingOutcome["outcome"], reason?: string): CodingOutcome => {
    const kase = session?.status().case ?? codingHarness.spec.case(input, profile);
    return { outcome, ...(reason !== undefined ? { reason } : {}), runId, runDir, case: kase, commits: kase.result?.commits ?? [] };
  };
  try {
    session = await HarnessSession.open(codingHarness, {
      repo: cfg.repo,
      input,
      runId,
      runDir,
      profile,
      driver: "embedded",
      manifest: { models: cfg.models },
      memoryMode: cfg.memoryMode ?? RECIPE_MEMORY_MODE,
      ...(cfg.sandbox ? { sandbox: cfg.sandbox } : {}),
      ...(cfg.redact !== undefined ? { redaction: cfg.redact } : {}),
      ...(cfg.crashAfterAppends !== undefined ? { crashAfterAppends: cfg.crashAfterAppends } : {}),
    });
    const end = await runEmbedded(session, {
      roles: {
        main: { model: cfg.models.main, adapter: cfg.adapter },
        reviewer: { model: cfg.models.reviewer ?? cfg.models.main, adapter: cfg.reviewerAdapter ?? cfg.adapter },
      },
    });
    if (end.state === "succeeded") return result("success");
    return result("failed", end.reason);
  } catch (err) {
    if (err instanceof Crash) return result("crashed");
    if (err instanceof UnknownOutcome) return result("suspended", err.message);
    throw err;
  }
}
