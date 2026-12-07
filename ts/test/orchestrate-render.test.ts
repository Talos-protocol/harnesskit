import assert from "node:assert/strict";
import { test } from "node:test";
import { planToJson, planToMermaid, renderPlan } from "../src/orchestrate/index.ts";
import type { NodeState, Plan, PlanNode, PlanState, StepCatalog } from "../src/orchestrate/index.ts";

export const catalog: StepCatalog = {
  "research.split": { inputs: ["goal"], outputs: ["questions"], listOutputs: ["questions"], description: "Split the goal", estimateMs: 2_000, estimateCostUsd: 0.01 },
  "web.search": { inputs: ["question"], outputs: ["notes"], description: "Search one question", estimateMs: 8_000, estimateCostUsd: 0.04 },
  "docs.read": { inputs: ["goal"], outputs: ["notes"], description: "Read internal docs", estimateMs: 5_000 },
  "notes.merge": { inputs: ["web", "docs"], outputs: ["notes"], description: "Merge notes", estimateMs: 1_000 },
  "claims.check": { inputs: ["notes"], outputs: ["verdict", "score"], description: "Check claims", estimateMs: 6_000 },
  "report.write": { inputs: ["notes", "verdict"], outputs: ["report"], description: "Write the report", estimateMs: 4_000 },
};
const node = (id: string, step: string, inputs: Record<string, string>, extra: Partial<PlanNode> = {}): PlanNode => ({ id, kind: "task", step, inputs, ...extra });

/** Research: split → map(search) ┐ docs ─┴→ merge(join) → check(fanout) → write */
export const plan: Plan = {
  id: "research-42",
  goal: "Compare durable-execution engines for the platform design doc",
  inputs: ["goal"],
  nodes: [
    node("split", "research.split", { goal: "$input.goal" }, { role: "main" }),
    node("search", "web.search", { question: "$item" }, { kind: "map", over: "split.questions", role: "worker" }),
    node("docs", "docs.read", { goal: "$input.goal" }, { role: "worker" }),
    node("merge", "notes.merge", { web: "search.notes", docs: "docs.notes" }, { kind: "join", role: "main" }),
    node("check", "claims.check", { notes: "merge.notes" }, { kind: "fanout_select", k: 3, role: "reviewer" }),
    node("write", "report.write", { notes: "merge.notes", verdict: "check.verdict" }, { role: "main" }),
  ],
};

const ns = (status: NodeState["status"], extra: Partial<NodeState> = {}): NodeState => ({ status, costUsd: 0, generation: 0, ...extra });
const ok = (durationMs: number, costUsd: number) => ({ ok: true, durationMs, costUsd, outputs: {} });
export const midRun: PlanState = {
  planId: "research-42",
  replans: 1,
  badReplans: 0,
  costUsd: 0.4825,
  nodes: {
    split: ns("done", { durationMs: 1_840, costUsd: 0.012, startedAtMs: 0 }),
    search: ns("done", { durationMs: 9_310, costUsd: 0.164, startedAtMs: 1_900, items: [ok(8_000, 0.04), ok(9_310, 0.041), ok(7_000, 0.043), ok(6_100, 0.04)] }),
    docs_v1: ns("replanned", { error: "docs index unavailable (HTTP 503)", costUsd: 0.004, durationMs: 400 }),
    docs: ns("done", { durationMs: 4_200, costUsd: 0.051, startedAtMs: 2_400, generation: 1 }),
    merge: ns("done", { durationMs: 950, costUsd: 0.008, startedAtMs: 11_300 }),
    check: ns("running", { costUsd: 0.2435, startedAtMs: 12_300, candidates: [ok(5_200, 0.08), null, { ok: false, error: "verifier timed out", durationMs: 6_000, costUsd: 0.0835 }] }),
    write: ns("pending"),
  },
};

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const widest = (s: string) => Math.max(...s.split("\n").map((l) => [...strip(l)].length));

test("renderPlan: golden, mid-run, 80 columns, no color", () => {
  const out = renderPlan(plan, midRun, { catalog });
  assert.equal(out, GOLDEN_TERMINAL, `\n${out}`);
});

