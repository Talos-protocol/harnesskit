import { isAbsolute } from "node:path";
import { changedPaths, globMatch, hasGlob, restoreProtected, workspacePath, type Gate, type GateResult, type ProtectedChange, type SessionContext } from "../kernel/index.ts";
import { tail } from "../tools/code.ts";
import { citationProblems, numberProblems } from "./citations.ts";
import { groundingFailures, type MetricClaim, type QueryRecord } from "./grounding.ts";
import { verifyEvidence, type DocumentSource, type Evidence } from "./quotes.ts";
import { changedFiles, scopeViolations, type ScopeText } from "./scope.ts";

/**
 * Shared gates (doc 16 §3.8). Each factory returns a kernel `Gate`
 * (`{ id, check(s, payload) }`): recipes put it in a phase's `gates`, and the
 * kernel journals its verdict as `verify.result { gate: <id> }`. Ids are
 * stable dotted names because skills list them in `metadata.harnesskit.gates`.
 *
 * Side effects (running commands, reading the work tree, fetching sources)
 * happen inside `s.step`, so a replayed gate returns its recorded verdict.
 * Output that reaches the journal or the agent goes through `s.redact`.
 *
 * Inputs that depend on the run are functions of the session and the
 * payload, e.g. `testsPass({ cmd: (s) => s.state.commands.test })`.
 */

type Ctx = SessionContext<any, any, any>;
type From<P, T> = (s: Ctx, payload: P) => T;

export const GATE_IDS = {
  testsPass: "tests.pass",
  reproRed: "repro.red",
  diffScoped: "diff.scoped",
  protectedUnchanged: "protected.unchanged",
  groundedNumbers: "grounding.numbers",
  quoteCheck: "research.quotes",
  citationsResolve: "research.citations",
  numbersCited: "grounding.numbers",
  pathsExist: "paths.exist",
  treeUnchanged: "tree.unchanged",
} as const;

const pass = (evidence: Record<string, unknown>): GateResult => ({ pass: true, evidence });
const fail = (feedback: string, evidence: Record<string, unknown>): GateResult => ({ pass: false, feedback, evidence });

/* --------------------------------- commands -------------------------------- */

export type TestsPassOptions<P> = {
  /** The test command, or a function of the session and payload; null or "" skips the gate (pass, `skipped`). */
  cmd: string | From<P, string | null | undefined>;
  /** Directory to run in, relative to the workspace root. */
  cwd?: string;
  timeoutMs?: number;
  /** Characters of output kept for feedback. Default 3000. */
  outputChars?: number;
  /** Default `tests.pass`. */
  id?: string;
  /** Step name in the journal. Default `gate.tests`. */
  step?: string;
};

/** `tests.pass`: the command exits 0. */
function testsPass<P = any>(opts: TestsPassOptions<P>): Gate<any, any, any, P> {
  return {
    id: opts.id ?? GATE_IDS.testsPass,
    async check(s, p) {
      const command = typeof opts.cmd === "function" ? opts.cmd(s, p) : opts.cmd;
      if (!command) return pass({ skipped: true });
      const r = await s.step(
        opts.step ?? "gate.tests",
        { command, ...(opts.cwd ? { cwd: opts.cwd } : {}), attempt: s.attempt },
        async () => {
          const x = await s.sandbox.exec(command, { ...(opts.cwd ? { cwd: opts.cwd } : {}), ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) });
          return { exit_code: x.exit_code, output: s.redact(tail(x.stdout + x.stderr, opts.outputChars ?? 3000)) };
        },
        { effect: "sandbox" },
      );
      if (r.exit_code === 0) return pass({ exit_code: 0 });
      return fail(`Tests failed (exit ${r.exit_code}): \`${command}\`\nOutput:\n${r.output}\nFix the problem, then submit again.`, { exit_code: r.exit_code });
    },
  };
}

export type ReproRedOptions<P> = {
  /** The reproduction command. */
  command: From<P, string>;
  /** Text the first run's output must contain (the reported symptom). */
  signature?: From<P, string | undefined>;
  /** Runs; every one must fail. Default 3. */
  runs?: number;
  /** Per run. Default 60 s. */
  timeoutMs?: number;
  /** Default `repro.red`. */
  id?: string;
  /** Step name in the journal. Default `gate.repro`. */
  step?: string;
};

