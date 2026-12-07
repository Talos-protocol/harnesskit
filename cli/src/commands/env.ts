import { diffFingerprints, driftSummary } from "../../../ts/src/env/diff.ts";
import { probeEnvironment } from "../../../ts/src/env/probe.ts";
import type { CommandContext, CommandSpec, FlagSpec } from "../lib/command.ts";
import { loadConfig } from "../lib/config.ts";
import { makeSandbox, loadEnvRef, renderDrift, renderFingerprint, resolveEnvironment, shortHash, type EnvChoice, type EnvRef } from "../lib/environment.ts";
import { displayPath } from "../lib/paths.ts";
import { bool, str } from "./shared.ts";

/**
 * `harnesskit env`: show the environment fingerprint and diff recorded ones
 * (design doc 11, ADR-015). Detection only: HarnessKit never builds or
 * changes the environment.
 */

const IMAGE_FLAG: FlagSpec = {
  name: "image",
  type: "string",
  valueName: "image",
  description: "Probe inside this OCI image (container driver) instead of the driver harnesskit.json selects.",
};

async function probeCurrent(ctx: CommandContext, docker: boolean): Promise<{ choice: EnvChoice; rec: Awaited<ReturnType<typeof probeEnvironment>> }> {
  const choice = resolveEnvironment({ root: ctx.cwd, config: loadConfig(ctx.cwd)?.config, image: str(ctx, "image") });
  ctx.ui.spinner.start("Fingerprinting the environment");
  try {
    const rec = await probeEnvironment(ctx.cwd, { sandbox: makeSandbox(ctx.cwd, choice), docker });
    return { choice, rec };
  } finally {
    ctx.ui.spinner.stop();
  }
}

const show: CommandSpec = {
  name: "show",
  summary: "Show the current environment fingerprint and capabilities",
  description: [
    "Detects what the environment provides where harness commands run: runtimes and",
    "package managers on PATH, lockfile hashes, declared toolchain versions, devcontainer /",
    "Dockerfile presence, commit and dirty state, locale and the sandbox driver. The env hash",
    "is the sha256 of the canonical JSON of that fingerprint; every run records it in env.json.",
  ].join("\n"),
  flags: [IMAGE_FLAG],
  examples: [
    { description: "Human-readable fingerprint", command: "harnesskit env show" },
    { description: "Full fingerprint as JSON", command: "harnesskit env show --json" },
  ],
  async run(ctx) {
    const { ui } = ctx;
    const { choice, rec } = await probeCurrent(ctx, true);
    if (ui.opts.json) {
      ui.json({ ...rec, environment: { driver: choice.driver, image: choice.image, source: choice.source } });
      return 0;
    }
    ui.log(`${ui.c.bold("▲ harnesskit env")} ${ui.c.dim(`· ${displayPath(ctx.cwd)} · probed in ${rec.duration_ms}ms`)}\n`);
    renderFingerprint(ui, rec, choice);
    ui.hint("HarnessKit detects environments; it does not manage them. Compare with a run or capsule: harnesskit env diff <run-id|capsule>");
    return 0;
  },
};

const diff: CommandSpec = {
  name: "diff",
  summary: "Diff two environment fingerprints (default: against the current one)",
  description: [
    "Each side is a run id (its env.json), a capsule id (its capsule.json env), or a path to",
    "an env.json or capsule.json. With one argument it is compared with the current",
    "environment. Drifts are classed code, toolchain, deps or platform.",
  ].join("\n"),
  args: [
    { name: "from", description: "Run id, capsule id, or path to env.json / capsule.json.", required: true },
    { name: "to", description: "Same forms; default: the current environment." },
  ],
  flags: [IMAGE_FLAG, { name: "exit-code", type: "boolean", description: "Exit 1 when anything drifted." }],
  examples: [
    { description: "What changed since run coding-1a2b3c recorded its environment?", command: "harnesskit env diff coding-1a2b3c" },
    { description: "Compare a repro capsule with the current environment", command: "harnesskit env diff 42 --json" },
    { description: "Compare two runs", command: "harnesskit env diff coding-1a2b3c coding-4d5e6f" },
  ],
  async run(ctx) {
    const { ui } = ctx;
    const c = ui.c;
    const from = loadEnvRef(ctx.cwd, ctx.args[0]!);
    let to: EnvRef;
    if (ctx.args[1]) to = loadEnvRef(ctx.cwd, ctx.args[1]);
    else {
      const { rec } = await probeCurrent(ctx, false);
      to = { ref: "current", kind: "current", path: null, env: rec };
    }
    const drifts = diffFingerprints(from.env.fingerprint, to.env.fingerprint);
    const code = bool(ctx, "exit-code") && drifts.length ? 1 : 0;
    const side = (r: EnvRef) => ({ ref: r.ref, kind: r.kind, path: r.path, env_hash: r.env.env_hash || null });
    if (ui.opts.json) {
      ui.json({ from: side(from), to: side(to), identical: drifts.length === 0, summary: driftSummary(drifts), drifts });
      return code;
    }
    const label = (r: EnvRef) => `${r.kind === "current" ? "current environment" : `${r.kind} ${r.ref}`} ${c.dim(`(env ${shortHash(r.env.env_hash)})`)}`;
    ui.log(`${c.bold("▲ harnesskit env diff")}\n`);
    ui.kv([["from", label(from)], ["to", label(to)]]);
    ui.log();
    if (!drifts.length) {
      ui.log(`${c.green("✓")} No drift: the fingerprints are identical.`);
      return code;
    }
    const s = driftSummary(drifts);
    ui.log(`${c.yellow("▲")} ${c.bold(`${drifts.length} drift${drifts.length === 1 ? "" : "s"}`)} ${c.dim(Object.entries(s).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(" · "))}`);
    renderDrift(ui, drifts);
    return code;
  },
};

export const env: CommandSpec = {
  name: "env",
  group: "runs",
  summary: "Show and diff environment fingerprints",
  subcommands: [show, diff],
  defaultSubcommand: "show",
  examples: [
    { description: "Fingerprint the current environment", command: "harnesskit env show" },
    { description: "Drift since a run started", command: "harnesskit env diff <run-id>" },
  ],
};
