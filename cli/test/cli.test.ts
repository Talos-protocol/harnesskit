import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { COMMANDS } from "../src/commands/index.ts";
import { firstPositionals, parseCommandArgs, validateArgs, type CommandSpec } from "../src/lib/command.ts";
import { CliError, suggest } from "../src/lib/errors.ts";
import { CLI_DIR, cleanup, cli, tempDir } from "./helpers.ts";

const VERSION = JSON.parse(readFileSync(join(CLI_DIR, "package.json"), "utf8")).version as string;

test("firstPositionals skips global flags and the --cwd value", () => {
  assert.deepEqual(firstPositionals(["--cwd", "x", "--json", "runs", "show", "abc"], 2).words, ["runs", "show"]);
  assert.deepEqual(firstPositionals(["--json"], 2).words, []);
  assert.deepEqual(firstPositionals(["add", "--", "runs"], 3).words, ["add"]);
});

test("parseCommandArgs merges global flags, applies defaults and tracks explicit flags", () => {
  const spec: CommandSpec = { name: "x", summary: "", flags: [{ name: "mode", type: "string", default: "a", choices: ["a", "b"], description: "" }, { name: "on", short: "o", type: "boolean", description: "" }] };
  const r = parseCommandArgs(spec, ["item", "--json", "-o", "--cwd", "/tmp"], "x");
  assert.deepEqual(r.args, ["item"]);
  assert.equal(r.flags["json"], true);
  assert.equal(r.flags["on"], true);
  assert.equal(r.flags["mode"], "a");
  assert.equal(r.flags["cwd"], "/tmp");
  assert.ok(r.explicit.has("on") && !r.explicit.has("mode"));
  assert.throws(() => parseCommandArgs(spec, ["--mode", "c"], "x"), (e: CliError) => e.exitCode === 2 && /Expected one of: a, b/.test(e.hint ?? ""));
  assert.throws(() => parseCommandArgs(spec, ["--mdoe", "a"], "x"), (e: CliError) => e.exitCode === 2 && /--mode/.test(e.hint ?? ""));
});

test("validateArgs enforces required, variadic and choice arguments", () => {
  const spec: CommandSpec = { name: "run", summary: "", args: [{ name: "harness", description: "", required: true, choices: ["coding", "triage"] }] };
  assert.throws(() => validateArgs(spec, [], "run"), (e: CliError) => e.exitCode === 2 && /<harness>/.test(e.message));
  assert.throws(() => validateArgs(spec, ["codign"], "run"), (e: CliError) => /Did you mean coding/.test(e.hint ?? ""));
  assert.throws(() => validateArgs(spec, ["coding", "extra"], "run"), /Unexpected argument/);
  validateArgs(spec, ["triage"], "run");
});

test("suggest finds near misses only", () => {
  assert.equal(suggest("ad", ["add", "init"]), "add");
  assert.equal(suggest("doctr", ["doctor", "diff"]), "doctor");
  assert.equal(suggest("zzzzzz", ["add", "init"]), undefined);
});

