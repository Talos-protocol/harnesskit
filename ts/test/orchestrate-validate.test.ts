import assert from "node:assert/strict";
import { test } from "node:test";
import { PROBLEM_CODES, validatePlan } from "../src/orchestrate/index.ts";
import type { Plan, PlanNode, PlanProblem, ProblemCode, StepCatalog } from "../src/orchestrate/index.ts";

const catalog: StepCatalog = {
  "research.split": { inputs: ["goal"], outputs: ["questions"], listOutputs: ["questions"], description: "Split a goal into sub-questions", estimateMs: 2_000 },
  "web.search": { inputs: ["question"], outputs: ["notes"], description: "Search the web for one question", estimateMs: 6_000 },
  "notes.merge": { inputs: ["a", "b"], outputs: ["notes"], description: "Merge two sets of notes", estimateMs: 1_000 },
  "report.write": { inputs: ["notes"], outputs: ["report"], description: "Write the final report", estimateMs: 4_000 },
  "patch.write": { inputs: ["issue"], outputs: ["patch"], description: "Write a candidate patch", estimateMs: 30_000 },
};

const n = (id: string, step: string, inputs: Record<string, string>, extra: Partial<PlanNode> = {}): PlanNode => ({ id, kind: "task", step, inputs, ...extra });

/** A valid research plan: split → map(search) → write. */
const good = (): Plan => ({
  id: "p",
  goal: "Compare durable execution engines",
  inputs: ["goal"],
  nodes: [
    n("split", "research.split", { goal: "$input.goal" }),
    n("search", "web.search", { question: "$item" }, { kind: "map", over: "split.questions" }),
    n("write", "report.write", { notes: "search.notes" }),
  ],
});

const codes = (ps: PlanProblem[]) => ps.map((p) => p.code);
const only = (ps: PlanProblem[], code: ProblemCode) => ps.filter((p) => p.code === code);
function expectProblem(plan: unknown, code: ProblemCode, nodeId?: string): PlanProblem {
  const ps = validatePlan(plan, catalog);
  const hit = ps.find((p) => p.code === code && (nodeId === undefined || p.nodeId === nodeId));
  assert.ok(hit, `expected ${code}${nodeId ? ` on ${nodeId}` : ""}, got ${JSON.stringify(ps, null, 1)}`);
  assert.ok(hit.message.length > 10, "message is readable");
  return hit;
}

const covered = new Set<ProblemCode>();
const check = (plan: unknown, code: ProblemCode, nodeId?: string) => {
  covered.add(code);
  return expectProblem(plan, code, nodeId);
};

test("a well-formed plan has no problems", () => {
  assert.deepEqual(validatePlan(good(), catalog), []);
});

test("malformed input never throws", () => {
  check(null, "malformed_plan");
  check({ id: "p", goal: "g", nodes: "nope" }, "malformed_plan");
  const p = good() as unknown as { nodes: unknown[] };
  p.nodes.push(42, { id: "x" });
  check(p, "malformed_node");
});

test("ids: invalid and duplicate", () => {
  const p = good();
  p.nodes.push(n("bad.id", "report.write", { notes: "search.notes" }));
  check(p, "invalid_id", "bad.id");
  const d = good();
  d.nodes.push(n("write", "report.write", { notes: "search.notes" }));
  const hit = check(d, "duplicate_id", "write");
  assert.match(hit.message, /twice|more than once|duplicate/);
});

test("unknown kind and unknown step (with a suggestion)", () => {
  const p = good();
  (p.nodes[2] as { kind: string }).kind = "loop";
  check(p, "unknown_kind", "write");
  const s = good();
  s.nodes[2]!.step = "report.wirte";
  const hit = check(s, "unknown_step", "write");
  assert.match(hit.message, /report\.write/, "suggests the nearest step");
});

test("references: malformed, missing node, undeclared output, plan inputs", () => {
  const p = good();
  p.nodes[2]!.inputs = { notes: "search" };
  check(p, "bad_reference", "write");
  const m = good();
  m.nodes[2]!.inputs = { notes: "serch.notes" };
  const hit = check(m, "missing_node", "write");
  assert.match(hit.message, /search/, "suggests the nearest id");
  const u = good();
  u.nodes[2]!.inputs = { notes: "search.summary" };
  check(u, "undeclared_output", "write");
  const i = good();
  i.nodes[0]!.inputs = { goal: "$input.objective" };
  check(i, "unknown_plan_input", "split");
});

