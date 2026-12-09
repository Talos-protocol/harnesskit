import type { CodePhase, Next, SessionContext } from "../harness.ts";
import { listFiles, tail } from "../../tools/code.ts";
import { detectCommands, isTestPath, repoMap, type Commands } from "./bootstrap.ts";

/**
 * Reusable phases (doc 16 §1, kernel/library).
 *
 * `phases.bootstrap()` is the Coding Agent's bootstrap, generalized: detect
 * the test and lint commands, run the baseline, build a repository map, list
 * the tests that exist before the run, and keep `.harness/` out of git. Every
 * side effect is a journaled step with the same names and inputs the coding
 * recipe always used, so a recipe that adopts it keeps its journal.
 *
 * Use it as the harness's `setup` (`setup: boot.setup`, as coding does, so the
 * first phase brief already knows the commands), or as a code phase
 * (`phases: { bootstrap: phases.bootstrap({ next: "work" }) }`).
 *
 * There is no `phases.review()`: the coding review (diff-sized lens panel,
 * routing back to implement) is tied to the coding recipe's state and prompts
 * and does not generalize cleanly yet.
 */

export type BootstrapResult = {
  commands: Commands;
  /** The test command's result on the untouched tree (`exit_code` 0 when it was not run). */
  baseline: { exit_code: number; output: string };
  /** Files with their top-level symbols ("" when disabled). */
  map: string;
  /** Test files that existed before the run ([] when disabled). */
  testFiles: string[];
};

/** Kept out of git by bootstrap (info/exclude): run state and caches that running tests generates. */
export const GENERATED_EXCLUDES = [".harness/", "__pycache__/", "*.py[cod]", ".pytest_cache/", ".mypy_cache/", ".ruff_cache/"] as const;

export type BootstrapOptions<I = any, C extends Record<string, unknown> = any, S = any> = {
  /** Commands that override detection, e.g. from the run input. */
  commands?: (s: SessionContext<I, C, S>) => { test?: string; lint?: string } | undefined;
  /**
   * Commands to use when detection finds none, e.g. what memory remembers from an earlier run
   * (`s.memory.facts`). Lower priority than `commands` and detection.
   */
  fallback?: (s: SessionContext<I, C, S>) => Promise<{ test?: string; lint?: string } | undefined>;
  /** Run the test command once as the baseline. Default true. */
  baseline?: boolean;
  /** Build the repository map. Default true. */
  map?: boolean;
  /** List the test files that exist now. Default true. */
  testFiles?: boolean;
  /** Add `.harness/` to `.git/info/exclude`, keeping run state out of diffs and commits. Default true. */
  excludeHarnessDir?: boolean;
  /** Record `commands` and `baseline` in the case file. Default true. */
  record?: boolean;
  /** Keep the result (recipe state). Runs on resume too, with the replayed result. */
  into?: (s: SessionContext<I, C, S>, r: BootstrapResult) => void;
  /** As a code phase: where to go next. */
  next?: Next | ((s: SessionContext<I, C, S>) => Next);
};

export type BootstrapPhase<I = any, C extends Record<string, unknown> = any, S = any> = CodePhase<I, C, S> & {
  /** The bootstrap as a setup hook (`HarnessSpec.setup`). */
  setup: (s: SessionContext<I, C, S>) => Promise<void>;
  /** Run the bootstrap and return its result. */
  bootstrap: (s: SessionContext<I, C, S>) => Promise<BootstrapResult>;
};

function bootstrap<I = any, C extends Record<string, unknown> = any, S = any>(opts: BootstrapOptions<I, C, S> = {}): BootstrapPhase<I, C, S> {
  const run = async (s: SessionContext<I, C, S>): Promise<BootstrapResult> => {
    const sb = s.sandbox;
    const record = opts.record !== false;
    const kase = s.case as unknown as { set(field: string, value: unknown): void };
    const fallback = opts.fallback ? await opts.fallback(s) : undefined;
    const commands = await s.step(
      "bootstrap.commands",
      { repo: ".", ...(fallback ? { fallback } : {}) },
      async () => {
        const c = detectCommands(sb.root, opts.commands?.(s));
        return { test: c.test ?? fallback?.test ?? null, lint: c.lint ?? fallback?.lint ?? null };
      },
      { effect: "pure" },
    );
    if (record) kase.set("commands", commands);
    const test = commands.test;
    const baseline =
      opts.baseline === false
        ? { exit_code: 0, output: "(baseline not run)" }
        : test
          ? await s.step(
              "bootstrap.baseline",
              { command: test },
              async () => {
                const r = await sb.exec(test);
                return { exit_code: r.exit_code, output: s.redact(tail(r.stdout + r.stderr, 3000)) };
              },
              { effect: "sandbox" },
            )
          : { exit_code: 0, output: "(no test command detected)" };
    if (record) kase.set("baseline", baseline);
    const map = opts.map === false ? "" : await s.step("bootstrap.repo_map", null, async () => repoMap(sb.root), { effect: "pure" });
    const testFiles = opts.testFiles === false ? [] : await s.step("bootstrap.test_files", null, async () => listFiles(sb.root).filter(isTestPath), { effect: "pure" });
    if (opts.excludeHarnessDir !== false) {
      await s.step(
        "bootstrap.exclude_harness_dir",
        null,
        async () => {
          // `--git-path` finds info/exclude in a linked worktree too (where .git is a file). Generated caches go
          // there as well, so test runs never show up as changes, commits or scope violations.
          await sb.exec(
            `f="$(git rev-parse --git-path info/exclude 2>/dev/null)" || exit 0; mkdir -p "$(dirname "$f")"; for p in ${GENERATED_EXCLUDES.map((p) => `'${p}'`).join(" ")}; do grep -qxF "$p" "$f" 2>/dev/null || echo "$p" >> "$f"; done; true`,
          );
          return true;
        },
        { effect: "sandbox" },
      );
    }
    const result = { commands, baseline, map, testFiles };
    opts.into?.(s, result);
    return result;
  };
  return {
    kind: "code",
    bootstrap: run,
    async setup(s) {
      await run(s);
    },
    async run(s) {
      await run(s);
      if (opts.next === undefined) throw new Error("phases.bootstrap: used as a code phase without `next`");
      return typeof opts.next === "function" ? opts.next(s) : opts.next;
    },
  };
}

/** Reusable phases. */
export const phases = { bootstrap };
