import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalize } from "../../core/jcs.ts";
import { FileJournalStore } from "../../durable/journal.ts";
import { wilson } from "../stats.ts";
import { normalizedTrajectory, SCENARIOS, type EffectCounter } from "./durable-scenarios.ts";
import type { PositionResult } from "./durable-worker.ts";
import type { CaseOutcome, ComponentEval } from "./types.ts";

const WORKER = join(import.meta.dirname, "durable-worker.ts");

function runWorker(harness: string, points: string[]): Promise<PositionResult[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER, harness, points.join(",")], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`durable worker for ${harness} exited ${code}: ${err.slice(-2000)}`));
      try {
        resolve(JSON.parse(out) as PositionResult[]);
      } catch (e) {
        reject(new Error(`durable worker output unreadable: ${(e as Error).message}; stderr: ${err.slice(-1000)}`));
      }
    });
  });
}

export type CrashRow = PositionResult & { kind: "append" | "effect"; recovered: boolean; sameOutcome: boolean; sameEffects: boolean; sameTrajectory: boolean };

/**
 * Crash a scripted run of `harness` at every journal position (and, where the
 * scenario can intercept side effects, right after every side effect), resume,
 * and compare with the uncrashed run.
 */
export async function crashEverywhere(harness: string, opts: { concurrency?: number; points?: string[]; stride?: number } = {}) {
  const s = SCENARIOS[harness]!;
  const refDir = mkdtempSync(join(tmpdir(), "hk-eval-durable-"));
  s.setup(refDir);
  const counter: EffectCounter = { count: 0 };
  const ref = await s.run(refDir, {}, counter);
  const journal = join(ref.runDir, "journal.jsonl");
  const total = new FileJournalStore(journal).load().length;
  const refEffects = canonicalize(s.effects(refDir));
  const refTrajectory = normalizedTrajectory(journal);
  rmSync(refDir, { recursive: true, force: true });

  const stride = Math.max(1, Math.floor(opts.stride ?? 1));
  const points =
    opts.points ?? [
      ...Array.from({ length: total }, (_, i) => `a:${i + 1}`).filter((_, i) => i % stride === 0),
      ...(s.injectableEffects ? Array.from({ length: counter.count }, (_, i) => `e:${i + 1}`).filter((_, i) => i % stride === 0) : []),
    ];
  const workers = Math.max(1, Math.min(opts.concurrency ?? Math.max(1, availableParallelism() - 1), 8, points.length));
  const chunks: string[][] = Array.from({ length: workers }, () => []);
  points.forEach((p, i) => chunks[i % workers]!.push(p));
  const results = (await Promise.all(chunks.map((c) => runWorker(harness, c)))).flat();
  const order = new Map(points.map((p, i) => [p, i]));
  results.sort((a, b) => order.get(a.point)! - order.get(b.point)!);

  const rows: CrashRow[] = results.map((r) => {
    const sameOutcome = r.outcome === ref.outcome;
    const sameEffects = r.effects === refEffects;
    return { ...r, kind: r.point.startsWith("e:") ? "effect" : "append", recovered: r.crashed && sameOutcome && sameEffects, sameOutcome, sameEffects, sameTrajectory: r.trajectory === refTrajectory };
  });
  return { harness, ref_outcome: ref.outcome, journal_events: total, side_effects: counter.count, injectable_effects: s.injectableEffects, rows };
}

function summary(rows: CrashRow[]) {
  const recovered = rows.filter((x) => x.recovered).length;
  return {
    positions: rows.length,
    recovered,
    recovered_ci95: wilson(recovered, rows.length),
    trajectory_identical: rows.filter((x) => x.sameTrajectory).length,
  };
}

