import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { ContainerSandbox, LocalSandbox, type Sandbox } from "../../../ts/src/sandbox/sandbox.ts";
import type { CommandSpec } from "../lib/command.ts";
import { CliError, usageError } from "../lib/errors.ts";
import { fmtMs, oneLine, truncate } from "../lib/output.ts";
import { displayPath } from "../lib/paths.ts";
import { str } from "./shared.ts";

/**
 * Re-run a Bug Triage repro capsule (.harness/capsules/<id>/, written by
 * ts/src/harnesses/triage). v0 capsules record the command, the expected
 * failure signature and the recorded exit codes; there is no EnvSpec or
 * env.lock yet (design doc 11 §6.4), so this re-runs the command in the
 * hermetic sandbox against the current tree and compares with the recording.
 */
type Capsule = { issue: string; command: string; files?: string[]; expected_signature: string; runs?: number[]; fail_rate?: string; driver?: string };

const reproRun: CommandSpec = {
  name: "run",
  summary: "Re-run a triage repro capsule and compare with the recording",
  description: [
    "Runs the capsule's repro command in the hermetic sandbox (allowlisted env, CI=1, TZ=UTC)",
    "from the project root, the same way the triage harness's repro gate did, and checks",
    "that it still fails with the recorded signature. Exits 0 when the result matches the",
    "recording (the bug still reproduces) and 1 when it diverges (fixed, flaky or changed).",
  ].join("\n"),
  args: [{ name: "capsule", description: "Capsule id (the issue id) or a path to .harness/capsules/<id>.", required: true }],
  flags: [
    { name: "runs", type: "string", valueName: "n", description: "How many times to run it (default: as many as were recorded, usually 3)." },
    { name: "timeout", type: "string", valueName: "seconds", description: "Per-run timeout.", default: "60" },
    { name: "image", type: "string", valueName: "image", description: "Run inside this OCI image with the container sandbox (no network, read-only root) instead of locally." },
  ],
  examples: [
    { description: "Does issue 42 still reproduce?", command: "harnesskit repro run 42" },
    { description: "After a fix: expect divergence (exit 1)", command: "harnesskit repro run 42 --runs 5" },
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
    const image = str(ctx, "image");
    const sb: Sandbox = image ? new ContainerSandbox(root, image) : new LocalSandbox(root);

    if (!ui.quiet) {
      ui.log(`${c.bold("▲ HarnessKit")} ${c.dim("·")} ${c.bold(`repro capsule #${cap.issue ?? basename(dir)}`)}`);
      ui.kv([
        ["command", cap.command],
        ["expects", `non-zero exit with "${truncate(cap.expected_signature, 70)}"`],
        ["recorded", `${cap.fail_rate ?? "?"} failing · exit ${(cap.runs ?? []).join(",") || "?"} · ${cap.driver ?? "local"} sandbox`],
        ["sandbox", image ? `container ${image}` : "local (hermetic env)"],
      ]);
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
    const matches = reproducing === n;
    const verdict = matches ? "reproduces" : reproducing === 0 ? "no-longer-reproduces" : "flaky";
    if (ui.opts.json) {
      ui.json({ capsule: dir, issue: cap.issue, command: cap.command, expected_signature: cap.expected_signature, recorded: { runs: cap.runs ?? null, fail_rate: cap.fail_rate ?? null }, verdict, matchesRecording: matches, results: results.map(({ output, ...r }) => ({ ...r, output: truncate(output, 2000) })) });
      return matches ? 0 : 1;
    }
    ui.log();
    if (matches) ui.log(`${c.green("✓")} ${c.bold("Matches the recording")}: still fails ${reproducing}/${n} with the expected signature.`);
    else if (verdict === "flaky") ui.log(`${c.yellow("▲")} ${c.bold("Diverges")}: failed with the signature ${reproducing}/${n} times (recorded ${cap.fail_rate ?? "3/3"}). Flaky or partially fixed.`);
    else {
      ui.log(`${c.yellow("▲")} ${c.bold("Diverges")}: the capsule no longer reproduces (0/${n}). Fixed, or the environment changed.`);
      const last = results[results.length - 1];
      if (last && last.output.trim()) ui.log(c.dim(`  last output: ${truncate(oneLine(last.output), 140)}`));
    }
    ui.hint("v0 capsules pin the command and signature only; EnvSpec / env.lock pinning is not built yet (docs/design/11-environments.md §6.4).");
    return matches ? 0 : 1;
  },
};

export const repro: CommandSpec = {
  name: "repro",
  group: "runs",
  summary: "Work with triage repro capsules",
  subcommands: [reproRun],
  examples: [{ description: "Re-run the capsule for issue 42", command: "harnesskit repro run 42" }],
};
