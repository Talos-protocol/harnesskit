import { GLYPH, buildView } from "./layout.ts";
import type { View } from "./layout.ts";
import { cellWidth, fit, ms, padEnd, padStart, paint, usd, wrap } from "./format.ts";
import type { Style } from "./format.ts";
import type { NodeStatus, Plan, PlanNode, PlanState, StepCatalog } from "./types.ts";

export type RenderOptions = {
  /** Terminal columns (default 80). No line is ever longer. */
  width?: number;
  /** ANSI color (default false). Without it the output is identical minus escape codes. */
  color?: boolean;
  /** Supplies estimates for pending nodes and the static critical path. */
  catalog?: StepCatalog;
};

const TONE: Record<NodeStatus, Style[]> = {
  done: ["green"],
  running: ["cyan", "bold"],
  pending: ["gray"],
  failed: ["red", "bold"],
  skipped: ["gray"],
  replanned: ["magenta"],
};

/**
 * Terminal view of a plan, optionally with live or final state.
 *
 *   ╭─ research-42 ─────────────────────────── running · 4/6 ─╮
 *   │ Compare durable-execution engines …                      │
 *   ╰──────────────────────────────────────────────────────────╯
 *      NODE      KIND     ROLE    STEP            TIME    COST
 *   ✔ ▸split     task     main    research.split  1.8s  $0.012
 *   ├─╮
 *   │ ✔ ▸search  map 4/4  worker  web.search      9.3s  $0.164
 *   …
 *
 * Lanes run top to bottom in execution order (heaviest remaining path first);
 * `▸` marks the critical path. Pending nodes show estimates as `~4.0s`.
 */
