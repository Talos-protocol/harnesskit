import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { diffFingerprints, driftSummary, reproVerdict, type Drift } from "../../../ts/src/env/diff.ts";
import { probeEnvironment, type EnvFingerprint } from "../../../ts/src/env/probe.ts";
import type { CommandSpec } from "../lib/command.ts";
import { loadConfig } from "../lib/config.ts";
import { ensureDriverAvailable, makeSandbox, renderDrift, resolveEnvironment, shortHash } from "../lib/environment.ts";
import { CliError, EXIT, usageError } from "../lib/errors.ts";
import { fmtMs, oneLine, truncate } from "../lib/output.ts";
import { displayPath } from "../lib/paths.ts";
import { bool, str } from "./shared.ts";

/**
 * Re-run a Bug Triage repro capsule (.harness/capsules/<id>/, written by
 * ts/src/harnesses/triage). The capsule records the command, the expected
 * failure signature, the recorded exit codes and (since ADR-015) the
 * environment fingerprint it reproduced in. HarnessKit does not rebuild that
 * environment: it diffs it against the current one, reports the drift, and
 * uses it to tell "fixed" apart from "the environment changed".
 */
type Capsule = {
  issue: string;
  command: string;
  files?: string[];
  expected_signature: string;
  runs?: number[];
  fail_rate?: string;
  driver?: string;
  env?: { env_hash?: string; fingerprint?: EnvFingerprint };
};

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

