import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandContext, CommandSpec } from "../lib/command.ts";
import { loadConfig } from "../lib/config.ts";
import { unifiedDiff, type DiffStyle } from "../lib/diff.ts";
import { CliError } from "../lib/errors.ts";
import { plural, truncate } from "../lib/output.ts";
import { ITEM_TYPES, assertKnown, planFiles, resolveClosure, type IndexEntry, type RegistryIndex } from "../lib/registry.ts";
import { bool, describeRegistry, REGISTRY_FLAG, registryFor, str } from "./shared.ts";

const TYPE_FLAG = { name: "type", short: "t", type: "string" as const, valueName: "type", description: "Only items of this type.", choices: ITEM_TYPES };

function statusBadge(ctx: CommandContext, s: string): string {
  return s === "stable" ? ctx.ui.c.green("stable") : ctx.ui.c.yellow("experimental");
}

const TYPE_HEADINGS: Record<(typeof ITEM_TYPES)[number], string> = { harness: "Harnesses", primitive: "Primitives", adapter: "Adapters", tool: "Tools", runtime: "Runtime" };

function printEntries(ctx: CommandContext, entries: IndexEntry[]): void {
  const { ui } = ctx;
  const c = ui.c;
  for (const type of ITEM_TYPES) {
    const group = entries.filter((e) => e.type === type);
    if (!group.length) continue;
    ui.log(c.bold(TYPE_HEADINGS[type]));
    const w = Math.max(...group.map((g) => g.name.length));
    for (const e of group) {
      ui.log(`  ${c.cyan(e.name.padEnd(w))}  ${e.title} ${c.dim("·")} ${statusBadge(ctx, e.status)}`);
      ui.log(`  ${" ".repeat(w)}  ${c.dim(truncate(e.description, Math.max(30, ui.columns - w - 5)))}`);
    }
    ui.log();
  }
}

export const list: CommandSpec = {
  name: "list",
  aliases: ["ls"],
  group: "project",
  summary: "List registry items",
  flags: [TYPE_FLAG, REGISTRY_FLAG],
  examples: [
    { description: "Everything in the registry", command: "harnesskit list" },
    { description: "Only complete harnesses, as JSON", command: "harnesskit list --type harness --json" },
  ],
  async run(ctx) {
    const reg = registryFor(ctx);
    const index = await reg.source.index();
    const type = str(ctx, "type");
    const entries = index.items.filter((i) => !type || i.type === type);
    if (ctx.ui.opts.json) {
      ctx.ui.json({ registry: { location: reg.source.location, from: reg.from }, items: entries });
      return 0;
    }
    ctx.ui.log(`${ctx.ui.c.bold(index.name)} ${ctx.ui.c.dim(`· ${plural(entries.length, "item")} · ${describeRegistry(reg, ctx.cwd)}`)}\n`);
    printEntries(ctx, entries);
    ctx.ui.log(ctx.ui.c.dim(`Add one with: harnesskit add <item>   Details: harnesskit view <item>`));
    return 0;
  },
};

function score(e: IndexEntry, q: string): number {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  let total = 0;
  for (const t of terms) {
    const name = e.name.toLowerCase();
    const s = name === t ? 100 : name.startsWith(t) ? 60 : name.includes(t) ? 40 : e.title.toLowerCase().includes(t) ? 25 : e.type === t ? 20 : e.description.toLowerCase().includes(t) ? 10 : 0;
    if (s === 0) return 0;
    total += s;
  }
  return total;
}

