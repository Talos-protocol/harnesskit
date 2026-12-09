import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { CommandContext, CommandSpec } from "../lib/command.ts";
import { CONFIG_FILE, DEFAULT_MODELS, defaultConfig, loadConfig, validateConfig, writeConfig, type HarnessKitConfig } from "../lib/config.ts";
import { unifiedDiff } from "../lib/diff.ts";
import { CliError, suggest, usageError } from "../lib/errors.ts";
import { cliVersion, toPosix } from "../lib/paths.ts";
import { Prompter } from "../lib/prompt.ts";
import { resolveRegistry } from "../lib/registry.ts";
import { describeRegistry, REGISTRY_FLAG, str, bool } from "./shared.ts";

export const init: CommandSpec = {
  name: "init",
  group: "project",
  summary: "Create harnesskit.json, or connect agent hosts with --agent",
  description: [
    "Writes harnesskit.json (like shadcn's components.json): the target language,",
    "where `add` copies items, which registry to use and the default models for `run`.",
    "Interactive with sensible defaults; --yes (or a non-TTY / CI session) takes every default.",
    "",
    "With --agent, connects this repository to agent hosts instead (host mode, doc 14 §5):",
    "per host it writes the MCP server entry (`harnesskit serve --stdio`), the pre-tool hook",
    "(`harnesskit hook pre-tool --host <id>`) and the harness skills, plus a managed block in",
    "AGENTS.md (and an @AGENTS.md import in CLAUDE.md for Claude Code). Other entries in those",
    "files are kept; re-running is idempotent; --remove takes out exactly what it added.",
    "Hosts: claude-code, codex, cursor (Grok Build), copilot, antigravity, devin; `auto` = detected.",
  ].join("\n"),
  flags: [
    { name: "dir", short: "d", type: "string", valueName: "path", description: "Install directory for copied items.", default: "harness" },
    REGISTRY_FLAG,
    { name: "language", type: "string", valueName: "lang", description: "Target language.", choices: ["ts"], default: "ts" },
    { name: "model", type: "string", valueName: "ref", description: "Default main model.", default: DEFAULT_MODELS.main },
    { name: "reviewer", type: "string", valueName: "ref", description: "Default reviewer model.", default: DEFAULT_MODELS.reviewer },
    { name: "worker", type: "string", valueName: "ref", description: "Default worker model.", default: DEFAULT_MODELS.worker },
    { name: "force", short: "f", type: "boolean", description: "Overwrite an existing harnesskit.json." },
    { name: "agent", type: "string", valueName: "host", multiple: true, description: "Connect agent hosts: claude-code, codex, cursor, copilot, antigravity, devin, auto or all (comma-separated or repeated)." },
    { name: "harness", type: "string", valueName: "name", multiple: true, description: "With --agent: harnesses to install skills for (default: every served harness)." },
    { name: "remove", type: "boolean", description: "With --agent: remove what init --agent added for those hosts." },
    { name: "dry-run", type: "boolean", description: "With --agent: print every planned change as a unified diff; write nothing." },
    { name: "launcher", type: "string", valueName: "cmd", description: "With --agent: how hosts start harnesskit (default: npx --no-install harnesskit when package.json has it, else npx -y harnesskit@<version>)." },
  ],
  examples: [
    { description: "Answer a few questions (Enter accepts each default)", command: "harnesskit init" },
    { description: "Take every default, no prompts", command: "harnesskit init --yes" },
    { description: "Install into src/agents and use a specific registry checkout", command: "harnesskit init --yes --dir src/agents --registry ~/code/harnesskit/registry" },
    { description: "Connect Claude Code and Codex to the coding harness", command: "harnesskit init --agent claude-code,codex --harness coding" },
    { description: "Preview the changes for every detected host", command: "harnesskit init --agent auto --dry-run" },
    { description: "Disconnect Cursor", command: "harnesskit init --agent cursor --remove" },
  ],
  run: (ctx) => (ctx.flags["agent"] !== undefined ? runAgentInit(ctx) : runInit(ctx)),
};

