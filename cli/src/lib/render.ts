import type { Event } from "../../../ts/src/core/types.ts";
import { fmtMs, fmtTokens, oneLine, plural, truncate, type Colors, type Ui } from "./output.ts";
import { harnessName } from "./runs.ts";

/**
 * Turns journal events into a compact, Vercel-style progress log:
 *
 *    0.0s  ● intake
 *    0.1s    › code_search  "export function add"
 *    0.2s    › submit_intake ✓
 *    0.2s  ✓ intake · 2 steps · 160ms
 *    1.4s  ✓ gate spec passed · exit 1,1
 *
 * The same renderer drives `run` (live, fed by tailing the journal),
 * `runs replay` and the timeline in `runs show`, so a finished run
 * re-renders exactly as it looked live.
 */

type Pending = { name: string; input: unknown; ts: string };

const QUIET_ACTIVITIES = /^(model\.call|tool:|clock\.now)/;
const SHOWN_ACTIVITIES = /^(git\.commit|capsule\.write|tracker\.|merge|worktree|bootstrap\.baseline)/;

export type RenderStats = {
  phases: number;
  steps: number;
  toolCalls: number;
  toolErrors: number;
  tokensIn: number;
  tokensOut: number;
  gatesPassed: number;
  gatesFailed: number;
};

export class RunRenderer {
  private readonly ui: Ui;
  private readonly verbose: boolean;
  private base: number | undefined;
  private lastTs: number | undefined;
  private phase = "";
  private phaseStart = 0;
  private phaseSteps = 0;
  private step = 0;
  private status = "starting";
  private readonly pending = new Map<string, Pending>();
  private readonly activities = new Map<string, string>();
  readonly stats: RenderStats = { phases: 0, steps: 0, toolCalls: 0, toolErrors: 0, tokensIn: 0, tokensOut: 0, gatesPassed: 0, gatesFailed: 0 };
  harness = "";
  models: Record<string, string> = {};
  finished: Record<string, unknown> | undefined;
  suspended: Record<string, unknown> | undefined;

  constructor(ui: Ui, opts: { verbose?: boolean } = {}) {
    this.ui = ui;
    this.verbose = opts.verbose === true;
  }

  private get c(): Colors {
    return this.ui.c;
  }

  /** Text for the spinner line: what the run is doing right now. */
  get statusText(): string {
    return this.status;
  }

  /** Milliseconds between the first and the last rendered event. */
  get elapsedMs(): number {
    return this.base !== undefined && this.lastTs !== undefined ? this.lastTs - this.base : 0;
  }

  /** Set the zero point for elapsed times (e.g. the moment a resume started). */
  setBase(ms: number): void {
    this.base = ms;
  }

  /** Update state from an event without printing (history before a resume). */
  absorb(e: Event): void {
    this.apply(e, false);
  }

  feed(e: Event): void {
    this.apply(e, true);
  }

  private line(ts: number, body: string): void {
    const t = this.base === undefined ? 0 : ts - this.base;
    this.ui.log(`${this.c.dim(fmtElapsed(t).padStart(7))}  ${body}`);
  }

  private fit(prefixLen: number, text: string): string {
    return truncate(text, Math.max(16, this.ui.columns - prefixLen - 12));
  }

