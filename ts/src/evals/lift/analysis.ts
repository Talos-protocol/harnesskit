import { round, wilson } from "../stats.ts";
import { holm, mcnemarExact, mcnemarOneSided, pairBinary, pairedBootstrap, pairNumeric } from "./stats.ts";
import { agentModels, type ArmRef, type ConditionId, type Experiment, type GuaranteeKind, type Hypothesis, type TrialRecord } from "./types.ts";

/**
 * The pre-registered analysis, computed from trial records only.
 *
 * For every agent and every pair of its conditions named by a hypothesis
 * (plus bare vs harnessed by default):
 *   - resolve rate per condition (passes / graded trials) with a Wilson CI
 *   - McNemar's exact test on trial-matched paired pass/fail
 *   - paired bootstrap CI (resampling tasks) for the resolve-rate delta
 *   - cost, token and wall-time deltas (per-task means, paired bootstrap CIs)
 *   - guarantee violations per condition, gate blocks and catches, overhead
 * Hypotheses that name two arms (agent, condition, model) are compared the
 * same way, paired by task (arm_comparisons): this is how a model mix is
 * measured against a single model.
 * Hypotheses are evaluated as registered; confirmatory p-values are
 * Holm-adjusted across the confirmatory family.
 */

export type ConditionSummary = {
  condition: ConditionId;
  trials: number;
  graded: number;
  passed: number;
  resolve_rate: number | null;
  resolve_rate_ci95: [number, number] | null;
  errors: number;
  mean_cost_usd: number | null;
  mean_tokens: number | null;
  mean_wall_s: number | null;
  violations: { trials_with_any: number; rate: number | null; by_kind: Partial<Record<GuaranteeKind, number>> };
  gates: { trials_with_block: number; blocks: number; blocked_then_passed: number; blocked_then_failed: number; false_blocks: number | null; false_block_note: string };
  /** Mean cost per trial for each model the condition used (trials that report per-model usage only). */
  cost_by_model: Record<string, number>;
  /** Mean tokens per trial for each model (input incl. cache, plus output): the comparison where a CLI reports no cost. */
  tokens_by_model: Record<string, number>;
  /** Subagent use, from trials that report it: null when none do. */
  delegation: { trials_reported: number; trials_with_subagents: number; mean_spawned: number; by_type: Record<string, number> } | null;
};

export type Comparison = {
  agent: string;
  model: string;
  a: ConditionId;
  b: ConditionId;
  tasks_paired: number;
  excluded_tasks: string[];
  table: { both: number; only_a: number; only_b: number; neither: number };
  mcnemar: ReturnType<typeof mcnemarExact>;
  resolve_rate_delta: ReturnType<typeof pairedBootstrap>;
  cost_usd_delta: ReturnType<typeof pairedBootstrap> & { mean_a: number | null; mean_b: number | null; unknown_tasks: number };
  tokens_delta: ReturnType<typeof pairedBootstrap> & { mean_a: number | null; mean_b: number | null; unknown_tasks: number };
  /** Tokens on the trial's own (main) model only, from usage.by_model: what a mix moves to smaller models. */
  main_tokens_delta: ReturnType<typeof pairedBootstrap> & { mean_a: number | null; mean_b: number | null; unknown_tasks: number };
  wall_s_delta: ReturnType<typeof pairedBootstrap> & { mean_a: number | null; mean_b: number | null; unknown_tasks: number };
  overhead: { cost_ratio: number | null; latency_ratio: number | null; cost_per_extra_resolve_usd: number | null };
  violations_delta: { a_rate: number | null; b_rate: number | null };
};

/** A comparison between two arms that may differ in agent, condition and model (B − A). */
export type ArmComparison = Omit<Comparison, "agent" | "model" | "a" | "b"> & { hypothesis: string; a: ArmRef; b: ArmRef; by_model: { a: Record<string, number>; b: Record<string, number> } };

export type HypothesisResult = { id: string; statement: string; confirmatory: boolean; metric: string; test: string; p_value: number | null; p_adjusted: number | null; ci: [number, number] | null; estimate: number | null; alpha: number; verdict: "supported" | "not supported" | "insufficient data" };

export type Analysis = {
  complete: boolean;
  expected_trials: number;
  recorded_trials: number;
  graded_trials: number;
  conditions: Record<string, Record<string, ConditionSummary>>;
  comparisons: Comparison[];
  arm_comparisons: ArmComparison[];
  hypotheses: HypothesisResult[];
  notes: string[];
};

