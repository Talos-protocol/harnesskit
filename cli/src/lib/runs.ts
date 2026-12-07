import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { Event } from "../../../ts/src/core/types.ts";
import { CliError } from "./errors.ts";
import { LineSplitter } from "./output.ts";

/**
 * Reading runs from `.harness/runs/<runId>/journal.jsonl` (design doc 12 §2).
 * The journal is the source of truth: status, timing and counts are derived
 * from it, never stored separately.
 */

export const RUNS_DIR = join(".harness", "runs");
export const INVOCATION_FILE = "invocation.json";

/**
 * success / failed: run.finished was journaled.
 * suspended: run.suspended (an external effect with an unknown outcome).
 * errored: the harness threw; the failure is journaled as activity.failed, so a
 *   resume would replay the same error (start a fresh run instead).
 * incomplete: the journal just stops (crash, kill, Ctrl-C, or still running): resumable.
 */
export type RunStatus = "success" | "failed" | "suspended" | "errored" | "incomplete";
export const RUN_STATUSES: RunStatus[] = ["success", "failed", "suspended", "errored", "incomplete"];

export type RunSummary = {
  id: string;
  dir: string;
  harness: string;
  version: string | null;
  profile: string | null;
  status: RunStatus;
  reason: string | null;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number;
  events: number;
  phases: number;
  steps: number;
  toolCalls: number;
  tokens: { input: number; output: number };
  gates: { gate: string; pass: boolean }[];
  models: Record<string, string>;
  resumable: boolean;
};

/** Read every complete event of a journal; a torn final line (a crash mid-write) is ignored. */
export function readJournal(path: string): Event[] {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split("\n").filter((l) => l.trim() !== "");
  const out: Event[] = [];
  for (const [i, line] of lines.entries()) {
    try {
      out.push(JSON.parse(line) as Event);
    } catch {
      if (i === lines.length - 1) break;
      throw new CliError(`Journal ${path} is corrupt at line ${i + 1}.`, { hint: "Only the final line may be torn; an earlier bad line means the file was edited.", code: "journal_corrupt" });
    }
  }
  return out;
}

/** Incrementally read new events appended to a journal (polling, no fs.watch). */
export class JournalTail {
  readonly path: string;
  private offset = 0;
  private readonly splitter = new LineSplitter();

  constructor(path: string) {
    this.path = path;
  }

  read(): Event[] {
    if (!existsSync(this.path)) return [];
    const fd = openSync(this.path, "r");
    try {
      const size = fstatSync(fd).size;
      if (size <= this.offset) return [];
      const buf = Buffer.alloc(size - this.offset);
      const n = readSync(fd, buf, 0, buf.length, this.offset);
      this.offset += n;
      const events: Event[] = [];
      for (const line of this.splitter.push(buf.subarray(0, n))) {
        if (!line.trim()) continue;
        try {
          events.push(JSON.parse(line) as Event);
        } catch {
          // A line is only ever appended whole and fsync'd; ignore anything unparsable.
        }
      }
      return events;
    } finally {
      closeSync(fd);
    }
  }
}