export const search: CommandSpec = {
  name: "search",
  group: "project",
  summary: "Search registry items by name, title, type or description",
  args: [{ name: "query", description: "Words to match (all must match).", required: true, variadic: true }],
  flags: [TYPE_FLAG, REGISTRY_FLAG],
  examples: [
    { description: "Find adapters", command: "harnesskit search adapter" },
    { description: "Find anything about replay", command: "harnesskit search replay" },
  ],
  async run(ctx) {
    const reg = registryFor(ctx);
    const index = await reg.source.index();
    const q = ctx.args.join(" ");
    const type = str(ctx, "type");
    const hits = index.items
      .filter((i) => !type || i.type === type)
      .map((e) => ({ e, s: score(e, q) }))
      .filter((h) => h.s > 0)
      .sort((a, b) => b.s - a.s || a.e.name.localeCompare(b.e.name))
      .map((h) => h.e);
    if (ctx.ui.opts.json) {
      ctx.ui.json({ query: q, items: hits });
      return 0;
    }
    if (!hits.length) {
      ctx.ui.log(`No items match "${q}".`);
      ctx.ui.hint("Run `harnesskit list` to see everything.");
      return 0;
    }
    ctx.ui.log(ctx.ui.c.dim(`${plural(hits.length, "item")} matching "${q}"\n`));
    printEntries(ctx, hits);
    return 0;
  },
};

export const view: CommandSpec = {
  name: "view",
  group: "project",
  summary: "Show an item's files, dependencies and docs",
  args: [{ name: "item", description: "Registry item name.", required: true }],
  flags: [
    { name: "files", type: "boolean", description: "Also print each file's contents (as they would be copied)." },
    REGISTRY_FLAG,
  ],
  examples: [
    { description: "What does the Coding Agent pull in?", command: "harnesskit view coding-harness" },
    { description: "Full manifest with file contents, as JSON", command: "harnesskit view jcs --json" },
  ],
  async run(ctx) {
    const { ui } = ctx;
    const c = ui.c;
    const loaded = loadConfig(ctx.cwd);
    const reg = registryFor(ctx, loaded);
    const name = ctx.args[0]!;
    const closure = await resolveClosure(reg.source, [name]);
    const item = closure[closure.length - 1]!;
    const installDir = loaded?.config.installDir ?? "harness";
    const planned = planFiles(closure, installDir).filter((f) => f.item === name);
    if (ui.opts.json) {
      ui.json({ ...item, closure: closure.map((i) => i.name), files: item.files.map((f, i) => ({ ...f, installedAt: planned[i]?.target, content: planned[i]?.content })) });
      return 0;
    }
    ui.log(`${c.bold(item.title)} ${c.dim(`(${item.name})`)} ${c.dim("·")} ${item.type} ${c.dim("·")} ${statusBadge(ctx, item.status)}`);
    ui.log(`  ${item.description}\n`);
    ui.kv([
      ["files", planned.map((f) => f.target).join("\n" + " ".repeat(2 + 21))],
      ["depends on", item.registryDependencies.length ? item.registryDependencies.join(", ") : c.dim("nothing")],
      ["full closure", closure.map((i) => i.name).join(", ")],
      ["npm deps", item.dependencies.length ? item.dependencies.join(", ") : c.dim("none")],
      ["npm dev deps", item.devDependencies.length ? item.devDependencies.join(", ") : c.dim("none")],
      ["docs", item.docs ?? c.dim("none")],
    ].map(([k, v]) => [k!.padEnd(19), v!] as [string, string]));
    if (bool(ctx, "files")) {
      for (const f of planned) {
        ui.log(`\n${c.bold(`── ${f.target}`)} ${c.dim(`(from ${f.source})`)}`);
        ui.log(f.content.trimEnd());
      }
    } else {
      ui.log(`\n${c.dim(`Copy it: harnesskit add ${name}    Contents: harnesskit view ${name} --files`)}`);
    }
    return 0;
  },
};

