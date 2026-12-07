import { Graph, ID_RE, bindings, byStr, estimateMs, nearest, parseRef } from "./graph.ts";
import { globProblem, ownershipOverlaps } from "./globs.ts";
import type { Plan, PlanNode, PlanProblem, ProblemCode, StepCatalog, StepSpec } from "./types.ts";

const KINDS = new Set(["task", "map", "fanout_select", "join"]);

export type ValidateOptions = {
  /**
   * Nodes that already finished (during a replan). They are history: their
   * references must still resolve, but they are exempt from terminal,
   * dangling and ownership checks because they never run again.
   */
  finished?: Iterable<string>;
};

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const q = (s: string) => JSON.stringify(s);
const list = (xs: readonly string[]) => xs.join(", ");

/**
 * Check a plan against a step catalog before anything runs (plan-first
 * validation). Returns every problem found, each with a stable `code`, the
 * node it concerns and a message phrased as feedback for the planner. Never
 * throws: plans often come straight from a model's tool call.
 */
export function validatePlan(plan: unknown, catalog: StepCatalog, opts: ValidateOptions = {}): PlanProblem[] {
  const problems: PlanProblem[] = [];
  const add = (code: ProblemCode, nodeId: string | undefined, message: string, extra: Partial<PlanProblem> = {}) =>
    problems.push({ code, ...(nodeId !== undefined ? { nodeId } : {}), message, ...extra });

  if (!isObj(plan)) {
    add("malformed_plan", undefined, "the plan must be an object with id, goal and nodes");
    return problems;
  }
  if (!Array.isArray(plan["nodes"])) {
    add("malformed_plan", undefined, "`nodes` must be an array of plan nodes");
    return problems;
  }
  const p = plan as unknown as Plan;
  const finished = new Set(opts.finished ?? []);
  const step = (n: PlanNode): StepSpec | undefined => (Object.hasOwn(catalog, n.step) ? catalog[n.step] : undefined);

  // ── Shape and identity ────────────────────────────────────────────────────
  const nodes: PlanNode[] = []; // unique ids: the graph
  const shaped: { n: PlanNode; dup: boolean }[] = []; // every well-formed node, duplicates too
  const seen = new Set<string>();
  (plan["nodes"] as unknown[]).forEach((raw, i) => {
    const where = isObj(raw) && typeof raw["id"] === "string" && raw["id"] ? raw["id"] : `nodes[${i}]`;
    const shape = nodeShapeProblem(raw);
    if (shape) {
      add("malformed_node", where, `${where} ${shape}`);
      return;
    }
    const n = raw as PlanNode;
    if (!ID_RE.test(n.id)) add("invalid_id", n.id, `node id ${q(n.id)} must start with a letter and use only letters, digits, '-' or '_' (at most 64); dots and '$' are reserved for references`);
    const dup = seen.has(n.id);
    if (dup) add("duplicate_id", n.id, `node id ${q(n.id)} is used more than once; give each node a unique id`);
    else nodes.push(n);
    seen.add(n.id);
    shaped.push({ n, dup });
  });
  const g = new Graph(nodes);
  const ids = new Set(g.ids);

  // ── Per node: kind, step, bindings, kind-specific fields ──────────────────
  const brokenRefs = new Set<string>(); // nodes with a reference to a node that does not exist
  const declaredInputs = Array.isArray(p.inputs) ? new Set(p.inputs) : undefined;
  for (const { n, dup } of shaped) {
    if (!KINDS.has(n.kind)) add("unknown_kind", n.id, `node ${n.id} has kind ${q(n.kind)}; use task, map, fanout_select or join`);
    const spec = step(n);
    if (!spec) {
      const near = nearest(n.step, Object.keys(catalog));
      add("unknown_step", n.id, `node ${n.id} uses step ${q(n.step)}, which is not in the step catalog${near ? `; did you mean ${q(near)}?` : ""}`);
    }

    for (const [input, raw] of bindings(n)) {
      const r = parseRef(raw);
      const what = input === "over" && n.kind === "map" ? "map list" : `input ${q(input)}`;
      if (!r) {
        add("bad_reference", n.id, `node ${n.id} ${what} is ${q(String(raw))}; write "<nodeId>.<output>", "$input.<name>" or, in a map node, "$item"`);
        continue;
      }
      if (r.kind === "item") {
        if (n.kind !== "map") add("item_outside_map", n.id, `node ${n.id} ${what} is "$item", but only map nodes have a current item`);
        else if (input === "over") add("bad_reference", n.id, `node ${n.id} cannot map over "$item"; point over at "<nodeId>.<listOutput>"`);
        continue;
      }
      if (r.kind === "input") {
        if (declaredInputs && !declaredInputs.has(r.name))
          add("unknown_plan_input", n.id, `node ${n.id} ${what} reads plan input ${q(r.name)}, which the plan does not declare (declared: ${list([...declaredInputs]) || "none"})`);
        continue;
      }
      const producer = g.nodes.get(r.node);
      if (!producer) {
        if (!dup) brokenRefs.add(n.id);
        const near = nearest(r.node, ids);
        add("missing_node", n.id, `node ${n.id} ${what} reads ${q(raw)}, but there is no node ${q(r.node)}${near ? `; did you mean ${q(near)}?` : ""}`, { related: [r.node] });
        continue;
      }
      const pspec = step(producer);
      if (pspec && !pspec.outputs.includes(r.output))
        add("undeclared_output", n.id, `node ${n.id} ${what} reads ${q(raw)}, but step ${q(producer.step)} declares outputs ${list(pspec.outputs.map(q)) || "(none)"}`, { related: [producer.id] });
      if (input === "over" && pspec && pspec.outputs.includes(r.output) && !isListOutput(producer, pspec, r.output))
        add("map_over_not_list", n.id, `map node ${n.id} iterates over ${q(raw)}, which is not a list output; list outputs of ${q(producer.step)}: ${list((pspec.listOutputs ?? []).map(q)) || "(none)"}`, { related: [producer.id] });
    }

    if (spec) {
      const bound = Object.keys(n.inputs);
      for (const want of spec.inputs) if (!bound.includes(want)) add("unbound_input", n.id, `node ${n.id} does not bind input ${q(want)}, which step ${q(n.step)} requires`);
      for (const have of bound.sort(byStr))
        if (!spec.inputs.includes(have)) add("unknown_input", n.id, `node ${n.id} binds input ${q(have)}, but step ${q(n.step)} takes only ${list(spec.inputs.map(q)) || "no inputs"}`);
    }

    if (n.kind === "map" && (n.over === undefined || n.over === "")) add("map_without_over", n.id, `map node ${n.id} has no \`over\`; set it to "<nodeId>.<listOutput>"`);
    if (n.kind !== "map" && n.over !== undefined) add("over_without_map", n.id, `node ${n.id} sets \`over\` but is a ${n.kind}; only map nodes iterate`);
    if (n.kind === "fanout_select" && !(Number.isInteger(n.k) && n.k! >= 2))
      add("fanout_k", n.id, `fanout_select node ${n.id} needs an integer k ≥ 2 candidates, got ${n.k === undefined ? "none" : String(n.k)}`);
    if (n.kind !== "fanout_select" && n.k !== undefined) add("k_without_fanout", n.id, `node ${n.id} sets k but is a ${n.kind}; only fanout_select nodes run k candidates`);
    if (n.kind === "join" && !dup) {
      const from = g.producers.get(n.id)!;
      if (from.length < 2) add("join_arity", n.id, `join node ${n.id} reads from ${from.length === 0 ? "no node" : `only ${from[0]}`}; a join combines at least two producers (use a task otherwise)`);
    }

    for (const glob of n.owns ?? []) {
      const why = globProblem(glob);
      if (why) add("invalid_owns", n.id, `node ${n.id} owns ${q(String(glob))}, which ${why}`);
    }
    budgetProblems(n, add);
  }

  // ── Graph: cycles, unreachable nodes ──────────────────────────────────────
  const cyclic = new Set<string>();
  for (const comp of g.cyclicComponents()) {
    const path = g.cyclePath(comp);
    comp.forEach((id) => cyclic.add(id));
    add("cycle", path[0], `dependency cycle ${path.join(" → ")}; a plan must be a DAG, so break one of these edges`, { path, related: comp });
  }
  const blockedBy = new Map<string, string>();
  for (const id of [...cyclic, ...brokenRefs].sort(byStr))
    for (const d of g.descendants(id)) if (!cyclic.has(d) && !brokenRefs.has(d) && !blockedBy.has(d)) blockedBy.set(d, id);
  for (const id of g.ids) {
    const cause = blockedBy.get(id);
    if (cause === undefined) continue;
    const why = cyclic.has(cause) ? `is on a dependency cycle` : `reads a node that does not exist`;
    add("unreachable", id, `node ${id} can never run: it depends on ${cause}, which ${why}`, { related: [cause] });
  }

  // ── Terminals ─────────────────────────────────────────────────────────────
  const sinks = g.ids.filter((id) => g.consumers.get(id)!.length === 0 && !finished.has(id));
  if (Array.isArray(p.terminals)) {
    const declared = new Set(p.terminals);
    for (const t of p.terminals) {
      if (!ids.has(t)) add("missing_node", t, `terminal ${q(t)} is not a node in the plan`);
      else if (g.consumers.get(t)!.length) add("terminal_has_consumers", t, `terminal ${t} feeds ${list(g.consumers.get(t)!)}; a terminal is a final output, so nothing may read it`, { related: g.consumers.get(t)! });
    }
    for (const s of sinks)
      if (!declared.has(s)) add("dangling", s, `node ${s} produces outputs nothing reads and is not a declared terminal; feed it into the plan, add it to terminals, or drop it`);
    if (declared.size === 0) add("no_terminal", undefined, "the plan declares no terminals; name the node whose outputs are the result");
  } else if (sinks.length === 0) {
    add("no_terminal", undefined, g.ids.length - finished.size <= 0 ? "the plan has no nodes to run" : "every node feeds another, so the plan has no output node");
  } else if (sinks.length > 1) {
    for (const s of [...sinks].sort(byStr))
      add("multiple_terminals", s, `node ${s} is one of ${sinks.length} terminal nodes (${list([...sinks].sort(byStr))}); join them into one output or declare \`terminals\``, { related: sinks.filter((x) => x !== s).sort(byStr) });
  }

  // ── Ownership: nodes with no dependency path may run concurrently ─────────
  const owners = g.ids.filter((id) => !finished.has(id) && (g.nodes.get(id)!.owns ?? []).some((x) => !globProblem(x)));
  const down = new Map(owners.map((id) => [id, g.descendants(id)]));
  for (let i = 0; i < owners.length; i++)
    for (let j = i + 1; j < owners.length; j++) {
      const a = owners[i]!;
      const b = owners[j]!;
      if (down.get(a)!.has(b) || down.get(b)!.has(a)) continue;
      const clean = (id: string) => (g.nodes.get(id)!.owns ?? []).filter((x) => !globProblem(x));
      const shared = ownershipOverlaps(clean(a), clean(b));
      if (shared.length)
        add("ownership_overlap", a, `nodes ${a} and ${b} may run concurrently (no dependency path between them) but both own ${shared.join(", ")}; make one depend on the other or give them disjoint paths`, { related: [b] });
    }

  // ── Plan budget ───────────────────────────────────────────────────────────
  const pb = p.budget;
  if (pb !== undefined) {
    if (pb.maxCostUsd !== undefined && !(Number.isFinite(pb.maxCostUsd) && pb.maxCostUsd > 0))
      add("budget_invalid", undefined, `plan budget maxCostUsd must be a positive number, got ${String(pb.maxCostUsd)}`);
    if (pb.deadlineMs !== undefined && !(Number.isFinite(pb.deadlineMs) && pb.deadlineMs > 0))
      add("budget_invalid", undefined, `plan budget deadlineMs must be a positive number of milliseconds, got ${String(pb.deadlineMs)}`);
    const live = nodes.filter((n) => !finished.has(n.id));
    if (pb.maxCostUsd !== undefined && Number.isFinite(pb.maxCostUsd)) {
      const units = (n: PlanNode) => (n.kind === "fanout_select" && Number.isInteger(n.k) ? n.k! : 1);
      const sum = live.reduce((s, n) => s + (validNum(n.budget?.maxCostUsd) ? n.budget!.maxCostUsd! * units(n) : 0), 0);
      if (sum > pb.maxCostUsd + 1e-9)
        add("budget_exceeds_plan", undefined, `node cost caps add up to $${sum.toFixed(2)} (fanout counted k times, map items once), over the plan's $${pb.maxCostUsd.toFixed(2)}; lower node caps or raise the plan budget`);
    }
    if (pb.deadlineMs !== undefined && Number.isFinite(pb.deadlineMs)) {
      for (const n of live)
        if (validNum(n.budget?.deadlineMs) && n.budget!.deadlineMs! > pb.deadlineMs)
          add("deadline_exceeds_plan", n.id, `node ${n.id} deadline ${ms(n.budget!.deadlineMs!)} is longer than the plan deadline ${ms(pb.deadlineMs)}`);
      if (cyclic.size === 0) {
        const cp = g.criticalPath((id) => (finished.has(id) ? 0 : estimateMs(g.nodes.get(id), catalog)));
        if (cp.lengthMs > pb.deadlineMs)
          add("deadline_infeasible", cp.path[0], `the critical path ${cp.path.join(" → ")} is estimated at ${ms(cp.lengthMs)}, over the plan deadline ${ms(pb.deadlineMs)}`, { related: cp.path });
      }
    }
  }
  for (const n of nodes) {
    const est = step(n)?.estimateMs;
    if (validNum(n.budget?.deadlineMs) && typeof est === "number" && est > n.budget!.deadlineMs!)
      add("deadline_below_estimate", n.id, `node ${n.id} deadline ${ms(n.budget!.deadlineMs!)} is below step ${q(n.step)}'s estimate ${ms(est)}, so it will usually time out`);
  }

  return problems;
}

