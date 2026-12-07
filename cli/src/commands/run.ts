import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ModelAdapter } from "../../../ts/src/core/types.ts";
import type { SourceProvider } from "../../../ts/src/recipes/research/sources.ts";
import type { CommandContext, CommandSpec, FlagSpec } from "../lib/command.ts";
import { DEFAULT_MODELS, loadConfig, MODEL_REF, type HarnessKitConfig } from "../lib/config.ts";
import { ensureDriverAvailable, makeSandbox, resolveEnvironment } from "../lib/environment.ts";
import { CliError, EXIT, usageError } from "../lib/errors.ts";
import { fmtMs, oneLine, truncate } from "../lib/output.ts";
import { cliVersion, displayPath } from "../lib/paths.ts";
import { RunRenderer } from "../lib/render.ts";
import { INVOCATION_FILE, JournalTail, readJournal, summarize, type Invocation } from "../lib/runs.ts";

export const HARNESSES = ["coding", "triage", "research", "multi"] as const;
export type HarnessName = (typeof HARNESSES)[number];

/** Same flags as ts/src/cli.ts, plus progress options. */
export const RUN_FLAGS: FlagSpec[] = [
  { name: "repo", type: "string", valueName: "dir", description: "Repository to work in (research: the working dir).", default: "." },
  { name: "task", type: "string", valueName: "text", description: "coding: the task." },
  { name: "task-file", type: "string", valueName: "file", description: "coding: read the task from a file." },
  { name: "issue", type: "string", valueName: "file", description: "triage: the issue as JSON ({id, title, body, labels, state})." },
  { name: "tracker", type: "string", valueName: "file", description: "triage: local issue tracker JSON." },
  { name: "observability", type: "string", valueName: "file", description: "triage: observability fixture (metrics, logs, changes)." },
  { name: "question", type: "string", valueName: "text", description: "research: the question." },
  { name: "sources", type: "string", valueName: "file", description: "research: source corpus JSON. Without it: live web search (a key in BRAVE_API_KEY, TAVILY_API_KEY, EXA_API_KEY or SEARXNG_URL; order from harnesskit.json search.order)." },
  { name: "goal", type: "string", valueName: "text", description: "multi: the goal to decompose." },
  { name: "model", type: "string", valueName: "ref", description: "Main model (default: harnesskit.json models.main, else anthropic:claude-opus-5-5)." },
  { name: "reviewer", type: "string", valueName: "ref", description: "Reviewer model (default: models.reviewer, else anthropic:claude-sonnet-5-5)." },
  { name: "worker", type: "string", valueName: "ref", description: "Worker model (default: models.worker, else anthropic:claude-haiku-5-5)." },
  { name: "profile", type: "string", valueName: "name", description: "Harness profile.", choices: ["fast", "standard", "elite"], default: "standard" },
  { name: "run-id", type: "string", valueName: "id", description: "Run id. Re-running with the same id resumes the run from its journal." },
  { name: "cassette", type: "string", valueName: "file", description: "Record model I/O to, or replay it from, a cassette file." },
  { name: "cassette-mode", type: "string", valueName: "mode", description: "Cassette mode.", choices: ["live", "record", "replay"], default: "record" },
  { name: "no-commit", type: "boolean", description: "coding: leave the change uncommitted." },
  { name: "skip-git-hooks", type: "boolean", description: "coding: commit without running the repository's git hooks (they run by default; failures go back to the model)." },
  { name: "image", type: "string", valueName: "image", description: "coding, triage: run commands in the container sandbox with this OCI image (overrides harnesskit.json \"environment\")." },
  { name: "verbose", type: "boolean", description: "Also show model text, case-file updates and every activity." },
  { name: "crash-after", type: "string", valueName: "n", description: "Testing: simulate a crash after n journal appends (exits 75).", hidden: true },
];

/**
 * `run research` without --sources: the research recipe's web provider, with
 * harnesskit.json `search.order` (else HARNESSKIT_WEB_SEARCH, else provider
 * priority). Host mode (no key) has no host to hand in results here, so it is
 * a usage error that names the keys.
 */