export function renderPlan(plan: Plan, state?: PlanState, opts: RenderOptions = {}): string {
  const W = Math.max(40, Math.floor(opts.width ?? 80));
  const c = paint(opts.color ?? false);
  const v = buildView(plan, state, opts.catalog);
  const out: string[] = [];

  // ── Header ──
  const { counts } = v.totals;
  const total = v.graph.ids.length;
  const phase = counts.failed ? "failed" : !state ? "planned" : counts.done === total ? "succeeded" : counts.running || counts.done ? "running" : "pending";
  const tone: Style[] = phase === "failed" ? ["red", "bold"] : phase === "succeeded" ? ["green", "bold"] : phase === "running" ? ["cyan", "bold"] : ["gray"];
  const right = ` ${phase} · ${counts.done}/${total} ─╮`;
  const left = `╭─ ${fit(plan.id, W - cellWidth(right) - 6)} `;
  out.push(c("╭─ ", "gray") + c(left.slice(3), "bold") + c("─".repeat(Math.max(1, W - cellWidth(left) - cellWidth(right))), "gray") + c(" ", "gray") + c(right.slice(1, -3), ...tone) + c(" ─╮", "gray"));
  for (const line of wrap(plan.goal, W - 4)) out.push(c("│ ", "gray") + padEnd(line, W - 4) + c(" │", "gray"));
  out.push(c(`╰${"─".repeat(W - 2)}╯`, "gray"));

  // ── Columns ──
  const lanesW = v.laneWidth;
  const rows = v.order.map((id) => nodeCells(v, v.graph.nodes.get(id)!, opts.catalog));
  const col = {
    id: Math.min(20, Math.max(4, ...rows.map((r) => cellWidth(r.label)))) + 1, // +1 for the critical marker
    kind: Math.max(4, ...rows.map((r) => cellWidth(r.kind))),
    role: Math.max(4, ...rows.map((r) => cellWidth(r.role))),
    time: Math.max(4, ...rows.map((r) => cellWidth(r.time))),
    cost: Math.max(4, ...rows.map((r) => cellWidth(r.cost))),
    step: Math.max(4, ...rows.map((r) => cellWidth(r.step))),
  };
  const GAP = 2;
  const fixed = 1 + lanesW + 1 + col.id + GAP + col.kind + GAP + col.time + GAP + col.cost;
  let showRole = true;
  let showStep = true;
  let stepW = Math.min(col.step, W - fixed - GAP - col.role - GAP);
  if (stepW < 8) {
    showStep = false;
    if (W - fixed - GAP - col.role < 0) showRole = false;
  }
  if (!showStep) stepW = 0;
  const used = fixed + (showRole ? GAP + col.role : 0) + (showStep ? GAP + stepW : 0);
  const idW = Math.max(4, col.id - Math.max(0, used - W));
  const line = (lanes: string, id: string, kind: string, role: string, step: string, time: string, cost: string) =>
    [" ", lanes, " ", id, " ".repeat(GAP), kind, showRole ? " ".repeat(GAP) + role : "", showStep ? " ".repeat(GAP) + step : "", " ".repeat(GAP), time, " ".repeat(GAP), cost].join("");
  const timeCostPad = (s: string, w: number) => padStart(s, w);

  out.push(
    c(
      line(" ".repeat(lanesW), padEnd(" NODE", idW), padEnd("KIND", col.kind), padEnd("ROLE", col.role), padEnd("STEP", stepW), timeCostPad("TIME", col.time), timeCostPad("COST", col.cost)).trimEnd(),
      "gray",
    ),
  );

  const byId = new Map(v.order.map((id, i) => [id, rows[i]!]));
  for (const r of v.rows) {
    if (r.type === "link") {
      out.push(c(` ${r.cells}`.trimEnd(), "gray"));
      continue;
    }
    const cells = byId.get(r.id)!;
    const st = v.status(r.id);
    const crit = v.critical.set.has(r.id);
    const lanes = c(r.cells.slice(0, r.col * 2), "gray") + c(GLYPH[st], ...TONE[st]) + c(r.cells.slice(r.col * 2 + 1), "gray");
    const idText = fit(cells.label, idW - 1);
    const id = (crit ? c("▸", "yellow") : " ") + c(padEnd(idText, idW - 1), ...(crit ? (["bold"] as Style[]) : []), ...(st === "skipped" || st === "pending" ? (["gray"] as Style[]) : []));
    const text = [
      " ",
      lanes,
      " ",
      id,
      " ".repeat(GAP),
      c(padEnd(cells.kind, col.kind), ...(cells.kindTone ?? [])),
      showRole ? " ".repeat(GAP) + c(padEnd(cells.role, col.role), "gray") : "",
      showStep ? " ".repeat(GAP) + c(padEnd(fit(cells.step, stepW), stepW), "gray") : "",
      " ".repeat(GAP),
      c(timeCostPad(cells.time, col.time), ...(cells.estimated ? (["gray", "italic"] as Style[]) : [])),
      " ".repeat(GAP),
      c(timeCostPad(cells.cost, col.cost), ...(cells.costEstimated ? (["gray", "italic"] as Style[]) : [])),
    ].join("");
    out.push(trimEndAnsi(text));
    const prefix = ` ${r.after} `;
    cells.details.forEach((d, i) => {
      const body = fit(d.text, W - cellWidth(prefix) - 3);
      const branch = i === cells.details.length - 1 ? "╰ " : "├ ";
      out.push(trimEndAnsi(c(prefix, "gray") + c(branch, "gray") + c(body, ...d.tone)));
    });
  }

  // ── Replaced nodes ──
  if (v.removed.length) {
    out.push("");
    for (const id of v.removed) {
      const s = state!.nodes[id]!;
      const head = ` ${GLYPH[s.status]} ${id}  `;
      const why = `replaced by a replan${s.error ? ` · ${s.error}` : ""}`;
      out.push(c(` ${GLYPH[s.status]}`, ...TONE[s.status]) + c(head.slice(2), "bold") + c(fit(why, W - cellWidth(head)), "gray"));
    }
  }

  // ── Summary ──
  out.push(c(` ${"─".repeat(W - 2)}`, "gray"));
  const order: NodeStatus[] = ["done", "running", "pending", "failed", "skipped", "replanned"];
  const parts = order.filter((s) => counts[s] > 0).map((s) => ({ plain: `${GLYPH[s]} ${counts[s]} ${s}`, styled: `${c(GLYPH[s], ...TONE[s])} ${counts[s]} ${s}` }));
  if (!parts.length) parts.push({ plain: "no nodes", styled: c("no nodes", "gray") });
  const totals = [v.totals.elapsedMs !== undefined ? ms(v.totals.elapsedMs) : "", state ? usd(v.totals.costUsd) : "", v.totals.replans ? `${v.totals.replans} replan${v.totals.replans > 1 ? "s" : ""}` : ""].filter(Boolean).join(" · ");
  // Status counts flow onto as many lines as needed; totals go right-aligned on the last one, or below.
  const countLines: { plain: string; styled: string }[] = [];
  for (const p of parts) {
    const cur = countLines.at(-1);
    if (cur && cellWidth(cur.plain) + 2 + cellWidth(p.plain) <= W - 2) {
      cur.plain += `  ${p.plain}`;
      cur.styled += `  ${p.styled}`;
    } else countLines.push({ plain: p.plain, styled: p.styled });
  }
  const last = countLines.at(-1)!;
  const room = W - 2 - cellWidth(last.plain);
  if (totals && room >= cellWidth(totals) + 4) last.styled += " ".repeat(room - cellWidth(totals)) + c(totals, "bold");
  else if (totals) countLines.push({ plain: totals, styled: c(fit(totals, W - 2), "bold") });
  for (const l of countLines) out.push(`  ${l.styled}`);
  if (v.critical.path.length) {
    const label = "▸ critical path  ";
    const estimated = v.critical.path.some((id) => v.state(id)?.durationMs === undefined || v.status(id) === "running");
    const est = `  ${estimated ? "~" : ""}${ms(v.critical.ms)}`;
    const path = fit(v.critical.path.join(" → "), W - 2 - cellWidth(label) - cellWidth(est));
    out.push(`  ${c("▸", "yellow")}${c(label.slice(1), "gray")}${c(path, "bold")}${c(est, "gray")}`);
  }
  return out.join("\n");
}

