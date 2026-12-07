import { GLYPH, buildView } from "./layout.ts";
import { ms, usd } from "./format.ts";
import type { NodeKind, NodeRole, NodeStatus, Plan, PlanNode, PlanState, StepCatalog } from "./types.ts";

export type ExportOptions = { catalog?: StepCatalog };

/** Stable, versioned JSON for a web trace viewer. Lane columns match `renderPlan`. */
export type PlanView = {
  version: 1;
  id: string;
  goal: string;
  status: "planned" | "pending" | "running" | "succeeded" | "failed";
  nodes: PlanViewNode[];
  edges: { from: string; to: string; output: string; input: string; critical: boolean }[];
  /** Nodes a replan removed; they are kept in state, not in the plan. */
  replaced: { id: string; status: NodeStatus; error?: string; costUsd: number }[];
  criticalPath: { nodes: string[]; ms: number };
  totals: { counts: Record<NodeStatus, number>; costUsd: number; elapsedMs: number | null; replans: number };
};

export type PlanViewNode = {
  id: string;
  label: string;
  kind: NodeKind;
  step: string;
  description: string | null;
  role: NodeRole | null;
  status: NodeStatus;
  /** Render order and lane column, as in the terminal view. */
  order: number;
  lane: number;
  /** Depth from the roots. */
  level: number;
  critical: boolean;
  durationMs: number | null;
  estimateMs: number | null;
  costUsd: number;
  generation: number;
  error: string | null;
  owns: string[];
  budget: PlanNode["budget"] | null;
  k: number | null;
  over: string | null;
  items: { total: number; done: number; failed: number } | null;
  candidates: { total: number; done: number; failed: number; selected: number | null; reason: string | null } | null;
};

export function planToJson(plan: Plan, state?: PlanState, opts: ExportOptions = {}): PlanView {
  const v = buildView(plan, state, opts.catalog);
  const counts = v.totals.counts;
  const total = v.graph.ids.length;
  const status: PlanView["status"] = counts.failed ? "failed" : !state ? "planned" : counts.done === total ? "succeeded" : counts.running || counts.done ? "running" : "pending";
  const onPath = (from: string, to: string) => {
    const i = v.critical.path.indexOf(from);
    return i >= 0 && v.critical.path[i + 1] === to;
  };
  const tally = (xs: ({ ok: boolean } | null)[]) => ({ total: xs.length, done: xs.filter((x) => x?.ok).length, failed: xs.filter((x) => x && !x.ok).length });
  return {
    version: 1,
    id: plan.id,
    goal: plan.goal,
    status,
    nodes: v.order.map((id, order) => {
      const n = v.graph.nodes.get(id)!;
      const s = v.state(id);
      const spec = opts.catalog && Object.hasOwn(opts.catalog, n.step) ? opts.catalog[n.step] : undefined;
      return {
        id,
        label: n.label ?? id,
        kind: n.kind,
        step: n.step,
        description: spec?.description ?? null,
        role: n.role ?? null,
        status: v.status(id),
        order,
        lane: v.column.get(id) ?? 0,
        level: v.level.get(id) ?? 0,
        critical: v.critical.set.has(id),
        durationMs: s?.durationMs ?? null,
        estimateMs: v.estimate(id) ?? null,
        costUsd: round(s?.costUsd ?? 0),
        generation: s?.generation ?? 0,
        error: s?.error ?? null,
        owns: n.owns ?? [],
        budget: n.budget ?? null,
        k: n.k ?? null,
        over: n.over ?? null,
        items: s?.items ? tally(s.items) : null,
        candidates: s?.candidates ? { ...tally(s.candidates), selected: s.selected ?? null, reason: s.selectReason ?? null } : null,
      };
    }),
    edges: v.graph.edges.map((e) => ({ ...e, critical: onPath(e.from, e.to) })),
    replaced: v.removed.map((id) => {
      const s = state!.nodes[id]!;
      return { id, status: s.status, ...(s.error !== undefined ? { error: s.error } : {}), costUsd: round(s.costUsd) };
    }),
    criticalPath: { nodes: v.critical.path, ms: v.critical.ms },
    totals: { counts, costUsd: round(v.totals.costUsd), elapsedMs: v.totals.elapsedMs ?? null, replans: v.totals.replans },
  };
}