async function runInit(ctx: CommandContext): Promise<number> {
  for (const f of ["harness", "remove", "dry-run", "launcher"]) {
    if (ctx.explicit.has(f)) throw usageError(`--${f} needs --agent.`, "Example: harnesskit init --agent claude-code --dry-run");
  }
  const { ui } = ctx;
  const c = ui.c;
  const path = join(ctx.cwd, CONFIG_FILE);
  if (existsSync(path) && !bool(ctx, "force")) {
    let valid = true;
    try {
      loadConfig(ctx.cwd);
    } catch {
      valid = false;
    }
    throw new CliError(`${CONFIG_FILE} already exists${valid ? "" : " (and is invalid)"}.`, {
      hint: `Edit it by hand, or pass --force to overwrite it.`,
      code: "config_exists",
    });
  }

  const p = new Prompter(ui, ctx.global.yes);
  const explicit = (n: string) => ctx.explicit.has(n);
  if (p.interactive) ui.log(`${c.bold("▲ harnesskit init")}\n`);

  const config: HarnessKitConfig = defaultConfig();
  config.installDir = explicit("dir") ? str(ctx, "dir")! : await p.text("Where should items be copied?", str(ctx, "dir")!, "(install dir)");
  config.installDir = config.installDir.replace(/\/+$/, "") || "harness";

  const registryFlag = str(ctx, "registry") ?? process.env["HARNESSKIT_REGISTRY"] ?? "";
  let defaultDisplay = "none found";
  try {
    defaultDisplay = describeRegistry(resolveRegistry({ cwd: ctx.cwd }), ctx.cwd);
  } catch {
    // Not in a checkout: the user must name a registry.
  }
  const registryAnswer = explicit("registry")
    ? registryFlag
    : await p.text("Registry", registryFlag, registryFlag ? "" : `(path or URL; Enter = default: ${defaultDisplay})`);
  config.registry = registryAnswer.trim() === "" ? null : registryAnswer.trim();

  config.models = { main: str(ctx, "model")!, reviewer: str(ctx, "reviewer")!, worker: str(ctx, "worker")! };
  const modelsExplicit = explicit("model") || explicit("reviewer") || explicit("worker");
  if (!modelsExplicit && p.interactive) {
    const keep = await p.confirm(`Use the default models (${c.dim("main")} ${DEFAULT_MODELS.main}, ${c.dim("reviewer")} ${DEFAULT_MODELS.reviewer}, ${c.dim("worker")} ${DEFAULT_MODELS.worker})?`, true);
    if (!keep) {
      config.models.main = await p.text("Main model", config.models.main);
      config.models.reviewer = await p.text("Reviewer model", config.models.reviewer);
      config.models.worker = await p.text("Worker model", config.models.worker);
    }
  }

  const problems = validateConfig(config);
  if (problems.length) throw usageError(`Invalid settings: ${problems.join("; ")}.`, "Model refs look like anthropic:claude-opus-5-5; the install dir must be a relative path.");

  // Resolve the registry now so a typo surfaces here, not at `add` time.
  let registryNote: string;
  try {
    const r = resolveRegistry({ config: config.registry ? { registry: config.registry, dir: ctx.cwd } : undefined, cwd: ctx.cwd });
    await r.source.index();
    registryNote = describeRegistry(r, ctx.cwd);
  } catch (err) {
    registryNote = c.yellow(`not reachable yet (${err instanceof CliError ? err.message : String(err)})`);
  }

  writeConfig(ctx.cwd, config);
  const tsconfigNote = [checkPackageJson(ctx.cwd), checkTsconfig(ctx.cwd)].filter(Boolean).join(" ") || null;

  if (ui.opts.json) {
    ui.json({ ok: true, path, config, tsconfig: tsconfigNote });
    return 0;
  }
  if (p.interactive) ui.log();
  ui.success(`Wrote ${c.bold(CONFIG_FILE)}`);
  ui.log();
  ui.kv([
    ["language", config.language],
    ["installDir", `${config.installDir}/`],
    ["registry", config.registry ? registryNote : `default · ${registryNote}`],
    ["models", `main ${config.models.main}`],
    ["", `reviewer ${config.models.reviewer}`],
    ["", `worker ${config.models.worker}`],
  ]);
  if (tsconfigNote) {
    ui.log();
    ui.warn(tsconfigNote);
  }
  ui.log();
  ui.log(c.bold("Next"));
  ui.log(`  ${c.dim("$")} harnesskit list`);
  ui.log(`  ${c.dim("$")} harnesskit add coding-harness`);
  return 0;
}

