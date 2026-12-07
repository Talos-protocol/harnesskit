import { parseArgs } from "node:util";
import { EXIT_CODES, suggest, usageError } from "./errors.ts";
import type { Ui } from "./output.ts";

/**
 * Declarative command specs. The same spec drives parsing, `--help` text
 * and `help --json` (which the docs site turns into the CLI reference), so
 * the three can never drift apart.
 */

export type FlagValue = string | boolean | string[] | undefined;

export type FlagSpec = {
  name: string;
  short?: string;
  type: "string" | "boolean";
  description: string;
  default?: string | boolean;
  multiple?: boolean;
  valueName?: string;
  choices?: readonly string[];
  /** Hidden flags parse normally but are left out of help (testing hooks). */
  hidden?: boolean;
};

export type ArgSpec = { name: string; description: string; required?: boolean; variadic?: boolean; choices?: readonly string[] };
export type Example = { command: string; description: string };

export type GlobalFlags = { help: boolean; version: boolean; cwd: string; json: boolean; yes: boolean; silent: boolean; debug: boolean; noColor: boolean };

export type CommandContext = {
  /** Absolute working directory (after --cwd). */
  cwd: string;
  args: string[];
  flags: Record<string, FlagValue>;
  global: GlobalFlags;
  ui: Ui;
  /** Unparsed arguments, for passthrough commands. */
  raw: string[];
  /** Full command path, e.g. "runs show". */
  path: string;
  /** Flags the user passed explicitly (as opposed to defaults). */
  explicit: Set<string>;
};

export type CommandSpec = {
  name: string;
  aliases?: string[];
  summary: string;
  description?: string;
  args?: ArgSpec[];
  flags?: FlagSpec[];
  examples?: Example[];
  subcommands?: CommandSpec[];
  /** Subcommand to run when none is given (e.g. `runs` → `runs ls`). */
  defaultSubcommand?: string;
  /** Pass every argument through untouched (only --cwd and --debug are read). */
  passthrough?: boolean;
  /** Repo-development commands, grouped separately in help. */
  group?: "project" | "runs" | "repo" | "meta";
  run?: (ctx: CommandContext) => Promise<number | void>;
};

export const GLOBAL_FLAGS: FlagSpec[] = [
  { name: "help", short: "h", type: "boolean", description: "Show help for a command." },
  { name: "version", short: "v", type: "boolean", description: "Print the CLI version." },
  { name: "cwd", type: "string", valueName: "dir", description: "Run as if started in <dir>." },
  { name: "json", type: "boolean", description: "Machine-readable output on stdout; no colours, spinners or prompts." },
  { name: "yes", short: "y", type: "boolean", description: "Accept defaults and skip every prompt." },
  { name: "silent", short: "s", type: "boolean", description: "Print only errors (and --json output)." },
  { name: "debug", type: "boolean", description: "Show stack traces for errors." },
  { name: "no-color", type: "boolean", description: "Disable colours (also NO_COLOR=1)." },
];

const STRING_GLOBALS = new Set(GLOBAL_FLAGS.filter((f) => f.type === "string").flatMap((f) => [`--${f.name}`, ...(f.short ? [`-${f.short}`] : [])]));

/** Split argv into positional "words" (command path candidates) while skipping global flag values. */
export function firstPositionals(argv: string[], max: number): { words: string[]; indexes: number[] } {
  const words: string[] = [];
  const indexes: number[] = [];
  for (let i = 0; i < argv.length && words.length < max; i++) {
    const t = argv[i]!;
    if (t === "--") break;
    if (t.startsWith("-")) {
      if (STRING_GLOBALS.has(t)) i++;
      continue;
    }
    words.push(t);
    indexes.push(i);
  }
  return { words, indexes };
}

export function findCommand(commands: CommandSpec[], name: string): CommandSpec | undefined {
  return commands.find((c) => c.name === name || c.aliases?.includes(name));
}