export const durableCrashResume: ComponentEval = {
  id: "durable.crash_resume",
  title: "Durable execution: crash at every journal position (and after every side effect), resume, compare with the uncrashed run",
  component: "ts/src/durable/context.ts (positional replay, reconcile) via each harness",
  positive: "crash point recovered (resumed outcome and side effects equal the uncrashed run)",
  splits: ["all"],
  async run({ crashStride }) {
    const stride = Math.max(1, Math.floor(crashStride ?? 1));
    const started = performance.now();
    const metrics: Record<string, Record<string, unknown>> = {};
    const failures: CaseOutcome[] = [];
    const by_category: Record<string, { n: number; correct: number }> = {};
    const all: CrashRow[] = [];
    for (const harness of Object.keys(SCENARIOS)) {
      const r = await crashEverywhere(harness, { stride });
      all.push(...r.rows);
      const appendRows = r.rows.filter((x) => x.kind === "append");
      const effectRows = r.rows.filter((x) => x.kind === "effect");
      metrics[harness] = {
        reference_outcome: r.ref_outcome,
        journal_events: r.journal_events,
        after_append: summary(appendRows),
        after_effect: r.injectable_effects ? { side_effects: r.side_effects, ...summary(effectRows) } : "not injected: the harness exposes no sandbox or tracker to wrap (multi builds its own; research has no external effects)",
        crashed_as_injected: r.rows.filter((x) => x.crashed).length,
        trajectory_divergent_points: r.rows.filter((x) => x.recovered && !x.sameTrajectory).map((x) => x.point),
      };
      by_category[`${harness}/after_append`] = { n: appendRows.length, correct: appendRows.filter((x) => x.recovered).length };
      if (effectRows.length) by_category[`${harness}/after_effect`] = { n: effectRows.length, correct: effectRows.filter((x) => x.recovered).length };
      for (const x of r.rows.filter((y) => !y.recovered)) {
        failures.push({
          id: `${harness}@${x.point}`,
          category: `${harness}/after_${x.kind}`,
          expected: `outcome ${r.ref_outcome}, identical side effects`,
          got: x.error ? `error: ${x.error}` : `${x.crashed ? "" : `did not crash (first outcome ${x.first_outcome}); `}outcome ${x.outcome}${x.reason ? ` (${x.reason.slice(0, 160)})` : ""}${x.sameEffects ? "" : "; side effects differ"}`,
          correct: false,
        });
      }
    }
    metrics["all"] = {
      ...summary(all),
      after_append: summary(all.filter((x) => x.kind === "append")),
      after_effect: summary(all.filter((x) => x.kind === "effect")),
    };
    return {
      id: this.id,
      title: this.title,
      component: this.component,
      fixtures: "ts/src/evals/components/durable-scenarios.ts",
      split: "all",
      fixture_version: null,
      fixtures_sha256: null,
      frozen: false,
      positive: this.positive,
      ...(stride > 1 ? { sample: `every ${stride}th crash point (positions 1, ${stride + 1}, ${2 * stride + 1}, … and the same for side effects)` } : {}),
      metrics,
      by_category,
      failures,
      notes: [
        "No dev/test split: the eval is exhaustive over every journal position and side effect of fixed scripted runs, so there is nothing to hold out.",
        "after_append: DurableContext.crashAfterAppends kills the run right after the Nth journal append, for every N in 1..(events in the uncrashed journal).",
        "after_effect: an instrumented sandbox / issue tracker kills the run right after the Kth side effect (file write, shell command, label write, comment) and before the activity's completion is journaled, for every K. On resume the activity re-runs, or is reconciled for external effects.",
        "Side effects compared: coding = commit subjects, HEAD tree, worktree status, edited file; triage = tracker labels and comments, repro capsule files, source untouched; research = rendered report and claim graph; multi = integration-branch tree, files and merge log, main untouched.",
        "trajectory_identical additionally requires the resumed journal to equal the uncrashed one event-for-event (timestamps, commit hashes and temp paths normalized). It is reported, not required: after a mid-effect crash a re-executed tool may legitimately report differently.",
        "Multi-agent and research construct their own side-effect boundaries, so only journal-position crashes are injected there; multi crashes hit the supervisor's journal, and child Coding Agent runs resume from their own journals.",
      ],
      duration_ms: Math.round(performance.now() - started),
    };
  },
};
