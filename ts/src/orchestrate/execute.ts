import type { Effect } from "../core/types.ts";
import type { DurableContext } from "../durable/context.ts";
import { Graph, byStr, estimateMs, parseRef } from "./graph.ts";
import type { NodeState, Plan, PlanEvent, PlanFailedCode, PlanNode, PlanProblem, PlanResult, PlanState, StepCatalog, UnitResult } from "./types.ts";
import { validatePlan } from "./validate.ts";

// ── Public surface ─────────────────────────────────────────────────────────

export type NodeRunResult = { outputs: Record<string, unknown>; costUsd?: number };

export type UnitInfo = {
  /** Unit name: `split`, `search[2]` (map item), `patch#1` (candidate). */
  unit: string;
  /** Stable idempotency key for the unit's side effects: `<runId>:<planId>:<unit>:g<generation>`. */
  key: string;
  /** map: the item and its index. */
  item?: unknown;
  index?: number;
  /** fanout_select: candidate number, 0-based. */
  candidate?: number;
  /** 0 for original nodes, n for nodes from the n-th replan. */
  generation: number;
};

/** Runs one unit of work: a child session, a phase entry or a script. Must honour `signal`. */
export type RunNode = (node: PlanNode, inputs: Record<string, unknown>, signal: AbortSignal, info: UnitInfo) => Promise<NodeRunResult>;

/** Picks one of a fanout_select node's candidates (null = not finished, never passed here; failed ones have ok=false). */
export type Selector = (
  node: PlanNode,
  candidates: UnitResult[],
  signal: AbortSignal,
) => Promise<number | { index: number; reason?: string; costUsd?: number }>;

export type FailedNode = { nodeId: string; error: string };

export type ReplanArgs = {
  plan: Plan;
  state: PlanState;
  failed: FailedNode[];
  /** Ids the replacement may replace: every node not yet done, in plan order. */
  unfinished: string[];
  /** 1-based attempt number across the run. */
  attempt: number;
  /** Why the previous attempt was rejected (empty on a first attempt). */
  problems: PlanProblem[];
};

/** Replacement nodes for the unfinished subgraph. Done nodes stay; they may be read, not redefined. */
export type ReplanPatch = PlanNode[] | { nodes: PlanNode[]; terminals?: string[] };

export type FallbackArgs = { plan: Plan; state: PlanState; failed: FailedNode[]; reason: string };

/**
 * The part of a `DurableContext` the executor uses. A recipe that only has a
 * kernel `SessionContext` passes `{ runId, replaying: true, activity: s.step }`:
 * with `replaying` true, units start inside the next live activity instead of
 * at dispatch, which is the same schedule.
 */
export type PlanContext = Pick<DurableContext, "runId" | "replaying" | "activity">;

export type ExecuteOptions = {
  ctx: PlanContext;
  catalog: StepCatalog;
  runNode: RunNode;
  /** Max units in flight (default 4). */
  concurrency?: number;
  /** Values for `$input.<name>`. */
  input?: Record<string, unknown>;
  select?: Selector;
  replan?: (args: ReplanArgs) => Promise<ReplanPatch>;
  fallback?: (args: FallbackArgs) => Promise<unknown>;
  /** Invalid, throwing or re-failing replans tolerated before giving up (default 2). */
  maxBadReplans?: number;
  onEvent?: (event: PlanEvent) => void;
  /** Effect class journaled for unit activities (default `idempotent_external`: re-run with the same key). */
  effect?: Effect;
  /** Clock for unit timings, read only inside activities (default `Date.now`). */
  now?: () => number;
};

export class PlanFailed extends Error {
  readonly code: PlanFailedCode;
  readonly plan: Plan;
  readonly state: PlanState;
  readonly failed: FailedNode[];
  readonly problems: PlanProblem[];
  constructor(code: PlanFailedCode, message: string, detail: { plan: Plan; state: PlanState; failed?: FailedNode[]; problems?: PlanProblem[] }) {
    super(message);
    this.name = "PlanFailed";
    this.code = code;
    this.plan = detail.plan;
    this.state = detail.state;
    this.failed = detail.failed ?? [];
    this.problems = detail.problems ?? [];
  }
}

