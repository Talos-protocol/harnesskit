import type { EnvFingerprint } from "./probe.ts";

/**
 * Environment drift between two fingerprints (design doc 11 §3).
 *
 * Severities, in the order they are reported:
 *   code       the commit or the uncommitted changes differ
 *   toolchain  runtime, package-manager or declared toolchain versions differ
 *   deps       a lockfile was added, removed or changed
 *   platform   OS, arch, kernel, locale, sandbox driver/image or env definitions differ
 */
export type DriftSeverity = "code" | "toolchain" | "deps" | "platform";
export const DRIFT_SEVERITIES: readonly DriftSeverity[] = ["code", "toolchain", "deps", "platform"];

export type Drift = {
  severity: DriftSeverity;
  /** Dotted fingerprint key, e.g. `runtimes.node`, `lockfiles.pnpm-lock.yaml`, `git.commit`. */
  key: string;
  from: string | null;
  to: string | null;
  /** Human-readable, e.g. `node 22.11.0 → 24.10.0`. */
  message: string;
};

type Partial2<T> = { [K in keyof T]?: T[K] | null | undefined };
type AnyFp = Partial2<EnvFingerprint> | null | undefined;

const NONE = "(none)";
const show = (v: string | null | undefined) => (v === null || v === undefined || v === "" ? NONE : v);
const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : NONE);