test("--help, --version and no arguments", () => {
  const help = cli(["--help"]);
  assert.equal(help.code, 0);
  for (const name of ["init", "add <item...>", "runs resume <id>", "repro run <capsule>", "doctor", "Global options", "Examples"]) assert.ok(help.stdout.includes(name), `root help lists ${name}`);
  assert.doesNotMatch(help.stdout, /\x1b\[/, "NO_COLOR disables ANSI");
  assert.equal(cli([]).stdout, help.stdout);
  assert.equal(cli(["--version"]).stdout.trim(), VERSION);
  assert.equal(JSON.parse(cli(["--version", "--json"]).stdout).version, VERSION);
});

test("every command and subcommand has --help with usage, options and examples", () => {
  for (const c of COMMANDS) {
    const paths = c.subcommands?.length ? c.subcommands.map((s) => [c.name, s.name]) : [[c.name]];
    for (const p of paths) {
      const r = cli([...p, "--help"]);
      assert.equal(r.code, 0, `${p.join(" ")} --help exits 0: ${r.stderr}`);
      assert.match(r.stdout, new RegExp(`harnesskit ${p.join(" ")}`));
      assert.match(r.stdout, /Usage/);
      assert.match(r.stdout, /Global options/);
    }
    assert.ok(c.examples?.length, `${c.name} has examples`);
  }
  assert.match(cli(["help", "runs", "show"]).stdout, /Show a run's timeline/);
});

test("help --json describes every command, flag and example in a stable shape", () => {
  const r = cli(["help", "--json"]);
  assert.equal(r.code, 0);
  const doc = JSON.parse(r.stdout);
  assert.equal(doc.schema, "harnesskit-cli-help/1");
  assert.equal(doc.version, VERSION);
  assert.deepEqual(doc.globalFlags.map((f: { name: string }) => f.name), ["help", "version", "cwd", "json", "yes", "silent", "debug", "no-color"]);
  assert.deepEqual(doc.commands.map((c: { name: string }) => c.name), COMMANDS.map((c) => c.name));
  const run = doc.commands.find((c: { name: string }) => c.name === "run");
  assert.deepEqual(run.args[0].choices, ["coding", "triage", "research", "multi"]);
  assert.ok(run.flags.some((f: { name: string }) => f.name === "cassette-mode"));
  assert.ok(!run.flags.some((f: { name: string }) => f.name === "crash-after"), "hidden flags stay out of the docs");
  const runs = doc.commands.find((c: { name: string }) => c.name === "runs");
  assert.deepEqual(runs.subcommands.map((s: { path: string }) => s.path), ["runs ls", "runs show", "runs replay", "runs resume"]);
  for (const c of [...doc.commands, ...doc.commands.flatMap((c: { subcommands: unknown[] }) => c.subcommands)]) {
    for (const k of ["name", "path", "summary", "usage", "args", "flags", "examples", "subcommands"]) assert.ok(k in c, `${c.path} has ${k}`);
    for (const f of c.flags) for (const k of ["name", "short", "type", "description", "default", "multiple", "choices", "valueName"]) assert.ok(k in f, `${c.path} --${f.name} has ${k}`);
  }
  assert.deepEqual(doc.exitCodes.map((e: { code: number }) => e.code), [0, 1, 2, 75, 76, 130]);
  assert.deepEqual(JSON.parse(cli(["--help", "--json"]).stdout), doc);
});

test("usage errors exit 2 with a hint and no stack trace", () => {
  const unknown = cli(["ad", "coding-harness"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Unknown command "ad"/);
  assert.match(unknown.stderr, /hint: Did you mean `harnesskit add`\?/);
  assert.doesNotMatch(unknown.stderr, /\n\s+at /, "no stack trace");

  const flag = cli(["list", "--tpye", "harness"]);
  assert.equal(flag.code, 2);
  assert.match(flag.stderr, /Did you mean --type\?/);

  const missing = cli(["add"]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /Missing required argument <item>/);

  const sub = cli(["runs", "shw"]);
  assert.equal(sub.code, 2);
  assert.match(sub.stderr, /Did you mean `harnesskit runs show`\?/);

  const json = cli(["add", "--json"]);
  assert.equal(json.code, 2);
  assert.deepEqual(Object.keys(JSON.parse(json.stdout).error).sort(), ["code", "exitCode", "hint", "message"]);
});

test("--debug adds the stack trace; --cwd must exist", () => {
  const r = cli(["view", "nope", "--debug"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Unknown registry item "nope"/);
  assert.match(r.stderr, /at /);
  const bad = cli(["list", "--cwd", "/definitely/not/here"]);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /is not a directory/);
});

test("eval passes through to the evals CLI, or explains that it is missing", () => {
  const r = cli(["eval", "list", "--json"]);
  const evalsCli = join(CLI_DIR, "..", "ts", "src", "evals", "cli.ts");
  const present = (() => {
    try {
      readFileSync(evalsCli);
      return true;
    } catch {
      return false;
    }
  })();
  if (present) assert.notEqual(r.stderr.includes("evals CLI is not in this checkout"), true);
  else {
    assert.equal(r.code, 1);
    assert.match(r.stdout + r.stderr, /ts\/src\/evals\/cli\.ts is missing/);
  }
});

test("conformance outside a checkout says it is a repo-dev command", () => {
  const dir = tempDir("outside");
  const r = cli(["conformance"], { cwd: dir });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /repo-development command/);
  cleanup(dir);
});

test("NO_COLOR off and FORCE_COLOR on produce ANSI colours", () => {
  const r = cli(["--help"], { env: { NO_COLOR: undefined, FORCE_COLOR: "1" } });
  assert.match(r.stdout, /\x1b\[1m/);
});