/**
 * Execute a validated plan durably (design doc 16 §3.7, doc 12).
 *
 * Scheduling: ready units wait in a queue ordered by the longest remaining
 * estimated path (critical path first), then node id, then item index; at
 * most `concurrency` run at once.
 *
 * Durability: the executor only advances on recorded facts. Each time it
 * needs the next unit completion it calls one `ctx.activity("orchestrate.unit")`
 * whose result names the unit that finished and its outputs. Live, that
 * activity starts any not-yet-started in-flight units and waits for the first
 * to finish (ties broken by dispatch order). On replay it returns the recorded
 * completion without running anything, so completed units are never re-run,
 * and since every scheduling decision is a function of recorded completions
 * the same plan and results always give the same journal. Units that were in
 * flight at a crash have no recorded completion and run again on resume.
 * Replans and the fallback are activities too; no new journal event types.
 */
export function executePlan(plan: Plan, opts: ExecuteOptions): Promise<PlanResult> {
  return new Executor(plan, opts).run();
}

// ── Internals ──────────────────────────────────────────────────────────────

type UnitKind = "task" | "item" | "candidate" | "select";
type Unit = { id: string; nodeId: string; kind: UnitKind; index?: number; inputs: Record<string, unknown>; item?: unknown };

/** What the `orchestrate.unit` activity journals. */
type UnitRecord = {
  unit: string;
  ok: boolean;
  outputs?: Record<string, unknown>;
  error?: string;
  costUsd?: number;
  durationMs: number;
  startedAtMs: number;
  selected?: number;
  reason?: string;
};

type Live = { unit: Unit; promise: Promise<void>; done: boolean; record?: UnitRecord; crash?: unknown; controller: AbortController };

type EventBody = PlanEvent extends infer E ? (E extends PlanEvent ? Omit<E, "replayed"> : never) : never;

const isCrash = (e: unknown) => e instanceof Error && e.name === "Crash";
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const usd = (v: number) => `$${v.toFixed(2)}`;

class Executor {
  private plan: Plan;
  private graph: Graph;
  private rank = new Map<string, number>();
  private readonly opts: ExecuteOptions;
  private readonly ctx: PlanContext;
  private readonly concurrency: number;
  private readonly state: PlanState;
  private readonly now: () => number;
  private queue: Unit[] = [];
  private running: Unit[] = [];
  private readonly live = new Map<string, Live>();
  private readonly enqueued = new Set<string>();
  private failures: FailedNode[] = [];
  private readonly fromReplan = new Set<string>();
  private attempts = 0;
  private replayed: boolean;

  constructor(plan: Plan, opts: ExecuteOptions) {
    this.plan = structuredClone(plan);
    this.opts = opts;
    this.ctx = opts.ctx;
    this.concurrency = Math.max(1, Math.floor(opts.concurrency ?? 4));
    this.now = opts.now ?? Date.now;
    this.graph = new Graph(this.plan.nodes);
    this.replayed = opts.ctx.replaying;
    this.state = { planId: plan.id, nodes: {}, replans: 0, badReplans: 0, costUsd: 0 };
    for (const n of this.plan.nodes) this.state.nodes[n.id] = { status: "pending", costUsd: 0, generation: 0 };
    this.rerank();
  }

  async run(): Promise<PlanResult> {
    try {
      return await this.loop();
    } finally {
      for (const l of this.live.values()) l.controller.abort(new Error("plan execution stopped"));
      this.live.clear();
    }
  }

  private async loop(): Promise<PlanResult> {
    this.event({ type: "plan.started", planId: this.plan.id, nodes: this.plan.nodes.map((n) => n.id) });
    const problems = validatePlan(this.plan, this.opts.catalog);
    if (problems.length)
      this.fail("invalid_plan", `plan ${this.plan.id} is invalid:\n- ${problems.map((p) => `[${p.code}] ${p.message}`).join("\n- ")}`, { problems });
    const missing = this.missingInputs(this.plan.nodes);
    if (missing.length) this.fail("invalid_plan", `plan ${this.plan.id}: ${missing.map((m) => `plan input ${JSON.stringify(m)} was not provided`).join("; ")}`);

    for (;;) {
      this.refill();
      if (this.running.length === 0) {
        if (this.failures.length) {
          const done = await this.recover();
          if (done) return done;
          continue;
        }
        if (this.plan.nodes.every((n) => this.node(n.id).status === "done")) return this.finish();
        this.fail("stalled", `plan ${this.plan.id} stalled: nothing is running and ${this.unfinished().join(", ")} cannot start`);
      }
      this.apply(await this.next());
      const cap = this.plan.budget?.maxCostUsd;
      if (cap !== undefined && this.state.costUsd > cap + 1e-9) {
        this.skipUnfinished();
        this.fail("budget_exceeded", `plan ${this.plan.id} spent ${usd(this.state.costUsd)}, over its budget of ${usd(cap)}`);
      }
    }
  }