const reproRun: CommandSpec = {
  name: "run",
  summary: "Re-run a triage repro capsule, diff its environment and compare with the recording",
  description: [
    "Diffs the capsule's recorded environment fingerprint against the current environment and",
    "prints the drift, then runs the repro command in the sandbox from the project root (the",
    "hermetic local sandbox, or the container driver harnesskit.json or --image selects) and",
    "checks that it still fails with the recorded signature. Verdicts: reproduces (exit 0);",
    "fixed (no longer reproduces and only the code drifted); env-drift (no longer reproduces",
    "while the toolchain, dependencies or platform drifted); flaky (exit 1 for all three).",
    "--at-recorded runs against the capsule's recorded commit in a temporary git worktree.",
  ].join("\n"),
  args: [{ name: "capsule", description: "Capsule id (the issue id) or a path to .harness/capsules/<id>.", required: true }],
  flags: [
    { name: "runs", type: "string", valueName: "n", description: "How many times to run it (default: as many as were recorded, usually 3)." },
    { name: "timeout", type: "string", valueName: "seconds", description: "Per-run timeout.", default: "60" },
    { name: "image", type: "string", valueName: "image", description: "Run inside this OCI image with the container sandbox (no network, read-only root) instead of the configured driver." },
    { name: "at-recorded", type: "boolean", description: "Run against the capsule's recorded commit in a temporary git worktree (removed afterwards), so only environment drift remains." },
  ],
  examples: [
    { description: "Does issue 42 still reproduce? Shows environment drift first", command: "harnesskit repro run 42" },
    { description: "After a fix: expect fixed (exit 1)", command: "harnesskit repro run 42 --runs 5" },
    { description: "Separate code from environment: run at the recorded commit", command: "harnesskit repro run 42 --at-recorded" },
    { description: "Run the capsule in a container", command: "harnesskit repro run 42 --image node:24-alpine" },
  ],
  async run(ctx) {
    const { ui } = ctx;
    const c = ui.c;
    const ref = ctx.args[0]!;
    const byPath = resolve(ctx.cwd, ref);
    const dir = existsSync(byPath) && statSync(byPath).isDirectory() && existsSync(join(byPath, "capsule.json")) ? byPath : join(ctx.cwd, ".harness", "capsules", ref);
    const capsulePath = join(dir, "capsule.json");
    if (!existsSync(capsulePath)) {
      throw new CliError(`No repro capsule "${ref}" (looked for ${displayPath(capsulePath, ctx.cwd)}).`, {
        hint: "Capsules are written by `harnesskit run triage` when it reproduces an issue. Pass --cwd <repo> if it lives elsewhere.",
        code: "capsule_missing",
      });
    }
    let cap: Capsule;
    try {
      cap = JSON.parse(readFileSync(capsulePath, "utf8")) as Capsule;
    } catch (err) {
      throw new CliError(`capsule.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`, { code: "capsule_invalid" });
    }
    if (typeof cap.command !== "string" || typeof cap.expected_signature !== "string") throw new CliError("capsule.json is missing command or expected_signature.", { code: "capsule_invalid" });

    // Capsule commands are relative to the project root (the triage sandbox root): <root>/.harness/capsules/<id>
    const root = resolve(dir, "..", "..", "..");
    const n = Number(str(ctx, "runs") ?? cap.runs?.length ?? 3);
    const timeoutMs = Number(str(ctx, "timeout") ?? "60") * 1000;
    if (!Number.isInteger(n) || n < 1 || n > 100) throw usageError(`--runs must be an integer from 1 to 100.`);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw usageError("--timeout must be a positive number of seconds.");
    const choice = resolveEnvironment({ root, config: loadConfig(root)?.config, image: str(ctx, "image") });
    ensureDriverAvailable(choice);

    const recorded = cap.env?.fingerprint ? cap.env : null;
    const atRecorded = bool(ctx, "at-recorded");
    let worktree: string | null = null;
    const recordedCommit = recorded?.fingerprint?.git?.commit ?? null;
    if (atRecorded) {
      if (!recordedCommit) {
        throw new CliError(`Capsule #${cap.issue ?? basename(dir)} has no recorded commit${recorded ? "" : " (it predates environment fingerprints)"}, so --at-recorded has nothing to check out.`, { code: "capsule_no_commit" });
      }
      try {
        git(root, ["cat-file", "-e", `${recordedCommit}^{commit}`]);
      } catch {
        throw new CliError(`The recorded commit ${recordedCommit.slice(0, 12)} is not in ${displayPath(root, ctx.cwd)}.`, { hint: "Fetch it (git fetch) and try again.", code: "commit_missing" });
      }
      worktree = mkdtempSync(join(tmpdir(), "hk-repro-"));
      try {
        git(root, ["worktree", "add", "--detach", "--force", worktree, recordedCommit]);
        // The capsule itself lives under .harness/ (not committed): bring it along.
        cpSync(dir, join(worktree, relative(root, dir)), { recursive: true });
      } catch (err) {
        removeWorktree(root, worktree);
        throw new CliError(`Could not create a worktree at ${recordedCommit.slice(0, 12)}: ${err instanceof Error ? oneLine(err.message) : String(err)}`, { code: "worktree_failed" });
      }
    }

    const onSigint = () => {
      if (worktree) removeWorktree(root, worktree);
      process.exit(EXIT.INTERRUPTED);
    };
    process.once("SIGINT", onSigint);
    try {
      const execRoot = worktree ?? root;
      const sb = makeSandbox(execRoot, choice);
      ui.spinner.start("Fingerprinting the environment");
      const current = await probeEnvironment(execRoot, { sandbox: sb });
      ui.spinner.stop();
      const drifts: Drift[] | null = recorded?.fingerprint ? diffFingerprints(recorded.fingerprint, current.fingerprint) : null;

      if (!ui.quiet) {
        ui.log(`${c.bold("▲ HarnessKit")} ${c.dim("·")} ${c.bold(`repro capsule #${cap.issue ?? basename(dir)}`)}`);
        ui.kv([
          ["command", cap.command],
          ["expects", `non-zero exit with "${truncate(cap.expected_signature, 70)}"`],
          ["recorded", `${cap.fail_rate ?? "?"} failing · exit ${(cap.runs ?? []).join(",") || "?"} · ${cap.driver ?? "local"} sandbox · env ${shortHash(recorded?.env_hash)}`],
          ["sandbox", choice.label],
          ["tree", worktree ? `recorded commit ${recordedCommit!.slice(0, 12)} ${c.dim(`(temporary worktree ${displayPath(worktree, ctx.cwd)})`)}` : "current working tree"],
        ]);
        ui.log();
        if (drifts === null) ui.log(`${c.yellow("▲")} The capsule predates environment fingerprints: drift since it was recorded is unknown.`);
        else if (!drifts.length) ui.log(`${c.green("✓")} Environment matches the recording ${c.dim(`(env ${shortHash(current.env_hash)})`)}`);
        else {
          ui.log(`${c.yellow("▲")} ${c.bold(`Environment drift since the capsule was recorded (${drifts.length})`)}`);
          renderDrift(ui, drifts);
        }
        if (worktree && recorded?.fingerprint?.git?.dirty) ui.log(c.dim("  The capsule was recorded on a dirty tree; the worktree holds the committed state only."));
        ui.log();
      }

      const results: { exit: number; signature: boolean; timedOut: boolean; ms: number; output: string }[] = [];
      for (let i = 0; i < n; i++) {
        ui.spinner.start(`run ${i + 1}/${n}`);
        const t = Date.now();
        const r = await sb.exec(cap.command, { timeoutMs });
        ui.spinner.stop();
        const output = r.stdout + r.stderr;
        const res = { exit: r.exit_code, signature: output.includes(cap.expected_signature), timedOut: r.timed_out, ms: Date.now() - t, output };
        results.push(res);
        const reproduced = res.exit !== 0 && res.signature;
        ui.log(`  ${reproduced ? c.red("✗") : c.green("✓")} run ${i + 1}  ${c.dim(`exit ${res.exit}${res.timedOut ? " (timed out)" : ""} · signature ${res.signature ? "found" : "missing"} · ${fmtMs(res.ms)}`)}`);
      }

      const reproducing = results.filter((r) => r.exit !== 0 && r.signature).length;
      const verdict = reproVerdict(reproducing, n, drifts);
      const matches = verdict === "reproduces";
      if (ui.opts.json) {
        ui.json({
          capsule: dir,
          issue: cap.issue,
          command: cap.command,
          expected_signature: cap.expected_signature,
          recorded: { runs: cap.runs ?? null, fail_rate: cap.fail_rate ?? null, env_hash: recorded?.env_hash ?? null, commit: recordedCommit },
          environment: { driver: choice.driver, image: choice.image, source: choice.source, env_hash: current.env_hash },
          drift: drifts,
          driftSummary: drifts ? driftSummary(drifts) : null,
          atRecorded: worktree ? { commit: recordedCommit, worktree } : null,
          verdict,
          matchesRecording: matches,
          reproducing,
          results: results.map(({ output, ...r }) => ({ ...r, output: truncate(output, 2000) })),
        });
        return matches ? 0 : 1;
      }
      ui.log();
      const envDrift = (drifts ?? []).filter((d) => d.severity !== "code");
      if (verdict === "reproduces") ui.log(`${c.green("✓")} ${c.bold("Matches the recording")}: still fails ${reproducing}/${n} with the expected signature.`);
      else if (verdict === "flaky" && reproducing > 0) ui.log(`${c.yellow("▲")} ${c.bold("Flaky")}: failed with the signature ${reproducing}/${n} times (recorded ${cap.fail_rate ?? "3/3"}).`);
      else if (verdict === "flaky") ui.log(`${c.yellow("▲")} ${c.bold("Flaky")}: no longer reproduces (0/${n}) although neither the code nor the environment changed; the failure is nondeterministic.`);
      else if (verdict === "env-drift") {
        ui.log(`${c.yellow("▲")} ${c.bold("Environment drift")}: no longer reproduces (0/${n}), but the ${[...new Set(envDrift.map((d) => d.severity))].join(" and ").replace(/ and (?=.* and )/g, ", ")} drifted too, so the change cannot be credited to the code.`);
        if (!worktree && (drifts ?? []).some((d) => d.severity === "code")) ui.hint(`Separate the two with ${c.cyan(`harnesskit repro run ${ref} --at-recorded`)}, and restore the recorded toolchain to confirm a fix.`);
        else ui.hint("Restore the recorded toolchain, dependencies or platform (see the drift above) to confirm.");
      } else {
        ui.log(`${c.green("✓")} ${c.bold("Fixed")}: the capsule no longer reproduces (0/${n})${drifts ? " and only the code changed since it was recorded." : "."}`);
        if (!drifts) ui.hint("The capsule predates environment fingerprints, so environment drift cannot be ruled out.");
      }
      if (verdict !== "reproduces") {
        const last = results[results.length - 1];
        if (last && last.output.trim()) ui.log(c.dim(`  last output: ${truncate(oneLine(last.output), 140)}`));
      }
      return matches ? 0 : 1;
    } finally {
      process.removeListener("SIGINT", onSigint);
      if (worktree) removeWorktree(root, worktree);
    }
  },
};

function removeWorktree(root: string, worktree: string): void {
  try {
    git(root, ["worktree", "remove", "--force", worktree]);
  } catch {
    // fall through: remove the directory and prune the registration
  }
  rmSync(worktree, { recursive: true, force: true });
  try {
    git(root, ["worktree", "prune"]);
  } catch {
    // not fatal
  }
}

export const repro: CommandSpec = {
  name: "repro",
  group: "runs",
  summary: "Work with triage repro capsules",
  subcommands: [reproRun],
  examples: [
    { description: "Re-run the capsule for issue 42", command: "harnesskit repro run 42" },
    { description: "Re-run it at the commit it was recorded on", command: "harnesskit repro run 42 --at-recorded" },
  ],
};
