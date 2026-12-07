#!/usr/bin/env node
/**
 * harnesskit: the HarnessKit product CLI.
 *
 * Copy source-owned harness components into a project (init, add, list,
 * search, view, diff), run harnesses with live progress (run), and inspect,
 * replay and resume their journals (runs, repro). See cli/README.md.
 *
 * Runs on Node 22.18+ type stripping; no build step inside the monorepo.
 */
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { COMMANDS } from "./commands/index.ts";
import {
  findCommand,
  firstPositionals,
  globalsFrom,
  helpJson,
  parseCommandArgs,
  renderCommandHelp,
  renderRootHelp,
  unknownCommand,
  validateArgs,
  type CommandSpec,
} from "./lib/command.ts";
import { CliError, EXIT, usageError } from "./lib/errors.ts";
import { detectUiOptions, ui } from "./lib/output.ts";
import { cliVersion } from "./lib/paths.ts";

const ROOT: CommandSpec = { name: "", summary: "" };

/** Pull --cwd / --debug / --no-color out of a passthrough command's arguments; leave the rest untouched. */
function splitPassthrough(argv: string[]): { raw: string[]; cwd: string | undefined; debug: boolean; noColor: boolean } {
  const raw: string[] = [];
  let cwd: string | undefined;
  let debug = false;
  let noColor = false;
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i]!;
    if (t === "--cwd") cwd = argv[++i];
    else if (t.startsWith("--cwd=")) cwd = t.slice(6);
    else if (t === "--debug") debug = true;
    else if (t === "--no-color") noColor = true;
    else raw.push(t);
  }
  return { raw, cwd, debug, noColor };
}

function enterCwd(dir: string): string {
  const cwd = resolve(dir);
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw usageError(`--cwd ${dir} is not a directory.`);
  process.chdir(cwd);
  return cwd;
}

export async function main(argv: string[]): Promise<number> {
  const has = (...f: string[]) => argv.some((a) => f.includes(a));
  ui.configure(detectUiOptions({ json: has("--json"), silent: has("--silent", "-s"), noColor: has("--no-color"), debug: has("--debug") }));
  const version = cliVersion();
  try {
    const { words, indexes } = firstPositionals(argv, 2);
    if (!words[0]) {
      const { flags } = parseCommandArgs(ROOT, argv, "");
      const g = globalsFrom(flags);
      if (g.version) {
        if (g.json) ui.json({ name: "harnesskit", version, node: process.versions.node });
        else process.stdout.write(`${version}\n`);
        return EXIT.OK;
      }
      if (g.json) ui.json(helpJson(COMMANDS, version));
      else process.stdout.write(renderRootHelp(ui, COMMANDS, version));
      return EXIT.OK;
    }

    let spec = findCommand(COMMANDS, words[0]);
    if (!spec) throw unknownCommand(words[0], COMMANDS);
    let path = spec.name;
    const rest = argv.filter((_, i) => i !== indexes[0]);
    let argsForCommand = rest;

    if (spec.subcommands?.length) {
      const wantsHelp = has("--help", "-h");
      const subName = words[1];
      const sub = subName ? findCommand(spec.subcommands, subName) : spec.defaultSubcommand && !wantsHelp ? findCommand(spec.subcommands, spec.defaultSubcommand) : undefined;
      if (subName && !sub) throw unknownCommand(subName, spec.subcommands, spec.name);
      if (!sub) {
        const text = renderCommandHelp(ui, spec, path);
        if (wantsHelp) {
          process.stdout.write(text);
          return EXIT.OK;
        }
        process.stderr.write(text);
        return EXIT.USAGE;
      }
      if (subName) argsForCommand = argv.filter((_, i) => i !== indexes[0] && i !== indexes[1]);
      spec = sub;
      path = `${path} ${sub.name}`;
    }

    if (spec.passthrough) {
      const p = splitPassthrough(argsForCommand);
      ui.configure(detectUiOptions({ json: p.raw.includes("--json"), noColor: p.noColor, debug: p.debug }));
      if (p.raw.length === 1 && (p.raw[0] === "--help" || p.raw[0] === "-h")) {
        process.stdout.write(renderCommandHelp(ui, spec, path));
        return EXIT.OK;
      }
      const cwd = enterCwd(p.cwd ?? process.cwd());
      const global = { help: false, version: false, cwd, json: p.raw.includes("--json"), yes: false, silent: false, debug: p.debug, noColor: p.noColor };
      return (await spec.run!({ cwd, args: [], flags: {}, global, ui, raw: p.raw, path, explicit: new Set() })) ?? EXIT.OK;
    }

    const { flags, args, explicit } = parseCommandArgs(spec, argsForCommand, path);
    const global = globalsFrom(flags);
    ui.configure(detectUiOptions({ json: global.json, silent: global.silent, noColor: global.noColor, debug: global.debug }));
    if (global.help) {
      process.stdout.write(renderCommandHelp(ui, spec, path));
      return EXIT.OK;
    }
    if (global.version) {
      process.stdout.write(`${version}\n`);
      return EXIT.OK;
    }
    validateArgs(spec, args, path);
    const cwd = enterCwd(global.cwd);
    if (!spec.run) {
      process.stderr.write(renderCommandHelp(ui, spec, path));
      return EXIT.USAGE;
    }
    return (await spec.run({ cwd, args, flags, global, ui, raw: [], path, explicit })) ?? EXIT.OK;
  } catch (err) {
    return handleError(err);
  }
}

function handleError(err: unknown): number {
  ui.spinner.stop();
  const debug = ui.opts.debug;
  if (err instanceof CliError) {
    if (ui.opts.json) ui.json({ ok: false, error: { code: err.code, message: err.message, hint: err.hint ?? null, exitCode: err.exitCode } });
    else ui.error(err.message, err.hint, debug ? err.stack : undefined);
    return err.exitCode;
  }
  const e = err instanceof Error ? err : new Error(String(err));
  if (ui.opts.json) ui.json({ ok: false, error: { code: "internal", message: e.message, hint: "Re-run with --debug for a stack trace.", exitCode: EXIT.FAILURE } });
  else ui.error(`Unexpected error: ${e.message}`, debug ? "This looks like a bug in harnesskit; please report it with the stack trace below." : "Re-run with --debug for a stack trace.", debug ? e.stack : undefined);
  return EXIT.FAILURE;
}

const code = await main(process.argv.slice(2));
process.exitCode = code;
// Let stdout drain, but never hang on a stray handle (e.g. an HTTP keep-alive socket).
setTimeout(() => process.exit(code), 2000).unref();
