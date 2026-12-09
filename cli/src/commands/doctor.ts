import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { probeEnvironment, type EnvRecord } from "../../../ts/src/env/probe.ts";
import type { CommandContext, CommandSpec } from "../lib/command.ts";
import { CONFIG_FILE, DEFAULT_MODELS, loadConfig, type HarnessKitConfig } from "../lib/config.ts";
import { capabilityLine, makeSandbox, resolveEnvironment, type EnvChoice } from "../lib/environment.ts";
import { CliError } from "../lib/errors.ts";
import { padEnd } from "../lib/output.ts";
import { displayPath, findRepoRoot } from "../lib/paths.ts";
import { describeRegistry, REGISTRY_FLAG, registryFor } from "./shared.ts";

export type CheckStatus = "ok" | "warn" | "fail" | "skip";
export type Check = { id: string; label: string; status: CheckStatus; required: boolean; detail: string; hint?: string };

const MIN_NODE: [number, number] = [22, 18];

function version(cmd: string, args: string[] = ["--version"], timeoutMs = 5000): string | null {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"] });
  if (r.error || r.status !== 0) return null;
  const out = `${r.stdout}${r.stderr}`.trim().split("\n")[0] ?? "";
  return /(\d+\.\d+(?:\.\d+)?)/.exec(out)?.[1] ?? (out || "installed");
}

function tool(id: string, label: string, cmd: string, required: boolean, why: string, args?: string[]): Check {
  const v = version(cmd, args);
  if (v) return { id, label, status: "ok", required, detail: v };
  return { id, label, status: required ? "fail" : "skip", required, detail: "not found", hint: why };
}

export async function runChecks(ctx: CommandContext): Promise<Check[]> {
  const checks: Check[] = [];

  const [maj, min] = process.versions.node.split(".").map(Number) as [number, number];
  const nodeOk = maj > MIN_NODE[0] || (maj === MIN_NODE[0] && min >= MIN_NODE[1]);
  checks.push({
    id: "node",
    label: "Node.js",
    status: nodeOk ? "ok" : "fail",
    required: true,
    detail: `${process.versions.node}${nodeOk ? "" : ` (need ≥ ${MIN_NODE.join(".")})`}`,
    ...(nodeOk ? {} : { hint: "Node 22.18+ runs TypeScript directly (type stripping). Install Node 24 LTS." }),
  });
  checks.push(tool("git", "git", "git", true, "Harnesses commit, diff and use worktrees. Install git."));

  const pnpm = version("pnpm");
  const npm = version("npm");
  checks.push({
    id: "package-manager",
    label: "pnpm / npm",
    status: pnpm || npm ? "ok" : "fail",
    required: true,
    detail: [pnpm && `pnpm ${pnpm}`, npm && `npm ${npm}`].filter(Boolean).join(", ") || "neither found",
    ...(pnpm || npm ? {} : { hint: "Needed to install item dependencies." }),
  });

  checks.push(tool("python", "python3", "python3", false, "Optional: cross-language conformance (harnesskit conformance)."));
  checks.push(tool("uv", "uv", "uv", false, "Optional: the Python implementation's environment."));
  checks.push(tool("cargo", "cargo", "cargo", false, "Optional: the Rust implementation and conformance."));
  checks.push(await engineCheck());

  const dockerV = version("docker");
  if (!dockerV) checks.push({ id: "docker", label: "docker", status: "skip", required: false, detail: "not found", hint: "Optional: the container sandbox (--image, ContainerSandbox)." });
  else {
    const daemon = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] });
    const up = daemon.status === 0;
    checks.push({ id: "docker", label: "docker", status: up ? "ok" : "warn", required: false, detail: up ? `${dockerV}, daemon running` : `${dockerV}, daemon not reachable`, ...(up ? {} : { hint: "Start Docker to use the container sandbox." }) });
  }

  // harnesskit.json
  let config = null;
  try {
    config = loadConfig(ctx.cwd);
    checks.push(
      config
        ? { id: "config", label: CONFIG_FILE, status: "ok", required: false, detail: `valid · installDir ${config.config.installDir}/` }
        : { id: "config", label: CONFIG_FILE, status: "warn", required: false, detail: "not found", hint: "Run `harnesskit init` to use add/diff in this project." },
    );
  } catch (err) {
    checks.push({ id: "config", label: CONFIG_FILE, status: "fail", required: true, detail: err instanceof CliError ? err.message.replace(`${CONFIG_FILE} `, "") : String(err), hint: "Fix it or recreate it with `harnesskit init --force`." });
  }

  checks.push(...(await apiKeyChecks(config?.config)));

  // registry
  try {
    const reg = registryFor(ctx, config);
    const idx = await reg.source.index();
    checks.push({ id: "registry", label: "registry", status: "ok", required: false, detail: `${idx.items.length} items · ${describeRegistry(reg, ctx.cwd)}` });
  } catch (err) {
    checks.push({ id: "registry", label: "registry", status: "warn", required: false, detail: err instanceof Error ? err.message : String(err), hint: "Pass --registry or set HARNESSKIT_REGISTRY to use add/list/diff outside a checkout." });
  }

  // .harness/ writable
  const harnessDir = join(ctx.cwd, ".harness");
  try {
    if (existsSync(harnessDir)) {
      const probe = mkdtempSync(join(harnessDir, ".doctor-"));
      rmSync(probe, { recursive: true, force: true });
    } else {
      accessSync(dirname(harnessDir), constants.W_OK);
    }
    checks.push({ id: "harness-dir", label: ".harness/ writable", status: "ok", required: true, detail: existsSync(harnessDir) ? displayPath(harnessDir, ctx.cwd) : "will be created on first run" });
  } catch {
    checks.push({ id: "harness-dir", label: ".harness/ writable", status: "fail", required: true, detail: `cannot write ${harnessDir}`, hint: "Runs journal to .harness/runs/; fix permissions or use --cwd." });
  }

  const repo = findRepoRoot(ctx.cwd);
  if (repo) checks.push({ id: "checkout", label: "HarnessKit checkout", status: "ok", required: false, detail: displayPath(repo, ctx.cwd) });
  return checks;
}