  private apply(e: Event, show: boolean): void {
    const ts = Date.parse(e.ts);
    if (show && this.base === undefined) this.base = ts;
    if (show) this.lastTs = ts;
    const d = e.data;
    const c = this.c;
    const out = (body: string) => show && this.line(ts, body);

    switch (e.type) {
      case "run.started": {
        this.harness = harnessName(String(d["harness"] ?? ""));
        this.models = (d["models"] as Record<string, string>) ?? {};
        const bits = [`${this.harness}${d["version"] ? ` ${String(d["version"])}` : ""}`];
        if (d["profile"]) bits.push(`profile ${String(d["profile"])}`);
        if (d["sandbox"]) bits.push(`sandbox ${String(d["sandbox"])}`);
        if (d["env_hash"]) bits.push(`env ${String(d["env_hash"]).slice(0, 12)}`);
        out(`${c.bold("▲")} ${c.bold("run started")} ${c.dim(bits.join(" · "))}`);
        this.status = "starting";
        break;
      }
      case "phase.started": {
        this.phase = String(d["phase"]);
        this.phaseStart = ts;
        this.phaseSteps = 0;
        this.stats.phases++;
        this.status = this.phase;
        out(`${c.cyan("●")} ${c.bold(this.phase)}`);
        break;
      }
      case "step.started": {
        this.step = Number(d["step"] ?? 0) + 1;
        this.phaseSteps++;
        this.stats.steps++;
        this.status = `${this.phase} · step ${this.step} · thinking`;
        break;
      }
      case "model.response": {
        const u = d["usage"] as { input_tokens?: number; output_tokens?: number } | undefined;
        this.stats.tokensIn += u?.input_tokens ?? 0;
        this.stats.tokensOut += u?.output_tokens ?? 0;
        const stop = String(d["stop"] ?? "");
        if (stop === "refusal") out(`  ${c.yellow("▲")} ${c.yellow(`model refused (${String(d["model"] ?? "")})`)}`);
        else if (stop === "max_tokens") out(`  ${c.yellow("▲")} ${c.yellow("output hit max_tokens")}`);
        if (this.verbose && show) {
          const parts = (d["parts"] as { type: string; text?: string }[] | undefined) ?? [];
          const text = oneLine(parts.filter((p) => p.type === "text").map((p) => p.text ?? "").join(" "));
          if (text) out(`    ${c.dim(`“${this.fit(14, text)}”`)}`);
        }
        this.status = `${this.phase} · step ${this.step}`;
        break;
      }
      case "tool.call": {
        this.stats.toolCalls++;
        const name = String(d["name"]);
        this.pending.set(String(d["call_id"]), { name, input: d["input"], ts: e.ts });
        this.status = `${this.phase} · ${name}`;
        break;
      }
      case "tool.result": {
        const p = this.pending.get(String(d["call_id"]));
        this.pending.delete(String(d["call_id"]));
        const name = p?.name ?? "tool";
        const isError = d["is_error"] === true;
        if (isError) this.stats.toolErrors++;
        const content = String(d["content"] ?? "");
        const arg = name.startsWith("submit_") ? "" : brief(p?.input);
        const head = `  ${c.dim("›")} ${name}${arg ? `  ${c.dim(this.fit(name.length + 14, arg))}` : ""}`;
        if (!isError) out(`${head} ${c.green("✓")}`);
        else if (content.startsWith("Denied:")) out(`${head} ${c.yellow(`✗ denied: ${this.fit(name.length + arg.length + 30, oneLine(content.slice(7)))}`)}`);
        else out(`${head} ${c.red(`✗ ${this.fit(name.length + arg.length + 24, oneLine(content))}`)}`);
        this.status = `${this.phase} · step ${this.step}`;
        break;
      }
      case "activity.started": {
        const name = String(d["name"]);
        this.activities.set(String(d["key"]), name);
        if (!QUIET_ACTIVITIES.test(name)) this.status = `${this.phase ? `${this.phase} · ` : ""}${name}`;
        break;
      }
      case "activity.completed": {
        const name = this.activities.get(String(d["key"])) ?? "";
        this.activities.delete(String(d["key"]));
        if (QUIET_ACTIVITIES.test(name)) break;
        const res = d["result"] as { ok?: boolean; sha?: string; output?: string } | string | undefined;
        const sha = typeof res === "string" ? res : res?.ok ? res.sha : undefined;
        if (name.startsWith("git.commit") && sha) out(`  ${c.dim("›")} commit ${c.yellow(sha.slice(0, 7))}`);
        else if (name.startsWith("git.commit") && typeof res === "object" && res?.ok === false) out(`  ${c.dim("›")} commit ${c.red("✗ git hook failed")} ${c.dim("· output sent back to the model")}`);
        else if (name === "capsule.write") out(`  ${c.dim("›")} repro capsule written`);
        else if (SHOWN_ACTIVITIES.test(name) || this.verbose) out(`  ${c.dim("›")} ${c.dim(name)}${d["reconciled"] ? c.dim(" (reconciled)") : ""}`);
        break;
      }
      case "activity.failed": {
        const name = this.activities.get(String(d["key"])) ?? "activity";
        this.activities.delete(String(d["key"]));
        if (!QUIET_ACTIVITIES.test(name)) out(`  ${c.red("✗")} ${name}: ${c.red(this.fit(name.length + 16, oneLine(String(d["error"] ?? ""))))}`);
        break;
      }
      case "verify.result": {
        const pass = d["pass"] === true;
        pass ? this.stats.gatesPassed++ : this.stats.gatesFailed++;
        const gate = String(d["gate"] ?? d["phase"] ?? "gate");
        const detail = gateDetail(d);
        out(`${pass ? c.green("✓") : c.red("✗")} gate ${c.bold(gate)}${d["task"] ? ` ${c.dim(`(task ${String(d["task"])})`)}` : ""} ${pass ? c.green("passed") : c.red("failed")}${detail ? c.dim(` · ${detail}`) : ""}`);
        break;
      }
      case "phase.finished": {
        const phase = String(d["phase"]);
        const ok = d["outcome"] === "submitted";
        const steps = Number(d["steps"] ?? this.phaseSteps);
        const meta = c.dim(` · ${plural(steps, "step")} · ${fmtMs(ts - this.phaseStart)}`);
        out(ok ? `${c.green("✓")} ${phase}${meta}` : `${c.red("✗")} ${phase} ${c.red(String(d["outcome"]))}${meta}`);
        this.phase = "";
        this.status = "working";
        break;
      }
      case "budget.exceeded":
        out(`${c.yellow("▲")} ${c.yellow(`${String(d["kind"])} budget exceeded`)} ${c.dim(`${String(d["used"])}/${String(d["limit"])}`)}`);
        break;
      case "budget.warning":
        out(`${c.yellow("▲")} budget warning ${c.dim(oneLine(JSON.stringify(d)))}`);
        break;
      case "approval.requested":
        out(`${c.yellow("▲")} ${c.yellow("approval needed:")} ${String(d["action"] ?? "")}${d["severity"] ? ` ${String(d["severity"])}` : ""}${d["policy"] ? c.dim(` · ${String(d["policy"])}`) : ""}`);
        break;
      case "agent.delegated":
        out(`  ${c.dim("›")} delegated ${String(d["task"] ?? d["agent"] ?? "")}`);
        break;
      case "agent.returned": {
        const ok = d["outcome"] === "success";
        out(`  ${c.dim("›")} task ${c.bold(String(d["task"] ?? ""))} attempt ${String(d["attempt"] ?? 1)} ${ok ? c.green("✓ success") : c.red(`✗ ${String(d["outcome"])}`)}${(d["violations"] as unknown[] | undefined)?.length ? c.yellow(` · ${plural((d["violations"] as unknown[]).length, "violation")}`) : ""}`);
        break;
      }
      case "case.updated":
        if (this.verbose) out(`  ${c.dim("›")} ${c.dim(`case.${String(d["field"])} updated`)}`);
        break;
      case "run.suspended":
        this.suspended = d;
        out(`${c.yellow("‖")} ${c.yellow("suspended")} ${c.dim(`${String(d["reason"] ?? "")}${d["name"] ? ` · ${String(d["name"])}` : ""}`)}`);
        break;
      case "run.finished":
        this.finished = d;
        break;
      case "error":
        out(`${c.red("✗")} ${c.red(oneLine(String(d["message"] ?? JSON.stringify(d))))}`);
        break;
      default:
        if (this.verbose) out(c.dim(e.type));
    }
  }