function nodeShapeProblem(raw: unknown): string | null {
  if (!isObj(raw)) return "must be an object";
  if (typeof raw["id"] !== "string" || !raw["id"]) return "needs a string id";
  if (typeof raw["kind"] !== "string") return "needs a kind (task, map, fanout_select or join)";
  if (typeof raw["step"] !== "string") return "needs a step (a catalog step id)";
  if (!isObj(raw["inputs"]) || !Object.values(raw["inputs"]).every((v) => typeof v === "string")) return "needs inputs: an object of input name → reference string";
  if (raw["owns"] !== undefined && !Array.isArray(raw["owns"])) return "owns must be an array of path globs";
  if (raw["over"] !== undefined && typeof raw["over"] !== "string") return "over must be a reference string";
  if (raw["budget"] !== undefined && !isObj(raw["budget"])) return "budget must be an object";
  return null;
}

function isListOutput(producer: PlanNode, spec: StepSpec, output: string): boolean {
  return producer.kind === "map" || (spec.listOutputs ?? []).includes(output);
}

const validNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function budgetProblems(n: PlanNode, add: (code: ProblemCode, nodeId: string, message: string) => void): void {
  const b = n.budget;
  if (!b) return;
  if (b.maxSteps !== undefined && !(Number.isInteger(b.maxSteps) && b.maxSteps > 0)) add("budget_invalid", n.id, `node ${n.id} budget maxSteps must be a positive integer, got ${String(b.maxSteps)}`);
  if (b.maxCostUsd !== undefined && !(validNum(b.maxCostUsd) && b.maxCostUsd >= 0)) add("budget_invalid", n.id, `node ${n.id} budget maxCostUsd must be a non-negative number, got ${String(b.maxCostUsd)}`);
  if (b.deadlineMs !== undefined && !(validNum(b.deadlineMs) && b.deadlineMs > 0)) add("budget_invalid", n.id, `node ${n.id} budget deadlineMs must be a positive number of milliseconds, got ${String(b.deadlineMs)}`);
}

/** Compact duration: 850ms, 4.2s, 3m05s, 1h02m. */
export function ms(v: number): string {
  if (v < 1000) return `${Math.round(v)}ms`;
  if (v < 60_000) return `${(v / 1000).toFixed(v < 10_000 ? 1 : 0)}s`;
  const s = Math.round(v / 1000);
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}
