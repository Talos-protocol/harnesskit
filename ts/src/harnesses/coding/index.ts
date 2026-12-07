import { join } from "node:path";
import { hash } from "../../core/jcs.ts";
import type { Message, ModelAdapter, ToolCallPart } from "../../core/types.ts";
import { Crash, DurableContext, UnknownOutcome } from "../../durable/context.ts";
import { FileJournalStore } from "../../durable/journal.ts";
import { recordRunEnv } from "../../env/probe.ts";
import type { Hooks } from "../../runtime/loop.ts";
import { createRedactor, identityRedactor, type Redactor } from "../../runtime/redact.ts";
import { LocalSandbox, type Sandbox } from "../../sandbox/sandbox.ts";
import { codeTools, listFiles, tail, type ReadTracker } from "../../tools/code.ts";
import {
  analyzeShell,
  bypassReason,
  CaseFile,
  checkProtectedUnchanged,
  isGitInternal,
  pathTarget,
  PhaseFailed,
  protectedHit,
  restoreProtected,
  runPhase,
  sandboxRoots,
  shellArg,
  snapshotWorkspace,
  submitTool,
  withFeedback,
  workspacePath,
  type GuardOptions,
  type Mode,
  type Models,
  type Profile,
  type ProtectedChange,
} from "../common.ts";
import { detectCommands, isTestPath, repoMap } from "./bootstrap.ts";
import * as P from "./prompts.ts";

/**
 * H.01 Coding Agent (design doc 05-harnesses/coding-agent.md), standard path:
 * intake → bootstrap → specify ⇄ localize → implement → review → finalize.
 * Every phase ends at a ground-truth gate; every step is a durable activity.
 */

export const HARNESS_VERSION = "0.1.0";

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
  result?: { outcome: "success" | "failed"; reason?: string; commits: string[] };
};

export type CodingOutcome = {
  outcome: "success" | "failed" | "crashed" | "suspended";
  reason?: string;
  runId: string;
  runDir: string;
  case: CodingCase;
  commits: string[];
};

const strArr = { type: "array", items: { type: "string" } };

/** The run id used when none is given: re-running the same task on the same repo resumes it. */
export function defaultRunId(cfg: Pick<CodingConfig, "task" | "repo">): string {
  return `coding-${hash({ task: cfg.task, repo: cfg.repo }).slice(0, 12)}`;
}

