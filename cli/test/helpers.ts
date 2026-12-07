import { execSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CassetteAdapter } from "../../ts/src/adapters/cassette.ts";
import { runCodingAgent } from "../../ts/src/harnesses/coding/index.ts";
import { PhaseScriptAdapter, turn } from "../../ts/src/harnesses/common.ts";

export const CLI_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO = join(CLI_DIR, "..");
export const CLI = join(CLI_DIR, "src", "index.ts");

export type CliResult = { code: number; stdout: string; stderr: string };

/** Run the CLI as a subprocess with colours, spinners and prompts off. */
export function cli(args: string[], opts: { cwd?: string; env?: Record<string, string | undefined>; input?: string } = {}): CliResult {
  const env: Record<string, string | undefined> = { ...process.env, NO_COLOR: "1", CI: "1", HARNESSKIT_REGISTRY: undefined, ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined, OPENAI_API_KEY: undefined, GEMINI_API_KEY: undefined, GOOGLE_API_KEY: undefined, OPENROUTER_API_KEY: undefined,FORCE_COLOR: undefined, npm_config_user_agent: undefined, ...opts.env };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: opts.cwd ?? REPO, env: env as NodeJS.ProcessEnv, encoding: "utf8", input: opts.input ?? "", timeout: 120_000 });
  return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
}

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `hk-cli-${prefix}-`));
}

export function cleanup(...dirs: string[]): void {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}

/** The bug-fix fixture from ts/test/coding-agent.test.ts: add() subtracts. */
export function fixtureRepo(): string {
  const dir = tempDir("repo");
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test" } }, null, 2));
  writeFileSync(join(dir, "src/math.js"), "export function add(a, b) {\n  return a - b;\n}\n\nexport function sub(a, b) {\n  return a - b;\n}\n");
  writeFileSync(join(dir, "test/sub.test.js"), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { sub } from "../src/math.js";\ntest("sub", () => assert.equal(sub(5, 3), 2));\n');
  execSync("git init -q -b main && git -c user.email=t@t -c user.name=t add -A && git -c user.email=t@t -c user.name=t commit -q -m init", { cwd: dir });
  execSync("git config user.email t@t && git config user.name t", { cwd: dir });
  return dir;
}

export const TASK = "add(2, 3) returns -1 instead of 5. Fix it.";
const ADD_TEST = 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/math.js";\ntest("add returns the sum", () => assert.equal(add(2, 3), 5));\n';

/**
 * A scripted Coding Agent run. Unlike the ts/ test script it avoids shell
 * output (test timings) in model-visible results, so request hashes are
 * stable and the run can be recorded to a cassette and replayed through the CLI.
 * It still exercises two denied tool calls and every gate.
 */
export function codingScript(): PhaseScriptAdapter {
  return new PhaseScriptAdapter({
    intake: [
      turn.call("i1", "code_search", { query: "export function add" }),
      turn.call("i2", "submit_intake", {
        task_type: "bugfix",
        summary: "add() subtracts instead of adding",
        requirements: ["add(a, b) returns a + b"],
        mentioned_files: ["src/math.js"],
        difficulty: "low",
        intent: "add() returns the arithmetic sum of its arguments",
        assumptions: ["Only add() is wrong; sub() is correct"],
      }),
    ],
    specify: [
      turn.call("s1", "code_view", { path: "test/sub.test.js" }),
      turn.call("s2", "code_create", { path: "src/hack.js", content: "x" }),
      turn.call("s3", "code_create", { path: "test/add.test.js", content: ADD_TEST }),
      turn.call("s4", "submit_spec", { test_files: ["test/add.test.js"], command: "node --test test/add.test.js", rationale: "Reproduces add(2,3) returning -1." }),
    ],
    localize: [
      turn.call("l1", "code_view", { path: "src/math.js" }),
      turn.call("l2", "submit_localization", {
        hypotheses: [{ summary: "add() uses the - operator", locations: [{ path: "src/math.js", symbol: "add", lines: "1-3" }], confidence: 0.95 }],
        related_tests: ["test/add.test.js"],
      }),
    ],
    implement: [
      turn.call("m1", "code_view", { path: "test/add.test.js" }),
      turn.call("m2", "code_edit", { path: "test/add.test.js", old: "5));", new: "-1));" }),
      turn.call("m3", "code_view", { path: "src/math.js" }),
      turn.call("m4", "code_edit", { path: "src/math.js", old: "export function add(a, b) {\n  return a - b;", new: "export function add(a, b) {\n  return a + b;" }),
      turn.call("m5", "submit_implementation", { summary: "add() now returns a + b." }),
    ],
    "review.skeptic": [turn.call("r1", "submit_review", { verdict: "approve", issues: [] })],
  });
}

export const MODELS = { main: "anthropic:claude-opus-5-5", reviewer: "anthropic:claude-sonnet-5-5" };

/** Record the scripted run to a cassette, keyed exactly as `harnesskit run coding` will request it. */
export async function recordCassette(path: string): Promise<void> {
  const repo = fixtureRepo();
  const adapter = new CassetteAdapter(codingScript(), path, "record");
  const out = await runCodingAgent({ repo, task: TASK, models: MODELS, adapter, reviewerAdapter: adapter, runId: "record" });
  cleanup(repo);
  if (out.outcome !== "success") throw new Error(`recording run failed: ${out.reason}`);
}
