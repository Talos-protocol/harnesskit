/**
 * Paired statistics for harness-lift experiments (design doc 06 §6).
 * Pure functions, no dependencies; unit-tested in test/lift.test.ts.
 *
 * The unit of pairing is the TASK: every task runs under both conditions with
 * the same model, so per-task differences cancel task difficulty.
 */
import { round } from "../stats.ts";

/** log(n!) via a running sum (exact enough for n in the thousands). */
function logFactorial(n: number): number {
  let s = 0;
  for (let i = 2; i <= n; i++) s += Math.log(i);
  return s;
}

/** P(X = k) for X ~ Binomial(n, 1/2). */
function binomHalf(n: number, k: number): number {
  return Math.exp(logFactorial(n) - logFactorial(k) - logFactorial(n - k) - n * Math.LN2);
}

/**
 * McNemar's exact test on paired pass/fail outcomes.
 *   b = pairs where only the FIRST condition passed (e.g. bare pass, harnessed fail)
 *   c = pairs where only the SECOND condition passed
 * Under H0 the discordant pairs split Binomial(b + c, 1/2). Two-sided p-value =
 * min(1, 2 · P(X ≤ min(b, c))). Concordant pairs carry no information.
 */
export function mcnemarExact(b: number, c: number): { b: number; c: number; discordant: number; p_value: number; mid_p_value: number } {
  if (!Number.isInteger(b) || !Number.isInteger(c) || b < 0 || c < 0) throw new RangeError("mcnemarExact needs non-negative integer counts");
  const n = b + c;
  if (n === 0) return { b, c, discordant: 0, p_value: 1, mid_p_value: 1 };
  const k = Math.min(b, c);
  let tail = 0;
  for (let i = 0; i <= k; i++) tail += binomHalf(n, i);
  const p = Math.min(1, 2 * tail);
  // mid-p: subtract half the probability of the observed table (less conservative; reported alongside)
  const mid = Math.min(1, 2 * (tail - 0.5 * binomHalf(n, k)));
  return { b, c, discordant: n, p_value: round(p, 6), mid_p_value: round(mid, 6) };
}

/**
 * One-sided exact McNemar p-value for H1 "the second condition passes more often":
 * P(X <= b) with X ~ Binomial(b + c, 1/2), where b = only-first, c = only-second.
 */
export function mcnemarOneSided(b: number, c: number): number {
  const n = b + c;
  if (n === 0) return 1;
  let tail = 0;
  for (let i = 0; i <= b; i++) tail += binomHalf(n, i);
  return round(Math.min(1, tail), 6);
}

/** Deterministic PRNG for resampling (mulberry32). */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/**
 * Paired bootstrap over tasks: resample task indices with replacement B times
 * and take the mean of the per-task paired differences each time. Returns the
 * observed mean difference and a percentile CI. With several trials per task,
 * pass each task's mean outcome per condition (trials stay inside their task).
 */
export function pairedBootstrap(diffs: number[], opts: { B?: number; seed?: number; level?: number } = {}): { n: number; mean: number | null; ci: [number, number] | null; B: number; seed: number; level: number } {
  const B = opts.B ?? 10_000;
  const seed = opts.seed ?? 20261207;
  const level = opts.level ?? 0.95;
  const n = diffs.length;
  if (n === 0) return { n, mean: null, ci: null, B, seed, level };
  const mean = diffs.reduce((a, x) => a + x, 0) / n;
  const r = seeded(seed);
  const stats = new Array<number>(B);
  for (let b = 0; b < B; b++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += diffs[Math.floor(r() * n)]!;
    stats[b] = s / n;
  }
  stats.sort((x, y) => x - y);
  const a = (1 - level) / 2;
  return { n, mean: round(mean, 6), ci: [round(quantile(stats, a), 6), round(quantile(stats, 1 - a), 6)], B, seed, level };
}

/** Holm–Bonferroni adjusted p-values (same order as the input). */
export function holm(pvalues: number[]): number[] {
  const order = pvalues.map((p, i) => [p, i] as const).sort((x, y) => x[0] - y[0]);
  const m = pvalues.length;
  const adj = new Array<number>(m);
  let running = 0;
  order.forEach(([p, i], rank) => {
    running = Math.max(running, Math.min(1, (m - rank) * p));
    adj[i] = round(running, 6);
  });
  return adj;
}

export type PairedOutcome = { task: string; a: number[]; b: number[] };

/**
 * Pair two conditions' outcomes task by task.
 * `a`/`b`: per-task arrays of trial outcomes (1 pass, 0 fail, or a cost/latency number).
 * McNemar uses trial-matched pairs (trial i of A with trial i of B); the bootstrap
 * uses per-task means. Tasks missing from either condition are excluded and listed.
 */
export function pairBinary(rows: PairedOutcome[]) {
  let both = 0, onlyA = 0, onlyB = 0, neither = 0;
  const diffs: number[] = [];
  const excluded: string[] = [];
  for (const r of rows) {
    const k = Math.min(r.a.length, r.b.length);
    if (k === 0) {
      excluded.push(r.task);
      continue;
    }
    for (let i = 0; i < k; i++) {
      const x = r.a[i]! > 0;
      const y = r.b[i]! > 0;
      if (x && y) both++;
      else if (x) onlyA++;
      else if (y) onlyB++;
      else neither++;
    }
    const meanA = r.a.reduce((s, v) => s + v, 0) / r.a.length;
    const meanB = r.b.reduce((s, v) => s + v, 0) / r.b.length;
    diffs.push(meanB - meanA);
  }
  return { table: { both, only_a: onlyA, only_b: onlyB, neither }, diffs, excluded };
}

/** Per-task mean differences (B − A) of a numeric measure, skipping tasks where either side is unknown. */
export function pairNumeric(rows: { task: string; a: (number | null)[]; b: (number | null)[] }[]) {
  const diffs: number[] = [];
  const aMeans: number[] = [];
  const bMeans: number[] = [];
  let unknown = 0;
  for (const r of rows) {
    const a = r.a.filter((x): x is number => x !== null);
    const b = r.b.filter((x): x is number => x !== null);
    if (!a.length || !b.length || a.length !== r.a.length || b.length !== r.b.length) {
      unknown++;
      continue;
    }
    const ma = a.reduce((s, v) => s + v, 0) / a.length;
    const mb = b.reduce((s, v) => s + v, 0) / b.length;
    aMeans.push(ma);
    bMeans.push(mb);
    diffs.push(mb - ma);
  }
  const mean = (xs: number[]) => (xs.length ? round(xs.reduce((s, v) => s + v, 0) / xs.length, 6) : null);
  return { diffs, mean_a: mean(aMeans), mean_b: mean(bMeans), unknown_tasks: unknown };
}
