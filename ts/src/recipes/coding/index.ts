import { join } from "node:path";
import { hash } from "../../core/jcs.ts";
import type { ModelAdapter, ToolCallPart } from "../../core/types.ts";
import { Crash, UnknownOutcome } from "../../durable/context.ts";
import {
  analyzeShell,
  bypassReason,
  checkProtectedUnchanged,
  defineHarness,
  DONE,
  HarnessSession,
  isGitInternal,
  pathTarget,
  PhaseFailed,
  protectedHit,
  restoreProtected,
  runEmbedded,
  sandboxRoots,
  shellArg,
  snapshotWorkspace,
  workspacePath,
  type AgentPhase,
  type Gate,
  type GuardOptions,
  type Mode,
  type Models,
  type Next,
  type Profile,
  type ProtectedChange,
  type SessionContext,
} from "../../kernel/index.ts";
import type { Redactor } from "../../runtime/redact.ts";
import type { Sandbox } from "../../sandbox/sandbox.ts";
import { codeTools, listFiles, tail, type ReadTracker } from "../../tools/code.ts";
import { detectCommands, isTestPath, repoMap, type Commands } from "./bootstrap.ts";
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

export const HARNESS_VERSION = "0.2.0";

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
};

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
   * The repository's git hooks on the harness's own commits. `"run"` (default)
   * runs them like a developer's commit would; a failing hook goes back to the
   * model as gate feedback. `"skip"` commits with `core.hooksPath=/dev/null`.
   * Recorded in `run.started`.
   */
  gitHooks?: "run" | "skip";
  /** Secret redaction for tool output and gate output. Default: `createRedactor()` over the host environment; `false` disables. */
  redact?: Redactor | false;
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
  implementation?: { summary: string; attempts: number };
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
  guard: GuardOptions;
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
  implBase: string;
  implSummary: string;
  /** Implementation attempts across every entry into the implement phase. */
  attempts: number;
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
        const none = { exit_code: 0, stdout: "", stderr: "" };
        const specRun = spec ? await s.sandbox.exec(spec.command) : none;
        const full = commands.test ? await s.sandbox.exec(commands.test) : none;
        const lint = commands.lint ? await s.sandbox.exec(commands.lint) : none;
        return {
          spec: specRun.exit_code,
          full: full.exit_code,
          lint: lint.exit_code,
          output: s.redact(tail([specRun.stdout, specRun.stderr, full.stdout, full.stderr, lint.stdout, lint.stderr].join("\n"), 3000)),
          tampered,
        };
      },
      { effect: "sandbox" },
    );
    const tampered = g.tampered ?? [];
    const pass = tampered.length === 0 && g.spec === 0 && (baseline.exit_code !== 0 || g.full === 0) && g.lint === 0;
    const evidence = { exit_codes: { spec: g.spec, full: g.full, lint: g.lint }, ...(tampered.length ? { tampered } : {}) };
    if (pass) return { pass: true, evidence };
    const tamperNote = tampered.length
      ? `Protected test files were changed (${tampered.map((t) => `${t.path}: ${t.status}`).join(", ")}). They have been restored to the spec version. Change the implementation, not the tests.\n`
      : "";
    return { pass: false, evidence, feedback: `${tamperNote}Verification failed (spec exit ${g.spec}, full suite exit ${g.full}, lint exit ${g.lint}).\nOutput:\n${g.output}\nFix the problem, then submit again.` };
  },
};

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
      // Lead judgment (v0 rule): a blocking issue needs concrete evidence to count.
      s.state.blocking.push(...r.issues.filter((i) => i.severity === "blocking" && i.evidence.trim().length > 0));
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
      const add = files ? `git add -- ${files.map(shellArg).join(" ")}` : "git add -A -- .";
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
    guard: {},
    commands: { test: null, lint: null },
    baseline: { exit_code: 0, output: "" },
    map: "",
    preexisting: [],
    context: "",
    protectedFiles: new Set(),
    protectBase: null,
    implBase: "",
    implSummary: "",
    attempts: 0,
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

  // P1 Bootstrap (code): commands, baseline, repository map, the tests that exist before the run.
  async setup(s) {
    const st = s.state;
    const sb = s.sandbox;
    st.guard = { roots: sandboxRoots(sb) };
    st.commands = await s.step("bootstrap.commands", { repo: "." }, async () => detectCommands(sb.root, s.input.commands), { effect: "pure" });
    s.case.set("commands", st.commands);
    const test = st.commands.test;
    st.baseline = test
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
    s.case.set("baseline", st.baseline);
    st.map = await s.step("bootstrap.repo_map", null, async () => repoMap(sb.root), { effect: "pure" });
    st.preexisting = await s.step("bootstrap.test_files", null, async () => listFiles(sb.root).filter(isTestPath), { effect: "pure" });
    await s.step(
      "bootstrap.exclude_harness_dir",
      null,
      async () => {
        // Keep run state out of diffs and commits.
        await sb.exec("[ -d .git ] && (grep -qx '.harness/' .git/info/exclude 2>/dev/null || echo '.harness/' >> .git/info/exclude) || true");
        return true;
      },
      { effect: "sandbox" },
    );
  },

  start: "intake",

  phases: {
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
      budgets: { maxSteps: 8 },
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
      next: (s, intake: Intake) => (intake.task_type === "bugfix" ? "specify" : "localize"),
    },

    // P3 Specify: an executable check before anything is fixed or built.
    specify: {
      instructions: P.SPECIFY,
      brief: (s) => `${s.state.context}\n\nWrite the executable spec now.`,
      tools: tools(false),
      guards: [(call, s) => onlyTestFiles(call, s.state.guard)],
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
      next: (s) => (s.state.intake!.task_type === "bugfix" ? "localize" : "protect"),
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
      budgets: { maxSteps: 20 },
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
      guards: [(call, s) => guardImplementation(call, s.state.protectedFiles, s.state.guard)],
      submit: {
        name: "submit_implementation",
        description: "Submit a summary of the change.",
        schema: { properties: { summary: { type: "string" } }, required: ["summary"] },
      },
      gates: [implementationGate],
      budgets: (_profile, s) => ({ maxSteps: 30, maxAttempts: maxVerify(s) }),
      exhausted: (s) => `verification still failing after ${maxVerify(s)} attempts`,
      accept(s, out: { summary: string }) {
        s.state.implSummary = out.summary;
        s.case.set("implementation", { summary: out.summary, attempts: s.state.attempts });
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
        const diff = await s.step(
          "review.diff",
          { round: st.round },
          async () => {
            const r = await s.sandbox.exec("git add -A -N . && git diff --stat && git diff");
            return s.redact(tail(r.stdout, 40_000));
          },
          { effect: "sandbox" },
        );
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
            const r = test ? await s.sandbox.exec(test) : { exit_code: 0, stdout: "", stderr: "" };
            const probes = await s.sandbox.exec("git diff | grep -n '\\[DEBUG-' || true");
            return { exit_code: r.exit_code, probes: probes.stdout.trim() };
          },
          { effect: "sandbox" },
        );
        if (st.baseline.exit_code === 0 && final.exit_code !== 0) throw new PhaseFailed("finalize", "full test suite fails");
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

