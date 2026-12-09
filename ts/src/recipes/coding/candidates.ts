import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ModelAdapter } from "../../core/types.ts";
import { HARNESS_MANAGED_PATHS } from "../../kernel/library/index.ts";
import { LocalSandbox } from "../../sandbox/sandbox.ts";
import { defaultRunId, runCodingAgent, type CodingConfig, type CodingOutcome } from "./index.ts";

/**
 * Parallel candidates with test-agreement selection.
 *
 * N adaptive coding runs work at once, each in its own git worktree of the
 * repository, so the wall time is one run's. Each accepted candidate brings
 * code and the tests it mapped its requirements to. Every candidate's tests
 * are then run against every candidate's code. The winner is the code that
 * passes the most candidates' tests (CodeT's dual execution agreement: wrong
 * solutions disagree with each other, right ones agree). A test suite counts
 * as much as the number of candidates that pass it, so a suite every
 * candidate fails (most likely a wrong test) counts for nothing. Ties go to
 * the better-supported candidate (verified, partial, unverified), then to the
 * one that needed fewer attempts, then to the earlier one.
 *
 * The winner's change is applied to the repository together with every other
 * candidate's tests that pass on it, so the kept test suite is the union the
 * winning code satisfies. Selection is deterministic code: no model judges.
 */

export type CandidatesConfig = Omit<CodingConfig, "strategy"> & {
  /** How many candidates to run (default 3). 1 is a plain adaptive run. */
  candidates?: number;
  /** One adapter per candidate (tests, or different models per candidate). Default: `adapter` for all. */
  adapters?: ModelAdapter[];
  /** Timeout for one cross-test command (default 120 s). */
  crossTestTimeoutMs?: number;
};

export type Selection = {
  winner: string;
  /** Candidate → the agreement-weighted count of candidates' tests its code passes (its own included). */
  scores: Record<string, number>;
  /** Candidate's tests → on how many candidates' code they pass (their weight). */
  weights: Record<string, number>;
  /** matrix[code][tests] = the tests' command exits 0 on that code. */
  matrix: Record<string, Record<string, boolean>>;
  candidates: Record<string, { outcome: string; attempts: number | null; files: string[]; test_files: string[]; support?: string; reason?: string }>;
};

export type CandidatesOutcome = CodingOutcome & { selection?: Selection };

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const managed = (rel: string) => HARNESS_MANAGED_PATHS.some((p) => rel === p || rel.startsWith(`${p}/`));

/** Files a candidate changed or created in its worktree (harness files excluded), with their content; null = deleted. */
function changedFiles(wt: string): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  const status = git(wt, "status", "--porcelain", "-z", "--untracked-files=all").split("\0").filter(Boolean);
  for (const entry of status) {
    const rel = entry.slice(3);
    if (!rel || managed(rel) || rel.split("/").some((seg) => seg === "node_modules" || seg === "__pycache__")) continue;
    out[rel] = existsSync(join(wt, rel)) ? readFileSync(join(wt, rel), "utf8") : null;
  }
  return out;
}