  /** One-line totals: "6 phases · 14 steps · 11 tool calls · 2.1k tokens". */
  totals(): string {
    const s = this.stats;
    const parts = [plural(s.phases, "phase"), plural(s.steps, "step"), plural(s.toolCalls, "tool call")];
    if (s.tokensIn + s.tokensOut) parts.push(`${fmtTokens(s.tokensIn + s.tokensOut)} tokens`);
    return parts.join(" · ");
  }
}

function fmtElapsed(ms: number): string {
  if (ms < 60_000) return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
  return fmtMs(ms);
}

/** The most telling argument of a tool call, for one-line display. */
export function brief(input: unknown): string {
  if (input === null || input === undefined) return "";
  if (typeof input !== "object") return oneLine(String(input));
  const o = input as Record<string, unknown>;
  for (const k of ["path", "command", "query", "url", "metric", "dir", "issue_id", "id"]) {
    const v = o[k];
    if (typeof v === "string" && v) return k === "query" || /\s/.test(v) ? JSON.stringify(oneLine(v)) : v;
  }
  return oneLine(JSON.stringify(input));
}

function gateDetail(d: Record<string, unknown>): string {
  const codes = d["exit_codes"];
  if (Array.isArray(codes)) return `exit ${codes.join(",")}`;
  if (codes && typeof codes === "object") return Object.entries(codes as Record<string, unknown>).map(([k, v]) => `${k} ${String(v)}`).join(" · ");
  if (typeof d["exit_code"] === "number") return `exit ${d["exit_code"]}`;
  for (const k of ["problems", "failures"]) {
    const v = d[k];
    if (Array.isArray(v) && v.length) return `${plural(v.length, k === "problems" ? "problem" : "failure")}: ${truncate(oneLine(String(v[0])), 60)}`;
  }
  return "";
}

