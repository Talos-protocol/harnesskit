import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { costOf, type TokenUsage } from "./pricing.ts";
import type { GateEvent } from "./lift/types.ts";
import { readJournal } from "./util.ts";

/**
 * Trajectory metrics (design doc 06 §3 `trajectory` grader): computed from the
 * durable journals a run wrote, never from the harness's own account.
 */
export type TrajectoryMetrics = {
  journals: string[];
  steps: number;
  tool_calls: number;
  tool_errors: number;
  denied: number;
  gate_failures: number;
  usage: TokenUsage;
  usage_by_model: Record<string, TokenUsage>;
  cost_usd: number | null;
  cost_notes: string[];
};

/** All journal.jsonl files under `dir` (multi-agent runs nest child journals in worktrees). */
export function findJournals(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, depth: number) => {
    if (depth > 12 || !existsSync(d)) return;
    for (const name of readdirSync(d).sort()) {
      if (name === ".git" || name === "node_modules") continue;
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p, depth + 1);
      else if (name === "journal.jsonl") out.push(p);
    }
  };
  walk(dir, 0);
  return out;
}

const zero = (): TokenUsage => ({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 });

export function metricsOf(journals: string[], opts: { real_usage: boolean }): TrajectoryMetrics {
  const m: TrajectoryMetrics = { journals, steps: 0, tool_calls: 0, tool_errors: 0, denied: 0, gate_failures: 0, usage: zero(), usage_by_model: {}, cost_usd: null, cost_notes: [] };
  // Per-call cost reported by a gateway that bills per call (e.g. the Kaggle model proxy).
  const reported: Record<string, { usd: number; missing: boolean }> = {};
  for (const j of journals) {
    for (const e of readJournal(j)) {
      if (e.type === "model.response") {
        m.steps++;
        const u = e.data["usage"] as Partial<TokenUsage> | undefined;
        const model = String(e.data["model"] ?? "unknown");
        const acc = (m.usage_by_model[model] ??= zero());
        const rep = (reported[model] ??= { usd: 0, missing: false });
        const c = (u as { cost_usd?: unknown } | undefined)?.cost_usd;
        if (typeof c === "number" && Number.isFinite(c)) rep.usd += c;
        else rep.missing = true;
        for (const k of ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens"] as const) {
          const v = Number(u?.[k] ?? 0);
          acc[k] += v;
          m.usage[k] += v;
        }
      } else if (e.type === "tool.call") m.tool_calls++;
      else if (e.type === "tool.result" && e.data["is_error"] === true) {
        m.tool_errors++;
        if (String(e.data["content"]).startsWith("Denied:")) m.denied++;
      } else if (e.type === "verify.result" && e.data["pass"] === false) m.gate_failures++;
    }
  }
  if (opts.real_usage) {
    let total = 0;
    let known = true;
    for (const [model, u] of Object.entries(m.usage_by_model)) {
      const rep = reported[model];
      if (rep && !rep.missing) {
        total += rep.usd;
        m.cost_notes.push(`${model}: cost reported by the endpoint on every call`);
        continue;
      }
      const c = costOf(model, u);
      m.cost_notes.push(...c.notes);
      if (c.usd === null) known = false;
      else total += c.usd;
    }
    m.cost_usd = known ? Math.round(total * 1e6) / 1e6 : null;
  }
  return m;
}

/** Check verdicts from a journal, in order. */
export function gateEventsOf(journal: string): GateEvent[] {
  const out: GateEvent[] = [];
  for (const ev of readJournal(journal)) {
    if (ev.type !== "verify.result") continue;
    const d = ev.data;
    const detail = d["problems"] ?? d["exit_codes"] ?? d["tampered"];
    out.push({ phase: String(d["phase"] ?? ""), gate: String(d["gate"] ?? d["phase"] ?? "verify"), blocked: d["pass"] === false, ...(detail !== undefined ? { detail: JSON.stringify(detail).slice(0, 300) } : {}) });
  }
  return out;
}