export async function webSources(config: HarnessKitConfig | undefined, env: Record<string, string | undefined>): Promise<{ provider: SourceProvider; label: string }> {
  const { WebSourceProvider, SEARCH_PROVIDERS } = await import("../../../ts/src/recipes/research/web.ts");
  const provider = new WebSourceProvider({ env, ...(config?.search?.order ? { searchOrder: config.search.order } : {}) });
  const st = provider.searchStatus();
  if (st.mode === "host") {
    throw usageError(
      "harnesskit run research needs --sources, or a web search key for live search.",
      `Set one of ${SEARCH_PROVIDERS.map((p) => p.env).join(", ")} (order them with "search": {"order": [...]} in harnesskit.json), or pass a corpus JSON with --sources.`,
    );
  }
  return { provider, label: `web search: ${st.chain.filter((id) => id !== "host").join(" → ")}` };
}

export const run: CommandSpec = {
  name: "run",
  group: "runs",
  summary: "Run a harness with live progress",
  description: [
    "Runs a harness in-process and renders its journal live: phases, steps, tool calls,",
    "gate results and commits. Every step is journaled to .harness/runs/<id>/journal.jsonl,",
    "so a crashed or interrupted run resumes with `harnesskit runs resume <id>` (or by",
    "re-running the same command). Exit codes: 0 success, 1 failed, 75 crashed, 76 suspended.",
  ].join("\n"),
  args: [{ name: "harness", description: "Which harness to run.", required: true, choices: HARNESSES }],
  flags: RUN_FLAGS,
  examples: [
    { description: "Fix a bug (needs ANTHROPIC_API_KEY)", command: 'harnesskit run coding --repo . --task "add(2, 3) returns -1; fix it"' },
    { description: "Same, on another provider (needs OPENAI_API_KEY and GEMINI_API_KEY)", command: 'harnesskit run coding --task "..." --model openai:gpt-6.2-sol --reviewer gemini:gemini-4-hydrogen' },
    { description: "Record model I/O, then replay the run offline", command: 'harnesskit run coding --task "..." --cassette fix.cassette --cassette-mode record' },
    { description: "Triage an issue against a local tracker", command: "harnesskit run triage --repo . --issue issue.json --tracker tracker.json --observability obs.json" },
    { description: "Answer a question from a source corpus", command: 'harnesskit run research --question "..." --sources corpus.json' },
    { description: "Answer a question from the live web (needs a search key, e.g. BRAVE_API_KEY)", command: 'harnesskit run research --question "..."' },
    { description: "Split a goal across several coding agents", command: 'harnesskit run multi --repo . --goal "add CSV and JSON exporters"' },
  ],
  run: (ctx) => executeRun(ctx, ctx.args[0] as HarnessName, ctx.flags as Record<string, string | boolean | undefined>),
};

type Normalized = {
  outcome: "success" | "failed" | "crashed" | "suspended";
  reason?: string | undefined;
  runId: string;
  runDir: string;
  commits?: string[];
  decision?: unknown;
  integrationBranch?: string | undefined;
  report?: string | undefined;
  capsule?: string | undefined;
  pendingApproval?: string[] | undefined;
};

type Prepared = {
  runId: string;
  models: { main: string; reviewer: string; worker: string };
  baseDir: string;
  rows: [string, string][];
  start: () => Promise<Normalized>;
};

function s(flags: Record<string, string | boolean | undefined>, k: string): string | undefined {
  const v = flags[k];
  return typeof v === "string" && v !== "" ? v : undefined;
}

function readJsonFile(path: string, what: string): unknown {
  if (!existsSync(path)) throw new CliError(`${what} not found: ${path}`, { code: "file_missing" });
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new CliError(`${what} is not valid JSON (${path}): ${err instanceof Error ? err.message : String(err)}`, { code: "file_invalid" });
  }
}

function requireDir(path: string, what: string): void {
  if (!existsSync(path) || !statSync(path).isDirectory()) throw new CliError(`${what} is not a directory: ${path}`, { hint: "Pass --repo <dir>.", code: "file_missing" });
}