export function unknownCommand(name: string, commands: CommandSpec[], parent?: string): Error {
  const names = commands.flatMap((c) => [c.name, ...(c.aliases ?? [])]);
  const s = suggest(name, names);
  const where = parent ? `harnesskit ${parent}` : "harnesskit";
  return usageError(
    `Unknown command "${parent ? `${parent} ` : ""}${name}".`,
    s ? `Did you mean \`${where} ${s}\`? Run \`${where} --help\` for all commands.` : `Run \`${where} --help\` for all commands.`,
  );
}

/** Parse a command's arguments with node:util parseArgs, turning its errors into usage errors with suggestions. */
export function parseCommandArgs(spec: CommandSpec, argv: string[], path: string): { flags: Record<string, FlagValue>; args: string[]; explicit: Set<string> } {
  const all = [...GLOBAL_FLAGS, ...(spec.flags ?? [])];
  const options: Record<string, { type: "string" | "boolean"; short?: string; multiple?: boolean }> = {};
  for (const f of all) {
    options[f.name] = { type: f.type, ...(f.short ? { short: f.short } : {}), ...(f.multiple ? { multiple: true } : {}) };
  }
  let parsed: { values: Record<string, FlagValue>; positionals: string[] };
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true }) as typeof parsed;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = (err as { code?: string }).code;
    const flag = /'(-{1,2}[^'\s]+)/.exec(msg)?.[1];
    if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" && flag) {
      const s = suggest(flag.replace(/^-+/, ""), all.filter((f) => !f.hidden).map((f) => f.name));
      throw usageError(`Unknown option ${flag} for \`harnesskit ${path}\`.`, s ? `Did you mean --${s}? Run \`harnesskit ${path} --help\`.` : `Run \`harnesskit ${path} --help\` for its options.`);
    }
    if (code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") {
      throw usageError(`${msg.split(".")[0]}.`, `Run \`harnesskit ${path} --help\` for its options.`);
    }
    throw usageError(msg, `Run \`harnesskit ${path} --help\`.`);
  }
  const flags = { ...parsed.values };
  const explicit = new Set(Object.keys(flags).filter((k) => flags[k] !== undefined));
  for (const f of all) {
    if (flags[f.name] === undefined && f.default !== undefined) flags[f.name] = f.default;
    const v = flags[f.name];
    if (f.choices && typeof v === "string" && !f.choices.includes(v)) {
      throw usageError(`Invalid value "${v}" for --${f.name}.`, `Expected one of: ${f.choices.join(", ")}.`);
    }
  }
  return { flags, args: parsed.positionals, explicit };
}

export function validateArgs(spec: CommandSpec, args: string[], path: string): void {
  const specs = spec.args ?? [];
  const required = specs.filter((a) => a.required).length;
  if (args.length < required) {
    const missing = specs.filter((a) => a.required)[args.length]!;
    throw usageError(`Missing required argument <${missing.name}>.`, `Usage: harnesskit ${path} ${usageArgs(spec)}. Run \`harnesskit ${path} --help\`.`);
  }
  const variadic = specs.some((a) => a.variadic);
  if (!variadic && args.length > specs.length) {
    throw usageError(`Unexpected argument "${args[specs.length]}".`, `Usage: harnesskit ${path} ${usageArgs(spec)}`.trimEnd() + ".");
  }
  specs.forEach((a, i) => {
    const v = args[i];
    if (v !== undefined && a.choices && !a.choices.includes(v)) {
      const s = suggest(v, [...a.choices]);
      throw usageError(`Invalid <${a.name}> "${v}".`, `Expected one of: ${a.choices.join(", ")}.${s ? ` Did you mean ${s}?` : ""}`);
    }
  });
}

export function globalsFrom(flags: Record<string, FlagValue>): GlobalFlags {
  return {
    help: flags["help"] === true,
    version: flags["version"] === true,
    cwd: typeof flags["cwd"] === "string" ? flags["cwd"] : process.cwd(),
    json: flags["json"] === true,
    yes: flags["yes"] === true,
    silent: flags["silent"] === true,
    debug: flags["debug"] === true,
    noColor: flags["no-color"] === true,
  };
}

// ---------------------------------------------------------------- help text

function usageArgs(spec: CommandSpec): string {
  return (spec.args ?? []).map((a) => (a.required ? `<${a.name}${a.variadic ? "..." : ""}>` : `[${a.name}${a.variadic ? "..." : ""}]`)).join(" ");
}

