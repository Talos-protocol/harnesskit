import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Event } from "../../../ts/src/core/types.ts";
import type { CommandContext, CommandSpec } from "../lib/command.ts";
import { CliError, usageError } from "../lib/errors.ts";
import { fmtMs, fmtTokens, plural, truncate } from "../lib/output.ts";
import { displayPath } from "../lib/paths.ts";
import { describeEvent, RunRenderer } from "../lib/render.ts";
import { findRun, listRuns, readInvocation, readJournal, RUN_STATUSES, RUNS_DIR, summarize, type RunStatus, type RunSummary } from "../lib/runs.ts";
import { executeRun, HARNESSES, type HarnessName } from "./run.ts";
import { bool, str } from "./shared.ts";

function statusLabel(ctx: CommandContext, s: RunStatus): string {
  const c = ctx.ui.c;
  return { success: c.green("✓ success"), failed: c.red("✗ failed"), suspended: c.yellow("‖ suspended"), errored: c.red("! errored"), incomplete: c.yellow("◌ incomplete") }[s];
}

function when(iso: string | null): string {
  if (!iso) return "—";
  return iso.replace("T", " ").replace(/\.\d+Z$/, "").replace(/Z$/, "");
}

const ls: CommandSpec = {
  name: "ls",
  summary: "List runs in .harness/runs/",
  flags: [
    { name: "harness", type: "string", valueName: "name", description: "Only runs of this harness.", choices: HARNESSES },
    { name: "status", type: "string", valueName: "status", description: "Only runs with this status.", choices: RUN_STATUSES },
    { name: "limit", short: "n", type: "string", valueName: "n", description: "Show at most n runs (newest first)." },
  ],
  examples: [
    { description: "Runs in this project, newest first", command: "harnesskit runs ls" },
    { description: "Runs in another repo, as JSON", command: "harnesskit runs ls --cwd ../my-repo --json" },
    { description: "Runs that can be resumed", command: "harnesskit runs ls --status incomplete" },
  ],
  async run(ctx) {
    const { ui } = ctx;
    const c = ui.c;
    let runs = listRuns(ctx.cwd);
    const h = str(ctx, "harness");
    const st = str(ctx, "status");
    if (h) runs = runs.filter((r) => r.harness === h);
    if (st) runs = runs.filter((r) => r.status === st);
    const limit = str(ctx, "limit");
    if (limit) {
      const n = Number(limit);
      if (!Number.isInteger(n) || n < 1) throw usageError(`--limit must be a positive integer, got "${limit}".`);
      runs = runs.slice(0, n);
    }
    if (ui.opts.json) {
      ui.json({ runsDir: join(ctx.cwd, RUNS_DIR), runs });
      return 0;
    }
    if (!runs.length) {
      ui.log(`No runs in ${join(displayPath(ctx.cwd), RUNS_DIR)}/${h || st ? " matching the filters" : ""}.`);
      ui.hint("Start one with `harnesskit run <coding|triage|research|multi>`, or pass --cwd <repo>.");
      return 0;
    }
    ui.table(
      ["RUN", "HARNESS", "STATUS", "STARTED (UTC)", "DURATION", "STEPS", "TOOLS", "TOKENS"],
      runs.map((r) => [c.bold(r.id), r.harness, statusLabel(ctx, r.status), when(r.startedAt), fmtMs(r.durationMs), String(r.steps), String(r.toolCalls), fmtTokens(r.tokens.input + r.tokens.output)]),
    );
    const resumable = runs.filter((r) => r.resumable);
    ui.log();
    ui.log(c.dim(`${plural(runs.length, "run")} · details: harnesskit runs show <id>${resumable.length ? ` · ${resumable.length} resumable: harnesskit runs resume <id>` : ""}`));
    return 0;
  },
};

const RUN_ARG = { name: "id", description: "Run id, a unique prefix of one, or a path to its directory.", required: true };