test("catalog inputs: unbound and unknown", () => {
  const p = good();
  p.nodes[2]!.inputs = {};
  check(p, "unbound_input", "write");
  const q = good();
  q.nodes[2]!.inputs = { notes: "search.notes", tone: "$input.goal" };
  check(q, "unknown_input", "write");
});

test("$item outside a map node", () => {
  const p = good();
  p.nodes[2]!.inputs = { notes: "$item" };
  check(p, "item_outside_map", "write");
});

test("cycles report the cycle path; downstream nodes are unreachable", () => {
  const p: Plan = {
    id: "c",
    goal: "g",
    nodes: [
      n("a", "notes.merge", { a: "c.notes", b: "$input.x" }),
      n("b", "report.write", { notes: "a.notes" }),
      n("c", "notes.merge", { a: "b.report", b: "$input.x" }),
      n("d", "report.write", { notes: "c.notes" }),
    ],
  };
  const hit = check(p, "cycle");
  // Edges run producer → consumer, so the closed path follows the data.
  assert.deepEqual(hit.path, ["a", "b", "c", "a"]);
  assert.match(hit.message, /a → b → c → a/);
  check(p, "unreachable", "d");
  const self = { id: "s", goal: "g", nodes: [n("w", "notes.merge", { a: "w.notes", b: "w.notes" })] };
  assert.deepEqual(check(self, "cycle", "w").path, ["w", "w"]);
});

test("nodes downstream of a missing producer are unreachable", () => {
  const p = good();
  p.nodes[0]!.inputs = { goal: "ghost.goal" };
  check(p, "missing_node", "split");
  check(p, "unreachable", "search");
  check(p, "unreachable", "write");
});

test("terminals: none, several, declared, dangling", () => {
  check({ id: "e", goal: "g", nodes: [] }, "no_terminal");
  const several = good();
  several.nodes.push(n("extra", "report.write", { notes: "search.notes" }));
  const ps = validatePlan(several, catalog);
  assert.deepEqual(only(ps, "multiple_terminals").map((p) => p.nodeId), ["extra", "write"]);
  covered.add("multiple_terminals");
  const declared = { ...several, terminals: ["write", "extra"] };
  assert.deepEqual(validatePlan(declared, catalog), []);
  const dangling = { ...several, terminals: ["write"] };
  check(dangling, "dangling", "extra");
  const consumed = { ...good(), terminals: ["search", "write"] };
  check(consumed, "terminal_has_consumers", "search");
  check({ ...good(), terminals: ["nope"] }, "missing_node", "nope");
});

test("map.over must point at a list-producing output", () => {
  const p = good();
  delete p.nodes[1]!.over;
  check(p, "map_without_over", "search");
  const q = good();
  q.nodes.splice(2, 0, n("one", "web.search", { question: "$input.goal" }));
  q.nodes[1]!.over = "one.notes";
  q.nodes[3]!.inputs = { notes: "search.notes" };
  q.terminals = ["write", "one"];
  check(q, "map_over_not_list", "search");
  const r = good();
  r.nodes[2]!.over = "split.questions";
  check(r, "over_without_map", "write");
  // A map's outputs are lists, so a second map may iterate over them.
  const chained = good();
  chained.nodes.push(n("again", "web.search", { question: "$item" }, { kind: "map", over: "search.notes" }));
  chained.terminals = ["write", "again"];
  assert.deepEqual(validatePlan(chained, catalog), []);
});

test("fanout_select needs an integer k ≥ 2; k elsewhere is a mistake", () => {
  const plan = (k: unknown, kind: PlanNode["kind"] = "fanout_select"): Plan => ({
    id: "f",
    goal: "fix",
    nodes: [{ id: "patch", kind, step: "patch.write", inputs: { issue: "$input.issue" }, k: k as number }],
  });
  check(plan(1), "fanout_k", "patch");
  check(plan(undefined), "fanout_k", "patch");
  check(plan(2.5), "fanout_k", "patch");
  assert.deepEqual(validatePlan(plan(3), catalog), []);
  check(plan(3, "task"), "k_without_fanout", "patch");
});