/** `repro.red`: the reproduction fails on every run (deterministically red) and shows the expected signature. */
function reproRed<P = any>(opts: ReproRedOptions<P>): Gate<any, any, any, P> {
  const n = opts.runs ?? 3;
  return {
    id: opts.id ?? GATE_IDS.reproRed,
    async check(s, p) {
      const command = opts.command(s, p);
      const signature = opts.signature?.(s, p);
      const r = await s.step(
        opts.step ?? "gate.repro",
        { command },
        async () => {
          const runs: number[] = [];
          let output = "";
          for (let i = 0; i < n; i++) {
            const x = await s.sandbox.exec(command, { timeoutMs: opts.timeoutMs ?? 60_000 });
            runs.push(x.exit_code);
            if (i === 0) output = x.stdout + x.stderr;
          }
          return { runs, signature_found: signature === undefined || output.includes(signature), output: s.redact(tail(output, 1500)) };
        },
        { effect: "sandbox" },
      );
      const evidence = { exit_codes: r.runs, signature_found: r.signature_found };
      const red = r.runs.every((c) => c !== 0);
      if (red && r.signature_found) return pass(evidence);
      const problems = [
        ...(red ? [] : [`The reproduction must fail on every run; exit codes: ${r.runs.join(", ")}.`]),
        ...(r.signature_found ? [] : [`The output does not contain the expected signature ${JSON.stringify(signature)}.`]),
      ];
      return fail(`${problems.join(" ")}\nOutput of the first run:\n${r.output}`, evidence);
    },
  };
}

/* -------------------------------- work tree -------------------------------- */

type Globs<P> = readonly string[] | From<P, readonly string[]>;
const resolve = <P, T>(v: T | From<P, T>, s: Ctx, p: P): T => (typeof v === "function" ? (v as From<P, T>)(s, p) : v);

export type DiffScopedOptions<P> = {
  /** Globs no changed file may match. */
  deny?: Globs<P>;
  /** Compare against this git ref. Default `HEAD`. */
  base?: From<P, string>;
  /** Compare the commits `base..HEAD` instead of the work tree. */
  committed?: boolean;
  /** Paths never counted. Default `.harness/**`. */
  ignore?: readonly string[];
  text?: ScopeText;
  /** Default `diff.scoped`. */
  id?: string;
  /** Step name in the journal. Default `gate.diff_scoped`. */
  step?: string;
};

/** `diff.scoped`: every changed or new file matches `allow` and none matches `deny`, derived from git. */
function diffScoped<P = any>(allow: Globs<P>, opts: DiffScopedOptions<P> = {}): Gate<any, any, any, P> {
  return {
    id: opts.id ?? GATE_IDS.diffScoped,
    async check(s, p) {
      const base = opts.base?.(s, p) ?? "HEAD";
      const files = await s.step(opts.step ?? "gate.diff_scoped", { base, ...(opts.committed ? { committed: true } : {}), attempt: s.attempt }, async () => changedFiles(s.sandbox, base, { ...(opts.committed ? { committed: true } : {}), ...(opts.ignore ? { ignore: opts.ignore } : {}) }), {
        effect: "pure",
      });
      const violations = scopeViolations(files, resolve(allow, s, p), opts.deny ? resolve(opts.deny, s, p) : [], opts.text);
      if (violations.length === 0) return pass({ files, violations });
      return fail(`Changes outside the allowed scope:\n- ${violations.join("\n- ")}\nUndo them, then submit again.`, { files, violations });
    },
  };
}

export type ProtectedUnchangedOptions<P> = {
  /** The reference commit (e.g. from `snapshotWorkspace`). Null: nothing to compare (not a git work tree), the gate passes. */
  base: From<P, string | null | undefined>;
  /** Put changed files back before failing. Default false (report only). */
  restore?: boolean;
  /** Default `protected.unchanged`. */
  id?: string;
  /** Step name in the journal. Default `gate.protected`. */
  step?: string;
};