const round = (x: number) => Math.round(x * 1e6) / 1e6;

const SHAPE: Record<NodeKind, [string, string]> = {
  task: ['["', '"]'],
  map: ['[["', '"]]'],
  fanout_select: ['{{"', '"}}'],
  join: ['(["', '"])'],
};

const CLASS_DEFS: Record<NodeStatus, string> = {
  done: "fill:#e7f5ec,stroke:#1f8a4c,color:#0f3d22",
  running: "fill:#e6f0fd,stroke:#1a66d6,color:#0b2e66,stroke-width:2px",
  pending: "fill:#f5f6f7,stroke:#9aa1a9,color:#4a5058",
  failed: "fill:#fdeaea,stroke:#c62828,color:#5c1111,stroke-width:2px",
  skipped: "fill:#fafafa,stroke:#c4c8cc,color:#8a9096,stroke-dasharray:4 3",
  replanned: "fill:#f6ecfa,stroke:#8e44ad,color:#3f1d4f,stroke-dasharray:4 3",
};

/**
 * Mermaid flowchart for docs. Shapes encode the kind (task box, map
 * subroutine, fanout hexagon, join stadium), classes the status, thick
 * arrows the critical path; edge labels name the output that flows.
 */
export function planToMermaid(plan: Plan, state?: PlanState, opts: ExportOptions = {}): string {
  const v = buildView(plan, state, opts.catalog);
  const esc = (s: string) => s.replace(/"/g, "#quot;").replace(/</g, "#lt;").replace(/>/g, "#gt;");
  const lines = ["flowchart TD", `  %% ${plan.id}: ${plan.goal.replace(/\n/g, " ")}`];
  for (const id of v.order) {
    const n = v.graph.nodes.get(id)!;
    const s = v.state(id);
    const st = v.status(id);
    const facts = [n.kind === "task" ? "" : n.kind === "fanout_select" ? `select k=${n.k}` : n.kind, n.step, n.role ?? ""].filter(Boolean);
    const meta: string[] = [];
    if (s?.durationMs !== undefined) meta.push(ms(s.durationMs));
    else if (st === "pending" && v.estimate(id) !== undefined) meta.push(`~${ms(v.estimate(id)!)}`);
    if (s && s.costUsd > 0) meta.push(usd(s.costUsd));
    if (s?.selected !== undefined) meta.push(`picked #${s.selected}`);
    const label = [`${GLYPH[st]} ${n.label ?? id}`, facts.join(" · "), meta.join(" · ")].filter(Boolean).map(esc).join("<br/>");
    const [open, close] = SHAPE[n.kind];
    lines.push(`  ${id}${open}${label}${close}`);
  }
  const critical: number[] = [];
  v.graph.edges.forEach((e, i) => {
    const hot = v.critical.path.indexOf(e.from) >= 0 && v.critical.path[v.critical.path.indexOf(e.from) + 1] === e.to;
    if (hot) critical.push(i);
    lines.push(`  ${e.from} ${hot ? "==>" : "-->"}|${esc(e.output)}| ${e.to}`);
  });
  if (v.removed.length) {
    lines.push(`  subgraph replaced["replaced by replan"]`);
    for (const id of v.removed) {
      const s = state!.nodes[id]!;
      lines.push(`    ${id}["${[`${GLYPH[s.status]} ${id}`, s.error ?? ""].filter(Boolean).map(esc).join("<br/>")}"]`);
    }
    lines.push("  end");
  }
  const used = new Set<NodeStatus>([...v.graph.ids.map(v.status), ...v.removed.map((id) => state!.nodes[id]!.status)]);
  for (const st of Object.keys(CLASS_DEFS) as NodeStatus[]) if (used.has(st)) lines.push(`  classDef ${st} ${CLASS_DEFS[st]}`);
  for (const st of Object.keys(CLASS_DEFS) as NodeStatus[]) {
    const ids = [...v.graph.ids.filter((id) => v.status(id) === st), ...v.removed.filter((id) => state!.nodes[id]!.status === st)];
    if (ids.length) lines.push(`  class ${ids.join(",")} ${st}`);
  }
  if (critical.length) lines.push(`  linkStyle ${critical.join(",")} stroke:#d4a017,stroke-width:3px`);
  return lines.join("\n");
}