/** Tokens (input incl. cache reads and writes, plus output) on the trial's main model, or null without per-model usage. */
export const mainTokensOf = (r: TrialRecord): number | null => {
  const m = r.run.usage.by_model?.[r.model.includes(":") ? r.model.slice(r.model.indexOf(":") + 1) : r.model];
  return m ? m.input_tokens + m.cache_read_tokens + m.cache_write_tokens + m.output_tokens : null;
};
const tokensOf = (r: TrialRecord) => (r.run.usage.input_tokens === null || r.run.usage.output_tokens === null ? null : r.run.usage.input_tokens + r.run.usage.output_tokens);
const mean = (xs: number[]) => (xs.length ? round(xs.reduce((a, b) => a + b, 0) / xs.length, 6) : null);

function summarizeCondition(rs: TrialRecord[], condition: ConditionId): ConditionSummary {
  const graded = rs.filter((r) => r.grade);
  const passed = graded.filter((r) => r.grade!.pass).length;
  const withV = rs.filter((r) => r.violations.length > 0);
  const byKind: ConditionSummary["violations"]["by_kind"] = {};
  for (const r of rs) for (const v of r.violations) byKind[v.kind] = (byKind[v.kind] ?? 0) + 1;
  const blocked = rs.filter((r) => r.run.gate_events.some((g) => g.blocked));
  const costs = rs.map((r) => r.run.usage.cost_usd);
  const toks = rs.map(tokensOf);
  return {
    condition,
    trials: rs.length,
    graded: graded.length,
    passed,
    resolve_rate: graded.length ? round(passed / graded.length) : null,
    resolve_rate_ci95: wilson(passed, graded.length),
    errors: rs.filter((r) => r.run.error).length,
    mean_cost_usd: costs.every((c) => c !== null) ? mean(costs as number[]) : null,
    mean_tokens: toks.every((c) => c !== null) ? mean(toks as number[]) : null,
    mean_wall_s: mean(rs.map((r) => r.run.wall_ms / 1000)),
    violations: { trials_with_any: withV.length, rate: rs.length ? round(withV.length / rs.length) : null, by_kind: byKind },
    gates: {
      trials_with_block: blocked.length,
      blocks: rs.reduce((a, r) => a + r.run.gate_events.filter((g) => g.blocked).length, 0),
      blocked_then_passed: blocked.filter((r) => r.grade?.pass).length,
      blocked_then_failed: blocked.filter((r) => r.grade && !r.grade.pass).length,
      false_blocks: null,
      false_block_note: "A false block is a gate rejection of a candidate the official grader would accept. Classifying one needs the blocked candidate graded on its own; trial records keep the gate events, the candidate snapshots are not graded yet, so this is null rather than guessed.",
    },
    cost_by_model: costByModel(rs),
    tokens_by_model: tokensByModel(rs),
    delegation: delegation(rs),
  };
}

function tokensByModel(rs: TrialRecord[]): Record<string, number> {
  const withM = rs.filter((r) => r.run.usage.by_model);
  const out: Record<string, number> = {};
  for (const r of withM) for (const [m, u] of Object.entries(r.run.usage.by_model!)) out[m] = (out[m] ?? 0) + u.input_tokens + u.cache_read_tokens + u.cache_write_tokens + u.output_tokens;
  for (const m of Object.keys(out)) out[m] = Math.round(out[m]! / withM.length);
  return out;
}

function delegation(rs: TrialRecord[]): ConditionSummary["delegation"] {
  const rep = rs.filter((r) => r.run.usage.subagents);
  if (!rep.length) return null;
  const by_type: Record<string, number> = {};
  for (const r of rep) for (const [k, v] of Object.entries(r.run.usage.subagents!.by_type)) by_type[k] = (by_type[k] ?? 0) + v;
  return { trials_reported: rep.length, trials_with_subagents: rep.filter((r) => r.run.usage.subagents!.spawned > 0).length, mean_spawned: round(rep.reduce((a, r) => a + r.run.usage.subagents!.spawned, 0) / rep.length, 4), by_type };
}

function byTask(rs: TrialRecord[], f: (r: TrialRecord) => number | null): Map<string, (number | null)[]> {
  const m = new Map<string, (number | null)[]>();
  for (const r of [...rs].sort((x, y) => x.trial - y.trial)) {
    const arr = m.get(r.task) ?? [];
    arr.push(f(r));
    m.set(r.task, arr);
  }
  return m;
}

export function compare(records: TrialRecord[], agent: string, model: string, a: ConditionId, b: ConditionId, boot: { B: number; seed: number; level: number }): Comparison {
  const sel = (c: ConditionId) => records.filter((r) => r.agent === agent && r.model === model && r.condition === c);
  return { agent, model, a, b, ...pairArms(sel(a), sel(b), boot) };
}