/** `protected.unchanged`: protected files (exact paths, case-insensitive, or globs) equal the reference snapshot, whatever changed them. */
function protectedUnchanged<P = any>(files: Iterable<string> | ((s: Ctx) => Iterable<string>), opts: ProtectedUnchangedOptions<P>): Gate<any, any, any, P> {
  return {
    id: opts.id ?? GATE_IDS.protectedUnchanged,
    async check(s, p) {
      const base = opts.base(s, p);
      if (!base) return pass({ checked: false });
      const all = [...(typeof files === "function" ? files(s) : files)];
      const exact = new Set(all.filter((f) => !hasGlob(f)).map((f) => workspacePath(f).toLowerCase()));
      const globs = all.filter(hasGlob).map((g) => g.toLowerCase());
      const hit = (path: string) => exact.has(path.toLowerCase()) || globs.some((g) => globMatch(g, path.toLowerCase()));
      const changed = await s.step<ProtectedChange[]>(
        opts.step ?? "gate.protected",
        { base, attempt: s.attempt },
        async () => {
          const c = (await changedPaths(s.sandbox, base)).filter((x) => hit(x.path));
          if (opts.restore && c.length) await restoreProtected(s.sandbox, base, c);
          return c;
        },
        { effect: "sandbox" },
      );
      if (changed.length === 0) return pass({ changed });
      const list = changed.map((c) => `${c.path}: ${c.status}`).join(", ");
      return fail(`Protected files were changed (${list}).${opts.restore ? " They have been restored to the reference version." : ""} Leave them unchanged, then submit again.`, { changed });
    },
  };
}

export type PathsExistOptions<P> = {
  /** The cited paths: `path`, `path:line[-line]` or `path#symbol`, relative to the workspace root. */
  paths: From<P, readonly string[]>;
  /** A recovery sentence appended to the feedback. */
  advice?: string;
  /**
   * Accept a missing path inside the work tree as one the change will create
   * (reported as `planned`, not failed); a path outside it still fails.
   * Default false: every path must exist.
   */
  allowNew?: boolean | From<P, boolean>;
  /** Default `paths.exist`. */
  id?: string;
  /** Step name in the journal. Default `gate.paths_exist`. */
  step?: string;
};

/** The file part of a cited location: `src/a.ts:12-20` and `src/a.ts#fn` name `src/a.ts`; a leading `./` is dropped. */
export function citedPath(location: string): string {
  return location.trim().split("#")[0]!.replace(/:\d+(?:[-:]\d+)*$/, "").replace(/^(?:\.\/)+/, "");
}

/** `paths.exist`: every cited path exists in the work tree (a path outside it never does). Empty citations are skipped. */
function pathsExist<P = any>(opts: PathsExistOptions<P>): Gate<any, any, any, P> {
  return {
    id: opts.id ?? GATE_IDS.pathsExist,
    async check(s, p) {
      const paths = opts.paths(s, p).map(citedPath).filter(Boolean);
      const allowNew = resolve(opts.allowNew ?? false, s, p);
      const r = await s.step(
        opts.step ?? "gate.paths_exist",
        { paths, ...(allowNew ? { allow_new: true } : {}) },
        async () => {
          const outside = (f: string) => isAbsolute(f) || f.split(/[\\/]/).includes("..");
          const absent = paths.filter((f) => outside(f) || !s.sandbox.exists(f));
          const planned = allowNew ? absent.filter((f) => !outside(f)) : [];
          return { missing: absent.filter((f) => !planned.includes(f)), planned };
        },
        { effect: "pure" },
      );
      const missing = [...new Set(r.missing)];
      const evidence = { checked: paths.length, missing, ...(r.planned.length ? { planned: [...new Set(r.planned)] } : {}) };
      if (missing.length === 0) return pass(evidence);
      return fail(
        `These cited paths do not exist in the work tree (or are outside it): ${evidence.missing.join(", ")}. Cite real files, found with code_list or code_search.${opts.advice ? ` ${opts.advice}` : ""} Submit again.`,
        evidence,
      );
    },
  };
}