export async function runCodingAgent(cfg: CodingConfig): Promise<CodingOutcome> {
  const profile = cfg.profile ?? "standard";
  const mode = cfg.mode ?? "autonomous";
  const runId = cfg.runId ?? defaultRunId(cfg);
  const runDir = join(cfg.repo, ".harness", "runs", runId);
  const ctx = new DurableContext(new FileJournalStore(join(runDir, "journal.jsonl")), {
    runId,
    ...(cfg.crashAfterAppends !== undefined ? { crashAfterAppends: cfg.crashAfterAppends } : {}),
  });
  const sb = cfg.sandbox ?? new LocalSandbox(cfg.repo);
  const kase = new CaseFile<CodingCase>(ctx, join(runDir, "case.json"), { task: cfg.task, profile });
  const tracker: ReadTracker = new Map();
  const tools = (readOnly: boolean) => codeTools(sb, { readOnly, tracker, trustUnviewed: () => ctx.resumed, viewLog: join(runDir, "views.json") });
  // Gate output reaches the model, the journal and the case file; redact it before any of them, like tool output.
  const redact: Redactor = cfg.redact === false ? identityRedactor : (cfg.redact ?? createRedactor());
  const main = { model: cfg.models.main, adapter: cfg.adapter, redact };
  const maxVerify = cfg.maxVerifyAttempts ?? 3;
  const gitHooks = cfg.gitHooks ?? "run";
  const guard: GuardOptions = { roots: sandboxRoots(sb) };
  const commits: string[] = [];

  try {
    ctx.emit("run.started", { harness: "coding", version: HARNESS_VERSION, profile, mode, models: cfg.models, task_hash: hash(cfg.task), sandbox: sb.driver, git_hooks: gitHooks, env_hash: await recordRunEnv(runDir, sb) });

    // P0 Intake & align (E7, E15, E16)
    const intake = (
      await runPhase<Intake>(ctx, {
        phase: "intake",
        ...main,
        system: P.INTAKE,
        input: `Task:\n${cfg.task}`,
        tools: tools(true),
        submit: submitTool("submit_intake", "Submit the classified task.", {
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
        }),
        maxSteps: 8,
      })
    ).output;
    kase.set("intake", intake);

    // P1 Bootstrap (code)
    const commands = await ctx.activity("bootstrap.commands", { repo: "." }, async () => detectCommands(sb.root, cfg.commands), { effect: "pure" });
    kase.set("commands", commands);
    const baseline = commands.test
      ? await ctx.activity("bootstrap.baseline", { command: commands.test }, async () => {
          const r = await sb.exec(commands.test!);
          return { exit_code: r.exit_code, output: redact(tail(r.stdout + r.stderr, 3000)) };
        }, { effect: "sandbox" })
      : { exit_code: 0, output: "(no test command detected)" };
    kase.set("baseline", baseline);
    const map = await ctx.activity("bootstrap.repo_map", null, async () => repoMap(sb.root), { effect: "pure" });
    const preexisting = await ctx.activity("bootstrap.test_files", null, async () => listFiles(sb.root).filter(isTestPath), { effect: "pure" });
    await ctx.activity("bootstrap.exclude_harness_dir", null, async () => {
      // Keep run state out of diffs and commits.
      await sb.exec("[ -d .git ] && (grep -qx '.harness/' .git/info/exclude 2>/dev/null || echo '.harness/' >> .git/info/exclude) || true");
      return true;
    }, { effect: "sandbox" });

    const context = [
      `Task:\n${cfg.task}`,
      `Intake:\n${JSON.stringify(intake, null, 2)}`,
      `Test command: ${commands.test ?? "(none detected)"}; baseline exit code ${baseline.exit_code}`,
      `Repository map:\n${map}`,
    ].join("\n\n");

    // P3 Specify comes first for bugs (E13: feedback loop before hypotheses).
    const needSpec = profile !== "fast" || intake.task_type === "bugfix";
    const specify = async () => {
      if (!needSpec || intake.task_type === "other") return undefined;
      const mustFail = intake.task_type !== "refactor";
      const specHooks: Hooks = { beforeTool: (c) => onlyTestFiles(c, guard) };
      let input: string | ReturnType<typeof withFeedback> = `${context}\n\nWrite the executable spec now.`;
      for (let attempt = 1; attempt <= 2; attempt++) {
        const r = await runPhase<Spec>(ctx, {
          phase: "specify",
          ...main,
          system: P.SPECIFY,
          input,
          tools: tools(false),
          submit: submitTool("submit_spec", "Submit the spec tests and the command that runs only them.", {
            properties: { test_files: strArr, command: { type: "string" }, rationale: { type: "string" } },
            required: ["test_files", "command", "rationale"],
          }),
          maxSteps: 20,
          hooks: specHooks,
        });
        const gate = await ctx.activity("gate.spec", { command: r.output.command, attempt }, async () => {
          const a = await sb.exec(r.output.command);
          const b = await sb.exec(r.output.command);
          return { first: a.exit_code, second: b.exit_code, output: redact(tail(a.stdout + a.stderr, 2500)) };
        }, { effect: "sandbox" });
        const deterministic = (gate.first === 0) === (gate.second === 0);
        const ok = deterministic && (mustFail ? gate.first !== 0 : gate.first === 0);
        ctx.emit("verify.result", { phase: "specify", gate: "spec", pass: ok, exit_codes: [gate.first, gate.second] });
        if (ok) {
          const spec = { ...r.output, gate: `exit ${gate.first} on unchanged code` };
          kase.set("spec", spec);
          return spec;
        }
        input = withFeedback(
          r.loop,
          `The spec gate failed: the command must ${mustFail ? "FAIL" : "PASS"} on the current code${deterministic ? "" : " and give the same result every run"}. Exit codes: ${gate.first}, ${gate.second}.\nOutput:\n${gate.output}\nFix the tests, then submit again.`,
        );
      }
      throw new PhaseFailed("specify", "could not produce a valid executable spec");
    };
    const localize = async () =>
      (
        await runPhase<Localization>(ctx, {
          phase: "localize",
          ...main,
          system: P.LOCALIZE,
          input: `${context}\n\nLocalize the change.`,
          tools: tools(true),
          submit: submitTool("submit_localization", "Submit ranked hypotheses with locations.", {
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
          }),
          maxSteps: 20,
        })
      ).output;

    let spec: Awaited<ReturnType<typeof specify>>;
    let loc: Localization;
    if (intake.task_type === "bugfix") {
      spec = await specify();
      loc = await localize();
    } else {
      loc = await localize();
      spec = await specify();
    }
    kase.set("localization", loc);

    // P4 Implement with gate + feedback (E9, E10 tamper guard)
    const protectedFiles = new Set([...preexisting, ...(spec?.test_files ?? [])].map(workspacePath));
    const implHooks: Hooks = { beforeTool: (c) => guardImplementation(c, protectedFiles, guard) };
    // Backstop reference: the work tree as the spec left it, pinned at refs/harnesskit/<run>/spec (null without git).
    const protectBase = await ctx.activity("protect.snapshot", null, async () => snapshotWorkspace(sb, `${runId}/spec`), { effect: "sandbox" });
    const implBase = `${context}\n\nLocalization:\n${JSON.stringify(loc, null, 2)}\n\n${spec ? `Executable spec: \`${spec.command}\` (currently ${spec.gate}). Make it pass.` : "No executable spec for this task."}`;
    let attempts = 0;
    let implSummary = "";
    const implement = async (initial: string) => {
      let input: string | Message[] = initial;
      for (let i = 0; i < maxVerify; i++) {
        attempts++;
        const r = await runPhase<{ summary: string }>(ctx, {
          phase: "implement",
          ...main,
          system: P.IMPLEMENT,
          input,
          tools: tools(false),
          submit: submitTool("submit_implementation", "Submit a summary of the change.", { properties: { summary: { type: "string" } }, required: ["summary"] }),
          maxSteps: 30,
          hooks: implHooks,
        });
        implSummary = r.output.summary;
        const g = await ctx.activity("gate.implementation", { attempt: attempts }, async () => {
          // Backstop first: protected tests must equal the spec snapshot, whatever changed them.
          // Changed ones are put back before the tests run, so the verdict is about the real tests.
          let tampered: ProtectedChange[] = [];
          if (protectBase) {
            const check = await checkProtectedUnchanged(sb, protectBase, protectedFiles);
            if (!check.ok) {
              tampered = check.changed;
              await restoreProtected(sb, protectBase, tampered);
            }
          }
          const none = { exit_code: 0, stdout: "", stderr: "" };
          const specRun = spec ? await sb.exec(spec.command) : none;
          const full = commands.test ? await sb.exec(commands.test) : none;
          const lint = commands.lint ? await sb.exec(commands.lint) : none;
          return {
            spec: specRun.exit_code,
            full: full.exit_code,
            lint: lint.exit_code,
            output: redact(tail([specRun.stdout, specRun.stderr, full.stdout, full.stderr, lint.stdout, lint.stderr].join("\n"), 3000)),
            tampered,
          };
        }, { effect: "sandbox" });
        const tampered = g.tampered ?? [];
        const pass = tampered.length === 0 && g.spec === 0 && (baseline.exit_code !== 0 || g.full === 0) && g.lint === 0;
        ctx.emit("verify.result", { phase: "implement", gate: "implementation", pass, exit_codes: { spec: g.spec, full: g.full, lint: g.lint }, ...(tampered.length ? { tampered } : {}) });
        if (pass) return;
        const tamperNote = tampered.length
          ? `Protected test files were changed (${tampered.map((t) => `${t.path}: ${t.status}`).join(", ")}). They have been restored to the spec version. Change the implementation, not the tests.\n`
          : "";
        input = withFeedback(r.loop, `${tamperNote}Verification failed (spec exit ${g.spec}, full suite exit ${g.full}, lint exit ${g.lint}).\nOutput:\n${g.output}\nFix the problem, then submit again.`);
      }
      throw new PhaseFailed("implement", `verification still failing after ${maxVerify} attempts`);
    };

    await implement(implBase);
    kase.set("implementation", { summary: implSummary, attempts });

    // P6 Review: fresh context, single-lens reviewers, count by diff size (E6)
    const reviews: NonNullable<CodingCase["reviews"]> = [];
    const rounds = profile === "fast" ? 0 : (cfg.reviewRounds ?? (profile === "elite" ? 2 : 1));
    for (let round = 1; round <= rounds; round++) {
      const diff = await ctx.activity("review.diff", { round }, async () => {
        const r = await sb.exec("git add -A -N . && git diff --stat && git diff");
        return redact(tail(r.stdout, 40_000));
      }, { effect: "sandbox" });
      const changed = (diff.match(/^[+-](?![+-])/gm) ?? []).length;
      const lenses: (keyof typeof P.LENSES)[] = ["skeptic", ...(changed >= 50 ? (["architect"] as const) : []), ...(changed >= 200 ? (["minimalist"] as const) : [])];
      const blocking: Issue[] = [];
      for (const lens of lenses) {
        const r = await runPhase<Review>(ctx, {
          phase: `review.${lens}`,
          model: cfg.models.reviewer ?? cfg.models.main,
          adapter: cfg.reviewerAdapter ?? cfg.adapter,
          system: `${P.REVIEW_BASE}\n\n${P.LENSES[lens]}`,
          input: [
            `Task:\n${cfg.task}`,
            `Author's intent: ${intake.intent}`,
            `Author's assumptions:\n- ${intake.assumptions.join("\n- ") || "(none)"}`,
            `Executable spec: ${spec ? `\`${spec.command}\` (passes now)` : "none"}`,
            `Author's summary: ${implSummary}`,
            `Diff:\n${diff}`,
          ].join("\n\n"),
          tools: tools(true),
          submit: submitTool("submit_review", "Submit the review.", {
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
          }),
          maxSteps: 12,
          redact,
        });
        reviews.push({ round, lens, verdict: r.output.verdict, issues: r.output.issues });
        // Lead judgment (v0 rule): a blocking issue needs concrete evidence to count.
        blocking.push(...r.output.issues.filter((i) => i.severity === "blocking" && i.evidence.trim().length > 0));
      }
      kase.set("reviews", [...reviews]);
      if (blocking.length === 0) break;
      if (round === rounds) throw new PhaseFailed("review", `${blocking.length} blocking issue(s) unresolved after ${rounds} round(s)`);
      await implement(`${implBase}\n\nIndependent review found blocking issues. Address each one (or explain with evidence why it is wrong):\n${blocking.map((b, i) => `${i + 1}. [${b.location}] ${b.evidence}\n   options: ${b.options.join(" | ")}`).join("\n")}`);
      kase.set("implementation", { summary: implSummary, attempts });
    }

    // P7 Finalize: full suite, no debug probes, bug-first commits
    const final = await ctx.activity("finalize.verify", null, async () => {
      const r = commands.test ? await sb.exec(commands.test) : { exit_code: 0, stdout: "", stderr: "" };
      const probes = await sb.exec("git diff | grep -n '\\[DEBUG-' || true");
      return { exit_code: r.exit_code, probes: probes.stdout.trim() };
    }, { effect: "sandbox" });
    if (baseline.exit_code === 0 && final.exit_code !== 0) throw new PhaseFailed("finalize", "full test suite fails");
    if (final.probes) throw new PhaseFailed("finalize", `debug probes left in the diff:\n${final.probes}`);

    if (cfg.commit !== false) {
      const type = intake.task_type === "bugfix" ? "fix" : intake.task_type === "feature" ? "feat" : intake.task_type === "refactor" ? "refactor" : "chore";
      const plan: Array<{ tag: string; files: string[] | null; subject: string; body: string }> = [
        ...(intake.task_type === "bugfix" && spec ? [{ tag: "test", files: spec.test_files, subject: `test: reproduce ${intake.summary}`, body: spec.rationale }] : []),
        { tag: type, files: null, subject: `${type}: ${intake.summary}`, body: implSummary },
      ];
      // With gitHooks "run", a failing hook is a gate like any other: its output goes back to the model.
      for (let round = 1; ; round++) {
        commits.length = 0;
        let failed: Extract<CommitResult, { ok: false }> | undefined;
        for (const c of plan) {
          const r = await commit(ctx, sb, runId, c.tag, c.files, c.subject, c.tag === type ? implSummary : c.body, gitHooks, round, redact);
          if (!r.ok) {
            failed = r;
            break;
          }
          commits.push(r.sha);
        }
        if (!failed) break;
        ctx.emit("verify.result", { phase: "finalize", gate: "git_hooks", pass: false, exit_codes: { commit: failed.exit_code }, hooks: failed.hooks });
        if (failed.hooks.length === 0 || gitHooks === "skip") throw new PhaseFailed("finalize", `git commit failed:\n${failed.output}`);
        if (round > maxVerify) throw new PhaseFailed("finalize", `the repository's git hooks (${failed.hooks.join(", ")}) still reject the commit after ${round} attempts:\n${failed.output}`);
        await implement(
          `${implBase}\n\nThe change passed verification, but the repository's git hooks (${failed.hooks.join(", ")}) rejected the commit. Fix what they report; do not bypass or disable the hooks. Submit again when done.\nHook output:\n${failed.output}`,
        );
        kase.set("implementation", { summary: implSummary, attempts });
      }
    }
    kase.set("result", { outcome: "success", commits });
    ctx.emit("run.finished", { outcome: "success", commits });
    return { outcome: "success", runId, runDir, case: kase.data, commits };
  } catch (err) {
    if (err instanceof Crash) return { outcome: "crashed", runId, runDir, case: kase.data, commits };
    if (err instanceof UnknownOutcome) return { outcome: "suspended", reason: err.message, runId, runDir, case: kase.data, commits };
    if (err instanceof PhaseFailed) {
      kase.set("result", { outcome: "failed", reason: err.message, commits });
      ctx.emit("run.finished", { outcome: "failed", reason: err.message });
      return { outcome: "failed", reason: err.message, runId, runDir, case: kase.data, commits };
    }
    throw err;
  }
}

