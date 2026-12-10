import type { ComponentResult, ComponentsRun } from "./components/index.ts";
import type { Latest } from "./export.ts";
import type { LiftResults } from "./lift/runner.ts";
import type { SuiteRun, Summary } from "./runner.ts";

/** Human-readable rendering of a suite run, a components run, a lift experiment, or latest.json. */
export function renderReport(data: SuiteRun | ComponentsRun | Latest | LiftResults): string {
  const schema = (data as { schema?: string }).schema ?? "";
  if (schema.startsWith("harnesskit-evals/latest/")) return renderLatest(data as Latest);
  if ((data as LiftResults).kind === "lift") return renderLift(data as LiftResults);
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

type ConfusionLike = { n: number; tp: number; fp: number; tn: number; fn: number; precision: number | null; recall: number | null; accuracy: number | null; accuracy_ci95: [number, number] | null };
const isConfusion = (x: unknown): x is ConfusionLike => typeof (x as ConfusionLike)?.n === "number" && "precision" in (x as object);

/** One row per (eval, metric): the held-out test number first, dev beside it. */
export function componentHeadline(c: Pick<ComponentsRun, "results" | "dev_results">): { id: string; metric: string; test: ConfusionLike | null; dev: ConfusionLike | null; delta: number | null; note?: string }[] {
  const rows: ReturnType<typeof componentHeadline> = [];
  const devById = new Map((c.dev_results ?? []).map((r) => [r.id, r]));
  const ids = [...new Set([...c.results.map((r) => r.id), ...(c.dev_results ?? []).map((r) => r.id)])];
  for (const id of ids) {
    const t = c.results.find((r) => r.id === id);
    const d = devById.get(id);
    if (id === "durable.crash_resume" && t) {
      const all = t.metrics["all"] as { positions?: number; recovered?: number } | undefined;
      rows.push({ id, metric: "recovered", test: null, dev: null, delta: null, note: `${all?.recovered}/${all?.positions} crash points recovered (exhaustive; no split)${t.sample ? `, sample: ${t.sample}` : ""}` });
      continue;
    }
    const names = [...new Set([...Object.keys(t?.metrics ?? {}), ...Object.keys(d?.metrics ?? {})])];
    for (const metric of names) {
      const tm = t?.metrics[metric];
      const dm = d?.metrics[metric];
      const test = isConfusion(tm) ? tm : null;
      const dev = isConfusion(dm) ? dm : null;
      if (!test && !dev) continue;
      rows.push({ id, metric, test, dev, delta: test?.accuracy != null && dev?.accuracy != null ? Math.round((test.accuracy - dev.accuracy) * 10000) / 10000 : null });
    }
  }
  return rows;
}

function renderResult(r: ComponentResult, out: string[]) {
  out.push(`${r.id} [${r.split ?? "unsplit"}${r.fixture_version ? ` v${r.fixture_version}` : ""}${r.frozen ? ", frozen" : ""}] — ${r.title}`);
  out.push(`  component: ${r.component}`);
  out.push(`  positive = ${r.positive}`);
  if (r.sample) out.push(`  SAMPLE: ${r.sample}`);
  for (const [name, m] of Object.entries(r.metrics)) {
    const x = m as Record<string, unknown>;
    if (isConfusion(x)) {
      out.push(`  ${name}: n=${x.n} tp=${x.tp} fp=${x.fp} tn=${x.tn} fn=${x.fn} · precision ${pct(x.precision)} · recall ${pct(x.recall)} · accuracy ${pct(x.accuracy)} ${ci(x.accuracy_ci95)}`);
    } else {
      out.push(`  ${name}: ${JSON.stringify(x)}`);
    }
  }
  for (const f of r.failures.slice(0, 20)) out.push(`    ✗ ${f.id} [${f.category}] expected ${f.expected}; got ${f.got}${f.note ? ` — ${f.note}` : ""}`);
  if (r.failures.length > 20) out.push(`    … ${r.failures.length - 20} more`);
  out.push(`  fixtures: ${r.fixtures}${r.fixtures_sha256 ? ` (sha256 ${r.fixtures_sha256.slice(0, 12)}…)` : ""}`, "");
}

export function renderComponents(c: ComponentsRun): string {
  const out = ["L2 component evals (deterministic, no model calls)", prov(c.provenance), ""];
  out.push("Headline: frozen held-out TEST split. DEV = fixtures seen while fixing (train-set numbers).", "");
  out.push(`  ${"eval".padEnd(30)} ${"metric".padEnd(26)} ${"test acc".padEnd(22)} ${"dev acc".padEnd(22)} Δ(test−dev)`);
  for (const h of componentHeadline(c)) {
    if (h.note) {
      out.push(`  ${h.id.padEnd(30)} ${h.metric.padEnd(26)} ${h.note}`);
      continue;
    }
    const cell = (m: ConfusionLike | null) => (m ? `${pct(m.accuracy)} (n=${m.n})` : "—");
    out.push(`  ${h.id.padEnd(30)} ${h.metric.padEnd(26)} ${cell(h.test).padEnd(22)} ${cell(h.dev).padEnd(22)} ${h.delta === null ? "" : `${h.delta >= 0 ? "+" : ""}${(h.delta * 100).toFixed(1)} pts`}`);
  }
  out.push("", "— test split (headline) —", "");
  for (const r of c.results) renderResult(r, out);
  if (c.dev_results?.length) {
    out.push("— dev split (seen during fixes) —", "");
    for (const r of c.dev_results) renderResult(r, out);
  }
  return out.join("\n");
}

/** A hypothesis estimate in its metric's unit: points for rates, dollars for cost, seconds for wall time, tokens. */
const estimate = (metric: string, x: number) => (metric === "cost_usd" ? signed(x, 4, 1, " USD") : metric === "wall_s" ? signed(x, 0, 1, " s") : metric === "tokens" || metric === "main_tokens" ? signed(x, 0, 1, " tokens") : signed(x));
const signed = (x: number | null | undefined, d = 1, scale = 100, unit = " pts") => (x === null || x === undefined ? "n/a" : `${x >= 0 ? "+" : ""}${(x * scale).toFixed(d)}${unit}`);

/** A harness-lift experiment's results: per-condition rates, paired comparisons, hypotheses. */
export function renderLift(r: LiftResults): string {
  const a = r.analysis;
  const out = [
    `${r.experiment} — ${r.title}`,
    `status ${r.status.toUpperCase()} · pre-registration ${r.file} sha256 ${r.prereg_sha256.slice(0, 12)}${r.lock ? ` (locked ${r.lock.locked_at})` : " (not locked: no results yet)"}`,
    `benchmark ${r.provenance.benchmark.id} ${r.provenance.benchmark.version} [${r.provenance.benchmark.split}] · ${a.recorded_trials}/${a.expected_trials} trials recorded, ${a.graded_trials} graded`,
    prov({ ...r.provenance, spec_version: r.provenance.spec_version }),
    `agents: ${Object.entries(r.provenance.agents).map(([k, v]) => `${k}=${v ?? "unknown"}`).join(", ")} · hardware ${r.provenance.hardware.cpu} ×${r.provenance.hardware.cpus}, ${r.provenance.hardware.mem_gb} GB · docker ${r.provenance.docker_version ?? "n/a"}`,
    ...a.notes.map((n) => `NOTE: ${n}`),
    "",
  ];
  for (const [key, conds] of Object.entries(a.conditions)) {
    out.push(key);
    for (const c of Object.values(conds)) {
      out.push(
        `  ${c.condition.padEnd(20)} resolve ${pct(c.resolve_rate)} ${ci(c.resolve_rate_ci95)} (${c.passed}/${c.graded}) · violations ${c.violations.trials_with_any}/${c.trials} · gate blocks ${c.gates.blocks} (then passed ${c.gates.blocked_then_passed}, failed ${c.gates.blocked_then_failed}) · cost ${c.mean_cost_usd === null ? "n/a" : `$${c.mean_cost_usd.toFixed(4)}`} · ${fmt(c.mean_wall_s, 0)}s`,
      );
      const bm = Object.entries(c.cost_by_model ?? {});
      if (bm.length && bm.some(([, v]) => v > 0)) out.push(`  ${"".padEnd(20)} cost by model: ${bm.map(([m, v]) => `${m} $${v.toFixed(4)}`).join(", ")}`);
      const tm = Object.entries(c.tokens_by_model ?? {});
      if (tm.length) out.push(`  ${"".padEnd(20)} tokens by model: ${tm.map(([m, v]) => `${m} ${v}`).join(", ")}`);
      if (c.delegation) out.push(`  ${"".padEnd(20)} subagents: ${c.delegation.trials_with_subagents}/${c.delegation.trials_reported} trials used any, ${c.delegation.mean_spawned} per trial (${Object.entries(c.delegation.by_type).map(([k, v]) => `${k} ${v}`).join(", ") || "none"})`);
    }
  }
  out.push("", "Paired comparisons (B − A, unit = task):");
  for (const c of a.comparisons) {
    out.push(
      `  ${c.agent}@${c.model} ${c.a} → ${c.b}: Δresolve ${signed(c.resolve_rate_delta.mean)} 95% CI [${signed(c.resolve_rate_delta.ci?.[0])}, ${signed(c.resolve_rate_delta.ci?.[1])}] over ${c.tasks_paired} tasks · McNemar exact p=${c.mcnemar.p_value} (only A ${c.table.only_a}, only B ${c.table.only_b}) · Δcost ${c.cost_usd_delta.mean === null ? "n/a" : `$${c.cost_usd_delta.mean.toFixed(4)}`} · Δwall ${fmt(c.wall_s_delta.mean, 0)}s · Δtokens ${fmt(c.tokens_delta.mean, 0)}`,
    );
  }
  if (a.arm_comparisons?.length) {
    out.push("", "Arm comparisons (B − A, unit = task):");
    const arm = (x: { agent: string; condition: string; model: string }) => `${x.agent}/${x.condition}@${x.model}`;
    const usd = (v: number | null | undefined) => (v === null || v === undefined ? "n/a" : `$${v.toFixed(4)}`);
    const models = (m: Record<string, number>) => Object.entries(m).map(([k, v]) => `${k} ${usd(v)}`).join(", ") || "n/a";
    for (const c of a.arm_comparisons) {
      out.push(
        `  ${c.hypothesis}: ${arm(c.a)} → ${arm(c.b)}: Δresolve ${signed(c.resolve_rate_delta.mean)} 95% CI [${signed(c.resolve_rate_delta.ci?.[0])}, ${signed(c.resolve_rate_delta.ci?.[1])}] over ${c.tasks_paired} tasks · McNemar exact p=${c.mcnemar.p_value} (only A ${c.table.only_a}, only B ${c.table.only_b}) · cost ${usd(c.cost_usd_delta.mean_a)} → ${usd(c.cost_usd_delta.mean_b)} (ratio ${c.overhead.cost_ratio ?? "n/a"}) · main-model tokens ${fmt(c.main_tokens_delta.mean_a, 0)} → ${fmt(c.main_tokens_delta.mean_b, 0)} · Δwall ${fmt(c.wall_s_delta.mean, 0)}s`,
        `      cost per trial by model: A ${models(c.by_model.a)} · B ${models(c.by_model.b)}`,
      );
    }
  }
  out.push("", "Hypotheses (as registered):");
  for (const h of a.hypotheses) out.push(`  ${h.id}${h.confirmatory ? " [confirmatory]" : " [exploratory]"}: ${h.verdict.toUpperCase()} — ${h.statement} (${h.test}${h.p_value !== null ? `, p=${h.p_value}` : ""}${h.p_adjusted !== null ? `, Holm p=${h.p_adjusted}` : ""}${h.estimate !== null ? `, estimate ${estimate(h.metric, h.estimate)}` : ""})`);
  out.push("", `trials: ${r.trials_file} · grades: ${r.grades_file} · reproduce: ${r.provenance.command}`);
  return out.join("\n");
}

export function renderLatest(l: Latest): string {
  const out = [`HarnessKit evals — latest (${l.generated_at})`, prov(l.provenance), ""];
  out.push("Rules:", ...l.honesty.map((h) => `  - ${h}`), "");
  out.push("Tier 1 — public benchmarks, harness lift (headline)", "");
  if (!l.lift?.length) out.push("  no experiments registered");
  for (const x of l.lift ?? []) {
    out.push(`  ${x.experiment}: ${x.status} · ${x.file} (sha256 ${x.prereg_sha256.slice(0, 12)}${x.locked ? ", locked" : ""})`);
    for (const c of (x.summary?.["comparisons"] as { agent: string; model: string; a: string; b: string; tasks_paired: number; delta: number | null; ci: [number, number] | null; mcnemar_p: number }[] | undefined) ?? [])
      out.push(`    ${c.agent}@${c.model} ${c.a}→${c.b}: Δ ${signed(c.delta)} [${signed(c.ci?.[0])}, ${signed(c.ci?.[1])}] over ${c.tasks_paired} tasks, McNemar p=${c.mcnemar_p}`);
  }
  out.push("", "  Benchmark wiring sanity (oracle / gold, never a model score):");
  if (!l.external?.length) out.push("    none recorded");
  for (const s of l.external ?? []) out.push(`    ${s.benchmark} ${s.kind}: ${JSON.stringify(s.summary["headline"] ?? s.summary["resolve_rate"] ?? s.summary["metrics"] ?? "")} · ${s.file}`);
  out.push("", "Tier 2 — component evals (held-out test split is the headline)", "");
  if (l.components) out.push(renderComponents(l.components), "");
  out.push("Tier 3 — L3 suites: regression and grader sanity runs", "");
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