  // ── Scheduling ────────────────────────────────────────────────────────────

  private rerank(): void {
    this.rank = this.graph.criticalPath((id) => estimateMs(this.graph.nodes.get(id), this.opts.catalog)).rank;
  }

  private node(id: string): NodeState {
    return this.state.nodes[id]!;
  }

  /**
   * Enqueue every node whose producers are done, then dispatch up to the
   * concurrency limit. After a failure the executor drains: no new node
   * starts, but nodes already running finish every unit (remaining map items,
   * candidates, the selector), so paid work reaches the replan as done.
   */
  private refill(): void {
    for (let changed = !this.failures.length; changed; ) {
      changed = false;
      for (const n of this.plan.nodes) {
        if (this.enqueued.has(n.id) || this.node(n.id).status !== "pending") continue;
        if (!this.graph.producers.get(n.id)!.every((p) => this.node(p).status === "done")) continue;
        this.enqueued.add(n.id);
        changed = this.expand(n) || changed;
        if (this.failures.length) break;
      }
    }
    const r = (u: Unit) => this.rank.get(u.nodeId) ?? 0;
    this.queue.sort((a, b) => r(b) - r(a) || byStr(a.nodeId, b.nodeId) || (a.index ?? 0) - (b.index ?? 0) || (a.kind === "select" ? 1 : 0) - (b.kind === "select" ? 1 : 0));
    const startable = (u: Unit) => !this.failures.length || this.node(u.nodeId).status === "running";
    while (this.running.length < this.concurrency) {
      const i = this.queue.findIndex(startable);
      if (i < 0) break;
      this.dispatch(this.queue.splice(i, 1)[0]!);
    }
  }

  /** Turn a ready node into units. Returns true when the node finished without running anything. */
  private expand(n: PlanNode): boolean {
    const inputs = (item?: unknown) => this.resolve(n, item);
    if (n.kind === "map") {
      const list = this.read(n.over!);
      if (!Array.isArray(list)) {
        this.nodeFailed(n.id, `map node ${n.id} expected a list from ${n.over}, got ${typeof list}`);
        return false;
      }
      const ns = this.node(n.id);
      ns.items = list.map(() => null);
      if (list.length === 0) {
        this.nodeDone(n.id, Object.fromEntries(this.outputsOf(n).map((o) => [o, []])));
        return true;
      }
      list.forEach((item, i) => this.queue.push({ id: `${n.id}[${i}]`, nodeId: n.id, kind: "item", index: i, inputs: inputs(item), item }));
    } else if (n.kind === "fanout_select") {
      this.node(n.id).candidates = Array.from({ length: n.k! }, () => null);
      const shared = inputs();
      for (let i = 0; i < n.k!; i++) this.queue.push({ id: `${n.id}#${i}`, nodeId: n.id, kind: "candidate", index: i, inputs: shared });
    } else this.queue.push({ id: n.id, nodeId: n.id, kind: "task", inputs: inputs() });
    return false;
  }

  private dispatch(u: Unit): void {
    this.running.push(u);
    const ns = this.node(u.nodeId);
    if (ns.status === "pending") {
      ns.status = "running";
      const n = this.graph.nodes.get(u.nodeId)!;
      this.event({ type: "node.started", nodeId: u.nodeId, units: n.kind === "map" ? ns.items!.length : n.kind === "fanout_select" ? n.k! : 1 });
    }
    // Past the end of the journal every dispatched unit must run, so start now.
    // While replaying, wait: its completion may already be recorded.
    if (!this.ctx.replaying) this.start(u);
  }