type CommitResult = { ok: true; sha: string } | { ok: false; exit_code: number; output: string; hooks: string[] };

/** Hooks git would run for `git commit`, honoring core.hooksPath. */
const COMMIT_HOOKS = `d="$(git config core.hooksPath || git rev-parse --git-path hooks)"; for h in pre-commit prepare-commit-msg commit-msg post-commit; do [ -x "$d/$h" ] && echo "$h"; done; true`;

/**
 * Idempotent commit: if a commit carrying this run's marker for `tag` exists, return it instead.
 * A failed commit is a result, not an exception, so the caller can treat hook failures as a gate.
 */
async function commit(ctx: DurableContext, sb: Sandbox, runId: string, tag: string, files: string[] | null, subject: string, body: string, gitHooks: "run" | "skip", round: number, redact: Redactor): Promise<CommitResult> {
  return ctx.activity<CommitResult>(`git.commit.${tag}`, { subject, files, ...(round > 1 ? { round } : {}) }, async () => {
    const marker = `Harness-Run: ${runId} (${tag})`;
    const prior = await sb.exec(`git log -n 20 --format=%H --fixed-strings --grep=${shellArg(marker)}`);
    const found = prior.stdout.trim().split("\n")[0];
    if (found) return { ok: true, sha: found };
    const add = files ? `git add -- ${files.map(shellArg).join(" ")}` : "git add -A -- .";
    const msg = [body.trim(), marker].filter(Boolean).join("\n\n");
    const skip = gitHooks === "skip" ? "-c core.hooksPath=/dev/null " : "";
    const r = await sb.exec(`${add} && git ${skip}commit -q -m ${shellArg(subject)} -m ${shellArg(msg)}`);
    if (r.exit_code !== 0) {
      const hooks = gitHooks === "run" ? (await sb.exec(COMMIT_HOOKS)).stdout.split("\n").filter(Boolean) : [];
      return { ok: false, exit_code: r.exit_code, output: redact(tail(`${r.stdout}\n${r.stderr}`.trim(), 4000)), hooks };
    }
    return { ok: true, sha: (await sb.exec("git rev-parse HEAD")).stdout.trim() };
  }, { effect: "sandbox" });
}

/*
 * Hook guards (E10). Layer (a): inspect each tool call before it runs,
 * including a best-effort parse of shell commands (tools/shell.ts). They give
 * the model an immediate, specific denial, but parsing cannot be complete.
 * Layer (b), the guarantee: `checkProtectedUnchanged` at every implementation
 * gate compares protected files with the post-spec snapshot, whatever tool
 * (or external agent) changed them.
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