test("renderPlan never exceeds the width and degrades without color", () => {
  for (const width of [80, 64, 48, 120]) {
    const plain = renderPlan(plan, midRun, { catalog, width });
    assert.ok(widest(plain) <= width, `width ${width}: widest line is ${widest(plain)}\n${plain}`);
    assert.doesNotMatch(plain, /\x1b\[/, "no escape codes without color");
    const colored = renderPlan(plan, midRun, { catalog, width, color: true });
    assert.match(colored, /\x1b\[/);
    assert.equal(strip(colored), plain, "color only adds escape codes");
  }
});

test("renderPlan shows every status glyph, the critical path and a summary", () => {
  const out = renderPlan(plan, midRun, { catalog });
  for (const g of ["✔", "◉", "○", "↻"]) assert.ok(out.includes(g), `glyph ${g}`);
  assert.match(out, /critical path/);
  assert.match(out, /4 done/);
  assert.match(out, /docs index unavailable/);
  const failed: PlanState = { ...midRun, nodes: { ...midRun.nodes, check: ns("failed", { error: "boom" }), write: ns("skipped") } };
  const f = renderPlan(plan, failed, { catalog });
  assert.ok(f.includes("✖") && f.includes("⊘"));
});

test("renderPlan without state shows the plan with estimates", () => {
  const out = renderPlan(plan, undefined, { catalog });
  assert.match(out, /~8\.0s/);
  assert.match(out, /6 pending/);
});

test("planToJson: golden", () => {
  const json = planToJson(plan, midRun, { catalog });
  assert.equal(JSON.stringify(json, null, 2), GOLDEN_JSON, `\n${JSON.stringify(json, null, 2)}`);
});

test("planToMermaid: golden", () => {
  const out = planToMermaid(plan, midRun, { catalog });
  assert.equal(out, GOLDEN_MERMAID, `\n${out}`);
});

test("lanes: forks, crossings and a three-way join", () => {
  const cat: StepCatalog = {
    w: { inputs: [], outputs: ["out"], description: "", estimateMs: 1000 },
    w1: { inputs: ["a"], outputs: ["out"], description: "", estimateMs: 3000 },
    w2: { inputs: ["a", "b"], outputs: ["out"], description: "", estimateMs: 2000 },
    w3: { inputs: ["a", "b", "c"], outputs: ["out"], description: "", estimateMs: 500 },
  };
  const wide: Plan = {
    id: "wide",
    goal: "forks and joins",
    nodes: [
      node("a", "w", {}),
      node("b", "w1", { a: "a.out" }),
      node("c", "w1", { a: "a.out" }),
      node("d", "w1", { a: "a.out" }),
      node("x", "w", {}),
      node("e", "w2", { a: "b.out", b: "c.out" }, { kind: "join" }),
      node("f", "w2", { a: "d.out", b: "x.out" }, { kind: "join" }),
      node("g", "w3", { a: "e.out", b: "f.out", c: "a.out" }, { kind: "join" }),
    ],
  };
  const lanes = renderPlan(wide, undefined, { catalog: cat })
    .split("\n")
    .slice(4, -3)
    .map((l) => l.slice(0, 10).trimEnd() + (/[a-z]\s+(task|join)/.test(l) ? `  ${l.match(/([a-z])\s+(?:task|join)/)![1]}` : ""));
  assert.deepEqual(lanes, [
    " ○  a",
    " ├─╮",
    " │ ○  b",
    " ├─┼─╮",
    " │ │ ○  c",
    " ├─┼─┼─╮",
    " │ │ │ ○  d",
    " │ │ │ │ ○  x",
    " │ ├─╯ │ │",
    " │ ○   │ │  e",
    " │ │   ├─╯",
    " │ │   ○  f",
    " ├─┴───╯",
    " ○  g",
  ]);
});

test("an executed plan's result renders as succeeded", async () => {
  const { DurableContext } = await import("../src/durable/context.ts");
  const { MemoryJournalStore } = await import("../src/durable/journal.ts");
  const { executePlan } = await import("../src/orchestrate/index.ts");
  let t = 0;
  const res = await executePlan(plan, {
    ctx: new DurableContext(new MemoryJournalStore(), { runId: "r" }),
    catalog,
    input: { goal: "g" },
    now: () => (t += 250),
    runNode: async (n, _i, _s, info) => {
      const outs: Record<string, Record<string, unknown>> = {
        "research.split": { questions: ["a", "b"] },
        "web.search": { notes: "n" },
        "docs.read": { notes: "d" },
        "notes.merge": { notes: "m" },
        "claims.check": { verdict: `v${info.candidate}`, score: 1 },
        "report.write": { report: "r" },
      };
      return { outputs: outs[n.step]!, costUsd: 0.01 };
    },
  });
  const out = renderPlan(res.plan, res.state, { catalog });
  assert.match(out.split("\n")[0]!, /succeeded · 6\/6/);
  assert.match(out, /pick #0\/3/);
  assert.match(out, /✔ 6 done/);
  assert.doesNotMatch(out, /[○◉✖]/);
});

// ── Golden snapshots ───────────────────────────────────────────────────────
const GOLDEN_TERMINAL = `╭─ research-42 ──────────────────────────────────────────────── running · 4/6 ─╮
│ Compare durable-execution engines for the platform design doc                │
╰──────────────────────────────────────────────────────────────────────────────╯
      NODE    KIND        ROLE      STEP             TIME    COST
 ✔   ▸split   task        main      research.split   1.8s  $0.012
 ✔   ▸search  map 4/4     worker    web.search       9.3s  $0.164
 │ ✔  docs    task        worker    docs.read        4.2s  $0.051
 ├─╯
 ✔   ▸merge   join        main      notes.merge     950ms  $0.008
 ├─╮
 │ ◉ ▸check   select 2/3  reviewer  claims.check        …  $0.243
 │ │ ├ candidates ✔ ◉ ✖
 │ │ ╰ #2 ✖ verifier timed out
 ├─╯
 ○   ▸write   task        main      report.write    ~4.0s

 ↻ docs_v1  replaced by a replan · docs index unavailable (HTTP 503)
 ──────────────────────────────────────────────────────────────────────────────
  ✔ 4 done  ◉ 1 running  ○ 1 pending  ↻ 1 replanned      12s · $0.482 · 1 replan
  ▸ critical path  split → search → merge → check → write  ~22s`;

const GOLDEN_JSON = `{
  "version": 1,
  "id": "research-42",
  "goal": "Compare durable-execution engines for the platform design doc",
  "status": "running",
  "nodes": [
    {
      "id": "split",
      "label": "split",
      "kind": "task",
      "step": "research.split",
      "description": "Split the goal",
      "role": "main",
      "status": "done",
      "order": 0,
      "lane": 0,
      "level": 0,
      "critical": true,
      "durationMs": 1840,
      "estimateMs": 2000,
      "costUsd": 0.012,
      "generation": 0,
      "error": null,
      "owns": [],
      "budget": null,
      "k": null,
      "over": null,
      "items": null,
      "candidates": null
    },
    {
      "id": "search",
      "label": "search",
      "kind": "map",
      "step": "web.search",
      "description": "Search one question",
      "role": "worker",
      "status": "done",
      "order": 1,
      "lane": 0,
      "level": 1,
      "critical": true,
      "durationMs": 9310,
      "estimateMs": 8000,
      "costUsd": 0.164,
      "generation": 0,
      "error": null,
      "owns": [],
      "budget": null,
      "k": null,
      "over": "split.questions",
      "items": {
        "total": 4,
        "done": 4,
        "failed": 0
      },
      "candidates": null
    },
    {
      "id": "docs",
      "label": "docs",
      "kind": "task",
      "step": "docs.read",
      "description": "Read internal docs",
      "role": "worker",
      "status": "done",
      "order": 2,
      "lane": 1,
      "level": 0,
      "critical": false,
      "durationMs": 4200,
      "estimateMs": 5000,
      "costUsd": 0.051,
      "generation": 1,
      "error": null,
      "owns": [],
      "budget": null,
      "k": null,
      "over": null,
      "items": null,
      "candidates": null
    },
    {
      "id": "merge",
      "label": "merge",
      "kind": "join",
      "step": "notes.merge",
      "description": "Merge notes",
      "role": "main",
      "status": "done",
      "order": 3,
      "lane": 0,
      "level": 2,
      "critical": true,
      "durationMs": 950,
      "estimateMs": 1000,
      "costUsd": 0.008,
      "generation": 0,
      "error": null,
      "owns": [],
      "budget": null,
      "k": null,
      "over": null,
      "items": null,
      "candidates": null
    },
    {
      "id": "check",
      "label": "check",
      "kind": "fanout_select",
      "step": "claims.check",
      "description": "Check claims",
      "role": "reviewer",
      "status": "running",
      "order": 4,
      "lane": 1,
      "level": 3,
      "critical": true,
      "durationMs": null,
      "estimateMs": 6000,
      "costUsd": 0.2435,
      "generation": 0,
      "error": null,
      "owns": [],
      "budget": null,
      "k": 3,
      "over": null,
      "items": null,
      "candidates": {
        "total": 3,
        "done": 1,
        "failed": 1,
        "selected": null,
        "reason": null
      }
    },
    {
      "id": "write",
      "label": "write",
      "kind": "task",
      "step": "report.write",
      "description": "Write the report",
      "role": "main",
      "status": "pending",
      "order": 5,
      "lane": 0,
      "level": 4,
      "critical": true,
      "durationMs": null,
      "estimateMs": 4000,
      "costUsd": 0,
      "generation": 0,
      "error": null,
      "owns": [],
      "budget": null,
      "k": null,
      "over": null,
      "items": null,
      "candidates": null
    }
  ],
  "edges": [
    {
      "from": "split",
      "to": "search",
      "output": "questions",
      "input": "over",
      "critical": true
    },
    {
      "from": "docs",
      "to": "merge",
      "output": "notes",
      "input": "docs",
      "critical": false
    },
    {
      "from": "search",
      "to": "merge",
      "output": "notes",
      "input": "web",
      "critical": true
    },
    {
      "from": "merge",
      "to": "check",
      "output": "notes",
      "input": "notes",
      "critical": true
    },
    {
      "from": "merge",
      "to": "write",
      "output": "notes",
      "input": "notes",
      "critical": false
    },
    {
      "from": "check",
      "to": "write",
      "output": "verdict",
      "input": "verdict",
      "critical": true
    }
  ],
  "replaced": [
    {
      "id": "docs_v1",
      "status": "replanned",
      "error": "docs index unavailable (HTTP 503)",
      "costUsd": 0.004
    }
  ],
  "criticalPath": {
    "nodes": [
      "split",
      "search",
      "merge",
      "check",
      "write"
    ],
    "ms": 22100
  },
  "totals": {
    "counts": {
      "pending": 1,
      "running": 1,
      "done": 4,
      "failed": 0,
      "skipped": 0,
      "replanned": 1
    },
    "costUsd": 0.4825,
    "elapsedMs": 12250,
    "replans": 1
  }
}`;

const GOLDEN_MERMAID = `flowchart TD
  %% research-42: Compare durable-execution engines for the platform design doc
  split["✔ split<br/>research.split · main<br/>1.8s · $0.012"]
  search[["✔ search<br/>map · web.search · worker<br/>9.3s · $0.164"]]
  docs["✔ docs<br/>docs.read · worker<br/>4.2s · $0.051"]
  merge(["✔ merge<br/>join · notes.merge · main<br/>950ms · $0.008"])
  check{{"◉ check<br/>select k=3 · claims.check · reviewer<br/>$0.243"}}
  write["○ write<br/>report.write · main<br/>~4.0s"]
  split ==>|questions| search
  docs -->|notes| merge
  search ==>|notes| merge
  merge ==>|notes| check
  merge -->|notes| write
  check ==>|verdict| write
  subgraph replaced["replaced by replan"]
    docs_v1["↻ docs_v1<br/>docs index unavailable (HTTP 503)"]
  end
  classDef done fill:#e7f5ec,stroke:#1f8a4c,color:#0f3d22
  classDef running fill:#e6f0fd,stroke:#1a66d6,color:#0b2e66,stroke-width:2px
  classDef pending fill:#f5f6f7,stroke:#9aa1a9,color:#4a5058
  classDef replanned fill:#f6ecfa,stroke:#8e44ad,color:#3f1d4f,stroke-dasharray:4 3
  class split,search,docs,merge done
  class check running
  class write pending
  class docs_v1 replanned
  linkStyle 0,2,3,5 stroke:#d4a017,stroke-width:3px`;
