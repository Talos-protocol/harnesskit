import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CommandContext, CommandSpec } from "../lib/command.ts";
import { CONFIG_FILE, defaultConfig, loadConfig, writeConfig } from "../lib/config.ts";
import { diffStat } from "../lib/diff.ts";
import { CliError, usageError } from "../lib/errors.ts";
import { plural } from "../lib/output.ts";
import { declaredDependencies, detectPackageManager, installArgs } from "../lib/pm.ts";
import { Prompter } from "../lib/prompt.ts";
import { planFiles, resolveClosure, splitDependency } from "../lib/registry.ts";
import { bool, describeRegistry, REGISTRY_FLAG, registryFor, str } from "./shared.ts";

export const add: CommandSpec = {
  name: "add",
  group: "project",
  summary: "Copy registry items into your project",
  description: [
    "Copies each item's source files into your install dir, together with every item it",
    "depends on (registryDependencies, resolved transitively). Relative imports are rewritten",
    "to the copied locations, so the tree compiles standalone. The code is yours to edit;",
    "`harnesskit diff` shows how it has drifted from the registry.",
  ].join("\n"),
  args: [{ name: "item", description: "Registry item name(s); see `harnesskit list`.", required: true, variadic: true }],
  flags: [
    { name: "path", short: "p", type: "string", valueName: "dir", description: "Install into <dir> instead of harnesskit.json's installDir." },
    { name: "overwrite", short: "o", type: "boolean", description: "Replace files you have modified locally." },
    { name: "dry-run", type: "boolean", description: "Show what would be written; write nothing." },
    { name: "install", short: "i", type: "boolean", description: "Install the items' npm dependencies with your package manager." },
    REGISTRY_FLAG,
  ],
  examples: [
    { description: "Add the Coding Agent and everything it needs", command: "harnesskit add coding-harness" },
    { description: "Preview the files first", command: "harnesskit add coding-harness --dry-run" },
    { description: "Add the Anthropic adapter and install its SDK", command: "harnesskit add anthropic-adapter --install" },
    { description: "Install into another directory, replacing local edits", command: "harnesskit add triage-harness --path src/agents --overwrite" },
  ],
  run: runAdd,
};

type FileAction = "create" | "update" | "unchanged" | "skip-modified";