  /** The next recorded unit completion: replayed from the journal, or awaited live. */
  private async next(): Promise<UnitRecord> {
    let ranLive = false;
    const input = { plan: this.plan.id, revision: this.state.replans, running: this.running.map((u) => u.id) };
    const rec = await this.ctx.activity<UnitRecord>(
      "orchestrate.unit",
      input,
      async () => {
        ranLive = true;
        return this.race();
      },
      { effect: this.opts.effect ?? "idempotent_external" },
    );
    this.replayed = !ranLive;
    return rec;
  }

  private async race(): Promise<UnitRecord> {
    for (const u of this.running) if (!this.live.has(u.id)) this.start(u);
    const lives = this.running.map((u) => this.live.get(u.id)!);
    if (!lives.some((l) => l.done)) await Promise.race(lives.map((l) => l.promise));
    const winner = lives.find((l) => l.done)!; // dispatch order breaks ties
    this.live.delete(winner.unit.id);
    if (winner.crash !== undefined) throw winner.crash;
    return winner.record!;
  }

  private start(u: Unit): void {
    const n = this.graph.nodes.get(u.nodeId)!;
    const controller = new AbortController();
    const startedAtMs = this.now();
    const l: Live = { unit: u, done: false, controller, promise: Promise.resolve() };
    const deadline = n.budget?.deadlineMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = u.kind === "select" ? this.runSelect(n, controller.signal) : this.runUnit(u, n, controller.signal);
    const bounded = new Promise<Omit<UnitRecord, "unit" | "durationMs" | "startedAtMs">>((resolve, reject) => {
      work.then(resolve, reject);
      if (deadline !== undefined)
        timer = setTimeout(() => {
          const err = new Error(`node ${n.id} (${u.id}) passed its deadline of ${deadline}ms and was aborted`);
          err.name = "DeadlineExceeded";
          controller.abort(err);
          reject(err);
        }, deadline);
    });
    const settle = (body: Omit<UnitRecord, "unit" | "durationMs" | "startedAtMs">) => {
      clearTimeout(timer);
      l.record = { unit: u.id, ...body, startedAtMs, durationMs: Math.max(0, this.now() - startedAtMs) };
      l.done = true;
    };
    l.promise = bounded.then(settle, (err: unknown) => {
      if (isCrash(err)) l.crash = err;
      settle({ ok: false, error: message(err) });
    });
    this.live.set(u.id, l);
  }

  private async runUnit(u: Unit, n: PlanNode, signal: AbortSignal): Promise<Omit<UnitRecord, "unit" | "durationMs" | "startedAtMs">> {
    const info: UnitInfo = {
      unit: u.id,
      key: `${this.ctx.runId}:${this.plan.id}:${u.id}:g${this.node(n.id).generation}`,
      generation: this.node(n.id).generation,
      ...(u.kind === "item" ? { item: u.item, index: u.index! } : {}),
      ...(u.kind === "candidate" ? { candidate: u.index! } : {}),
    };
    const res = await this.opts.runNode(n, u.inputs, signal, info);
    if (res === null || typeof res !== "object" || res.outputs === null || typeof res.outputs !== "object")
      return { ok: false, error: `node ${n.id} returned ${JSON.stringify(res)?.slice(0, 80)}; runNode must return { outputs }` };
    const costUsd = typeof res.costUsd === "number" && Number.isFinite(res.costUsd) ? res.costUsd : 0;
    const spec = this.opts.catalog[n.step]!;
    const missing = spec.outputs.filter((o) => !Object.hasOwn(res.outputs, o));
    if (missing.length) return { ok: false, costUsd, error: `node ${n.id} did not produce output ${missing.map((m) => JSON.stringify(m)).join(", ")}` };
    const notList = (spec.listOutputs ?? []).filter((o) => !Array.isArray(res.outputs[o]));
    if (notList.length) return { ok: false, costUsd, error: `node ${n.id} output ${notList.map((m) => JSON.stringify(m)).join(", ")} must be a list` };
    const cap = n.budget?.maxCostUsd;
    if (cap !== undefined && costUsd > cap + 1e-9) return { ok: false, costUsd, error: `node ${n.id} cost ${usd(costUsd)} over its cap ${usd(cap)}` };
    const outputs = Object.fromEntries(spec.outputs.map((o) => [o, res.outputs[o]]));
    return { ok: true, outputs, costUsd };
  }

