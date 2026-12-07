import latest from "@/data/evals-latest.json";

/**
 * Typed access to evals/results/latest.json (synced into src/data/). Every
 * number the site shows from it is wrapped in a data-claim-source pointing at
 * the repo file, which `pnpm verify` checks against the source.
 */

export const EVALS_FILE = "evals/results/latest.json";

export type Confusion = {
  n: number;
  tp: number;
  fp: number;
  tn: number;
  fn: number;
  /** Null when nothing was flagged (no positives predicted), so precision is undefined. */
  precision: number | null;
  recall: number;
  accuracy: number;
  accuracy_ci95: [number, number];
};

export type ComponentResult = {
  id: string;
  title: string;
  component: string;
  fixtures: string;
  positive?: string;
  notes: string[];
  metrics: Record<string, unknown>;
  failures?: { id: string; category?: string; expected?: string; got?: string; note?: string }[];
};

export type SanityRun = {
  summary: { tasks: number; runs: number; passed: number; pass_rate: number; pass_rate_ci95: [number, number]; mean_score: number };
  expected: string;
  ok: boolean;
  command: string;
  date: string;
  git_sha: string;
};

export type Suite = {
  id: string;
  version: string;
  harness: string;
  grader: string;
  tasks: number;
  splits: { dev: number; test: number };
  not_built: string[];
  sanity: { oracle: SanityRun; null: SanityRun };
  models: { model: string; status: string; command: string }[];
};

type Latest = {
  generated_at: string;
  provenance: { git_sha: string; git_dirty: boolean; spec_version: string; date: string; node_version: string; platform: string; command: string };
  honesty: string[];
  components: { provenance: { git_sha: string; date: string; command: string; adapter: string }; results: ComponentResult[] };
  suites: Suite[];
  not_built: string[];
};

export const evals = latest as unknown as Latest;

/** JSON pointer source for a path inside latest.json. */
export const src = (pointer: string) => `${EVALS_FILE}#${pointer}`;

export function componentIndex(id: string): number {
  const i = evals.components.results.findIndex((r) => r.id === id);
  if (i < 0) throw new Error(`no component eval ${id} in ${EVALS_FILE}`);
  return i;
}

export function component(id: string) {
  const i = componentIndex(id);
  return { i, result: evals.components.results[i], base: `/components/results/${i}` };
}

export function suiteIndex(id: string): number {
  const i = evals.suites.findIndex((s) => s.id === id);
  if (i < 0) throw new Error(`no suite ${id} in ${EVALS_FILE}`);
  return i;
}

export function suite(id: string) {
  const i = suiteIndex(id);
  return { i, suite: evals.suites[i], base: `/suites/${i}` };
}

/** The confusion-matrix rows shown in the L2 table, in README order. */
export const L2_ROWS: { id: string; key: string; label: string; note?: string }[] = [
  { id: "triage.grounding_gate", key: "main", label: "triage.grounding_gate" },
  { id: "triage.dedup_fingerprint", key: "candidate@0.25", label: "triage.dedup_fingerprint", note: "@0.25 (candidates)" },
  { id: "triage.dedup_fingerprint", key: "auto_duplicate@0.9", label: "triage.dedup_fingerprint", note: "@0.9 (auto-duplicate)" },
  { id: "research.quote_fidelity", key: "main", label: "research.quote_fidelity", note: "quote labels" },
  { id: "research.claim_support", key: "main", label: "research.claim_support", note: "claim-support labels" },
  { id: "coding.code_edit_protection", key: "main", label: "coding.code_edit_protection" },
  { id: "multi.validate_dag", key: "main", label: "multi.validate_dag" },
  { id: "multi.ownership_globs", key: "main", label: "multi.ownership_globs" },
  { id: "hooks.tamper_bypass_matrix", key: "main", label: "hooks.tamper_bypass_matrix" },
];

export function confusion(id: string, key: string): { m: Confusion; pointer: string } {
  const { result, base } = component(id);
  const m = result.metrics[key] as Confusion | undefined;
  if (!m) throw new Error(`no metrics ${key} for ${id}`);
  return { m, pointer: `${base}/metrics/${pointerKey(key)}` };
}

/** Escape a key for an RFC 6901 pointer segment. */
export function pointerKey(key: string): string {
  return key.replace(/~/g, "~0").replace(/\//g, "~1");
}

/** 0.6923 → "69.2%". 1 → "100%". */
export function pct(x: number, digits = 1): string {
  const v = x * 100;
  const s = v.toFixed(digits);
  return `${s.endsWith(".0") ? s.slice(0, -2) : s}%`;
}

/** Benchmark ids used with data-benchmark-id (see site/harness/lib/inputs.ts). */
export const benchmarkId = {
  component: (id: string) => id,
  sanity: (suiteId: string, mode: "oracle" | "null") => `${suiteId}/sanity/${mode}`,
  model: (suiteId: string, model: string) => `${suiteId}/${model}`,
};

export const shortSha = (sha: string) => sha.slice(0, 7);
export const day = (iso: string) => iso.slice(0, 10);