function requireGit(repo: string, why: string): void {
  if (!existsSync(join(repo, ".git"))) {
    throw new CliError(`${displayPath(repo)} is not a git repository; ${why}.`, { hint: `Run \`git init && git add -A && git commit -m init\` in ${displayPath(repo)} first.`, code: "not_git" });
  }
}

/**
 * Adapters for model refs (ts/src/adapters/index.ts). One ModelRouter serves every
 * role, and one cassette wraps it, so a mixed-provider run records into a single file.
 * Live runs fail here on an unknown provider or a missing key, before anything starts.
 */
function adapterFactory(flags: Record<string, string | boolean | undefined>, config: HarnessKitConfig | undefined) {
  const cassette = s(flags, "cassette") ? resolve(s(flags, "cassette")!) : undefined;
  const mode = (s(flags, "cassette-mode") ?? "record") as "live" | "record" | "replay";
  if (cassette && mode === "replay" && !existsSync(cassette)) {
    throw new CliError(`Cassette not found: ${cassette}`, { hint: "Record one first with --cassette-mode record.", code: "file_missing" });
  }
  const replay = !!cassette && mode === "replay";
  let router: import("../../../ts/src/adapters/index.ts").ModelRouter | undefined;
  let wrapped: ModelAdapter | undefined;
  return async (model: string): Promise<ModelAdapter> => {
    const reg = await import("../../../ts/src/adapters/index.ts");
    try {
      reg.parseModelRef(model);
      router ??= new reg.ModelRouter(config?.openaiCompatible ? { openaiCompatible: config.openaiCompatible } : {});
      if (!replay) await router.prepare(model);
    } catch (err) {
      if (err instanceof reg.UnknownProviderError) throw usageError(err.message, "Model refs look like anthropic:<id>, openai:<id>, gemini:<id> or openai-compatible:<profile>/<id> (cli/README.md).");
      if (err instanceof reg.MissingApiKeyError) {
        throw new CliError(err.message, { hint: "Export it for a live run, or replay a recording offline with --cassette <file> --cassette-mode replay.", code: "missing_api_key" });
      }
      throw usageError(err instanceof Error ? err.message : String(err));
    }
    if (!cassette) return router;
    if (!wrapped) {
      const { CassetteAdapter } = await import("../../../ts/src/adapters/cassette.ts");
      wrapped = new CassetteAdapter(replay ? null : router, cassette, mode);
    }
    return wrapped;
  };
}