export function summarize(id: string, dir: string, events: Event[]): RunSummary {
  const started = events.find((e) => e.type === "run.started");
  const finished = [...events].reverse().find((e) => e.type === "run.finished");
  const suspended = [...events].reverse().find((e) => e.type === "run.suspended");
  const d = (started?.data ?? {}) as Record<string, unknown>;
  let status: RunStatus = "incomplete";
  let reason: string | null = null;
  if (finished) {
    status = finished.data["outcome"] === "success" ? "success" : "failed";
    reason = typeof finished.data["reason"] === "string" ? finished.data["reason"] : null;
  } else if (suspended) {
    status = "suspended";
    reason = `${String(suspended.data["reason"] ?? "suspended")}${suspended.data["name"] ? ` (${String(suspended.data["name"])})` : ""}`;
  } else if (events[events.length - 1]?.type === "activity.failed") {
    status = "errored";
    reason = String(events[events.length - 1]!.data["error"] ?? "error");
  }
  const first = events[0]?.ts ?? null;
  const last = events[events.length - 1]?.ts ?? null;
  const tokens = { input: 0, output: 0 };
  for (const e of events) {
    if (e.type !== "model.response") continue;
    const u = e.data["usage"] as { input_tokens?: number; output_tokens?: number } | undefined;
    tokens.input += u?.input_tokens ?? 0;
    tokens.output += u?.output_tokens ?? 0;
  }
  return {
    id,
    dir,
    harness: harnessName(String(d["harness"] ?? "unknown")),
    version: typeof d["version"] === "string" ? d["version"] : null,
    profile: typeof d["profile"] === "string" ? d["profile"] : null,
    status,
    reason,
    startedAt: first,
    endedAt: last,
    durationMs: first && last ? Date.parse(last) - Date.parse(first) : 0,
    events: events.length,
    phases: events.filter((e) => e.type === "phase.started").length,
    steps: events.filter((e) => e.type === "step.started").length,
    toolCalls: events.filter((e) => e.type === "tool.call").length,
    tokens,
    gates: events.filter((e) => e.type === "verify.result").map((e) => ({ gate: String(e.data["gate"] ?? e.data["phase"] ?? "gate"), pass: e.data["pass"] === true })),
    models: (d["models"] as Record<string, string> | undefined) ?? {},
    resumable: status === "incomplete" && existsSync(join(dir, INVOCATION_FILE)),
  };
}

/** Journal harness ids → the names `harnesskit run` takes. */
export function harnessName(h: string): string {
  return ({ "bug-triage": "triage", "deep-research": "research", "multi-agent": "multi" } as Record<string, string>)[h] ?? h;
}

export function runsRoot(cwd: string): string {
  return join(cwd, RUNS_DIR);
}

export function listRuns(cwd: string): RunSummary[] {
  const root = runsRoot(cwd);
  if (!existsSync(root)) return [];
  const out: RunSummary[] = [];
  for (const id of readdirSync(root)) {
    const dir = join(root, id);
    const journal = join(dir, "journal.jsonl");
    if (!statSync(dir).isDirectory() || !existsSync(journal)) continue;
    out.push(summarize(id, dir, readJournal(journal)));
  }
  return out.sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? "") || a.id.localeCompare(b.id));
}

/**
 * Find a run by exact id, unique id prefix, or path to its directory or journal.
 */
export function findRun(cwd: string, ref: string): { id: string; dir: string } {
  const asPath = resolve(cwd, ref);
  if (existsSync(asPath)) {
    const dir = statSync(asPath).isDirectory() ? asPath : resolve(asPath, "..");
    if (existsSync(join(dir, "journal.jsonl"))) return { id: basename(dir), dir };
  }
  const root = runsRoot(cwd);
  const ids = existsSync(root) ? readdirSync(root).filter((id) => existsSync(join(root, id, "journal.jsonl"))) : [];
  if (ids.includes(ref)) return { id: ref, dir: join(root, ref) };
  const matches = ids.filter((id) => id.startsWith(ref));
  if (matches.length === 1) return { id: matches[0]!, dir: join(root, matches[0]!) };
  if (matches.length > 1) {
    throw new CliError(`Run id "${ref}" is ambiguous: ${matches.slice(0, 5).join(", ")}${matches.length > 5 ? ", …" : ""}.`, { hint: "Type more of the id.", code: "run_ambiguous" });
  }
  throw new CliError(`No run "${ref}" in ${RUNS_DIR}/.`, {
    hint: ids.length ? "Run `harnesskit runs ls` to see runs here, or pass --cwd <dir> to look in another project." : `There are no runs under ${join(cwd, RUNS_DIR)}. Pass --cwd <repo> if the run happened elsewhere.`,
    code: "run_not_found",
  });
}

export type Invocation = {
  cli: string;
  harness: "coding" | "triage" | "research" | "multi";
  flags: Record<string, string | boolean>;
  cwd: string;
  createdAt: string;
};

export function readInvocation(dir: string): Invocation | undefined {
  const p = join(dir, INVOCATION_FILE);
  if (!existsSync(p)) return undefined;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as Invocation;
  } catch {
    return undefined;
  }
}