const show: CommandSpec = {
  name: "show",
  summary: "Show a run's timeline from its journal",
  args: [RUN_ARG],
  flags: [
    { name: "all", short: "a", type: "boolean", description: "Include every event (activity, model.request and case.updated events are hidden by default)." },
    { name: "type", short: "t", type: "string", valueName: "prefix", description: "Only events whose type starts with <prefix> (e.g. tool, verify, phase)." },
    { name: "plan", type: "boolean", description: "Draw the run's plan DAG instead of the timeline (multi and research runs). With --json: the planToJson view model." },
  ],
  examples: [
    { description: "Timeline of a run", command: "harnesskit runs show coding-1a2b3c" },
    { description: "The plan DAG of a research or multi run, with node status, timing and the critical path", command: "harnesskit runs show research-1a2b3c --plan" },
    { description: "Only tool calls and results", command: "harnesskit runs show coding-1a2b3c --type tool" },
    { description: "Every event as JSON", command: "harnesskit runs show coding-1a2b3c --json" },
  ],
  async run(ctx) {
    const { ui } = ctx;
    const c = ui.c;
    const { id, dir } = findRun(ctx.cwd, ctx.args[0]!);
    const events = readJournal(join(dir, "journal.jsonl"));
    const sum = summarize(id, dir, events);
    const casePath = join(dir, "case.json");
    const kase = existsSync(casePath) ? (JSON.parse(readFileSync(casePath, "utf8")) as Record<string, unknown>) : undefined;
    if (bool(ctx, "plan")) return showPlan(ctx, sum, kase ?? caseFromJournal(events));
    const type = str(ctx, "type");
    const hidden = /^(activity\.|model\.request|case\.updated|step\.started)/;
    const shown = events.filter((e) => (type ? e.type.startsWith(type) : bool(ctx, "all") || !hidden.test(e.type)));
    if (ui.opts.json) {
      ui.json({ summary: sum, invocation: readInvocation(dir) ?? null, case: kase ?? null, events: shown });
      return 0;
    }
    header(ctx, sum);
    const t0 = Date.parse(events[0]?.ts ?? new Date().toISOString());
    const typeColor = (t: string) => (t.startsWith("verify") ? c.magenta(t) : t.startsWith("phase") || t.startsWith("run.") ? c.cyan(t) : t.startsWith("tool") ? c.blue(t) : c.dim(t));
    const width = Math.max(14, ...shown.map((e) => e.type.length));
    ui.log();
    ui.log(c.dim(`  ${"SEQ".padStart(4)}  ${"T+".padStart(7)}  ${"EVENT".padEnd(width)}  DETAIL`));
    for (const e of shown) {
      const detail = truncate(describeEvent(e), Math.max(20, ui.columns - width - 22));
      const bad = (e.type === "verify.result" && e.data["pass"] === false) || (e.type === "tool.result" && e.data["is_error"] === true) || e.type === "activity.failed";
      ui.log(`  ${c.dim(String(e.seq).padStart(4))}  ${c.dim(fmtMs(Date.parse(e.ts) - t0).padStart(7))}  ${typeColor(e.type.padEnd(width))}  ${bad ? c.red(detail) : detail}`);
    }
    if (shown.length < events.length) ui.log(c.dim(`\n  ${events.length - shown.length} events hidden; --all shows them`));
    if (kase) {
      ui.log();
      ui.kv([["case file", displayPath(casePath, ctx.cwd)], ["fields", Object.keys(kase).join(", ")]]);
    }
    return 0;
  },
};

/** The case file as the journal's `case.updated` events build it (for a run dir without case.json). */
function caseFromJournal(events: Event[]): Record<string, unknown> | undefined {
  const updates = events.filter((e) => e.type === "case.updated" && typeof e.data["field"] === "string");
  if (!updates.length) return undefined;
  return Object.fromEntries(updates.map((e) => [e.data["field"] as string, e.data["value"]]));
}

const PLAN_HARNESSES = ["multi", "research"];