  private async runSelect(n: PlanNode, signal: AbortSignal): Promise<Omit<UnitRecord, "unit" | "durationMs" | "startedAtMs">> {
    const candidates = this.node(n.id).candidates!.map((c) => c!);
    const firstOk = candidates.findIndex((c) => c.ok);
    const pick = this.opts.select ? await this.opts.select(n, structuredClone(candidates), signal) : { index: firstOk, reason: "first successful candidate" };
    const p = typeof pick === "number" ? { index: pick } : pick;
    const costUsd = typeof p.costUsd === "number" && Number.isFinite(p.costUsd) ? p.costUsd : 0;
    if (!Number.isInteger(p.index) || !candidates[p.index]?.ok)
      return { ok: false, costUsd, error: `selector for ${n.id} picked ${String(p.index)}, which is not a successful candidate (ok: ${candidates.flatMap((c, i) => (c.ok ? [i] : [])).join(", ")})` };
    return { ok: true, selected: p.index, costUsd, ...(p.reason !== undefined ? { reason: p.reason } : {}) };
  }

  // ── Applying recorded completions ─────────────────────────────────────────

  private apply(rec: UnitRecord): void {
    const at = this.running.findIndex((u) => u.id === rec.unit);
    if (at < 0) throw new Error(`journal names unit ${rec.unit}, which is not running; was the plan or executor changed mid-run?`);
    const [u] = this.running.splice(at, 1) as [Unit];
    const ns = this.node(u.nodeId);
    const cost = rec.costUsd ?? 0;
    ns.costUsd += cost;
    this.state.costUsd += cost;
    const end = rec.startedAtMs + rec.durationMs;
    ns.startedAtMs = Math.min(ns.startedAtMs ?? rec.startedAtMs, rec.startedAtMs);
    ns.durationMs = Math.max(ns.durationMs ?? 0, end - ns.startedAtMs);
    const result: UnitResult = { ok: rec.ok, costUsd: cost, durationMs: rec.durationMs, startedAtMs: rec.startedAtMs, ...(rec.outputs ? { outputs: rec.outputs } : {}), ...(rec.error !== undefined ? { error: rec.error } : {}) };
    const n = this.graph.nodes.get(u.nodeId)!;

    if (u.kind === "task") {
      if (rec.ok) this.nodeDone(u.nodeId, rec.outputs!);
      else this.nodeFailed(u.nodeId, rec.error!);
      return;
    }
    if (u.kind === "select") {
      if (!rec.ok) return this.nodeFailed(u.nodeId, rec.error!);
      ns.selected = rec.selected!;
      if (rec.reason !== undefined) ns.selectReason = rec.reason;
      this.event({ type: "node.selected", nodeId: u.nodeId, index: rec.selected!, ...(rec.reason !== undefined ? { reason: rec.reason } : {}) });
      return this.nodeDone(u.nodeId, ns.candidates![rec.selected!]!.outputs!);
    }

    const slots = u.kind === "item" ? ns.items! : ns.candidates!;
    slots[u.index!] = result;
    this.event({ type: "unit.completed", nodeId: u.nodeId, unit: u.id, ok: rec.ok, ...(rec.error !== undefined ? { error: rec.error } : {}) });
    if (ns.status !== "running") return; // the node already failed; this was a straggler
    if (u.kind === "item") {
      if (!rec.ok) return this.nodeFailed(u.nodeId, `item ${u.index} failed: ${rec.error}`);
      if (slots.every((s) => s !== null)) this.nodeDone(u.nodeId, Object.fromEntries(this.outputsOf(n).map((o) => [o, slots.map((s) => s!.outputs![o])])));
      return;
    }
    if (slots.some((s) => s === null)) return;
    if (!slots.some((s) => s!.ok)) return this.nodeFailed(u.nodeId, `all ${slots.length} candidates failed (${slots.map((s, i) => `#${i}: ${s!.error}`).join("; ")})`);
    this.queue.push({ id: `${u.nodeId}#select`, nodeId: u.nodeId, kind: "select", inputs: {} });
  }

  private nodeDone(id: string, outputs: Record<string, unknown>): void {
    const ns = this.node(id);
    ns.status = "done";
    ns.outputs = outputs;
    this.event({ type: "node.completed", nodeId: id, ...(ns.durationMs !== undefined ? { durationMs: ns.durationMs } : {}), costUsd: ns.costUsd });
  }

  private nodeFailed(id: string, error: string): void {
    const ns = this.node(id);
    ns.status = "failed";
    ns.error = error;
    this.queue = this.queue.filter((u) => u.nodeId !== id);
    this.failures.push({ nodeId: id, error });
    this.event({ type: "node.failed", nodeId: id, error });
  }

  // ── Replanning and fallback ───────────────────────────────────────────────

  private unfinished(): string[] {
    return this.plan.nodes.filter((n) => this.node(n.id).status !== "done").map((n) => n.id);
  }

  /** Called with nothing in flight and at least one failure. Returns a result only for a fallback. */
  private async recover(): Promise<PlanResult | null> {
    const failed = this.failures;
    const max = this.opts.maxBadReplans ?? 2;
    const what = failed.map((f) => `${f.nodeId} failed: ${f.error}`).join("; ");
    if (failed.some((f) => this.fromReplan.has(f.nodeId))) this.state.badReplans++;
    if (!this.opts.replan) return this.fallbackOr("node_failed", `plan ${this.plan.id}: ${what}`, failed);

    let problems: PlanProblem[] = [];
    let last = failed.some((f) => this.fromReplan.has(f.nodeId)) ? `replanned node failed: ${what}` : "";
    while (this.state.badReplans < max) {
      const attempt = ++this.attempts;
      const unfinished = this.unfinished();
      this.event({ type: "replan.started", attempt, failed: failed.map((f) => f.nodeId) });
      let patch: { nodes: PlanNode[]; terminals?: string[] };
      try {
        const args: ReplanArgs = { plan: structuredClone(this.plan), state: structuredClone(this.state), failed: structuredClone(failed), unfinished, attempt, problems };
        let ranLive = false;
        patch = await this.ctx.activity(
          "orchestrate.replan",
          { plan: this.plan.id, attempt, failed, unfinished },
          async () => {
            ranLive = true;
            return normalizePatch(await this.opts.replan!(args));
          },
          { effect: "pure" },
        );
        this.replayed = !ranLive;
      } catch (err) {
        if (isCrash(err)) throw err;
        this.state.badReplans++;
        last = `replan threw: ${message(err)}`;
        problems = [];
        this.event({ type: "replan.rejected", attempt, problems, error: message(err) });
        continue;
      }
      const done = this.plan.nodes.filter((n) => this.node(n.id).status === "done");
      const merged: Plan = { ...this.plan, nodes: [...done, ...patch.nodes] };
      if (patch.terminals !== undefined) merged.terminals = patch.terminals;
      problems = validatePlan(merged, this.opts.catalog, { finished: done.map((n) => n.id) });
      const missing = problems.length ? [] : this.missingInputs(patch.nodes);
      if (problems.length || missing.length) {
        this.state.badReplans++;
        last = problems.length ? `invalid replan: ${problems.map((p) => p.message).join("; ")}` : `replan reads missing plan inputs ${missing.join(", ")}`;
        this.event({ type: "replan.rejected", attempt, problems });
        continue;
      }
      this.applyPatch(merged, patch.nodes, unfinished, attempt);
      return null;
    }
    return this.fallbackOr("replan_exhausted", `plan ${this.plan.id}: ${what}; ${this.state.badReplans} replans failed (last: ${last})`, failed);
  }

  private applyPatch(merged: Plan, added: PlanNode[], unfinished: string[], attempt: number): void {
    const addedIds = new Set(added.map((n) => n.id));
    const removed = unfinished.filter((id) => !addedIds.has(id));
    for (const id of removed) this.node(id).status = "replanned";
    this.state.replans++;
    for (const n of added) {
      const prev = this.state.nodes[n.id];
      if (prev) delete this.state.nodes[n.id]; // re-insert so state order follows the new plan
      this.state.nodes[n.id] = { status: "pending", costUsd: 0, generation: this.state.replans };
      this.enqueued.delete(n.id);
      this.fromReplan.add(n.id);
    }
    this.plan = merged;
    this.graph = new Graph(merged.nodes);
    this.rerank();
    this.failures = [];
    this.queue = [];
    this.event({ type: "replan.applied", attempt, added: added.map((n) => n.id).filter((id) => !unfinished.includes(id)), removed });
  }

  private async fallbackOr(code: PlanFailedCode, reason: string, failed: FailedNode[]): Promise<PlanResult> {
    this.skipUnfinished();
    if (!this.opts.fallback) this.fail(code, reason, { failed });
    this.event({ type: "fallback.started", reason });
    let output: unknown;
    try {
      const args: FallbackArgs = { plan: structuredClone(this.plan), state: structuredClone(this.state), failed: structuredClone(failed), reason };
      let ranLive = false;
      output = await this.ctx.activity(
        "orchestrate.fallback",
        { plan: this.plan.id, reason },
        async () => {
          ranLive = true;
          return (await this.opts.fallback!(args)) ?? null;
        },
        { effect: this.opts.effect ?? "idempotent_external" },
      );
      this.replayed = !ranLive;
    } catch (err) {
      if (isCrash(err)) throw err;
      this.fail("fallback_failed", `${reason}; the fallback failed too: ${message(err)}`, { failed });
    }
    this.event({ type: "plan.completed", status: "fallback" });
    return { status: "fallback", plan: this.plan, state: this.state, outputs: {}, output };
  }

  private skipUnfinished(): void {
    for (const n of this.plan.nodes) {
      const ns = this.node(n.id);
      if (ns.status !== "pending" && ns.status !== "running") continue;
      ns.status = "skipped";
      this.event({ type: "node.skipped", nodeId: n.id });
    }
  }

  private finish(): PlanResult {
    const terminals = this.plan.terminals ?? this.graph.ids.filter((id) => this.graph.consumers.get(id)!.length === 0);
    const outputs = Object.fromEntries(terminals.map((id) => [id, this.node(id).outputs ?? {}]));
    this.event({ type: "plan.completed", status: "succeeded" });
    return { status: "succeeded", plan: this.plan, state: this.state, outputs, output: terminals.length === 1 ? outputs[terminals[0]!] : outputs };
  }

  private fail(code: PlanFailedCode, msg: string, extra: { failed?: FailedNode[]; problems?: PlanProblem[] } = {}): never {
    this.event({ type: "plan.failed", code, message: msg });
    throw new PlanFailed(code, msg, { plan: this.plan, state: this.state, ...extra });
  }

  // ── Data ──────────────────────────────────────────────────────────────────

  private read(ref: string, item?: unknown): unknown {
    const r = parseRef(ref)!;
    if (r.kind === "item") return item;
    if (r.kind === "input") return this.opts.input?.[r.name];
    return this.node(r.node).outputs?.[r.output];
  }

  private resolve(n: PlanNode, item?: unknown): Record<string, unknown> {
    return Object.fromEntries(Object.entries(n.inputs).sort(([a], [b]) => byStr(a, b)).map(([k, ref]) => [k, this.read(ref, item)]));
  }

  private outputsOf(n: PlanNode): string[] {
    return this.opts.catalog[n.step]?.outputs ?? [];
  }

  private missingInputs(nodes: readonly PlanNode[]): string[] {
    const need = new Set<string>();
    for (const n of nodes) for (const ref of Object.values(n.inputs)) {
      const r = parseRef(ref);
      if (r?.kind === "input" && !Object.hasOwn(this.opts.input ?? {}, r.name)) need.add(r.name);
    }
    return [...need].sort(byStr);
  }

  private event(body: EventBody): void {
    if (!this.opts.onEvent) return;
    try {
      this.opts.onEvent({ ...body, replayed: this.replayed } as PlanEvent);
    } catch {
      // observers never break execution
    }
  }
}

function normalizePatch(p: ReplanPatch): { nodes: PlanNode[]; terminals?: string[] } {
  if (Array.isArray(p)) return { nodes: p };
  if (p && typeof p === "object" && Array.isArray(p.nodes)) return { nodes: p.nodes, ...(Array.isArray(p.terminals) ? { terminals: p.terminals } : {}) };
  throw new Error("replan must return an array of plan nodes or { nodes, terminals? }");
}
