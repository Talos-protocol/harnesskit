/**
 * Statistics for eval results (design doc 06 §6).
 * Pure functions, no dependencies; unit-tested in test/evals.test.ts.
 */

const Z95 = 1.959963984540054;

/** Wilson score interval for a binomial proportion (95% by default). */
export function wilson(successes: number, n: number, z = Z95): [number, number] | null {
  if (n <= 0) return null;
  const p = successes / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return [round(Math.max(0, centre - half)), round(Math.min(1, centre + half))];
}

/** n choose k as a float (exact enough for the trial counts evals use). */
export function choose(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return r;
}

/**
 * Unbiased pass@k for one task with c passes out of n trials (Chen et al. 2021):
 * the probability that at least one of k sampled trials passes.
 */
export function passAtK(n: number, c: number, k: number): number {
  if (k > n) throw new RangeError(`pass@${k} needs at least ${k} trials (have ${n})`);
  if (n - c < k) return 1;
  return 1 - choose(n - c, k) / choose(n, k);
}

/** pass^k for one task: the probability that k sampled trials ALL pass (reliability, τ-bench). */
export function passHatK(n: number, c: number, k: number): number {
  if (k > n) throw new RangeError(`pass^${k} needs at least ${k} trials (have ${n})`);
  return choose(c, k) / choose(n, k);
}

/** Mean over tasks of a per-task estimator; `ks` limited to k <= trials. */
export function perTaskMean(perTask: { n: number; c: number }[], k: number, f: (n: number, c: number, k: number) => number): number | null {
  const usable = perTask.filter((t) => t.n >= k);
  if (usable.length === 0 || usable.length !== perTask.length) return null;
  return round(usable.reduce((s, t) => s + f(t.n, t.c, k), 0) / usable.length);
}

export function mean(xs: number[]): number | null {
  return xs.length ? round(xs.reduce((a, b) => a + b, 0) / xs.length) : null;
}

export function percentile(xs: number[], p: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[i]!;
}

/** Precision / recall / accuracy with the raw confusion counts. `null` when undefined (0/0). */
export function confusion(rows: { expected: boolean; predicted: boolean }[]) {
  let tp = 0, fp = 0, tn = 0, fn = 0;
  for (const r of rows) {
    if (r.expected && r.predicted) tp++;
    else if (!r.expected && r.predicted) fp++;
    else if (!r.expected && !r.predicted) tn++;
    else fn++;
  }
  const n = rows.length;
  return {
    n,
    tp, fp, tn, fn,
    precision: tp + fp ? round(tp / (tp + fp)) : null,
    recall: tp + fn ? round(tp / (tp + fn)) : null,
    accuracy: n ? round((tp + tn) / n) : null,
    accuracy_ci95: wilson(tp + tn, n),
  };
}

export function round(x: number, digits = 4): number {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

/** Deterministic 32-bit seed for (suite, task, trial). Model APIs are not seedable; this labels independent trials. */
export function trialSeed(...parts: (string | number)[]): number {
  let h = 2166136261;
  for (const ch of parts.join("\u0000")) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}
