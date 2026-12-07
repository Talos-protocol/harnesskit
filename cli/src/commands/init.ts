import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandContext, CommandSpec } from "../lib/command.ts";
import { CONFIG_FILE, DEFAULT_MODELS, defaultConfig, loadConfig, validateConfig, writeConfig, type HarnessKitConfig } from "../lib/config.ts";
import { CliError, usageError } from "../lib/errors.ts";
import { Prompter } from "../lib/prompt.ts";
import { resolveRegistry } from "../lib/registry.ts";
import { describeRegistry, REGISTRY_FLAG, str, bool } from "./shared.ts";

export const init: CommandSpec = {
  name: "init",
  group: "project",
  summary: "Create harnesskit.json in this project",
  description: [
    "Writes harnesskit.json (like shadcn's components.json): the target language,",
    "where `add` copies items, which registry to use and the default models for `run`.",
    "Interactive with sensible defaults; --yes (or a non-TTY / CI session) takes every default.",
  ].join("\n"),
  flags: [
    { name: "dir", short: "d", type: "string", valueName: "path", description: "Install directory for copied items.", default: "harness" },
    REGISTRY_FLAG,
    { name: "language", type: "string", valueName: "lang", description: "Target language.", choices: ["ts"], default: "ts" },
    { name: "model", type: "string", valueName: "ref", description: "Default main model.", default: DEFAULT_MODELS.main },
    { name: "reviewer", type: "string", valueName: "ref", description: "Default reviewer model.", default: DEFAULT_MODELS.reviewer },
    { name: "worker", type: "string", valueName: "ref", description: "Default worker model.", default: DEFAULT_MODELS.worker },
    { name: "force", short: "f", type: "boolean", description: "Overwrite an existing harnesskit.json." },
  ],
  examples: [
    { description: "Answer a few questions (Enter accepts each default)", command: "harnesskit init" },
    { description: "Take every default, no prompts", command: "harnesskit init --yes" },
    { description: "Install into src/agents and use a specific registry checkout", command: "harnesskit init --yes --dir src/agents --registry ~/code/harnesskit/registry" },
  ],
  run: runInit,
};

async function runInit(ctx: CommandContext): Promise<number> {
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