/** Structured list of drifts from `a` (recorded) to `b` (current). Empty when identical. */
export function diffFingerprints(a: AnyFp, b: AnyFp): Drift[] {
  const A = a ?? {};
  const B = b ?? {};
  const out: Drift[] = [];
  const add = (severity: DriftSeverity, key: string, from: string | null | undefined, to: string | null | undefined, message: string) =>
    out.push({ severity, key, from: from ?? null, to: to ?? null, message });

  // code
  const ga = A.git ?? null;
  const gb = B.git ?? null;
  if (!ga !== !gb) add("code", "git", ga ? short(ga.commit) : null, gb ? short(gb.commit) : null, `git repository ${ga ? short(ga.commit) : NONE} → ${gb ? short(gb.commit) : NONE}`);
  else if (ga && gb) {
    if (ga.commit !== gb.commit) add("code", "git.commit", ga.commit, gb.commit, `commit ${short(ga.commit)} → ${short(gb.commit)}`);
    if (ga.dirty !== gb.dirty) {
      add("code", "git.dirty", ga.dirty ? "dirty" : "clean", gb.dirty ? "dirty" : "clean", `working tree ${ga.dirty ? "dirty" : "clean"} → ${gb.dirty ? "dirty" : "clean"}`);
    } else if (ga.dirty && ga.diff_sha256 !== gb.diff_sha256) {
      add("code", "git.diff_sha256", ga.diff_sha256, gb.diff_sha256, `uncommitted changes differ (diff ${short(ga.diff_sha256)} → ${short(gb.diff_sha256)})`);
    }
  }

  // toolchain
  versions("toolchain", "runtimes", A.runtimes, B.runtimes, (k, f, t) => `${k} ${show(f)} → ${show(t)}`);
  versions("toolchain", "package_managers", A.package_managers, B.package_managers, (k, f, t) => `${k} ${show(f)} → ${show(t)}`);
  versions("toolchain", "declared", A.declared, B.declared, (k, f, t) => `declared ${k} ${show(f)} → ${show(t)}`);

  // deps
  const la = A.lockfiles ?? {};
  const lb = B.lockfiles ?? {};
  for (const k of keys(la, lb)) {
    const f = la[k] ?? null;
    const t = lb[k] ?? null;
    if (f === t) continue;
    add("deps", `lockfiles.${k}`, f, t, `${k} ${f === null ? "added" : t === null ? "removed" : "changed"}`);
  }

  // platform
  const pa = A.platform ?? { os: null, arch: null, kernel: null };
  const pb = B.platform ?? { os: null, arch: null, kernel: null };
  for (const k of ["os", "arch", "kernel"] as const) {
    if ((pa[k] ?? null) !== (pb[k] ?? null)) add("platform", `platform.${k}`, pa[k], pb[k], `${k} ${show(pa[k])} → ${show(pb[k])}`);
  }
  const ca = A.locale ?? { tz: null, lang: null, lc_all: null };
  const cb = B.locale ?? { tz: null, lang: null, lc_all: null };
  for (const [k, label] of [["tz", "TZ"], ["lang", "LANG"], ["lc_all", "LC_ALL"]] as const) {
    if ((ca[k] ?? null) !== (cb[k] ?? null)) add("platform", `locale.${k}`, ca[k], cb[k], `${label} ${show(ca[k])} → ${show(cb[k])}`);
  }
  const sa = A.sandbox ?? { driver: "local", image: null };
  const sb = B.sandbox ?? { driver: "local", image: null };
  if (sa.driver !== sb.driver) add("platform", "sandbox.driver", sa.driver, sb.driver, `driver ${sa.driver} → ${sb.driver}`);
  if ((sa.image ?? null) !== (sb.image ?? null)) add("platform", "sandbox.image", sa.image, sb.image, `image ${show(sa.image)} → ${show(sb.image)}`);
  const da = A.definitions ?? { devcontainer: null, dockerfile: null };
  const db = B.definitions ?? { devcontainer: null, dockerfile: null };
  for (const k of ["devcontainer", "dockerfile"] as const) {
    const f = da[k] ?? null;
    const t = db[k] ?? null;
    if ((f?.sha256 ?? null) === (t?.sha256 ?? null) && (f?.path ?? null) === (t?.path ?? null)) continue;
    const name = t?.path ?? f?.path ?? k;
    add("platform", `definitions.${k}`, f?.sha256 ?? null, t?.sha256 ?? null, `${name} ${f === null ? "added" : t === null ? "removed" : "changed"}`);
  }
  if ((A.schema ?? null) !== (B.schema ?? null)) add("platform", "schema", A.schema, B.schema, `fingerprint schema ${show(A.schema)} → ${show(B.schema)}`);

  const order = (s: DriftSeverity) => DRIFT_SEVERITIES.indexOf(s);
  return out.map((d, i) => ({ d, i })).sort((x, y) => order(x.d.severity) - order(y.d.severity) || x.i - y.i).map((x) => x.d);

  function versions(severity: DriftSeverity, group: string, ra: Record<string, string | null> | null | undefined, rb: Record<string, string | null> | null | undefined, msg: (k: string, f: string | null, t: string | null) => string) {
    const x = ra ?? {};
    const y = rb ?? {};
    for (const k of keys(x, y)) {
      const f = x[k] ?? null;
      const t = y[k] ?? null;
      if (f !== t) add(severity, `${group}.${k}`, f, t, msg(k, f, t));
    }
  }
}

function keys(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
}

/** Drift counts per severity, for summaries. */
export function driftSummary(drifts: Drift[]): Record<DriftSeverity, number> {
  const out = { code: 0, toolchain: 0, deps: 0, platform: 0 };
  for (const d of drifts) out[d.severity]++;
  return out;
}

export type ReproVerdict = "reproduces" | "fixed" | "env-drift" | "flaky";

/**
 * Verdict for re-running a repro capsule:
 *   reproduces  every run failed with the recorded signature
 *   flaky       some runs did; or none did although nothing drifted (same code, same env)
 *   env-drift   none did, and the toolchain, dependencies or platform drifted: the change
 *               in outcome cannot be credited to the code
 *   fixed       none did, and only the code drifted
 * `drifts` is null when the capsule predates environment fingerprints (drift unknown):
 * a capsule that stops reproducing is then reported as fixed, with that caveat.
 */
export function reproVerdict(reproducing: number, runs: number, drifts: Drift[] | null): ReproVerdict {
  if (runs > 0 && reproducing === runs) return "reproduces";
  if (reproducing > 0) return "flaky";
  if (drifts === null) return "fixed";
  if (drifts.some((d) => d.severity !== "code")) return "env-drift";
  return drifts.length ? "fixed" : "flaky";
}
