import { Graph, estimateMs } from "./graph.ts";
import type { NodeState, NodeStatus, Plan, PlanState, StepCatalog } from "./types.ts";

/**
 * Shared view model for every renderer: node order, lane layout, critical
 * path and totals. Pure and deterministic, so renders are golden-testable.
 */

export const GLYPH: Record<NodeStatus, string> = {
  pending: "○",
  running: "◉",
  done: "✔",
  failed: "✖",
  skipped: "⊘",
  replanned: "↻",
};

/** One lane cell's connections; rendered with rounded light box drawing. */
type Cell = { up: boolean; down: boolean; left: boolean; right: boolean };

export type LaneRow = { type: "link"; cells: string } | { type: "node"; id: string; col: number; cells: string; after: string };

export type View = {
  graph: Graph;
  /** Render order: topological, heaviest remaining path first, then id. */
  order: string[];
  /** Lane rows; `cells` strings are padded to `laneWidth` characters. */
  rows: LaneRow[];
  laneWidth: number;
  column: Map<string, number>;
  level: Map<string, number>;
  critical: { path: string[]; ms: number; set: Set<string> };
  status: (id: string) => NodeStatus;
  state: (id: string) => NodeState | undefined;
  estimate: (id: string) => number | undefined;
  /** State entries that are no longer in the plan (replaced by a replan). */
  removed: string[];
  totals: { counts: Record<NodeStatus, number>; costUsd: number; elapsedMs?: number; replans: number };
};

export function buildView(plan: Plan, state: PlanState | undefined, catalog: StepCatalog | undefined): View {
  const graph = new Graph(plan.nodes);
  const st = (id: string) => state?.nodes[id];
  const status = (id: string): NodeStatus => st(id)?.status ?? "pending";
  const estimate = (id: string) => {
    const n = graph.nodes.get(id);
    const e = n && catalog && Object.hasOwn(catalog, n.step) ? catalog[n.step]!.estimateMs : undefined;
    return e ?? n?.budget?.deadlineMs;
  };
  // Actual durations where known, estimates elsewhere: the path that decides the finish time.
  const weight = (id: string) => st(id)?.durationMs ?? estimateMs(graph.nodes.get(id), catalog);
  const cp = graph.criticalPath(weight);
  const order = graph.topoOrder((id) => cp.rank.get(id) ?? 0);
  for (const id of graph.ids) if (!order.includes(id)) order.push(id); // cyclic leftovers, so nothing vanishes
  const { rows, width, column } = lanes(graph, order);

  const counts: Record<NodeStatus, number> = { pending: 0, running: 0, done: 0, failed: 0, skipped: 0, replanned: 0 };
  for (const id of graph.ids) counts[status(id)]++;
  const removed = state ? Object.keys(state.nodes).filter((id) => !graph.nodes.has(id)) : [];
  for (const id of removed) counts[state!.nodes[id]!.status]++;
  let elapsedMs: number | undefined;
  if (state) {
    const spans = Object.values(state.nodes).filter((s) => s.startedAtMs !== undefined && s.durationMs !== undefined);
    if (spans.length) elapsedMs = Math.max(...spans.map((s) => s.startedAtMs! + s.durationMs!)) - Math.min(...spans.map((s) => s.startedAtMs!));
  }
  const costUsd = state ? state.costUsd : 0;
  return {
    graph,
    order,
    rows,
    laneWidth: width,
    column,
    level: graph.levels(),
    critical: { path: cp.path, ms: cp.lengthMs, set: new Set(cp.path) },
    status,
    state: st,
    estimate,
    removed,
    totals: { counts, costUsd, ...(elapsedMs !== undefined ? { elapsedMs } : {}), replans: state?.replans ?? 0 },
  };
}

const BOX: Record<string, string> = {
  "1100": "│",
  "0011": "─",
  "1010": "╯",
  "1001": "╰",
  "0110": "╮",
  "0101": "╭",
  "1110": "┤",
  "1101": "├",
  "1011": "┴",
  "0111": "┬",
  "1111": "┼",
  "1000": "│",
  "0100": "│",
};
const box = (c: Cell) => BOX[`${+c.up}${+c.down}${+c.left}${+c.right}`] ?? " ";

type Lane = { src: string; targets: Set<string> } | null;

/**
 * Lane layout in the style of `git log --graph`, top to bottom in execution
 * order. A lane carries one producer's output down to its remaining
 * consumers. A node takes the column of an incoming lane that ends at it (or
 * the first free column); a link row above it draws the other incoming lanes
 * across with rounded corners, tees where a lane continues to later
 * consumers, and crossings where it passes over unrelated lanes.
 */
function lanes(g: Graph, order: readonly string[]): { rows: LaneRow[]; width: number; column: Map<string, number> } {
  const rows: { type: "link" | "node"; id?: string; col?: number; cells: string; after?: string }[] = [];
  const column = new Map<string, number>();
  let L: Lane[] = [];
  let width = 1;
  const render = (cols: number, at: (col: number) => string, gap: (col: number) => string) => {
    let s = "";
    for (let col = 0; col < cols; col++) s += at(col) + (col < cols - 1 ? gap(col) : "");
    width = Math.max(width, s.length);
    return s;
  };
  const verticals = (except = -1) => render(L.length, (col) => (col !== except && L[col] ? "│" : " "), () => " ");

  for (const id of order) {
    const I = L.flatMap((l, i) => (l?.targets.has(id) ? [i] : []));
    const ending = I.filter((i) => L[i]!.targets.size === 1);
    let c = ending.length ? ending[0]! : L.findIndex((l) => l === null);
    if (c < 0) c = L.length;
    column.set(id, c);
    if (I.length > 0 && !(I.length === 1 && I[0] === c)) {
      const lo = Math.min(c, ...I);
      const hi = Math.max(c, ...I);
      const cols = Math.max(L.length, c + 1);
      const at = (col: number): string => {
        const lane = L[col] ?? null;
        const inI = I.includes(col);
        if (col === c) return box({ up: inI, down: true, left: lo < c, right: hi > c });
        if (inI) return box({ up: true, down: lane!.targets.size > 1, left: col > lo, right: col < hi });
        const inside = col > lo && col < hi;
        if (lane) return inside ? "┼" : "│";
        return inside ? "─" : " ";
      };
      rows.push({ type: "link", cells: render(cols, at, (col) => (col >= lo && col < hi ? "─" : " ")) });
    }
    for (const i of I) {
      L[i]!.targets.delete(id);
      if (L[i]!.targets.size === 0) L[i] = null;
    }
    while (L.length <= c) L.push(null);
    const cells = render(L.length, (col) => (col === c ? "●" : L[col] ? "│" : " "), () => " ");
    const consumers = g.consumers.get(id)!.filter((x) => x !== id);
    L[c] = consumers.length ? { src: id, targets: new Set(consumers) } : null;
    while (L.length && L[L.length - 1] === null) L.pop();
    rows.push({ type: "node", id, col: c, cells, after: verticals() });
  }
  L = [];
  const pad = (s: string) => s.padEnd(width, " ");
  return {
    rows: rows.map((r) => (r.type === "link" ? { type: "link", cells: pad(r.cells) } : { type: "node", id: r.id!, col: r.col!, cells: pad(r.cells), after: pad(r.after!) })),
    width,
    column,
  };
}