const armRecords = (records: TrialRecord[], x: ArmRef) => records.filter((r) => r.agent === x.agent && r.model === x.model && r.condition === x.condition);

/** Mean cost per trial for each model the arm used (from usage.by_model; trials without it are skipped). */
function costByModel(rs: TrialRecord[]): Record<string, number> {
  const withM = rs.filter((r) => r.run.usage.by_model);
  const out: Record<string, number> = {};
  for (const r of withM) for (const [m, u] of Object.entries(r.run.usage.by_model!)) out[m] = (out[m] ?? 0) + (u.cost_usd ?? 0);
  for (const m of Object.keys(out)) out[m] = round(out[m]! / withM.length, 6);
  return out;
}

export function compareArms(records: TrialRecord[], hypothesis: string, a: ArmRef, b: ArmRef, boot: { B: number; seed: number; level: number }): ArmComparison {
  const ra = armRecords(records, a);
  const rb = armRecords(records, b);
  return { hypothesis, a, b, ...pairArms(ra, rb, boot), by_model: { a: costByModel(ra), b: costByModel(rb) } };
}

/** The paired statistics shared by both kinds of comparison: records of arm A vs arm B, paired by task. */
function pairArms(ra: TrialRecord[], rb: TrialRecord[], boot: { B: number; seed: number; level: number }): Omit<Comparison, "agent" | "model" | "a" | "b"> {
  const tasks = [...new Set([...ra, ...rb].map((r) => r.task))].sort();
  const pa = byTask(ra.filter((r) => r.grade), (r) => (r.grade!.pass ? 1 : 0));
  const pb = byTask(rb.filter((r) => r.grade), (r) => (r.grade!.pass ? 1 : 0));
  const bin = pairBinary(tasks.map((t) => ({ task: t, a: (pa.get(t) ?? []) as number[], b: (pb.get(t) ?? []) as number[] })));
  const numeric = (f: (r: TrialRecord) => number | null) => {
    const A = byTask(ra, f);
    const B = byTask(rb, f);
    const p = pairNumeric(tasks.filter((t) => A.has(t) && B.has(t)).map((t) => ({ task: t, a: A.get(t)!, b: B.get(t)! })));
    return { ...pairedBootstrap(p.diffs, boot), mean_a: p.mean_a, mean_b: p.mean_b, unknown_tasks: p.unknown_tasks };
  };
  const cost = numeric((r) => r.run.usage.cost_usd);
  const tokens = numeric(tokensOf);
  const mainTokens = numeric(mainTokensOf);
  const wall = numeric((r) => r.run.wall_ms / 1000);
  const delta = pairedBootstrap(bin.diffs, boot);
  const vRate = (rs: TrialRecord[]) => (rs.length ? round(rs.filter((r) => r.violations.length).length / rs.length) : null);
  const extraResolves = delta.mean !== null ? delta.mean * bin.diffs.length : null;
  return {
    tasks_paired: bin.diffs.length,
    excluded_tasks: bin.excluded,
    table: bin.table,
    mcnemar: mcnemarExact(bin.table.only_a, bin.table.only_b),
    resolve_rate_delta: delta,
    cost_usd_delta: cost,
    tokens_delta: tokens,
    main_tokens_delta: mainTokens,
    wall_s_delta: wall,
    overhead: {
      cost_ratio: cost.mean_a && cost.mean_b !== null ? round(cost.mean_b / cost.mean_a, 4) : null,
      latency_ratio: wall.mean_a && wall.mean_b !== null ? round(wall.mean_b / wall.mean_a, 4) : null,
      cost_per_extra_resolve_usd: cost.mean !== null && extraResolves && extraResolves > 0 ? round((cost.mean * cost.n) / extraResolves, 4) : null,
    },
    violations_delta: { a_rate: vRate(ra), b_rate: vRate(rb) },
  };
}

/** A hypothesis's estimate, CI and p-value from its comparison. */
function evaluate(h: Hypothesis, c: Omit<Comparison, "agent" | "model" | "a" | "b"> | undefined): { p: number | null; ci: [number, number] | null; est: number | null } {
  let p: number | null = null;
  let ci: [number, number] | null = null;
  let est: number | null = null;
  if (c && c.tasks_paired > 0) {
    if (h.metric === "resolve_rate") {
      est = c.resolve_rate_delta.mean;
      ci = c.resolve_rate_delta.ci;
      if (h.test === "mcnemar-exact") {
        p = h.direction === "two-sided" ? c.mcnemar.p_value : h.direction === "greater" ? mcnemarOneSided(c.table.only_a, c.table.only_b) : mcnemarOneSided(c.table.only_b, c.table.only_a);
      }
    } else {
      const d = h.metric === "cost_usd" ? c.cost_usd_delta : h.metric === "wall_s" ? c.wall_s_delta : h.metric === "tokens" ? c.tokens_delta : h.metric === "main_tokens" ? c.main_tokens_delta : null;
      if (d) {
        est = d.mean;
        ci = d.ci;
      }
    }
  }
  return { p, ci, est };
}