export type TreeUnchangedOptions<P> = {
  /** The reference commit from `snapshotWorkspace` at the start of the read-only work. Null: not a git work tree, the gate passes. */
  base: From<P, string | null | undefined>;
  /** Paths never counted. Default `.harness/**` (run state) and `.harnesskit/memory/**` (memory the run may propose). */
  ignore?: readonly string[];
  /** Default `tree.unchanged`. */
  id?: string;
  /** Step name in the journal. Default `gate.tree_unchanged`. */
  step?: string;
};

/** `tree.unchanged`: nothing in the work tree (tracked or untracked, honoring .gitignore) differs from the reference snapshot. */
function treeUnchanged<P = any>(opts: TreeUnchangedOptions<P>): Gate<any, any, any, P> {
  const ignore = opts.ignore ?? [".harness/**", ".harnesskit/memory/**"];
  return {
    id: opts.id ?? GATE_IDS.treeUnchanged,
    async check(s, p) {
      const base = opts.base(s, p);
      if (!base) return pass({ checked: false });
      const changed = await s.step<ProtectedChange[]>(
        opts.step ?? "gate.tree_unchanged",
        { base, attempt: s.attempt },
        async () => (await changedPaths(s.sandbox, base)).filter((c) => !ignore.some((g) => globMatch(g, c.path))),
        { effect: "pure" },
      );
      if (changed.length === 0) return pass({ changed });
      const list = changed.map((c) => `${c.path}: ${c.status}`).join(", ");
      return fail(
        `This phase is read-only, but the work tree changed since it started (${list}). Put it back: \`git checkout -- <file>\` for changed files, delete added ones, and run experiments in a temporary directory outside the repository. Submit again.`,
        { changed },
      );
    },
  };
}

/* ------------------------------- grounding -------------------------------- */

export type GroundedNumbersOptions<P> = {
  /** The numbers the payload reports. */
  metrics: From<P, readonly MetricClaim[] | undefined>;
  /** The recorded queries they may cite, by `query_id`. */
  log: From<P, Map<string, QueryRecord>>;
  feedback?: (failures: string[]) => string;
  /** Default `grounding.numbers`. */
  id?: string;
};

const GROUNDING_FEEDBACK = (failures: string[]) =>
  `Grounding check failed. Each impact metric needs the query_id of a recorded query and a field: a JSON pointer into that query's result (e.g. /current_mean, /templates/0/count). Its value must be the number at that pointer, either exact or rounded to fewer decimals; a ratio may be given as a percent with unit "percent". These metrics failed:\n- ${failures.join("\n- ")}\nFix the field or the value, or remove the metric. Submit again.`;

/** `grounding.numbers`: every reported number is the value at a JSON pointer of a recorded query result (exact, faithfully rounded, or ratio ↔ percent). */
function groundedNumbers<P = any>(opts: GroundedNumbersOptions<P>): Gate<any, any, any, P> {
  return {
    id: opts.id ?? GATE_IDS.groundedNumbers,
    async check(s, p) {
      const failures = groundingFailures([...(opts.metrics(s, p) ?? [])], opts.log(s, p));
      if (failures.length === 0) return pass({ failures });
      return fail((opts.feedback ?? GROUNDING_FEEDBACK)(failures), { failures });
    },
  };
}

export type QuoteCheckOptions<P> = {
  sources: (s: Ctx) => DocumentSource;
  /** Findings: a claim text (for the relevance floor) and its quoted evidence. */
  findings: From<P, readonly { text?: string; evidence: Evidence[] }[]>;
  /** Also require each quote to share the claim's content words (`relevanceProblem`). Default true. */
  relevance?: boolean;
  /** Default `research.quotes`. */
  id?: string;
  /** Step name in the journal. Default `gate.quotes`. */
  step?: string;
};

