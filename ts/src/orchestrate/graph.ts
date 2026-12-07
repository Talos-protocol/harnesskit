import type { PlanNode, StepCatalog } from "./types.ts";

/** Node ids: used in references (`id.output`) and unit names, so no dots or `$`. */
export const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export type Ref = { kind: "node"; node: string; output: string } | { kind: "input"; name: string } | { kind: "item" };

/** Parse an input binding. Null when malformed. */
export function parseRef(ref: unknown): Ref | null {
  if (typeof ref !== "string") return null;
  if (ref === "$item") return { kind: "item" };
  if (ref.startsWith("$input.")) {
    const name = ref.slice(7);
    return name ? { kind: "input", name } : null;
  }
  const dot = ref.indexOf(".");
  if (dot <= 0 || dot === ref.length - 1 || ref.startsWith("$")) return null;
  return { kind: "node", node: ref.slice(0, dot), output: ref.slice(dot + 1) };
}

/** A data edge: `from.output` feeds `to`'s input `input` (`"over"` for a map's list). */
export type Edge = { from: string; to: string; output: string; input: string };

const byStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Adjacency for a plan's well-formed nodes. Duplicate ids resolve to their
 * first occurrence; references to unknown nodes are dropped (the validator
 * reports them). Neighbour lists are sorted by id so every traversal is
 * deterministic.
 */
export class Graph {
  readonly ids: string[] = [];
  readonly nodes = new Map<string, PlanNode>();
  readonly edges: Edge[] = [];
  readonly producers = new Map<string, string[]>();
  readonly consumers = new Map<string, string[]>();

  constructor(nodes: readonly PlanNode[]) {
    for (const n of nodes)
      if (!this.nodes.has(n.id)) {
        this.nodes.set(n.id, n);
        this.ids.push(n.id);
      }
    const prod = new Map(this.ids.map((id) => [id, new Set<string>()]));
    const cons = new Map(this.ids.map((id) => [id, new Set<string>()]));
    for (const id of this.ids) {
      const n = this.nodes.get(id)!;
      for (const [input, raw] of bindings(n)) {
        const r = parseRef(raw);
        if (r?.kind !== "node" || !this.nodes.has(r.node)) continue;
        this.edges.push({ from: r.node, to: id, output: r.output, input });
        prod.get(id)!.add(r.node);
        cons.get(r.node)!.add(id);
      }
    }
    for (const id of this.ids) {
      this.producers.set(id, [...prod.get(id)!].sort(byStr));
      this.consumers.set(id, [...cons.get(id)!].sort(byStr));
    }
  }

  /** Every node reachable downstream of `id` (excluding `id` unless on a cycle). */
  descendants(id: string): Set<string> {
    const out = new Set<string>();
    const stack = [...(this.consumers.get(id) ?? [])];
    while (stack.length) {
      const x = stack.pop()!;
      if (out.has(x)) continue;
      out.add(x);
      stack.push(...(this.consumers.get(x) ?? []));
    }
    return out;
  }