/** Copied items are ES modules; a CommonJS package will not load them. */
function checkPackageJson(cwd: string): string | null {
  const p = join(cwd, "package.json");
  if (!existsSync(p)) return 'No package.json here: copied items are ES modules, so create one with "type": "module".';
  try {
    return JSON.parse(readFileSync(p, "utf8")).type === "module" ? null : 'Copied items are ES modules: set "type": "module" in package.json.';
  } catch {
    return null;
  }
}

/** Copied items use `.ts` import specifiers; warn if the project's tsconfig will reject them. */
function checkTsconfig(cwd: string): string | null {
  const p = join(cwd, "tsconfig.json");
  if (!existsSync(p)) return null;
  const text = readFileSync(p, "utf8");
  if (/"(allowImportingTsExtensions|rewriteRelativeImportExtensions)"\s*:\s*true/.test(text)) return null;
  return 'Copied items import with .ts extensions. Add "allowImportingTsExtensions": true (with noEmit) or "rewriteRelativeImportExtensions": true to tsconfig.json.';
}

/* --------------------------------- host mode -------------------------------- */

const AGENT_CHOICES = ["claude-code", "codex", "cursor", "copilot", "antigravity", "devin"];

/** `init --agent`: connect agent hosts to HarnessKit's MCP server, hook and skills (doc 14 §5). */
async function runAgentInit(ctx: CommandContext): Promise<number> {
  const { ui } = ctx;
  const c = ui.c;
  const hostsMod = await import("../../../ts/src/hosts/index.ts");
  const { harnesses: served } = await import("../../../ts/src/serve/index.ts");
  type HostId = (typeof hostsMod.HOST_IDS)[number];

  const requested = list(ctx.flags["agent"]);
  if (!requested.length) throw usageError("--agent needs a host.", `One of: ${[...AGENT_CHOICES, "auto", "all"].join(", ")}.`);
  const hosts = new Set<HostId>();
  let detectedNote: string | null = null;
  for (const name of requested) {
    if (name === "all") hostsMod.HOST_IDS.forEach((h) => hosts.add(h));
    else if (name === "auto") {
      const found = hostsMod.detectHosts({ cwd: ctx.cwd }).filter((h) => h.detected);
      if (!found.length && !bool(ctx, "remove")) {
        throw new CliError("No agent host detected (no claude, codex, cursor/grok, copilot, agy or devin on PATH, nor their config dirs).", { hint: "Name the host: harnesskit init --agent claude-code" });
      }
      found.forEach((h) => hosts.add(h.id));
      detectedNote = found.map((h) => `${h.id} (${h.evidence[0]})`).join(", ");
    } else {
      const id = hostsMod.hostId(name);
      if (!id) throw usageError(`Unknown agent host "${name}".`, `Hosts: ${[...AGENT_CHOICES, "auto", "all"].join(", ")}${suggestOne(name, AGENT_CHOICES)}.`);
      hosts.add(id);
    }
  }

  const names = served.names();
  const chosen = list(ctx.flags["harness"]);
  for (const h of chosen) if (!names.includes(h)) throw usageError(`Unknown harness "${h}".`, `Served harnesses: ${names.join(", ")}.`);
  const harnesses = chosen.length ? chosen : names;
  const launcherFlag = str(ctx, "launcher");
  const launcher = launcherFlag ? splitCommand(launcherFlag) : (checkoutLauncher(ctx.cwd) ?? hostsMod.defaultLauncher(ctx.cwd, cliVersion()));
  const remove = bool(ctx, "remove");
  const dryRun = bool(ctx, "dry-run");
  const hostList = hostsMod.HOST_IDS.filter((h) => hosts.has(h));

  let plan: ReturnType<typeof hostsMod.planInit>;
  try {
    plan = hostsMod.planInit({ root: ctx.cwd, hosts: hostList, harnesses, launcher, remove, ...(hosts.has("claude-code") && !remove ? claudeVersion() : {}) });
  } catch (err) {
    if (err instanceof hostsMod.InitError) throw new CliError(err.message, { code: "unparseable_config", hint: "HarnessKit never overwrites a file it cannot parse." });
    throw err;
  }
  const action = (ch: { before: string | null; after: string | null }) => (ch.after === null ? "removed" : ch.before === null ? "created" : "updated");
  const changes = plan.changes.map((ch) => ({ path: toPosix(ch.path), action: action(ch) }));
  if (!dryRun) hostsMod.applyChanges(ctx.cwd, plan.changes);

  if (ui.opts.json) {
    ui.json({ ok: true, dryRun, remove, hosts: hostList, harnesses, launcher, changes, notes: remove ? [] : plan.notes });
    return 0;
  }
  if (detectedNote) ui.info(`Detected: ${detectedNote}`);
  if (dryRun) {
    for (const ch of plan.changes) {
      const p = toPosix(ch.path);
      ui.print(unifiedDiff(ch.before ?? "", ch.after ?? "", ch.before === null ? "/dev/null" : `a/${p}`, ch.after === null ? "/dev/null" : `b/${p}`, { header: c.bold, hunk: c.cyan, add: c.green, del: c.red, ctx: (x) => x }));
    }
    ui.log(changes.length ? c.dim(`Dry run: ${changes.length} file(s) would change. Nothing was written.`) : "Nothing to change: already up to date.");
    return 0;
  }
  if (!changes.length) ui.success(`${hostList.join(", ")}: already up to date.`);
  else {
    ui.success(`${remove ? "Disconnected" : "Connected"} ${hostList.join(", ")}`);
    for (const ch of changes) ui.log(`  ${ch.action.padEnd(7)} ${ch.path}`);
  }
  if (remove) return 0;
  for (const n of plan.notes) ui.warn(n);
  ui.log();
  ui.log(c.bold("Next"));
  ui.log(`  Restart the host (or reload its MCP servers), then ask it to use the HarnessKit ${harnesses.join("/")} workflow.`);
  return 0;
}