async function runAdd(ctx: CommandContext): Promise<number> {
  const { ui } = ctx;
  const c = ui.c;
  const dryRun = bool(ctx, "dry-run");
  const p = new Prompter(ui, ctx.global.yes);

  let loaded = loadConfig(ctx.cwd);
  if (!loaded) {
    const create = ctx.global.yes || (await p.confirm(`No ${CONFIG_FILE} here. Create one with the defaults?`, true));
    if (!create || (!p.interactive && !ctx.global.yes)) {
      throw new CliError(`No ${CONFIG_FILE} in ${ctx.cwd}.`, { hint: "Run `harnesskit init` first (or pass --yes to create one with defaults).", code: "config_missing" });
    }
    if (!dryRun) writeConfig(ctx.cwd, defaultConfig());
    loaded = { path: join(ctx.cwd, CONFIG_FILE), dir: ctx.cwd, config: defaultConfig() };
    ui.success(`${dryRun ? "Would create" : "Created"} ${CONFIG_FILE} with defaults`);
  }
  const installDir = str(ctx, "path") ?? loaded.config.installDir;
  if (installDir.startsWith("/") || installDir.split(/[\\/]/).includes("..")) {
    throw usageError(`--path must be a relative path inside the project: ${installDir}`);
  }

  const registry = registryFor(ctx, loaded);
  ui.spinner.start(`Resolving ${ctx.args.join(", ")}`);
  let items;
  try {
    items = await resolveClosure(registry.source, ctx.args);
  } finally {
    ui.spinner.stop();
  }
  const planned = planFiles(items, installDir);
  const extra = items.filter((i) => !ctx.args.includes(i.name)).map((i) => i.name);

  const actions = planned.map((f) => {
    const abs = join(ctx.cwd, f.target);
    if (!existsSync(abs)) return { f, action: "create" as FileAction };
    const local = readFileSync(abs, "utf8");
    if (local === f.content) return { f, action: "unchanged" as FileAction };
    return { f, action: "skip-modified" as FileAction, local };
  });
  const modified = actions.filter((a) => a.action === "skip-modified");
  let overwrite = bool(ctx, "overwrite");
  if (modified.length && !overwrite && !dryRun && p.interactive) {
    ui.warn(`${plural(modified.length, "file")} differ from the registry (local edits?):`);
    for (const m of modified) ui.log(`    ${m.f.target}`);
    overwrite = await p.confirm("Overwrite them?", false);
  }
  if (overwrite) for (const m of modified) m.action = "update";

  if (!dryRun) {
    for (const a of actions) {
      if (a.action !== "create" && a.action !== "update") continue;
      const abs = join(ctx.cwd, a.f.target);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, a.f.content);
    }
  }

  const deps = new Map<string, string>();
  const devDeps = new Map<string, string>();
  for (const it of items) {
    for (const d of it.dependencies) deps.set(splitDependency(d).name, d);
    for (const d of it.devDependencies) devDeps.set(splitDependency(d).name, d);
  }
  for (const n of deps.keys()) devDeps.delete(n);
  const declared = declaredDependencies(ctx.cwd);
  const missing = [...deps.entries()].filter(([n]) => !declared?.has(n)).map(([, d]) => d);
  const missingDev = [...devDeps.entries()].filter(([n]) => !declared?.has(n)).map(([, d]) => d);
  const pm = detectPackageManager(ctx.cwd);
  const commands = [
    ...(missing.length ? [[pm, ...installArgs(pm, missing, false)]] : []),
    ...(missingDev.length ? [[pm, ...installArgs(pm, missingDev, true)]] : []),
  ];

  let installed = false;
  if (bool(ctx, "install") && commands.length && !dryRun) {
    for (const cmd of commands) {
      ui.info(`Running ${c.bold(cmd.join(" "))}`);
      const r = spawnSync(cmd[0]!, cmd.slice(1), { cwd: ctx.cwd, stdio: ui.opts.json ? "ignore" : "inherit" });
      if (r.status !== 0) {
        throw new CliError(`${cmd.join(" ")} failed${r.error ? `: ${r.error.message}` : ` with exit code ${r.status}`}.`, { hint: "Install the dependencies yourself; the files were copied.", code: "install_failed" });
      }
    }
    installed = true;
  }

  if (ui.opts.json) {
    ui.json({
      ok: true,
      dryRun,
      registry: { location: registry.source.location, from: registry.from },
      installDir,
      items: items.map((i) => i.name),
      files: actions.map((a) => ({ item: a.f.item, source: a.f.source, target: a.f.target, action: a.action })),
      dependencies: [...deps.values()],
      devDependencies: [...devDeps.values()],
      missing: { dependencies: missing, devDependencies: missingDev },
      installCommands: commands.map((cm) => cm.join(" ")),
      installed,
    });
    return 0;
  }

  const verb = dryRun ? "Would add" : "Added";
  ui.success(`Resolved ${ctx.args.map((a) => c.bold(a)).join(", ")}${extra.length ? c.dim(` + ${plural(extra.length, "dependency", "dependencies")} (${extra.join(", ")})`) : ""}`);
  ui.log(`  ${c.dim("registry")} ${describeRegistry(registry, ctx.cwd)}`);
  ui.log();
  const mark: Record<FileAction, string> = {
    create: c.green("+"),
    update: c.yellow("~"),
    unchanged: c.dim("="),
    "skip-modified": c.yellow("!"),
  };
  for (const a of actions) {
    let note = "";
    if (a.action === "unchanged") note = c.dim("unchanged");
    else if (a.action === "skip-modified") {
      const st = diffStat(a.f.content, a.local!);
      note = c.yellow(`modified locally (+${st.added} -${st.removed}), kept`);
    } else if (a.action === "update") note = c.yellow(dryRun ? "would overwrite" : "overwritten");
    ui.log(`  ${mark[a.action]} ${a.action === "unchanged" ? c.dim(a.f.target) : a.f.target}${note ? `  ${note}` : ""}`);
  }
  const written = actions.filter((a) => a.action === "create" || a.action === "update").length;
  ui.log();
  if (written === 0 && !modified.length) ui.success(`Already up to date: every file in ${c.bold(`${installDir}/`)} matches the registry`);
  else ui.success(`${verb} ${plural(written, "file")} to ${c.bold(`${installDir}/`)}${actions.length - written ? c.dim(` (${actions.length - written} unchanged or kept)`) : ""}`);
  if (modified.length && !overwrite) ui.hint(`See your edits with ${c.cyan("harnesskit diff")}; replace them with --overwrite.`);

  if (commands.length && !installed) {
    ui.log();
    ui.log(c.bold("Install dependencies"));
    for (const cm of commands) ui.log(`  ${c.dim("$")} ${cm.join(" ")}`);
    ui.log(c.dim(`  (or re-run with --install)`));
  } else if (installed) {
    ui.success("Dependencies installed");
  }
  if (!declared && !dryRun) ui.hint("No package.json here; create one before installing dependencies.");
  return 0;
}