export function usageLine(spec: CommandSpec, path: string): string {
  if (spec.subcommands?.length) return `harnesskit ${path} <command> [options]`;
  const args = usageArgs(spec);
  return `harnesskit ${path}${args ? ` ${args}` : ""}${spec.passthrough ? " [args...]" : " [options]"}`;
}

function flagLabel(f: FlagSpec): string {
  const long = `--${f.name}${f.type === "string" ? ` <${f.valueName ?? "value"}>` : ""}`;
  return f.short ? `-${f.short}, ${long}` : `    ${long}`;
}

function flagDescription(f: FlagSpec): string {
  const extra: string[] = [];
  if (f.choices) extra.push(f.choices.join("|"));
  if (f.default !== undefined && f.default !== false) extra.push(`default: ${f.default}`);
  if (f.multiple) extra.push("repeatable");
  return `${f.description}${extra.length ? ` (${extra.join("; ")})` : ""}`;
}

function section(ui: Ui, title: string, rows: [string, string][], width?: number): string[] {
  if (!rows.length) return [];
  const w = width ?? Math.min(34, Math.max(...rows.map(([a]) => a.length)));
  const out = ["", ui.c.bold(title)];
  for (const [a, b] of rows) {
    out.push(a.length > w ? `  ${a}\n  ${" ".repeat(w)}  ${b}` : `  ${a.padEnd(w)}  ${ui.c.dim(b)}`);
  }
  return out;
}

