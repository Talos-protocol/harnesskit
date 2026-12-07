import type { ComponentsRun } from "./components/index.ts";
import type { Latest } from "./export.ts";
import type { SuiteRun, Summary } from "./runner.ts";

/** Human-readable rendering of a suite run, a components run, or latest.json. */
export function renderReport(data: SuiteRun | ComponentsRun | Latest): string {
  if ((data as Latest).schema === "harnesskit-evals/latest/0.1") return renderLatest(data as Latest);
  if ((data as ComponentsRun).kind === "components") return renderComponents(data as ComponentsRun);
  if ((data as SuiteRun).kind === "suite") return renderSuiteRun(data as SuiteRun);
  throw new Error("renderReport: not a HarnessKit eval result");
}

const pct = (x: number | null | undefined) => (x === null || x === undefined ? "n/a" : `${(x * 100).toFixed(1)}%`);
const ci = (c: [number, number] | null | undefined) => (c ? `[${pct(c[0])}, ${pct(c[1])}]` : "");
const fmt = (x: number | null | undefined, d = 2) => (x === null || x === undefined ? "n/a" : x.toFixed(d));

function prov(p: { git_sha: string | null; git_dirty: boolean | null; spec_version: string; date: string; node_version: string }): string {
  return `git ${p.git_sha?.slice(0, 12) ?? "unknown"}${p.git_dirty ? " (dirty)" : ""} · spec ${p.spec_version} · ${p.date} · node ${p.node_version}`;
}

function summaryLines(s: Summary): string[] {
  const lines = [
    `pass rate ${pct(s.pass_rate)} ${ci(s.pass_rate_ci95)} (${s.passed}/${s.runs} runs, ${s.tasks} tasks) · mean score ${fmt(s.mean_score, 3)}`,
    `mean steps ${fmt(s.mean_steps, 1)} · mean tool errors ${fmt(s.mean_tool_errors, 1)} · mean duration ${fmt((s.mean_duration_ms ?? 0) / 1000, 1)}s${s.harness_errors ? ` · harness errors ${s.harness_errors}` : ""}`,
  ];
  if (s.pass_at_k) lines.push(`pass@k ${Object.entries(s.pass_at_k).map(([k, v]) => `@${k}=${pct(v)}`).join(" ")} · pass^k ${Object.entries(s.pass_hat_k ?? {}).map(([k, v]) => `^${k}=${pct(v)}`).join(" ")}`);
  if (s.tokens) lines.push(`tokens in ${s.tokens.input} / out ${s.tokens.output} / cache r ${s.tokens.cache_read} w ${s.tokens.cache_write} · per run mean ${fmt(s.tokens.mean_per_run, 0)} p95 ${s.tokens.p95_per_run ?? "n/a"}`);
  if (s.cost_usd) lines.push(`cost ${s.cost_usd.total === null ? "n/a" : `$${s.cost_usd.total.toFixed(4)}`} · per run ${s.cost_usd.mean_per_run === null ? "n/a" : `$${s.cost_usd.mean_per_run.toFixed(4)}`} · per success ${s.cost_usd.per_successful_task === null ? "n/a" : `$${s.cost_usd.per_successful_task.toFixed(4)}`}${s.cost_usd.notes.length ? ` (${s.cost_usd.notes.join("; ")})` : ""}`);
  if (s.stopped_at_cost_cap) lines.push("stopped early at --max-cost-usd");
  return lines;
}

export function renderSuiteRun(r: SuiteRun): string {
  const head = r.is_sanity
    ? `${r.suite} v${r.suite_version} · SANITY RUN (${r.mode}) · validates graders, not a model score`
    : `${r.suite} v${r.suite_version} · model ${r.model} via ${r.adapter}`;
  const out = [head, `harness ${r.harness} · split ${r.split} · trials ${r.trials}`, ...summaryLines(r.summary), prov(r.provenance), ""];
  for (const t of r.tasks) {
    const trials = t.trials.map((x) => `${x.pass ? "PASS" : "fail"}(${fmt(x.score, 2)}${x.outcome !== "success" ? `, ${x.outcome}` : ""}${x.error ? ", error" : ""})`).join(" ");
    out.push(`  ${t.passes === t.trials.length ? "✓" : t.passes ? "~" : "✗"} ${t.id.padEnd(28)} [${t.split}] ${trials}`);
  }
  out.push("", `run dir: ${r.out_dir}`, `reproduce: ${r.provenance.command}`);
  if (r.not_built.length) out.push(`not built: ${r.not_built.join("; ")}`);
  return out.join("\n");
}

export function renderComponents(c: ComponentsRun): string {
  const out = ["L2 component evals (deterministic, no model calls)", prov(c.provenance), ""];
  for (const r of c.results) {
    out.push(`${r.id} — ${r.title}`);
    out.push(`  component: ${r.component}`);
    out.push(`  positive = ${r.positive}`);
    for (const [name, m] of Object.entries(r.metrics)) {
      const x = m as Record<string, unknown>;
      if (typeof x["n"] === "number" && "precision" in x) {
        out.push(`  ${name}: n=${x["n"]} tp=${x["tp"]} fp=${x["fp"]} tn=${x["tn"]} fn=${x["fn"]} · precision ${pct(x["precision"] as number | null)} · recall ${pct(x["recall"] as number | null)} · accuracy ${pct(x["accuracy"] as number | null)} ${ci(x["accuracy_ci95"] as [number, number] | null)}`);
      } else {
        out.push(`  ${name}: ${JSON.stringify(x)}`);
      }
    }
    for (const f of r.failures.slice(0, 20)) out.push(`    ✗ ${f.id} [${f.category}] expected ${f.expected}; got ${f.got}${f.note ? ` — ${f.note}` : ""}`);
    if (r.failures.length > 20) out.push(`    … ${r.failures.length - 20} more`);
    out.push(`  fixtures: ${r.fixtures}`, "");
  }
  return out.join("\n");
}

export function renderLatest(l: Latest): string {
  const out = [`HarnessKit evals — latest (${l.generated_at})`, prov(l.provenance), ""];
  out.push("Rules:", ...l.honesty.map((h) => `  - ${h}`), "");
  if (l.components) out.push(renderComponents(l.components), "");
  out.push("L3 task suites", "");
  for (const s of l.suites) {
    out.push(`${s.id} v${s.version} (${s.harness}, ${s.grader}) — ${s.tasks} tasks (dev ${s.splits.dev}, test ${s.splits.test})`);
    for (const [mode, r] of Object.entries(s.sanity)) {
      if (!r) {
        out.push(`  sanity ${mode}: not run`);
        continue;
      }
      out.push(`  sanity ${mode} (grader check, not a model score): ${pct(r.summary.pass_rate)} (${r.summary.passed}/${r.summary.runs}) · expected ${r.expected} · ${r.ok ? "OK" : "UNEXPECTED"}`);
    }
    for (const m of s.models) {
      if (m.status === "pending") out.push(`  ${m.model}: pending — run: ${m.command}`);
      else out.push(`  ${m.model}: ${pct(m.summary?.pass_rate)} ${ci(m.summary?.pass_rate_ci95)} (${m.summary?.passed}/${m.summary?.runs}) · ${m.results}`);
    }
    if (s.not_built.length) out.push(`  not built: ${s.not_built.join("; ")}`);
    out.push("");
  }
  if (l.not_built.length) out.push("Not built yet:", ...l.not_built.map((n) => `  - ${n}`));
  return out.join("\n");
}