/*
 * Hook guards (E10). Layer (a): inspect each tool call before it runs,
 * including a best-effort parse of shell commands (tools/shell.ts). They give
 * the agent an immediate, specific denial, but parsing cannot be complete,
 * and an external agent's own tools never pass through them.
 * Layer (b), the guarantee: `checkProtectedUnchanged` at every implementation
 * gate (and on demand in `verify()`) compares protected files with the
 * post-spec snapshot, whatever tool or agent changed them.
 */

const BYPASS_DENIAL = "Commands that bypass hooks or checks, push, or rewrite history are not allowed";

function codePath(call: ToolCallPart): string | undefined {
  if (call.name !== "code_edit" && call.name !== "code_create") return undefined;
  const p = (call.input as { path?: unknown }).path;
  return typeof p === "string" ? p : undefined;
}
function shellCommand(call: ToolCallPart): string | undefined {
  const c = call.name === "shell_run" ? (call.input as { command?: unknown }).command : undefined;
  return typeof c === "string" ? c : undefined;
}

/** Specify-phase guard: only test files may be created or changed, by code tools or by shell commands. */
export function onlyTestFiles(call: ToolCallPart, opts: GuardOptions = {}): { deny?: string } {
  const raw = codePath(call);
  if (raw !== undefined) {
    const t = pathTarget(raw, opts);
    if (t.scope === "outside" || t.path.startsWith("../") || isGitInternal(t) || !isTestPath(t.path)) {
      return { deny: `In the specify phase you may only create or edit test files; ${workspacePath(raw)} is not a test file.` };
    }
  }
  const command = shellCommand(call);
  if (command !== undefined) {
    const a = analyzeShell(command, opts);
    const bypass = bypassReason(command);
    if (bypass) return { deny: `${BYPASS_DENIAL} (${bypass}).` };
    const bad = a.writes.find((w) => (w.scope === "workspace" || w.scope === "relative") && !isTestPath(w.path));
    if (bad) return { deny: `In the specify phase shell commands may only write test files; this command writes ${bad.path} (${bad.via}). Use code_create or code_edit on test files.` };
  }
  return {};
}

/** Implement-phase guard: protected tests stay untouched, by any route; no hook bypass, push or history rewrite. */
export function guardImplementation(call: ToolCallPart, protectedFiles: Set<string>, opts: GuardOptions = {}): { deny?: string } {
  const raw = codePath(call);
  if (raw !== undefined) {
    const t = pathTarget(raw, opts);
    if (isGitInternal(t)) return { deny: `${raw} is inside .git/; repository internals are off limits.` };
    if (protectedHit(t, protectedFiles)) return { deny: `${raw} is a protected test file. Change the implementation, not the tests.` };
  }
  const command = shellCommand(call);
  if (command !== undefined) {
    const a = analyzeShell(command, opts);
    const bypass = bypassReason(command);
    if (bypass) return { deny: `${BYPASS_DENIAL} (${bypass}).` };
    for (const w of a.writes) {
      const file = protectedHit(w, protectedFiles);
      if (file) return { deny: `This command would change the protected test file ${file} (${w.via} ${w.path}). Change the implementation, not the tests.` };
    }
  }
  return {};
}