export function renderCommandHelp(ui: Ui, spec: CommandSpec, path: string): string {
  const c = ui.c;
  const lines = [`${c.bold(`harnesskit ${path}`)} ${c.dim("—")} ${spec.summary}`];
  if (spec.description) lines.push("", ...spec.description.split("\n").map((l) => (l ? `  ${l}` : "")));
  lines.push("", c.bold("Usage"), `  ${c.dim("$")} ${usageLine(spec, path)}`);
  if (spec.subcommands?.length) {
    lines.push(...section(ui, "Commands", spec.subcommands.map((s) => [`${s.name}${usageArgs(s) ? ` ${usageArgs(s)}` : ""}`, s.summary])));
  }
  lines.push(...section(ui, "Arguments", (spec.args ?? []).map((a) => [`<${a.name}${a.variadic ? "..." : ""}>`, `${a.description}${a.choices ? ` (${a.choices.join("|")})` : ""}${a.required ? "" : " (optional)"}`])));
  lines.push(...section(ui, "Options", (spec.flags ?? []).filter((f) => !f.hidden).map((f) => [flagLabel(f), flagDescription(f)])));
  lines.push(...section(ui, "Global options", GLOBAL_FLAGS.map((f) => [flagLabel(f), flagDescription(f)])));
  if (spec.examples?.length) {
    lines.push("", c.bold("Examples"));
    for (const e of spec.examples) lines.push(`  ${c.dim(`# ${e.description}`)}`, `  ${c.dim("$")} ${e.command}`, "");
    lines.pop();
  }
  return lines.join("\n") + "\n";
}

export function renderRootHelp(ui: Ui, commands: CommandSpec[], version: string): string {
  const c = ui.c;
  const groups: { title: string; key: NonNullable<CommandSpec["group"]> }[] = [
    { title: "Project", key: "project" },
    { title: "Runs", key: "runs" },
    { title: "Repo development", key: "repo" },
    { title: "Meta", key: "meta" },
  ];
  const lines = [
    `${c.bold("▲ harnesskit")} ${c.dim(version)} ${c.dim("—")} source-owned agent harnesses`,
    "",
    c.bold("Usage"),
    `  ${c.dim("$")} harnesskit <command> [options]`,
  ];
  const grouped = groups.map((g) => {
    const rows: [string, string][] = [];
    for (const cmd of commands.filter((x) => (x.group ?? "meta") === g.key)) {
      if (cmd.subcommands?.length) {
        for (const s of cmd.subcommands) rows.push([`${cmd.name} ${s.name}${usageArgs(s) ? ` ${usageArgs(s)}` : ""}`, s.summary]);
      } else {
        rows.push([`${cmd.name}${usageArgs(cmd) ? ` ${usageArgs(cmd)}` : ""}`, cmd.summary]);
      }
    }
    return { title: g.title, rows };
  });
  const globals: [string, string][] = GLOBAL_FLAGS.map((f) => [flagLabel(f), f.description]);
  const width = Math.min(34, Math.max(...grouped.flatMap((g) => g.rows.map(([a]) => a.length)), ...globals.map(([a]) => a.length)));
  for (const g of grouped) lines.push(...section(ui, g.title, g.rows, width));
  lines.push(...section(ui, "Global options", globals, width));
  lines.push(
    "",
    c.bold("Examples"),
    `  ${c.dim("$")} harnesskit init --yes`,
    `  ${c.dim("$")} harnesskit add coding-harness`,
    `  ${c.dim("$")} harnesskit run coding --repo . --task "add(2, 3) returns -1; fix it"`,
    `  ${c.dim("$")} harnesskit runs ls`,
    "",
    `Run ${c.cyan("harnesskit <command> --help")} for a command's options and examples.`,
  );
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------- help --json

type FlagJson = { name: string; short: string | null; type: "string" | "boolean"; description: string; default: string | boolean | null; multiple: boolean; choices: readonly string[] | null; valueName: string | null };
type CommandJson = {
  name: string;
  path: string;
  aliases: string[];
  summary: string;
  description: string | null;
  usage: string;
  group: string;
  passthrough: boolean;
  defaultSubcommand: string | null;
  args: { name: string; description: string; required: boolean; variadic: boolean; choices: readonly string[] | null }[];
  flags: FlagJson[];
  examples: Example[];
  subcommands: CommandJson[];
};

function flagJson(f: FlagSpec): FlagJson {
  return {
    name: f.name,
    short: f.short ?? null,
    type: f.type,
    description: f.description,
    default: f.default ?? null,
    multiple: f.multiple ?? false,
    choices: f.choices ?? null,
    valueName: f.type === "string" ? (f.valueName ?? "value") : null,
  };
}

function commandJson(spec: CommandSpec, parent?: string): CommandJson {
  const path = parent ? `${parent} ${spec.name}` : spec.name;
  return {
    name: spec.name,
    path,
    aliases: spec.aliases ?? [],
    summary: spec.summary,
    description: spec.description ?? null,
    usage: usageLine(spec, path),
    group: spec.group ?? (parent ? "subcommand" : "meta"),
    passthrough: spec.passthrough ?? false,
    defaultSubcommand: spec.defaultSubcommand ?? null,
    args: (spec.args ?? []).map((a) => ({ name: a.name, description: a.description, required: a.required ?? false, variadic: a.variadic ?? false, choices: a.choices ?? null })),
    flags: (spec.flags ?? []).filter((f) => !f.hidden).map(flagJson),
    examples: spec.examples ?? [],
    subcommands: (spec.subcommands ?? []).map((s) => commandJson(s, path)),
  };
}

/** Stable, versioned description of the whole CLI surface. Bump `schema` on breaking shape changes. */
export function helpJson(commands: CommandSpec[], version: string) {
  return {
    schema: "harnesskit-cli-help/1",
    name: "harnesskit",
    version,
    usage: "harnesskit <command> [options]",
    globalFlags: GLOBAL_FLAGS.map(flagJson),
    commands: commands.map((c) => commandJson(c)),
    exitCodes: EXIT_CODES,
    environment: [
      { name: "ANTHROPIC_API_KEY", description: "Required for live runs with anthropic:* models. Never printed." },
      { name: "HARNESSKIT_REGISTRY", description: "Registry path or URL, used when neither --registry nor harnesskit.json sets one." },
      { name: "HARNESSKIT_MCP_TOKEN", description: "Bearer token for `serve --http`: required on every request when set, and required to bind anywhere but 127.0.0.1. Never printed." },
      { name: "NO_COLOR", description: "Disable colours." },
      { name: "FORCE_COLOR", description: "Force colours even when stdout is not a TTY." },
      { name: "CI", description: "Disable spinners and prompts." },
    ],
  };
}