export const diff: CommandSpec = {
  name: "diff",
  group: "project",
  summary: "Diff your copied files against the registry",
  description: [
    "Compares each installed file with the registry version (after import rewriting),",
    "like `shadcn diff`. Lines you added locally show as +, registry lines you changed",
    "or removed as -. With no item, checks every item that has files in your install dir.",
  ].join("\n"),
  args: [{ name: "item", description: "Registry item to check (default: every installed item)." }],
  flags: [
    { name: "path", short: "p", type: "string", valueName: "dir", description: "Install dir to compare (default: harnesskit.json's installDir)." },
    { name: "exit-code", type: "boolean", description: "Exit 1 when anything differs (for CI)." },
    REGISTRY_FLAG,
  ],
  examples: [
    { description: "What have I changed in every copied item?", command: "harnesskit diff" },
    { description: "Just the Coding Agent", command: "harnesskit diff coding-harness" },
    { description: "Fail CI when copied files drift", command: "harnesskit diff --exit-code" },
  ],
  async run(ctx) {
    const { ui } = ctx;
    const c = ui.c;
    const loaded = loadConfig(ctx.cwd);
    const reg = registryFor(ctx, loaded);
    const installDir = str(ctx, "path") ?? loaded?.config.installDir;
    if (!installDir) throw new CliError("No harnesskit.json here, so the install dir is unknown.", { hint: "Run `harnesskit init`, or pass --path <dir>.", code: "config_missing" });
    const index: RegistryIndex = await reg.source.index();
    let names: string[];
    if (ctx.args[0]) {
      assertKnown(index, [ctx.args[0]]);
      names = [ctx.args[0]];
    } else {
      // Installed = at least one of the item's own files exists at its target.
      names = [];
      for (const e of index.items) {
        const closure = await resolveClosure(reg.source, [e.name]);
        if (planFiles(closure, installDir).some((f) => f.item === e.name && existsSync(join(ctx.cwd, f.target)))) names.push(e.name);
      }
      if (!names.length) {
        if (ui.opts.json) ui.json({ items: [] });
        else {
          ui.log(`No registry items found in ${installDir}/.`);
          ui.hint("Add one with `harnesskit add <item>`.");
        }
        return 0;
      }
    }

    type FileResult = { target: string; status: "same" | "modified" | "missing"; diff: string };
    const results: { item: string; files: FileResult[] }[] = [];
    for (const name of names) {
      const closure = await resolveClosure(reg.source, [name]);
      const files: FileResult[] = [];
      for (const f of planFiles(closure, installDir).filter((p) => p.item === name)) {
        const abs = join(ctx.cwd, f.target);
        if (!existsSync(abs)) {
          files.push({ target: f.target, status: "missing", diff: "" });
          continue;
        }
        const local = readFileSync(abs, "utf8");
        const d = unifiedDiff(f.content, local, `registry/${name}/${f.target}`, f.target);
        files.push({ target: f.target, status: d ? "modified" : "same", diff: d });
      }
      results.push({ item: name, files });
    }
    const changed = results.some((r) => r.files.some((f) => f.status !== "same"));

    if (ui.opts.json) {
      ui.json({ installDir, changed, items: results });
      return changed && bool(ctx, "exit-code") ? 1 : 0;
    }
    const style: DiffStyle = { header: c.bold, hunk: c.cyan, add: c.green, del: c.red, ctx: (s) => s };
    for (const r of results) {
      const mod = r.files.filter((f) => f.status === "modified");
      const miss = r.files.filter((f) => f.status === "missing");
      if (!mod.length && !miss.length) {
        ui.log(`${c.green("✓")} ${c.bold(r.item)} ${c.dim(`matches the registry (${plural(r.files.length, "file")})`)}`);
        continue;
      }
      const parts = [mod.length ? c.yellow(`${plural(mod.length, "file")} modified`) : "", miss.length ? c.red(`${miss.length} missing`) : ""].filter(Boolean);
      ui.log(`${c.yellow("~")} ${c.bold(r.item)} ${parts.join(c.dim(", "))}`);
      for (const f of miss) ui.log(`  ${c.red("missing")} ${f.target}`);
      for (const f of mod) ui.print(`\n${colorize(f.diff, style)}`);
    }
    return changed && bool(ctx, "exit-code") ? 1 : 0;
  },
};

function colorize(d: string, s: DiffStyle): string {
  return d
    .split("\n")
    .map((l, i) => (i < 2 && (l.startsWith("---") || l.startsWith("+++")) ? s.header(l) : l.startsWith("@@") ? s.hunk(l) : l.startsWith("+") ? s.add(l) : l.startsWith("-") ? s.del(l) : l))
    .join("\n");
}