/** `runs show <id> --plan`: the recipe's `planOf(case)` through orchestrate's renderPlan / planToJson. */
async function showPlan(ctx: CommandContext, sum: RunSummary, kase: Record<string, unknown> | undefined): Promise<number> {
  const { ui } = ctx;
  if (!PLAN_HARNESSES.includes(sum.harness)) {
    throw new CliError(`Run ${sum.id} is a ${sum.harness} run; it has no plan DAG. --plan works for multi and research runs.`, {
      hint: `See its timeline with \`harnesskit runs show ${sum.id}\`.`,
      code: "no_plan",
    });
  }
  // Loaded on demand, like serve: only --plan pays for the recipe modules.
  const view = kase
    ? sum.harness === "multi"
      ? (await import("../../../ts/src/recipes/multi/index.ts")).planOf(kase as never)
      : (await import("../../../ts/src/recipes/research/index.ts")).planOf(kase as never)
    : undefined;
  if (!view) {
    throw new CliError(`Run ${sum.id} has no accepted task plan yet${kase ? "" : " (no case file)"}.`, {
      hint: sum.status === "incomplete" ? `The plan appears once its decompose phase is accepted; follow it with \`harnesskit runs show ${sum.id}\`.` : `See its timeline with \`harnesskit runs show ${sum.id}\`.`,
      code: "no_plan",
    });
  }
  const { planToJson, renderPlan } = await import("../../../ts/src/orchestrate/index.ts");
  if (ui.opts.json) {
    ui.json(planToJson(view.plan, view.state, { catalog: view.catalog }));
    return 0;
  }
  header(ctx, sum);
  ui.log();
  ui.print(renderPlan(view.plan, view.state, { catalog: view.catalog, width: Math.min(ui.columns, 100), color: ui.opts.color }));
  return 0;
}

function header(ctx: CommandContext, sum: RunSummary): void {
  const { ui } = ctx;
  const c = ui.c;
  ui.log(`${c.bold(sum.id)}  ${statusLabel(ctx, sum.status)}${sum.reason ? c.dim(` · ${sum.reason}`) : ""}`);
  const rows: [string, string][] = [
    ["harness", [sum.harness, sum.version, sum.profile && `profile ${sum.profile}`].filter(Boolean).join(" · ")],
    ["started", `${when(sum.startedAt)} UTC · ${fmtMs(sum.durationMs)}`],
    ["totals", `${plural(sum.events, "event")} · ${plural(sum.phases, "phase")} · ${plural(sum.steps, "step")} · ${plural(sum.toolCalls, "tool call")} · ${fmtTokens(sum.tokens.input + sum.tokens.output)} tokens`],
  ];
  if (Object.keys(sum.models).length) rows.push(["models", Object.entries(sum.models).map(([k, v]) => `${k} ${v}`).join(" · ")]);
  if (sum.gates.length) rows.push(["gates", sum.gates.map((g) => (g.pass ? c.green(`✓ ${g.gate}`) : c.red(`✗ ${g.gate}`))).join("  ")]);
  rows.push(["journal", displayPath(join(sum.dir, "journal.jsonl"), ctx.cwd)]);
  ui.kv(rows);
}

const replay: CommandSpec = {
  name: "replay",
  summary: "Re-render a run's journal as its live progress log",
  description: "Feeds the journal through the same renderer `harnesskit run` uses. Nothing is re-executed.",
  args: [RUN_ARG],
  flags: [
    { name: "speed", type: "string", valueName: "x", description: "Replay at x times the recorded pace (0 = instant).", default: "0" },
    { name: "verbose", type: "boolean", description: "Also show model text, case-file updates and every activity." },
  ],
  examples: [
    { description: "Re-render a finished run", command: "harnesskit runs replay coding-1a2b3c" },
    { description: "Watch it at 4x the recorded pace", command: "harnesskit runs replay coding-1a2b3c --speed 4" },
  ],
  async run(ctx) {
    const { ui } = ctx;
    const c = ui.c;
    const { id, dir } = findRun(ctx.cwd, ctx.args[0]!);
    const events = readJournal(join(dir, "journal.jsonl"));
    const sum = summarize(id, dir, events);
    const speed = Number(str(ctx, "speed") ?? "0");
    if (!Number.isFinite(speed) || speed < 0) throw usageError(`--speed must be a number ≥ 0, got "${str(ctx, "speed")}".`);
    if (ui.opts.json) {
      ui.json({ summary: sum, events });
      return 0;
    }
    ui.log(`${c.bold("▲ HarnessKit")} ${c.dim("·")} replaying ${c.bold(id)} ${c.dim(`(${plural(events.length, "event")}, nothing re-executed)`)}\n`);
    const r = new RunRenderer(ui, { verbose: bool(ctx, "verbose") });
    const start = Date.now();
    if (speed > 0) ui.spinner.start("replaying", () => fmtMs((Date.now() - start) * speed));
    let prev: number | undefined;
    for (const e of events) {
      const t = Date.parse(e.ts);
      if (speed > 0 && prev !== undefined && t > prev) await sleep(Math.min(5000, (t - prev) / speed));
      prev = t;
      r.feed(e);
      ui.spinner.update(r.statusText);
    }
    ui.spinner.stop();
    ui.log();
    const took = fmtMs(sum.durationMs);
    const totals = c.dim(` · ${r.totals()}`);
    const line = {
      success: `${c.green("✓")} ${c.bold(c.green("Succeeded"))} in ${took}${totals}`,
      failed: `${c.red("✗")} ${c.bold(c.red("Failed"))} after ${took}${totals}${sum.reason ? `\n  ${c.red(sum.reason)}` : ""}`,
      suspended: `${c.yellow("‖")} ${c.bold(c.yellow("Suspended"))} after ${took}${totals}${sum.reason ? `\n  ${c.yellow(sum.reason)}` : ""}`,
      errored: `${c.red("!")} ${c.bold(c.red("Errored"))} after ${took}${totals}${sum.reason ? `\n  ${c.red(sum.reason)}` : ""}`,
      incomplete: `${c.yellow("◌")} ${c.bold(c.yellow("Incomplete"))} after ${took}${totals} ${c.dim("(crashed, interrupted or still running)")}`,
    }[sum.status];
    ui.log(line);
    if (sum.status === "incomplete" && sum.resumable) ui.hint(`Resume with ${c.cyan(`harnesskit runs resume ${id}`)}`);
    return 0;
  },
};

