import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalize } from "../../core/jcs.ts";
import { normalizedTrajectory, SCENARIOS, type CrashPlan } from "./durable-scenarios.ts";

/**
 * Worker process for the crash/resume eval. For each crash point, run a fresh
 * fixture until it crashes, resume it, and report outcome, side effects and
 * the normalized trajectory. Runs in its own process because journal appends
 * fsync synchronously.
 *
 *   node durable-worker.ts <harness> <a:N|e:K,...>
 *
 * `a:N` crashes right after the Nth journal append; `e:K` right after the Kth
 * side effect, before its completion is journaled.
 */
export type PositionResult = {
  point: string;
  crashed: boolean;
  first_outcome: string;
  outcome: string;
  reason?: string;
  effects: string;
  trajectory: string;
  error?: string;
};

export function planOf(point: string): CrashPlan {
  const [kind, n] = point.split(":");
  return kind === "e" ? { crashAfterEffect: Number(n) } : { crashAfterAppends: Number(n) };
}

export async function runPoint(harness: string, point: string): Promise<PositionResult> {
  const s = SCENARIOS[harness];
  if (!s) throw new Error(`unknown harness ${harness}`);
  const dir = mkdtempSync(join(tmpdir(), "hk-eval-durable-"));
  try {
    s.setup(dir);
    const first = await s.run(dir, planOf(point));
    const second = first.outcome === "crashed" ? await s.run(dir) : first;
    return {
      point,
      crashed: first.outcome === "crashed",
      first_outcome: first.outcome,
      outcome: second.outcome,
      ...(second.reason ? { reason: second.reason } : {}),
      effects: canonicalize(s.effects(dir)),
      trajectory: normalizedTrajectory(join(second.runDir, "journal.jsonl")),
    };
  } catch (e) {
    return { point, crashed: false, first_outcome: "error", outcome: "error", effects: "", trajectory: "", error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [harness, list] = process.argv.slice(2);
  const out: PositionResult[] = [];
  for (const p of (list ?? "").split(",").filter(Boolean)) out.push(await runPoint(harness!, p));
  process.stdout.write(JSON.stringify(out));
}