/** One-line description of any event, for the `runs show` timeline. */
export function describeEvent(e: Event): string {
  const d = e.data;
  const s = (k: string) => (d[k] === undefined ? "" : typeof d[k] === "string" ? (d[k] as string) : JSON.stringify(d[k]));
  switch (e.type) {
    case "run.started":
      return [harnessName(s("harness")), s("version"), d["profile"] ? `profile ${s("profile")}` : "", d["models"] ? Object.entries(d["models"] as Record<string, string>).map(([k, v]) => `${k}=${v}`).join(" ") : ""].filter(Boolean).join(" · ");
    case "phase.started":
      return s("phase");
    case "phase.finished":
      return `${s("phase")} → ${s("outcome")} (${s("steps")} steps)`;
    case "step.started":
      return `${s("phase")} step ${Number(d["step"] ?? 0) + 1}`;
    case "model.request":
      return `${s("phase")} request ${s("request_hash").slice(0, 12)}`;
    case "model.response": {
      const u = d["usage"] as { input_tokens?: number; output_tokens?: number } | undefined;
      const parts = (d["parts"] as { type: string; text?: string; name?: string }[] | undefined) ?? [];
      const calls = parts.filter((p) => p.type === "tool_call").map((p) => p.name);
      const text = oneLine(parts.filter((p) => p.type === "text").map((p) => p.text ?? "").join(" "));
      return `${s("stop")} · ${u?.input_tokens ?? 0}→${u?.output_tokens ?? 0} tok${calls.length ? ` · calls ${calls.join(", ")}` : ""}${text ? ` · “${truncate(text, 50)}”` : ""}`;
    }
    case "tool.call":
      return `${s("name")} ${brief(d["input"])}`;
    case "tool.result":
      return `${d["is_error"] ? "error: " : ""}${truncate(oneLine(s("content")), 80)}`;
    case "activity.started":
      return `${s("name")} [${s("effect")}] ${s("key")}`;
    case "activity.completed":
      return `${s("key")}${d["reconciled"] ? " (reconciled)" : ""}${typeof d["result"] === "string" ? ` → ${truncate(oneLine(d["result"]), 50)}` : ""}`;
    case "activity.failed":
      return `${s("key")} ${truncate(oneLine(s("error")), 70)}`;
    case "verify.result":
      return `${s("gate") || s("phase")} ${d["pass"] ? "pass" : "fail"} ${gateDetail(d)}`.trim();
    case "case.updated":
      return s("field");
    case "run.finished":
      return `${s("outcome")}${d["reason"] ? ` · ${s("reason")}` : ""}`;
    case "run.suspended":
      return `${s("reason")} ${s("name")}`.trim();
    default:
      return truncate(oneLine(JSON.stringify(d)), 90);
  }
}
