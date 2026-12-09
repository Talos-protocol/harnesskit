import { findCommand, helpJson, renderCommandHelp, renderRootHelp, unknownCommand, type CommandSpec } from "../lib/command.ts";
import { cliVersion } from "../lib/paths.ts";
import { add } from "./add.ts";
import { doctor } from "./doctor.ts";
import { engine } from "./engine.ts";
import { env } from "./env.ts";
import { hook, serve } from "./host.ts";
import { init } from "./init.ts";
import { memory } from "./memory.ts";
import { conformance, evalCmd } from "./passthrough.ts";
import { diff, list, search, view } from "./registry.ts";
import { repro } from "./repro.ts";
import { run } from "./run.ts";
import { runs } from "./runs.ts";
import { skills } from "./skills.ts";

const help: CommandSpec = {
  name: "help",
  group: "meta",
  summary: "Show help for a command, or the whole CLI as JSON",
  args: [{ name: "command", description: "Command (and subcommand) to describe.", variadic: true }],
  examples: [
    { description: "Help for one command", command: "harnesskit help add" },
    { description: "Machine-readable description of every command, flag and example", command: "harnesskit help --json" },
  ],
  async run(ctx) {
    if (ctx.ui.opts.json) {
      ctx.ui.json(helpJson(COMMANDS, cliVersion()));
      return 0;
    }
    if (!ctx.args.length) {
      process.stdout.write(renderRootHelp(ctx.ui, COMMANDS, cliVersion()));
      return 0;
    }
    let spec = findCommand(COMMANDS, ctx.args[0]!);
    if (!spec) throw unknownCommand(ctx.args[0]!, COMMANDS);
    let path = spec.name;
    if (ctx.args[1] && spec.subcommands) {
      const sub = findCommand(spec.subcommands, ctx.args[1]);
      if (!sub) throw unknownCommand(ctx.args[1], spec.subcommands, spec.name);
      spec = sub;
      path = `${path} ${sub.name}`;
    }
    process.stdout.write(renderCommandHelp(ctx.ui, spec, path));
    return 0;
  },
};

export const COMMANDS: CommandSpec[] = [init, add, list, search, view, diff, skills, memory, engine, run, runs, repro, serve, hook, env, evalCmd, conformance, doctor, help];
