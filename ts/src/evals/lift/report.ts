import type { LiftResults } from "./runner.ts";

const pct = (x: number | null | undefined) => (x === null || x === undefined ? "n/a" : `${(x * 100).toFixed(1)}%`);
const ci = (c: [number, number] | null | undefined) => (c ? `[${pct(c[0])}, ${pct(c[1])}]` : "");
const fmt = (x: number | null | undefined, d = 2) => (x === null || x === undefined ? "n/a" : x.toFixed(d));

function prov(p: { git_sha: string | null; git_dirty: boolean | null; spec_version: string; date: string; node_version: string }): string {
  return `git ${p.git_sha?.slice(0, 12) ?? "unknown"}${p.git_dirty ? " (dirty)" : ""} · spec ${p.spec_version} · ${p.date} · node ${p.node_version}`;
}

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