/**
 * One key check per provider the configured models use (harnesskit.json models, or
 * the defaults). Reports only whether a variable is set, never its value.
 */
export async function apiKeyChecks(config: HarnessKitConfig | undefined): Promise<Check[]> {
  const { credentialFor } = await import("../../../ts/src/adapters/index.ts");
  const models = config?.models ?? DEFAULT_MODELS;
  const seen = new Map<string, { roles: string[]; ref: string }>();
  const checks: Check[] = [];
  for (const [role, ref] of Object.entries(models)) {
    let key: string;
    try {
      key = (await credentialFor(ref, config?.openaiCompatible ? { openaiCompatible: config.openaiCompatible } : {})).key;
    } catch (err) {
      checks.push({ id: `model-${role}`, label: `models.${role}`, status: "fail", required: true, detail: err instanceof Error ? err.message : String(err), hint: "Fix the model ref in harnesskit.json (see cli/README.md)." });
      continue;
    }
    const entry = seen.get(key) ?? { roles: [], ref };
    entry.roles.push(role);
    seen.set(key, entry);
  }
  for (const [key, { roles, ref }] of seen) {
    const cred = await credentialFor(ref, config?.openaiCompatible ? { openaiCompatible: config.openaiCompatible } : {});
    const set = cred.envVars.find((v) => !!process.env[v]);
    const id = `${key.replace(/[^a-z0-9]+/g, "-")}-api-key`;
    const label = cred.envVars.length ? cred.envVars.join(" / ") : `${key} key`;
    const used = `for ${roles.join(", ")}`;
    if (cred.envVars.length === 0) {
      checks.push({ id, label, status: "ok", required: false, detail: `not needed (${key}) ${used}` });
    } else if (set) {
      checks.push({ id, label, status: "ok", required: false, detail: cred.envVars.length > 1 ? `set (${set}) ${used}` : `set ${used}` });
    } else {
      checks.push({
        id,
        label,
        status: cred.optional ? "ok" : "warn",
        required: false,
        detail: cred.optional ? `not set; optional for ${key} ${used}` : `not set ${used}`,
        ...(cred.optional ? {} : { hint: "Needed for live runs; cassette replays run offline without it." }),
      });
    }
  }
  return checks;
}

export type EnvironmentReport = {
  driver: "local" | "container" | null;
  image: string | null;
  source: EnvChoice["source"] | null;
  env_hash: string | null;
  capabilities: EnvRecord["capabilities"] | null;
  probed_ms: number | null;
  error: string | null;
};

/**
 * The Environment section (ADR-015): what the environment harness commands run
 * in provides, from probeEnvironment. Detection only; HarnessKit manages nothing.
 */
export async function environmentCheck(ctx: CommandContext): Promise<{ check: Check; report: EnvironmentReport }> {
  let config = null;
  try {
    config = loadConfig(ctx.cwd)?.config ?? null;
  } catch {
    // the config check reports an invalid harnesskit.json; probe the default driver
  }
  let choice: EnvChoice;
  try {
    choice = resolveEnvironment({ root: ctx.cwd, config, image: undefined });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      check: { id: "environment", label: "environment", status: "fail", required: true, detail: msg, ...(err instanceof CliError && err.hint ? { hint: err.hint } : {}) },
      report: { driver: null, image: null, source: null, env_hash: null, capabilities: null, probed_ms: null, error: msg },
    };
  }
  const rec = await probeEnvironment(ctx.cwd, { sandbox: makeSandbox(ctx.cwd, choice), docker: true });
  const caps = rec.capabilities;
  const report: EnvironmentReport = { driver: choice.driver, image: choice.image, source: choice.source, env_hash: rec.env_hash, capabilities: caps, probed_ms: rec.duration_ms, error: null };
  const detail = `${choice.driver}${choice.image ? ` ${choice.image}` : ""} · network ${caps.network.mode} · env ${rec.env_hash.slice(0, 12)}`;
  if (choice.driver === "container" && !caps.docker?.reachable) {
    return { check: { id: "environment", label: "environment", status: "fail", required: true, detail: `${detail} · docker not reachable`, hint: 'The configured container driver needs Docker. Start it, or set "environment": "local".' }, report };
  }
  if (!caps.exec) {
    return { check: { id: "environment", label: "environment", status: "fail", required: true, detail: `${detail} · cannot execute commands`, hint: "The sandbox could not run a shell command; check the image has /bin/sh." }, report };
  }
  return { check: { id: "environment", label: "environment", status: "ok", required: true, detail }, report };
}