function list(v: unknown): string[] {
  const raw = Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
  return raw.flatMap((x) => String(x).split(",")).map((x) => x.trim()).filter(Boolean);
}

function suggestOne(name: string, choices: string[]): string {
  const s = suggest(name, choices);
  return s ? `; did you mean ${s}?` : "";
}

/**
 * When this CLI runs from a HarnessKit checkout (not an installed package) and the project does not
 * pin `harnesskit`, hosts start the same checkout: `node <checkout>/cli/src/index.ts`. The npm
 * package is not published yet, so `npx harnesskit@<version>` would fail.
 */
export function checkoutLauncher(root: string, entry = process.argv[1] ?? ""): { command: string; args: string[] } | undefined {
  const file = resolve(entry);
  if (!/[\\/]cli[\\/]src[\\/]index\.ts$/.test(file) || file.includes(`${sep}node_modules${sep}`)) return undefined;
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
    if (pkg["devDependencies"]?.["harnesskit"] || pkg["dependencies"]?.["harnesskit"]) return undefined;
  } catch {
    // no package.json
  }
  return { command: "node", args: [toPosix(file)] };
}

/** A launcher command line, split on whitespace (quotes group words). */
function splitCommand(cmd: string): { command: string; args: string[] } {
  const words = [...cmd.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
  if (!words.length) throw usageError("--launcher is empty.");
  return { command: words[0]!, args: words.slice(1) };
}

/** `claude --version`, when Claude Code is on PATH (decides whether CLAUDE.md needs the @AGENTS.md import). */
function claudeVersion(): { claudeVersion?: string } {
  try {
    const out = execFileSync("claude", ["--version"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
    const v = /\d+\.\d+\.\d+/.exec(out)?.[0];
    return v ? { claudeVersion: v } : {};
  } catch {
    return {};
  }
}
