import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cleanup, cli, tempDir } from "./helpers.ts";

test("doctor --json: a stable checklist that never prints the API key", () => {
  const dir = tempDir("doctor");
  const secret = "sk-ant-test-0123456789-do-not-print";
  const r = cli(["doctor", "--json", "--cwd", dir], { env: { ANTHROPIC_API_KEY: secret } });
  assert.ok(r.code === 0 || r.code === 1);
  assert.ok(!r.stdout.includes(secret) && !r.stderr.includes(secret), "key value never printed");
  const doc = JSON.parse(r.stdout);
  const ids = doc.checks.map((c: { id: string }) => c.id);
  for (const id of ["node", "git", "package-manager", "python", "uv", "cargo", "docker", "anthropic-api-key", "config", "registry", "harness-dir"]) assert.ok(ids.includes(id), `checks ${id}`);
  const byId = Object.fromEntries(doc.checks.map((c: { id: string }) => [c.id, c]));
  assert.equal(byId["node"].status, "ok");
  assert.equal(byId["node"].required, true);
  assert.equal(byId["docker"].required, false);
  assert.equal(byId["anthropic-api-key"].detail, "set (ANTHROPIC_API_KEY) for main, reviewer, worker");
  assert.equal(byId["openai-api-key"], undefined, "only providers the configured models use are checked");
  assert.equal(byId["config"].status, "warn", "no harnesskit.json is only a warning");
  assert.equal(byId["harness-dir"].status, "ok");
  for (const c of doc.checks) assert.ok(["ok", "warn", "fail", "skip"].includes(c.status));
  assert.equal(doc.ok, doc.checks.every((c: { status: string }) => c.status !== "fail"));
  assert.equal(JSON.parse(cli(["doctor", "--json", "--cwd", dir]).stdout).checks.find((c: { id: string }) => c.id === "anthropic-api-key").detail, "not set for main, reviewer, worker");

  // Mixed providers: one check per provider, named after its env var(s); values never printed.
  writeFileSync(
    join(dir, "harnesskit.json"),
    JSON.stringify({
      version: 1,
      language: "ts",
      installDir: "harness",
      registry: null,
      models: { main: "openai:gpt-6.2-sol", reviewer: "gemini:gemini-4-hydrogen", worker: "openai-compatible:box/qwen3:8b" },
      openaiCompatible: { box: { baseURL: "http://localhost:9000/v1", apiKeyEnv: "BOX_KEY" } },
    }),
  );
  const mixed = cli(["doctor", "--json", "--cwd", dir], { env: { GOOGLE_API_KEY: secret, BOX_KEY: secret } });
  assert.ok(!mixed.stdout.includes(secret));
  const m = Object.fromEntries(JSON.parse(mixed.stdout).checks.map((c: { id: string }) => [c.id, c]));
  assert.equal(m["config"].status, "ok");
  assert.equal(m["anthropic-api-key"], undefined);
  assert.deepEqual([m["openai-api-key"].label, m["openai-api-key"].status, m["openai-api-key"].detail], ["OPENAI_API_KEY", "warn", "not set for main"]);
  assert.deepEqual([m["gemini-api-key"].status, m["gemini-api-key"].detail], ["ok", "set (GOOGLE_API_KEY) for reviewer"]);
  assert.deepEqual([m["openai-compatible-box-api-key"].label, m["openai-compatible-box-api-key"].detail], ["BOX_KEY", "set for worker"]);

  writeFileSync(join(dir, "harnesskit.json"), '{"version": 2}');
  const bad = cli(["doctor", "--json", "--cwd", dir]);
  assert.equal(bad.code, 1, "an invalid harnesskit.json fails doctor");
  assert.equal(JSON.parse(bad.stdout).checks.find((c: { id: string }) => c.id === "config").status, "fail");

  const human = cli(["doctor", "--cwd", dir]);
  assert.match(human.stdout, /✓ Node\.js/);
  assert.match(human.stdout, /\(optional\)/);
  assert.match(human.stdout, /required check failed/);
  cleanup(dir);
});

function capsule(dir: string, command: string, signature: string): void {
  const c = join(dir, ".harness/capsules/42");
  mkdirSync(c, { recursive: true });
  writeFileSync(join(c, "repro.mjs"), 'throw new TypeError("Cannot read properties of undefined (reading \'total\')");\n');
  writeFileSync(join(c, "capsule.json"), JSON.stringify({ issue: "42", command, files: [".harness/capsules/42/repro.mjs"], expected_signature: signature, runs: [1, 1, 1], fail_rate: "3/3", driver: "local" }));
}

test("repro run: matches the recording (exit 0) or diverges (exit 1)", () => {
  const dir = tempDir("repro");
  capsule(dir, "node .harness/capsules/42/repro.mjs", "Cannot read properties of undefined");
  const ok = cli(["repro", "run", "42", "--cwd", dir]);
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /Matches the recording: still fails 3\/3/);

  const byPath = cli(["repro", "run", ".harness/capsules/42", "--runs", "1", "--json", "--cwd", dir]);
  assert.equal(byPath.code, 0);
  const j = JSON.parse(byPath.stdout);
  assert.equal(j.verdict, "reproduces");
  assert.equal(j.results.length, 1);

  capsule(dir, "node -e 'process.exit(0)'", "Cannot read properties of undefined");
  const fixed = cli(["repro", "run", "42", "--cwd", dir]);
  assert.equal(fixed.code, 1);
  assert.match(fixed.stdout, /no longer reproduces \(0\/3\)/);

  const missing = cli(["repro", "run", "7", "--cwd", dir]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /No repro capsule "7"/);
  cleanup(dir);
});