  /** Strongly connected components with a cycle (size > 1, or a self-loop), smallest id first. */
  cyclicComponents(): string[][] {
    let index = 0;
    const idx = new Map<string, number>();
    const low = new Map<string, number>();
    const onStack = new Set<string>();
    const stack: string[] = [];
    const out: string[][] = [];
    const strong = (v: string) => {
      idx.set(v, index);
      low.set(v, index++);
      stack.push(v);
      onStack.add(v);
      for (const w of this.consumers.get(v)!) {
        if (!idx.has(w)) {
          strong(w);
          low.set(v, Math.min(low.get(v)!, low.get(w)!));
        } else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, idx.get(w)!));
      }
      if (low.get(v) === idx.get(v)) {
        const comp: string[] = [];
        let w: string;
        do {
          w = stack.pop()!;
          onStack.delete(w);
          comp.push(w);
        } while (w !== v);
        if (comp.length > 1 || this.consumers.get(v)!.includes(v)) out.push(comp.sort(byStr));
      }
    };
    for (const id of [...this.ids].sort(byStr)) if (!idx.has(id)) strong(id);
    return out.sort((a, b) => byStr(a[0]!, b[0]!));
  }

  /** A closed path through one cyclic component, starting and ending at its smallest id. */
  cyclePath(component: readonly string[]): string[] {
    const inComp = new Set(component);
    const start = component[0]!;
    const seen = new Set<string>();
    const walk = (v: string, path: string[]): string[] | null => {
      for (const w of this.consumers.get(v)!) {
        if (w === start) return [...path, w];
        if (!inComp.has(w) || seen.has(w)) continue;
        seen.add(w);
        const p = walk(w, [...path, w]);
        if (p) return p;
      }
      return null;
    };
    return walk(start, [start]) ?? [start, start];
  }

  /**
   * Topological order (Kahn). Among ready nodes, higher `priority` first, then
   * id. Nodes on or behind a cycle are left out.
   */
  topoOrder(priority: (id: string) => number = () => 0): string[] {
    const indeg = new Map(this.ids.map((id) => [id, this.producers.get(id)!.length]));
    const ready = this.ids.filter((id) => indeg.get(id) === 0);
    const out: string[] = [];
    const cmp = (a: string, b: string) => priority(b) - priority(a) || byStr(a, b);
    while (ready.length) {
      ready.sort(cmp);
      const v = ready.shift()!;
      out.push(v);
      for (const w of this.consumers.get(v)!) {
        indeg.set(w, indeg.get(w)! - 1);
        if (indeg.get(w) === 0) ready.push(w);
      }
    }
    return out;
  }

  /** Depth of each node: 0 for roots, else 1 + the deepest producer. Cyclic nodes are absent. */
  levels(): Map<string, number> {
    const lv = new Map<string, number>();
    for (const id of this.topoOrder()) lv.set(id, Math.max(-1, ...this.producers.get(id)!.map((p) => lv.get(p) ?? -1)) + 1);
    return lv;
  }

  /**
   * Longest remaining path from each node to a sink, weighting nodes by
   * `weight` (the node's own estimate is included). The critical path starts at
   * the heaviest root and follows the heaviest consumer; ties go to the
   * smaller id. Back edges of a cycle count as zero.
   */
  criticalPath(weight: (id: string) => number): { rank: Map<string, number>; path: string[]; lengthMs: number } {
    const rank = new Map<string, number>();
    const visiting = new Set<string>();
    const r = (id: string): number => {
      const memo = rank.get(id);
      if (memo !== undefined) return memo;
      if (visiting.has(id)) return 0;
      visiting.add(id);
      const tail = Math.max(0, ...this.consumers.get(id)!.map(r));
      visiting.delete(id);
      const v = weight(id) + tail;
      rank.set(id, v);
      return v;
    };
    for (const id of this.ids) r(id);
    const best = (ids: readonly string[]) => [...ids].sort((a, b) => rank.get(b)! - rank.get(a)! || byStr(a, b))[0];
    const path: string[] = [];
    const seen = new Set<string>();
    let cur = best(this.ids.filter((id) => this.producers.get(id)!.length === 0));
    while (cur !== undefined && !seen.has(cur)) {
      path.push(cur);
      seen.add(cur);
      cur = best(this.consumers.get(cur)!);
    }
    return { rank, path, lengthMs: path[0] === undefined ? 0 : rank.get(path[0])! };
  }
}

/** A node's bindings plus its map list (as input `over`), in a stable order. */
export function bindings(n: PlanNode): [string, string][] {
  const out = Object.entries(n.inputs ?? {}).sort(([a], [b]) => byStr(a, b));
  if (n.kind === "map" && typeof n.over === "string") out.push(["over", n.over]);
  return out;
}

/** Best guess of a node's duration: catalog estimate, else its deadline, else 1 ms. */
export function estimateMs(node: PlanNode | undefined, catalog: StepCatalog | undefined): number {
  if (!node) return 0;
  const est = catalog && Object.hasOwn(catalog, node.step) ? catalog[node.step]!.estimateMs : undefined;
  if (typeof est === "number" && Number.isFinite(est) && est >= 0) return est;
  const dl = node.budget?.deadlineMs;
  if (typeof dl === "number" && Number.isFinite(dl) && dl > 0) return dl;
  return 1;
}

/** Levenshtein distance, capped for speed (used for "did you mean"). */
export function nearest(word: string, options: Iterable<string>): string | undefined {
  let best: string | undefined;
  let bestD = Math.max(2, Math.floor(word.length / 3)) + 1;
  for (const o of [...options].sort(byStr)) {
    const d = distance(word.toLowerCase(), o.toLowerCase());
    if (d < bestD) {
      best = o;
      bestD = d;
    }
  }
  return best;
}

function distance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length]!;
}

export { byStr };