test("a join needs at least two producers", () => {
  const p = good();
  p.nodes[2]!.kind = "join";
  check(p, "join_arity", "write");
  const ok: Plan = {
    id: "j",
    goal: "g",
    nodes: [
      n("x", "web.search", { question: "$input.q" }),
      n("y", "web.search", { question: "$input.q" }),
      n("m", "notes.merge", { a: "x.notes", b: "y.notes" }, { kind: "join" }),
    ],
  };
  assert.deepEqual(validatePlan(ok, catalog), []);
});

test("ownership: overlapping globs on concurrent nodes, never on ordered ones", () => {
  const p: Plan = {
    id: "o",
    goal: "g",
    nodes: [
      n("api", "patch.write", { issue: "$input.i" }, { owns: ["src/api/**"] }),
      n("ui", "patch.write", { issue: "$input.i" }, { owns: ["src/ui/*.tsx", "src/api/client.ts"] }),
      n("docs", "patch.write", { issue: "$input.i" }, { owns: ["docs/**"] }),
      n("m", "notes.merge", { a: "api.patch", b: "ui.patch" }, { kind: "join", owns: ["src/**"] }),
      n("w", "report.write", { notes: "m.notes" }),
    ],
    terminals: ["w", "docs"],
  };
  const ps = only(validatePlan(p, catalog), "ownership_overlap");
  covered.add("ownership_overlap");
  assert.equal(ps.length, 1, JSON.stringify(ps));
  assert.equal(ps[0]!.nodeId, "api");
  assert.deepEqual(ps[0]!.related, ["ui"]);
  assert.match(ps[0]!.message, /src\/api\/\*\*.*src\/api\/client\.ts/);
  const bad = { ...p, nodes: p.nodes.map((x) => (x.id === "docs" ? { ...x, owns: ["/etc/passwd", "../x", " "] } : x)) };
  assert.equal(only(validatePlan(bad, catalog), "invalid_owns").length, 3);
  covered.add("invalid_owns");
});

test("budget and deadline sanity", () => {
  const p = good();
  p.nodes[0]!.budget = { maxSteps: 0, maxCostUsd: -1, deadlineMs: Number.NaN };
  assert.equal(only(validatePlan(p, catalog), "budget_invalid").length, 3);
  covered.add("budget_invalid");

  const q = good();
  q.budget = { maxCostUsd: 1, deadlineMs: 10_000 };
  q.nodes[0]!.budget = { maxCostUsd: 0.75, deadlineMs: 20_000 };
  q.nodes[2]!.budget = { maxCostUsd: 0.5 };
  check(q, "budget_exceeds_plan");
  check(q, "deadline_exceeds_plan", "split");
  check(q, "deadline_infeasible");

  const r = good();
  r.nodes[1]!.budget = { deadlineMs: 500 };
  check(r, "deadline_below_estimate", "search");

  const s = good();
  s.budget = { maxCostUsd: Number.POSITIVE_INFINITY };
  check(s, "budget_invalid");
});

test("every problem is reported, not just the first", () => {
  const p: Plan = {
    id: "many",
    goal: "g",
    nodes: [
      n("a", "nope", {}),
      n("a", "report.write", { notes: "zz.notes" }),
      { id: "f", kind: "fanout_select", step: "patch.write", inputs: { issue: "$input.i" } },
    ],
  };
  const got = codes(validatePlan(p, catalog));
  for (const c of ["unknown_step", "duplicate_id", "missing_node", "fanout_k"] as const) assert.ok(got.includes(c), `${c} in ${got}`);
});

test("finished nodes are history: exempt from terminal and ownership checks", () => {
  const p: Plan = {
    id: "r",
    goal: "g",
    nodes: [
      n("old", "web.search", { question: "$input.q" }, { owns: ["src/**"] }),
      n("new", "web.search", { question: "$input.q" }, { owns: ["src/**"] }),
      n("w", "report.write", { notes: "new.notes" }),
    ],
  };
  assert.ok(codes(validatePlan(p, catalog)).includes("ownership_overlap"));
  assert.deepEqual(validatePlan(p, catalog, { finished: ["old"] }), []);
});

test("problem output is stable", () => {
  const p = good();
  p.nodes[2]!.inputs = { notes: "x.y", extra: "$item" };
  assert.deepEqual(validatePlan(p, catalog), validatePlan(structuredClone(p), catalog));
});

test("every documented problem code is exercised", () => {
  const missing = PROBLEM_CODES.filter((c) => !covered.has(c));
  assert.deepEqual(missing, []);
});