function writeAll(root: string, files: Record<string, string | null>): void {
  for (const [rel, content] of Object.entries(files)) {
    const file = join(root, rel);
    if (content === null) rmSync(file, { force: true });
    else {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
  }
}

export async function runCodingCandidates(cfg: CandidatesConfig): Promise<CandidatesOutcome> {
  const n = Math.max(1, cfg.candidates ?? 3);
  const runId = cfg.runId ?? defaultRunId(cfg);
  const runDir = join(cfg.repo, ".harness", "runs", runId);
  const { candidates: _n, adapters, crossTestTimeoutMs, ...base } = cfg;
  if (n === 1) return runCodingAgent({ ...base, runId, strategy: "adaptive" });

  const head = git(cfg.repo, "rev-parse", "HEAD").trim();
  const wtRoot = join(cfg.repo, ".harness", "candidates", runId);
  mkdirSync(wtRoot, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  const ids = Array.from({ length: n }, (_, i) => `c${i + 1}`);
  const wts = new Map(ids.map((id) => [id, join(wtRoot, id)]));
  // The candidate's worktree starts from the repository as it is now, uncommitted work included.
  const dirty = changedFiles(cfg.repo);
  try {
    for (const id of ids) {
      const wt = wts.get(id)!;
      if (!existsSync(wt)) git(cfg.repo, "worktree", "add", "-q", "--detach", wt, head);
      writeAll(wt, dirty);
    }
    const runs = await Promise.all(
      ids.map((id, i) =>
        runCodingAgent({ ...base, repo: wts.get(id)!, adapter: adapters?.[i] ?? cfg.adapter, runId: `${runId}-${id}`, strategy: "adaptive", commit: false }).catch(
          (e): CodingOutcome => ({ outcome: "crashed", reason: e instanceof Error ? e.message : String(e), runId: `${runId}-${id}`, runDir: "", case: { task: cfg.task, profile: cfg.profile ?? "standard" }, commits: [] }),
        ),
      ),
    );

    const info: Selection["candidates"] = {};
    const files = new Map<string, Record<string, string | null>>();
    const ok: string[] = [];
    ids.forEach((id, i) => {
      const r = runs[i]!;
      const changed = r.outcome === "success" ? changedFiles(wts.get(id)!) : {};
      for (const k of Object.keys(dirty)) if (changed[k] === dirty[k]) delete changed[k];
      files.set(id, changed);
      const support = r.case.solution?.support;
      info[id] = { outcome: r.outcome, attempts: r.case.implementation?.attempts ?? null, files: Object.keys(changed).sort(), test_files: r.case.solution?.test_files ?? [], ...(support ? { support } : {}), ...(r.reason ? { reason: r.reason } : {}) };
      if (r.outcome === "success" && r.case.solution && Object.keys(changed).length > 0) ok.push(id);
    });
    if (ok.length === 0) {
      const selection: Selection = { winner: "", scores: {}, weights: {}, matrix: {}, candidates: info };
      writeFileSync(join(runDir, "candidates.json"), JSON.stringify(selection, null, 2) + "\n");
      return { outcome: "failed", reason: `no candidate produced an accepted solution (${ids.map((id) => `${id}: ${info[id]!.reason ?? info[id]!.outcome}`).join("; ")})`, runId, runDir, case: runs[0]!.case, commits: [], selection };
    }

    // Cross-test: candidate j's tests on candidate i's code, in a scratch copy of i's worktree.
    const sol = (id: string) => runs[ids.indexOf(id)]!.case.solution!;
    const testsOf = (id: string) => Object.fromEntries(sol(id).test_files.filter((f) => typeof files.get(id)![f] === "string").map((f) => [f, files.get(id)![f] as string]));
    const matrix: Selection["matrix"] = {};
    await Promise.all(
      ok.map(async (code) => {
        matrix[code] = {};
        for (const tests of ok) {
          if (tests === code && info[code]!.support === "verified") {
            matrix[code]![tests] = true; // its own gate ran them and they passed
            continue;
          }
          const scratch = mkdtempSync(join(tmpdir(), "hk-cross-"));
          try {
            cpSync(wts.get(code)!, scratch, { recursive: true, filter: (src) => !/(^|\/)(\.git|\.harness|node_modules)$/.test(src) });
            writeAll(scratch, testsOf(tests));
            const r = await new LocalSandbox(scratch).exec(sol(tests).command, { timeoutMs: crossTestTimeoutMs ?? 120_000 });
            matrix[code]![tests] = r.exit_code === 0 && !r.timed_out;
          } catch {
            matrix[code]![tests] = false;
          } finally {
            rmSync(scratch, { recursive: true, force: true });
          }
        }
      }),
    );
    // A suite weighs as many candidates as pass it: one that every candidate fails carries no signal.
    const weights = Object.fromEntries(ok.map((t) => [t, ok.filter((c) => matrix[c]![t]).length]));
    const scores = Object.fromEntries(ok.map((c) => [c, ok.filter((t) => matrix[c]![t]).reduce((n, t) => n + weights[t]!, 0)]));
    const rank = (id: string) => ({ verified: 0, partial: 1, unverified: 2 })[info[id]!.support as "verified"] ?? 1;
    const winner = [...ok].sort((a, b) => scores[b]! - scores[a]! || rank(a) - rank(b) || (info[a]!.attempts ?? 99) - (info[b]!.attempts ?? 99) || ids.indexOf(a) - ids.indexOf(b))[0]!;
    // Tie on score, support and attempts between a right and a wrong candidate cannot be told apart by tests; the order then decides.
    const selection: Selection = { winner, scores, weights, matrix, candidates: info };
    writeFileSync(join(runDir, "candidates.json"), JSON.stringify(selection, null, 2) + "\n");

    // Apply the winner, then the other candidates' tests that pass on it (never overwriting the winner's files).
    const win = files.get(winner)!;
    writeAll(cfg.repo, win);
    for (const other of ok) {
      if (other === winner || !matrix[winner]![other]) continue;
      writeAll(cfg.repo, Object.fromEntries(Object.entries(testsOf(other)).filter(([f]) => !(f in win))));
    }
    const w = runs[ids.indexOf(winner)]!;
    return { ...w, runId, runDir, commits: [], selection };
  } finally {
    // Keep each candidate's run (journal, case) in the repository, so trajectories and token use survive the worktrees.
    for (const [id, wt] of wts) {
      const src = join(wt, ".harness", "runs", `${runId}-${id}`);
      if (existsSync(src)) cpSync(src, join(cfg.repo, ".harness", "runs", `${runId}-${id}`), { recursive: true });
    }
    for (const wt of wts.values()) {
      try {
        git(cfg.repo, "worktree", "remove", "--force", wt);
      } catch {
        rmSync(wt, { recursive: true, force: true });
      }
    }
    try {
      git(cfg.repo, "worktree", "prune");
    } catch {
      /* not a git repository any more */
    }
    rmSync(wtRoot, { recursive: true, force: true });
  }
}