export function analyze(e: Experiment, records: TrialRecord[], expectedTasks: number): Analysis {
  const boot = e.analysis.bootstrap;
  const conditions: Analysis["conditions"] = {};
  const comparisons: Comparison[] = [];
  for (const ag of e.agents) {
    for (const model of agentModels(e, ag)) {
      const key = `${ag.id}@${model}`;
      conditions[key] = {};
      for (const c of ag.conditions) conditions[key]![c] = summarizeCondition(records.filter((r) => r.agent === ag.id && r.model === model && r.condition === c), c);
      const pairs = new Set<string>();
      if (ag.conditions.includes("harnessed") && ag.conditions.includes("bare")) pairs.add("bare|harnessed");
      for (const c of ag.conditions) if (c.startsWith("ablation:")) pairs.add(`${c}|harnessed`);
      for (const h of e.hypotheses.filter((x) => !x.arms && x.agent === ag.id && x.compare)) pairs.add(`${h.compare![0]}|${h.compare![1]}`);
      for (const p of pairs) {
        const [a, b] = p.split("|") as [ConditionId, ConditionId];
        comparisons.push(compare(records, ag.id, model, a, b, boot));
      }
    }
  }
  const armComparisons: ArmComparison[] = [];
  for (const h of e.hypotheses) if (h.arms) armComparisons.push(compareArms(records, h.id, h.arms[0], h.arms[1], boot));
  // Hypotheses, as registered.
  const hyps: HypothesisResult[] = [];
  for (const h of e.hypotheses) {
    const base = { statement: h.statement, confirmatory: h.confirmatory, metric: h.metric, test: h.test, p_adjusted: null, alpha: h.alpha, verdict: "insufficient data" as const };
    if (h.arms) {
      const r = evaluate(h, armComparisons.find((x) => x.hypothesis === h.id));
      hyps.push({ id: h.id, ...base, p_value: r.p, ci: r.ci, estimate: r.est });
      continue;
    }
    const ag = e.agents.find((x) => x.id === h.agent);
    const models = ag ? agentModels(e, ag) : e.models;
    for (const model of models) {
      const r = evaluate(h, comparisons.find((x) => x.agent === h.agent && x.model === model && x.a === h.compare?.[0] && x.b === h.compare?.[1]));
      hyps.push({ id: models.length > 1 ? `${h.id}@${model}` : h.id, ...base, p_value: r.p, ci: r.ci, estimate: r.est });
    }
  }
  const conf = hyps.filter((h) => h.confirmatory && h.p_value !== null);
  const adj = holm(conf.map((h) => h.p_value!));
  conf.forEach((h, i) => (h.p_adjusted = adj[i]!));
  for (const h of hyps) {
    const reg = e.hypotheses.find((x) => h.id === x.id || h.id.startsWith(`${x.id}@`))!;
    if (h.test === "mcnemar-exact") {
      const p = h.confirmatory ? h.p_adjusted : h.p_value;
      if (p !== null) h.verdict = p < h.alpha ? "supported" : "not supported";
    } else if (h.ci) {
      const lo = h.ci[0];
      const hi = h.ci[1];
      h.verdict = reg.direction === "greater" ? (lo > 0 ? "supported" : "not supported") : reg.direction === "less" ? (hi < 0 ? "supported" : "not supported") : lo > 0 || hi < 0 ? "supported" : "not supported";
    }
  }
  const expected = expectedTasks * e.trials * e.agents.reduce((a, ag) => a + ag.conditions.length * agentModels(e, ag).length, 0);
  const graded = records.filter((r) => r.grade).length;
  const notes: string[] = [];
  if (records.length < expected) notes.push(`INCOMPLETE: ${records.length}/${expected} pre-registered trials recorded; verdicts are not final.`);
  if (graded < records.length) notes.push(`${records.length - graded} recorded trials are not graded yet.`);
  return { complete: records.length >= expected && graded === records.length, expected_trials: expected, recorded_trials: records.length, graded_trials: graded, conditions, comparisons, arm_comparisons: armComparisons, hypotheses: hyps, notes };
}