const resume: CommandSpec = {
  name: "resume",
  summary: "Resume a crashed or interrupted run from its journal",
  description: [
    "Re-runs the original `harnesskit run` invocation (saved in the run's invocation.json)",
    "with the same run id. Journaled steps are replayed, not re-executed; execution",
    "continues live from where the run stopped.",
  ].join("\n"),
  args: [RUN_ARG],
  flags: [{ name: "verbose", type: "boolean", description: "Also show model text, case-file updates and every activity." }],
  examples: [
    { description: "Resume after a crash (exit 75) or Ctrl-C", command: "harnesskit runs resume coding-1a2b3c" },
  ],
  async run(ctx) {
    const { id, dir } = findRun(ctx.cwd, ctx.args[0]!);
    const sum = summarize(id, dir, readJournal(join(dir, "journal.jsonl")));
    if (sum.status === "success" || sum.status === "failed") {
      throw new CliError(`Run ${id} already finished (${sum.status}); there is nothing to resume.`, { hint: `Re-render it with \`harnesskit runs replay ${id}\`.`, code: "run_finished" });
    }
    if (sum.status === "errored") {
      throw new CliError(`Run ${id} errored (${truncate(sum.reason ?? "", 120)}); the failure is journaled, so resuming would replay it.`, {
        hint: "Fix the cause, then start a fresh run (a new --run-id, or delete the run directory).",
        code: "run_errored",
      });
    }
    const inv = readInvocation(dir);
    if (!inv) {
      throw new CliError(`Run ${id} has no invocation.json, so its original arguments are unknown.`, {
        hint: `It was not started by \`harnesskit run\`. Re-run the original command with --run-id ${id} to resume it.`,
        code: "no_invocation",
      });
    }
    if (!HARNESSES.includes(inv.harness)) throw new CliError(`invocation.json names an unknown harness "${String(inv.harness)}".`, { code: "no_invocation" });
    const flags: Record<string, string | boolean | undefined> = { ...inv.flags, "run-id": id };
    if (bool(ctx, "verbose")) flags["verbose"] = true;
    return executeRun({ ...ctx, cwd: inv.cwd }, inv.harness as HarnessName, flags, { resumeOf: id });
  },
};

export const runs: CommandSpec = {
  name: "runs",
  group: "runs",
  summary: "Inspect, replay and resume harness runs",
  defaultSubcommand: "ls",
  subcommands: [ls, show, replay, resume],
  examples: [
    { description: "List runs", command: "harnesskit runs ls" },
    { description: "Resume a crashed run", command: "harnesskit runs resume coding-1a2b3c" },
  ],
};