type Cells = {
  label: string;
  kind: string;
  kindTone?: Style[];
  role: string;
  step: string;
  time: string;
  estimated: boolean;
  cost: string;
  costEstimated: boolean;
  details: { text: string; tone: Style[] }[];
};

function nodeCells(v: View, n: PlanNode, catalog: StepCatalog | undefined): Cells {
  const s = v.state(n.id);
  const st = v.status(n.id);
  const details: Cells["details"] = [];
  let kind: string = n.kind;
  if (n.kind === "map") {
    const items = s?.items;
    kind = items ? `map ${items.filter((x) => x?.ok).length}/${items.length}` : "map";
  } else if (n.kind === "fanout_select") {
    const cands = s?.candidates;
    if (s?.selected !== undefined) {
      kind = `pick #${s.selected}/${n.k}`;
      details.push({ text: `picked #${s.selected} of ${n.k}${s.selectReason ? ` · ${s.selectReason}` : ""}`, tone: ["gray"] });
    } else if (cands) {
      kind = `select ${cands.filter((x) => x !== null).length}/${n.k}`;
      details.push({ text: `candidates ${cands.map((x) => (x === null ? GLYPH.running : x.ok ? GLYPH.done : GLYPH.failed)).join(" ")}`, tone: ["gray"] });
      for (const [i, x] of cands.entries()) if (x && !x.ok && x.error) details.push({ text: `#${i} ${GLYPH.failed} ${x.error}`, tone: ["red"] });
    } else kind = `select k=${n.k}`;
  }
  if (st === "failed" && s?.error) details.unshift({ text: `${GLYPH.failed} ${s.error}`, tone: ["red"] });

  let time = "";
  let estimated = false;
  if (s?.durationMs !== undefined && st !== "running") time = ms(s.durationMs);
  else if (st === "running") time = s?.durationMs !== undefined ? `${ms(s.durationMs)}…` : "…";
  else if (st === "skipped") time = "–";
  else {
    const e = v.estimate(n.id);
    if (e !== undefined) {
      time = `~${ms(e)}`;
      estimated = true;
    }
  }
  let cost = "";
  let costEstimated = false;
  if (s && s.costUsd > 0) cost = usd(s.costUsd);
  else if (st === "pending") {
    const e = catalog && Object.hasOwn(catalog, n.step) ? catalog[n.step]!.estimateCostUsd : undefined;
    if (e !== undefined) {
      cost = `~${usd(e * (n.kind === "fanout_select" ? n.k ?? 1 : 1))}`;
      costEstimated = true;
    }
  }
  return {
    label: n.label ?? n.id,
    kind,
    ...(st === "failed" ? { kindTone: ["red"] as Style[] } : {}),
    role: n.role ?? "",
    step: n.step,
    time,
    estimated,
    cost,
    costEstimated,
    details,
  };
}

/** Trim trailing spaces, including those just before a final reset code. */
function trimEndAnsi(s: string): string {
  return s.replace(/(?:\s|\x1b\[[0-9;]*m)+$/g, (tail) => tail.replace(/\s+/g, ""));
}