export const doctor: CommandSpec = {
  name: "doctor",
  group: "meta",
  summary: "Check your environment",
  description: "Checks the toolchain (required ones first, optional ones marked), API key presence (never its value), harnesskit.json, the registry and a writable .harness/, then probes the environment harness commands run in (driver, capabilities and env hash). Exits 1 if a required check fails.",
  flags: [REGISTRY_FLAG],
  examples: [
    { description: "Human-readable checklist", command: "harnesskit doctor" },
    { description: "For scripts and bug reports", command: "harnesskit doctor --json" },
  ],
  async run(ctx) {
    const { ui } = ctx;
    const c = ui.c;
    ui.spinner.start("Checking your environment");
    const [checks, env] = await Promise.all([runChecks(ctx), environmentCheck(ctx)]);
    checks.push(env.check);
    ui.spinner.stop();
    const failed = checks.filter((ch) => ch.status === "fail");
    if (ui.opts.json) {
      ui.json({ ok: failed.length === 0, checks, environment: env.report });
      return failed.length ? 1 : 0;
    }
    const icon = { ok: c.green("✓"), warn: c.yellow("▲"), fail: c.red("✗"), skip: c.dim("○") };
    const w = Math.max(...checks.map((ch) => ch.label.length));
    ui.log(c.bold("▲ harnesskit doctor\n"));
    for (const ch of checks) {
      const tag = ch.required ? "" : c.dim(" (optional)");
      const detail = ch.status === "fail" ? c.red(ch.detail) : ch.status === "ok" ? c.dim(ch.detail) : ch.status === "warn" ? c.yellow(ch.detail) : c.dim(ch.detail);
      ui.log(`  ${icon[ch.status]} ${padEnd(ch.label, w)}  ${detail}${tag}`);
      if (ch.hint && ch.status !== "ok") ui.log(`    ${" ".repeat(w + 2)}${c.dim(ch.hint)}`);
    }
    ui.log();
    const r = env.report;
    ui.log(c.bold("Environment") + c.dim("  (detected, not managed: harnesskit env show for the full fingerprint)"));
    if (r.capabilities) {
      ui.kv([
        ["driver", `${r.driver}${r.image ? ` ${r.image}` : ""} ${c.dim(`(${r.source === "default" ? "default" : r.source})`)}`],
        ["capabilities", capabilityLine(ui, r.capabilities)],
        ["env hash", `${r.env_hash} ${c.dim(`(${r.probed_ms}ms)`)}`],
      ], 4);
    } else ui.log(`    ${c.red(r.error ?? "unknown error")}`);
    ui.log();
    if (failed.length) ui.log(`${c.red("✗")} ${failed.length} required check${failed.length === 1 ? "" : "s"} failed.`);
    else ui.log(`${c.green("✓")} Ready.${checks.some((ch) => ch.status === "warn") ? c.dim(" Warnings are optional.") : ""}`);
    return failed.length ? 1 : 0;
  },
};

/** The native engine (code context and project memory). Found without building anything. */
export async function engineCheck(): Promise<Check> {
  const { resolveEngineBinary } = await import("../../../ts/src/engine/index.ts");
  const before = process.env["HK_ENGINE_AUTOBUILD"];
  process.env["HK_ENGINE_AUTOBUILD"] = "0";
  try {
    const bin = resolveEngineBinary();
    const v = version(bin);
    return {
      id: "engine",
      label: "engine (hk-engine)",
      status: v ? "ok" : "fail",
      required: true,
      detail: v ? `${v} · ${displayPath(bin)}` : `${displayPath(bin)} does not run`,
      ...(v ? {} : { hint: "Rebuild it: `make engine` in a HarnessKit checkout, or reinstall the platform package." }),
    };
  } catch (err) {
    return {
      id: "engine",
      label: "engine (hk-engine)",
      status: "fail",
      required: true,
      detail: "not found",
      hint: `Code context and project memory need it. ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (before === undefined) delete process.env["HK_ENGINE_AUTOBUILD"];
    else process.env["HK_ENGINE_AUTOBUILD"] = before;
  }
}