/** `research.quotes`: every quote appears verbatim (modulo case, whitespace and typography) in the source it names. */
function quoteCheck<P = any>(opts: QuoteCheckOptions<P>): Gate<any, any, any, P> {
  return {
    id: opts.id ?? GATE_IDS.quoteCheck,
    async check(s, p) {
      const findings = opts.findings(s, p);
      const problems = await s.step(
        opts.step ?? "gate.quotes",
        { findings },
        async () => {
          const out: string[] = [];
          for (const [i, f] of findings.entries()) {
            const { problem } = await verifyEvidence(opts.sources(s), f.evidence, opts.relevance === false ? undefined : f.text);
            if (problem) out.push(`finding ${i + 1}: ${problem}`);
          }
          return out;
        },
        { effect: "pure" },
      );
      if (problems.length === 0) return pass({ problems });
      return fail(`Quote check failed:\n- ${problems.join("\n- ")}\nQuote the exact text of a source you fetched, or drop the finding. Submit again.`, { problems });
    },
  };
}

export type CitationsResolveOptions<P> = {
  /** The report text with `[c1]`-style markers. */
  report: From<P, string>;
  /** Ids of the claims it may cite. */
  claims: From<P, Iterable<string>>;
  /** Default `research.citations`. */
  id?: string;
};

/** `research.citations`: every marker names a known claim and every factual paragraph carries one. */
function citationsResolve<P = any>(opts: CitationsResolveOptions<P>): Gate<any, any, any, P> {
  return {
    id: opts.id ?? GATE_IDS.citationsResolve,
    async check(s, p) {
      const problems = citationProblems(opts.report(s, p), new Set(opts.claims(s, p)));
      if (problems.length === 0) return pass({ problems });
      return fail(`Citation check failed:\n- ${problems.join("\n- ")}\nFix the report and submit again.`, { problems });
    },
  };
}

export type NumbersCitedOptions<P> = {
  /** The report text with `[c1]`-style markers. */
  report: From<P, string>;
  /** The claims it may cite, with their text and (optionally) their verified evidence quotes. */
  claims: From<P, Iterable<{ id: string; text: string; evidence?: readonly { quote: string }[] }>>;
  /** Text the run was given (e.g. the research question): its numbers are not claims. */
  given?: From<P, string>;
  /** Default `grounding.numbers`. */
  id?: string;
};

/** `grounding.numbers` for a report: every number in a paragraph appears in a claim the paragraph cites. */
function numbersCited<P = any>(opts: NumbersCitedOptions<P>): Gate<any, any, any, P> {
  return {
    id: opts.id ?? GATE_IDS.numbersCited,
    async check(s, p) {
      const claims = [...opts.claims(s, p)];
      const problems = numberProblems(opts.report(s, p), new Map(claims.map((c) => [c.id, c.text])), {
        evidence: new Map(claims.map((c) => [c.id, (c.evidence ?? []).map((e) => e.quote)])),
        ...(opts.given ? { given: opts.given(s, p) } : {}),
      });
      if (problems.length === 0) return pass({ problems });
      return fail(`Number check failed:\n- ${problems.join("\n- ")}\nUse only numbers from the claims a paragraph cites or their quoted sources; a derived number (difference, sum, ratio, percent change) must cite every claim it is derived from. Otherwise drop the number. Submit again.`, { problems });
    },
  };
}

/** The shared gates. */
export const gates = { testsPass, reproRed, diffScoped, protectedUnchanged, pathsExist, treeUnchanged, groundedNumbers, quoteCheck, citationsResolve, numbersCited };

/* --------------------------------- helpers --------------------------------- */

/**
 * The same gate, plus `fn` after each check (before the kernel records the
 * verdict): keep the last failures in recipe state for an `exhausted`
 * message, or record a case field on every attempt.
 */
export function tap<P>(gate: Gate<any, any, any, P>, fn: (s: Ctx, result: GateResult, payload: P) => unknown): Gate<any, any, any, P> {
  return {
    id: gate.id,
    async check(s, p) {
      const r = await gate.check(s, p);
      await fn(s, r, p);
      return r;
    },
  };
}

/**
 * Run a gate as a *soft* check: its failure is a finding, not a retry. Records
 * the verdict with `s.verdict` (the kernel records only declared gates) and
 * returns the result. Use it in `accept` or a code phase.
 */
export async function checkSoft<P>(s: Ctx, gate: Gate<any, any, any, P>, payload: P, phase?: string): Promise<GateResult> {
  const r = await gate.check(s, payload);
  s.verdict(gate.id, r.pass, r.evidence, phase);
  return r;
}