async function prepare(ctx: CommandContext, harness: HarnessName, flags: Record<string, string | boolean | undefined>): Promise<Prepared> {
  const config = loadConfig(ctx.cwd)?.config;
  const models = {
    main: s(flags, "model") ?? config?.models.main ?? DEFAULT_MODELS.main,
    reviewer: s(flags, "reviewer") ?? config?.models.reviewer ?? DEFAULT_MODELS.reviewer,
    worker: s(flags, "worker") ?? config?.models.worker ?? DEFAULT_MODELS.worker,
  };
  for (const [role, ref] of Object.entries(models)) {
    if (!MODEL_REF.test(ref)) throw usageError(`Invalid --${role === "main" ? "model" : role} "${ref}".`, "Model refs look like <provider>:<model-id>, e.g. anthropic:claude-opus-5-5, openai:gpt-6.2-sol, gemini:gemini-4-hydrogen or openai-compatible:ollama/llama3.1:8b.");
  }
  const adapter = adapterFactory(flags, config);
  const profile = (s(flags, "profile") ?? "standard") as "fast" | "standard" | "elite";
  const runIdFlag = s(flags, "run-id");
  const crash = s(flags, "crash-after") ? { crashAfterAppends: Number(s(flags, "crash-after")) } : {};
  const repo = resolve(ctx.cwd, s(flags, "repo") ?? ".");
  const cassetteRow: [string, string][] = s(flags, "cassette") ? [["cassette", `${displayPath(resolve(s(flags, "cassette")!), ctx.cwd)} (${s(flags, "cassette-mode") ?? "record"})`]] : [];
  // Optional isolated driver from the repo's own environment definition (ADR-015): coding and triage take a sandbox.
  const isolated = () => {
    const choice = resolveEnvironment({ root: repo, config, image: s(flags, "image") });
    ensureDriverAvailable(choice);
    return choice.driver === "container" ? { sandbox: { sandbox: makeSandbox(repo, choice) }, rows: [["sandbox", choice.label]] as [string, string][] } : { sandbox: {}, rows: [] as [string, string][] };
  };
  const hostOnly: [string, string][] = s(flags, "image") || (config?.environment ?? "local") !== "local" ? [["sandbox", `local (the ${harness} harness has no container driver; the environment setting applies to coding and triage)`]] : [];

  if (harness === "coding") {
    requireDir(repo, "--repo");
    const taskFile = s(flags, "task-file");
    const task = s(flags, "task") ?? (taskFile ? readFileSync(resolve(ctx.cwd, taskFile), "utf8") : undefined);
    if (!task) throw usageError("harnesskit run coding needs --task or --task-file.", 'Example: harnesskit run coding --repo . --task "add(2, 3) returns -1; fix it"');
    if (flags["no-commit"] !== true) requireGit(repo, "the coding agent commits its work (or pass --no-commit)");
    const env = isolated();
    const mod = await import("../../../ts/src/harnesses/coding/index.ts");
    const runId = runIdFlag ?? mod.defaultRunId({ task, repo });
    const main = await adapter(models.main);
    const reviewer = await adapter(models.reviewer);
    return {
      runId,
      models,
      baseDir: repo,
      rows: [["repo", displayPath(repo, ctx.cwd)], ["task", truncate(oneLine(task), 90)], ["models", `main ${models.main} · reviewer ${models.reviewer}`], ...env.rows, ...cassetteRow],
      start: async () => {
        const out = await mod.runCodingAgent({ repo, task, models: { main: models.main, reviewer: models.reviewer }, adapter: main, reviewerAdapter: reviewer, profile, commit: flags["no-commit"] !== true, gitHooks: flags["skip-git-hooks"] === true ? "skip" : "run", runId, ...env.sandbox, ...crash });
        return { outcome: out.outcome, reason: out.reason, runId: out.runId, runDir: out.runDir, commits: out.commits };
      },
    };
  }

  if (harness === "triage") {
    requireDir(repo, "--repo");
    const issuePath = s(flags, "issue");
    const trackerPath = s(flags, "tracker");
    if (!issuePath || !trackerPath) throw usageError("harnesskit run triage needs --issue and --tracker.", "Example: harnesskit run triage --repo . --issue issue.json --tracker tracker.json");
    const issue = readJsonFile(resolve(ctx.cwd, issuePath), "--issue") as { id: string; title: string; body: string; labels: string[]; state: string };
    if (typeof issue?.id !== "string" || typeof issue.title !== "string") throw new CliError("--issue must be a JSON object with at least id and title.", { code: "file_invalid" });
    issue.body ??= "";
    issue.labels ??= [];
    issue.state ??= "open";
    const obs = s(flags, "observability") ? resolve(ctx.cwd, s(flags, "observability")!) : undefined;
    if (obs && !existsSync(obs)) throw new CliError(`--observability fixture not found: ${obs}`, { code: "file_missing" });
    const env = isolated();
    const mod = await import("../../../ts/src/harnesses/triage/index.ts");
    const runId = runIdFlag ?? mod.defaultRunId({ issue: issue as never });
    const main = await adapter(models.main);
    const worker = await adapter(models.worker);
    return {
      runId,
      models,
      baseDir: repo,
      rows: [["repo", displayPath(repo, ctx.cwd)], ["issue", `#${issue.id} ${truncate(oneLine(issue.title), 80)}`], ["models", `main ${models.main} · worker ${models.worker}`], ...env.rows, ...cassetteRow],
      start: async () => {
        const out = await mod.runTriageAgent({
          repo,
          issue: issue as never,
          trackerPath: resolve(ctx.cwd, trackerPath),
          ...(obs ? { observabilityFixture: obs } : {}),
          models: { main: models.main, worker: models.worker },
          adapter: main,
          workerAdapter: worker,
          profile,
          runId,
          ...env.sandbox,
          ...crash,
        });
        return {
          outcome: out.outcome,
          reason: out.reason,
          runId: out.runId,
          runDir: out.runDir,
          decision: out.decision,
          capsule: out.case.repro?.status === "yes" ? issue.id : undefined,
          pendingApproval: out.case.pending_approval,
        };
      },
    };
  }

  if (harness === "research") {
    const workdir = repo;
    const question = s(flags, "question");
    const sources = s(flags, "sources");
    if (!question) throw usageError("harnesskit run research needs --question.", 'Example: harnesskit run research --question "..." --sources corpus.json');
    let provider: SourceProvider;
    let sourcesLabel: string;
    if (sources) {
      const sourcesPath = resolve(ctx.cwd, sources);
      if (!existsSync(sourcesPath)) throw new CliError(`--sources corpus not found: ${sourcesPath}`, { code: "file_missing" });
      const { FixtureSources } = await import("../../../ts/src/harnesses/research/sources.ts");
      provider = new FixtureSources(sourcesPath);
      sourcesLabel = displayPath(sourcesPath, ctx.cwd);
    } else {
      ({ provider, label: sourcesLabel } = await webSources(config, process.env));
    }
    mkdirSync(workdir, { recursive: true });
    const mod = await import("../../../ts/src/harnesses/research/index.ts");
    const runId = runIdFlag ?? mod.defaultRunId({ question });
    const main = await adapter(models.main);
    const worker = await adapter(models.worker);
    return {
      runId,
      models,
      baseDir: workdir,
      rows: [["workdir", displayPath(workdir, ctx.cwd)], ["question", truncate(oneLine(question), 90)], ["sources", sourcesLabel], ["models", `main ${models.main} · worker ${models.worker}`], ...hostOnly, ...cassetteRow],
      start: async () => {
        const out = await mod.runResearchAgent({ workdir, question, sources: provider, models: { main: models.main, worker: models.worker }, adapter: main, workerAdapter: worker, profile, runId, ...crash });
        let report: string | undefined;
        if (out.report) {
          report = join(out.runDir, "report.md");
          writeFileSync(report, out.report);
        }
        return { outcome: out.outcome, reason: out.reason, runId: out.runId, runDir: out.runDir, report };
      },
    };
  }

  // multi
  requireDir(repo, "--repo");
  const goal = s(flags, "goal");
  if (!goal) throw usageError("harnesskit run multi needs --goal.", 'Example: harnesskit run multi --repo . --goal "add CSV and JSON exporters"');
  requireGit(repo, "the multi-agent harness gives each task its own git worktree");
  const mod = await import("../../../ts/src/harnesses/multi/index.ts");
  const runId = runIdFlag ?? mod.defaultRunId({ goal });
  const main = await adapter(models.main);
  const worker = await adapter(models.worker);
  return {
    runId,
    models,
    baseDir: repo,
    rows: [["repo", displayPath(repo, ctx.cwd)], ["goal", truncate(oneLine(goal), 90)], ["models", `main ${models.main} · reviewer ${models.reviewer} · worker ${models.worker}`], ...hostOnly, ...cassetteRow],
    start: async () => {
      const out = await mod.runMultiAgent({ repo, goal, models: { main: models.main, reviewer: models.reviewer, worker: models.worker }, adapter: main, workerAdapter: worker, taskProfile: profile, runId, ...crash });
      return { outcome: out.outcome, reason: out.reason, runId: out.runId, runDir: out.runDir, integrationBranch: out.integrationBranch };
    },
  };
}

const LABEL: Record<HarnessName, string> = { coding: "Coding Agent", triage: "Bug Triage", research: "Deep Research", multi: "Multi-Agent" };

/** Run (or resume) a harness and render its journal live. Shared by `run` and `runs resume`. */
export async function executeRun(ctx: CommandContext, harness: HarnessName, flags: Record<string, string | boolean | undefined>, opts: { resumeOf?: string } = {}): Promise<number> {
  const { ui } = ctx;
  const c = ui.c;
  const prep = await prepare(ctx, harness, flags);
  const runDir = join(prep.baseDir, ".harness", "runs", prep.runId);
  const journal = join(runDir, "journal.jsonl");
  const prior = readJournal(journal);
  const priorSummary = prior.length ? summarize(prep.runId, runDir, prior) : undefined;

  // Record how this run was started, so `runs resume <id>` can repeat it exactly.
  mkdirSync(runDir, { recursive: true });
  const invocation: Invocation = {
    cli: cliVersion(),
    harness,
    flags: Object.fromEntries(
      Object.entries(flags)
        .filter(([k, v]) => v !== undefined && !["help", "version", "json", "yes", "silent", "debug", "no-color", "cwd", "crash-after"].includes(k))
        .map(([k, v]) => [k, typeof v === "string" && ["repo", "task-file", "issue", "tracker", "observability", "sources", "cassette"].includes(k) ? resolve(ctx.cwd, v) : v]),
    ) as Record<string, string | boolean>,
    cwd: ctx.cwd,
    createdAt: new Date().toISOString(),
  };
  // Pin the resolved models: a resume must request exactly what the journal recorded.
  Object.assign(invocation.flags, { model: prep.models.main, reviewer: prep.models.reviewer, worker: prep.models.worker });
  if (!existsSync(join(runDir, INVOCATION_FILE)) || !opts.resumeOf) writeFileSync(join(runDir, INVOCATION_FILE), `${JSON.stringify(invocation, null, 2)}\n`);

  const renderer = new RunRenderer(ui, { verbose: flags["verbose"] === true });
  for (const e of prior) renderer.absorb(e);
  const tail = new JournalTail(journal);
  tail.read(); // skip what is already journaled
  const wallStart = Date.now();
  if (prior.length) renderer.setBase(wallStart);

  if (!ui.quiet) {
    ui.log(`${c.bold("▲ HarnessKit")} ${c.dim("·")} ${c.bold(LABEL[harness])}`);
    const rows: [string, string][] = [["run", `${prep.runId}${prior.length ? c.yellow(`  resuming · ${prior.length} events journaled`) : ""}`], ...prep.rows];
    if (priorSummary && priorSummary.status !== "incomplete") rows.push(["note", c.yellow(`already ${priorSummary.status}; replaying the journal`)]);
    ui.kv(rows);
    ui.log();
  }

  const drain = () => {
    for (const e of tail.read()) renderer.feed(e);
  };
  ui.spinner.start("starting", () => fmtMs(Date.now() - wallStart));
  const poll = setInterval(() => {
    drain();
    ui.spinner.update(renderer.statusText);
  }, 100);
  const onSigint = () => {
    clearInterval(poll);
    drain();
    ui.spinner.stop();
    ui.log();
    ui.warn(`Interrupted. The journal is intact; resume with ${c.cyan(`harnesskit runs resume ${prep.runId}`)}`);
    process.exit(EXIT.INTERRUPTED);
  };
  process.once("SIGINT", onSigint);

  let out: Normalized;
  try {
    out = await prep.start();
  } catch (err) {
    clearInterval(poll);
    drain();
    ui.spinner.stop();
    process.removeListener("SIGINT", onSigint);
    if (err instanceof CliError) throw err;
    const msg = err instanceof Error ? `${err.name !== "Error" ? `${err.name}: ` : ""}${err.message}` : String(err);
    const lastEvent = readJournal(journal).at(-1);
    const journaled = lastEvent?.type === "activity.failed";
    throw new CliError(`The ${harness} run stopped with an error: ${msg}`, {
      hint: journaled
        ? `The failure is journaled (${displayPath(journal, ctx.cwd)}), so resuming would replay it. Fix the cause, then start a fresh run with a new --run-id.`
        : `The journal is intact (${displayPath(journal, ctx.cwd)}). Fix the cause, then resume with \`harnesskit runs resume ${prep.runId}\`.`,
      code: "run_error",
    });
  }
  clearInterval(poll);
  drain();
  ui.spinner.stop();
  process.removeListener("SIGINT", onSigint);

  const code = out.outcome === "success" ? EXIT.OK : out.outcome === "crashed" ? EXIT.CRASHED : out.outcome === "suspended" ? EXIT.SUSPENDED : EXIT.FAILURE;
  const commits = (out.commits ?? []).map((sha) => ({ sha, subject: commitSubject(prep.baseDir, sha) }));

  if (ui.opts.json) {
    ui.json({
      outcome: out.outcome,
      reason: out.reason ?? null,
      exitCode: code,
      harness,
      runId: out.runId,
      runDir: out.runDir,
      journal,
      elapsedMs: Date.now() - wallStart,
      stats: renderer.stats,
      ...(out.commits ? { commits } : {}),
      ...(out.decision !== undefined ? { decision: out.decision } : {}),
      ...(out.integrationBranch ? { integrationBranch: out.integrationBranch } : {}),
      ...(out.report ? { report: out.report } : {}),
      ...(out.capsule ? { capsule: out.capsule } : {}),
      ...(out.pendingApproval?.length ? { pendingApproval: out.pendingApproval } : {}),
    });
    return code;
  }

  ui.log();
  const took = fmtMs(Date.now() - wallStart);
  const totals = c.dim(` · ${renderer.totals()}`);
  if (out.outcome === "success") ui.log(`${c.green("✓")} ${c.bold(c.green("Succeeded"))} in ${took}${totals}`);
  else if (out.outcome === "failed") ui.log(`${c.red("✗")} ${c.bold(c.red("Failed"))} after ${took}${totals}\n  ${c.red(out.reason ?? "")}`);
  else if (out.outcome === "crashed") ui.log(`${c.yellow("▲")} ${c.bold(c.yellow("Crashed"))} after ${took}${totals}`);
  else ui.log(`${c.yellow("‖")} ${c.bold(c.yellow("Suspended"))} after ${took}${totals}\n  ${c.yellow(out.reason ?? "")}`);
  ui.log();

  const rows: [string, string][] = [["run dir", displayPath(out.runDir, ctx.cwd)], ["journal", displayPath(journal, ctx.cwd)]];
  if (commits.length) commits.forEach((cm, i) => rows.push([i === 0 ? "commits" : "", `${c.yellow(cm.sha.slice(0, 7))} ${cm.subject}`]));
  else if (out.commits && out.outcome === "success") rows.push(["commits", c.dim("none (--no-commit)")]);
  if (out.decision) {
    const d = out.decision as { category?: string; state?: string; severity?: string; component?: string; duplicate_of?: string };
    rows.push(["decision", [d.category, d.state, d.severity, d.component && `component ${d.component}`, d.duplicate_of && `duplicate of #${d.duplicate_of}`].filter(Boolean).join(" · ")]);
  }
  if (out.capsule) rows.push(["repro", `harnesskit repro run ${out.capsule}`]);
  for (const p of out.pendingApproval ?? []) rows.push(["approval", c.yellow(p)]);
  if (out.integrationBranch) rows.push(["branch", out.integrationBranch]);
  if (out.report) rows.push(["report", displayPath(out.report, ctx.cwd)]);
  ui.kv(rows);

  if (out.outcome === "crashed") ui.hint(`The journal is intact. Resume with ${c.cyan(`harnesskit runs resume ${out.runId}`)}`);
  else if (out.outcome === "suspended") ui.hint(`An external side effect may or may not have happened. Check it, then inspect with ${c.cyan(`harnesskit runs show ${out.runId}`)} (approval signals are not built yet).`);
  else if (out.outcome === "failed") ui.hint(`See the full timeline with ${c.cyan(`harnesskit runs show ${out.runId}`)}`);
  return code;
}

function commitSubject(repo: string, sha: string): string {
  try {
    return execFileSync("git", ["log", "-1", "--format=%s", sha], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}
