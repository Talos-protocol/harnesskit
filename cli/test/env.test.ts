import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { probeEnvironment } from "../../ts/src/env/probe.ts";
import { resolveEnvironment } from "../src/lib/environment.ts";
import { defaultConfig } from "../src/lib/config.ts";
import { cleanup, cli, tempDir } from "./helpers.ts";

const git = (cmd: string, cwd: string) => execSync(`git -c user.email=t@t -c user.name=t ${cmd}`, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();

/** A repo whose summarize([]) crashes, committed, with a pnpm lockfile. */
function buggyRepo(): string {
  const dir = tempDir("env");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fx", type: "module", engines: { node: ">=22" } }));
  writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  writeFileSync(join(dir, "src/report.js"), "export function summarize(rows) {\n  return { total: rows[0].total };\n}\n");
  git("init -q -b main", dir);
  git("add -A", dir);
  git("commit -q -m 'feat: reports'", dir);
  return dir;
}

const SIGNATURE = "Cannot read properties of undefined";

/** Write capsule 42 the way the triage harness does, with the environment it reproduced in. */
async function writeCapsule(dir: string, mutate?: (env: Awaited<ReturnType<typeof probeEnvironment>>) => void): Promise<string> {
  const c = join(dir, ".harness/capsules/42");
  mkdirSync(c, { recursive: true });
  writeFileSync(join(c, "repro.mjs"), 'import { summarize } from "../../../src/report.js";\nsummarize([]);\n');
  const env = await probeEnvironment(dir);
  mutate?.(env);
  const path = join(c, "capsule.json");
  writeFileSync(path, JSON.stringify({ issue: "42", command: "node .harness/capsules/42/repro.mjs", files: [".harness/capsules/42/repro.mjs"], expected_signature: SIGNATURE, runs: [1, 1, 1], fail_rate: "3/3", driver: "local", env }, null, 2));
  return path;
}

function fix(dir: string): void {
  writeFileSync(join(dir, "src/report.js"), "export function summarize(rows) {\n  return { total: rows[0]?.total ?? 0 };\n}\n");
  git("commit -qam 'fix: empty reports'", dir);
}

test("env show: fingerprint and capabilities, human and --json", () => {
  const dir = buggyRepo();
  const r = cli(["env", "show", "--json", "--cwd", dir]);
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.match(j.env_hash, /^[0-9a-f]{64}$/);
  assert.equal(j.fingerprint.git.commit, git("rev-parse HEAD", dir));
  assert.equal(j.fingerprint.git.dirty, false);
  assert.deepEqual(Object.keys(j.fingerprint.lockfiles), ["pnpm-lock.yaml"]);
  assert.equal(j.fingerprint.declared["package.json#engines.node"], ">=22");
  assert.equal(j.fingerprint.runtimes.node, process.versions.node);
  assert.equal(j.capabilities.exec, true);
  assert.ok(j.capabilities.docker && typeof j.capabilities.docker.reachable === "boolean", "env show checks docker");
  assert.deepEqual(j.capabilities.network, { enforced: false, mode: "unrestricted" });
  assert.deepEqual(j.environment, { driver: "local", image: null, source: "default" });
  assert.equal(JSON.parse(cli(["env", "show", "--json", "--cwd", dir]).stdout).env_hash, j.env_hash, "deterministic");

  const human = cli(["env", "--cwd", dir]);
  assert.equal(human.code, 0, "env defaults to show");
  for (const s of ["env hash", j.env_hash, "runtimes", `node ${process.versions.node}`, "pnpm-lock.yaml", "network unrestricted"]) assert.ok(human.stdout.includes(s), `shows ${s}`);
  cleanup(dir);
});

test("env diff: runs, capsules and files against each other or the current environment", async () => {
  const dir = buggyRepo();
  const run = join(dir, ".harness/runs/coding-1");
  mkdirSync(run, { recursive: true });
  writeFileSync(join(run, "env.json"), cli(["env", "show", "--json", "--cwd", dir]).stdout);
  writeFileSync(join(run, "journal.jsonl"), "");

  const same = cli(["env", "diff", "coding-1", "--json", "--exit-code", "--cwd", dir]);
  assert.equal(same.code, 0, same.stderr);
  assert.equal(JSON.parse(same.stdout).identical, true);

  writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.1'\n");
  const d = cli(["env", "diff", "coding", "--json", "--cwd", dir]); // unique prefix
  assert.equal(d.code, 0, "no --exit-code: drift is not a failure");
  const j = JSON.parse(d.stdout);
  assert.equal(j.from.kind, "run");
  assert.equal(j.to.kind, "current");
  assert.equal(j.identical, false);
  assert.deepEqual(j.drifts.map((x: { message: string }) => x.message), ["working tree clean → dirty", "pnpm-lock.yaml changed"]);
  assert.deepEqual(j.summary, { code: 1, toolchain: 0, deps: 1, platform: 0 });
  assert.equal(cli(["env", "diff", "coding-1", "--exit-code", "--cwd", dir]).code, 1);

  const human = cli(["env", "diff", "coding-1", "--cwd", dir]);
  assert.match(human.stdout, /2 drifts/);
  assert.match(human.stdout, /deps\s+pnpm-lock\.yaml changed/);
  assert.match(human.stdout, /code\s+working tree clean → dirty/);

  await writeCapsule(dir, (env) => {
    env.fingerprint.runtimes["node"] = "20.0.0";
  });
  const two = JSON.parse(cli(["env", "diff", "coding-1", "42", "--json", "--cwd", dir]).stdout);
  assert.equal(two.to.kind, "capsule");
  assert.ok(two.drifts.some((x: { message: string }) => x.message === `node ${process.versions.node} → 20.0.0`));
  const byFile = JSON.parse(cli(["env", "diff", ".harness/runs/coding-1/env.json", ".harness/capsules/42/capsule.json", "--json", "--cwd", dir]).stdout);
  assert.deepEqual(byFile.drifts, two.drifts, "paths resolve like ids");

  const missing = cli(["env", "diff", "nope", "--cwd", dir]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /No run, capsule or file "nope"/);
  cleanup(dir);
});

test("doctor --json: Environment section with capabilities and env hash", () => {
  const dir = buggyRepo();
  const r = cli(["doctor", "--json", "--cwd", dir]);
  const j = JSON.parse(r.stdout);
  const check = j.checks.find((c: { id: string }) => c.id === "environment");
  assert.equal(check.status, "ok");
  assert.match(check.detail, /^local · network unrestricted · env [0-9a-f]{12}$/);
  assert.equal(j.environment.driver, "local");
  assert.equal(j.environment.source, "default");
  assert.equal(j.environment.env_hash, JSON.parse(cli(["env", "show", "--json", "--cwd", dir]).stdout).env_hash);
  assert.equal(j.environment.capabilities.exec, true);
  assert.equal(j.environment.capabilities.harness_writable, true);
  assert.equal(j.environment.capabilities.network.mode, "unrestricted");
  assert.match(cli(["doctor", "--cwd", dir]).stdout, /Environment[\s\S]*capabilities\s+✓ exec[\s\S]*env hash\s+[0-9a-f]{64}/);

  // A devcontainer that builds its own image: HarnessKit will not build it.
  mkdirSync(join(dir, ".devcontainer"));
  writeFileSync(join(dir, ".devcontainer/devcontainer.json"), '{ "build": { "dockerfile": "Dockerfile" } }');
  writeFileSync(join(dir, "harnesskit.json"), JSON.stringify({ ...defaultConfig(), environment: "devcontainer" }));
  const bad = JSON.parse(cli(["doctor", "--json", "--cwd", dir]).stdout);
  const env = bad.checks.find((c: { id: string }) => c.id === "environment");
  assert.equal(env.status, "fail");
  assert.match(env.detail, /HarnessKit does not build images/);
  assert.equal(bad.ok, false);
  assert.match(bad.environment.error, /build it yourself/);
  cleanup(dir);
});

test("environment driver: --image, harnesskit.json docker / devcontainer, never a build", () => {
  const dir = tempDir("driver");
  const cfg = defaultConfig();
  assert.deepEqual(resolveEnvironment({ root: dir, config: cfg }), { driver: "local", image: null, source: "default", label: "local (hermetic env, host toolchains)" });
  assert.equal(resolveEnvironment({ root: dir, config: { ...cfg, environment: "docker", image: "node:24" } }).image, "node:24");
  assert.equal(resolveEnvironment({ root: dir, config: { ...cfg, environment: "docker", image: "node:24" }, image: "node:22" }).source, "--image");
  assert.throws(() => resolveEnvironment({ root: dir, config: { ...cfg, environment: "devcontainer" } }), /no \.devcontainer\/devcontainer\.json/);
  mkdirSync(join(dir, ".devcontainer"));
  writeFileSync(join(dir, ".devcontainer/devcontainer.json"), '{\n  // team image\n  "image": "mcr.microsoft.com/devcontainers/typescript-node:22",\n}\n');
  assert.deepEqual(resolveEnvironment({ root: dir, config: { ...cfg, environment: "devcontainer" } }), {
    driver: "container",
    image: "mcr.microsoft.com/devcontainers/typescript-node:22",
    source: "devcontainer",
    label: "container mcr.microsoft.com/devcontainers/typescript-node:22 (.devcontainer/devcontainer.json)",
  });
  writeFileSync(join(dir, ".devcontainer/devcontainer.json"), '{ "dockerFile": "Dockerfile" }');
  assert.throws(() => resolveEnvironment({ root: dir, config: { ...cfg, environment: "devcontainer" } }), /builds its image .* HarnessKit does not build images: build it yourself, then set "image"/);
  assert.equal(resolveEnvironment({ root: dir, config: { ...cfg, environment: "devcontainer", image: "my-env" } }).image, "my-env", "the image the user built");

  writeFileSync(join(dir, "harnesskit.json"), JSON.stringify({ ...cfg, environment: "docker" }));
  const invalid = cli(["doctor", "--json", "--cwd", dir]);
  assert.match(JSON.parse(invalid.stdout).checks.find((c: { id: string }) => c.id === "config").detail, /"environment": "docker" needs "image"/);
  writeFileSync(join(dir, "harnesskit.json"), JSON.stringify({ ...cfg, environment: "devcontainer" }));
  mkdirSync(join(dir, ".harness/capsules/42"), { recursive: true });
  writeFileSync(join(dir, ".harness/capsules/42/capsule.json"), JSON.stringify({ issue: "42", command: "true", expected_signature: "x" }));
  const repro = cli(["repro", "run", "42", "--cwd", dir]);
  assert.equal(repro.code, 1);
  assert.match(repro.stderr, /HarnessKit does not build images/);
  cleanup(dir);
});

test("repro run: drift is printed first; verdicts reproduces, fixed, env-drift and flaky", async () => {
  const dir = buggyRepo();
  const capsule = await writeCapsule(dir);

  const ok = cli(["repro", "run", "42", "--json", "--cwd", dir]);
  assert.equal(ok.code, 0, ok.stderr);
  const j = JSON.parse(ok.stdout);
  assert.equal(j.verdict, "reproduces");
  assert.deepEqual(j.drift, []);
  assert.equal(j.recorded.commit, git("rev-parse HEAD", dir));
  assert.equal(j.environment.env_hash, j.recorded.env_hash);
  assert.match(cli(["repro", "run", "42", "--runs", "1", "--cwd", dir]).stdout, /Environment matches the recording[\s\S]*Matches the recording/);

  // Same commit, same environment, and yet it passes: nondeterministic.
  const cap = JSON.parse(readFileSync(capsule, "utf8"));
  writeFileSync(capsule, JSON.stringify({ ...cap, command: "node -e 0" }));
  const flaky = JSON.parse(cli(["repro", "run", "42", "--json", "--cwd", dir]).stdout);
  assert.equal(flaky.verdict, "flaky");
  assert.deepEqual(flaky.drift, []);
  writeFileSync(capsule, JSON.stringify(cap));

  fix(dir);
  const fixed = cli(["repro", "run", "42", "--json", "--cwd", dir]);
  assert.equal(fixed.code, 1);
  const f = JSON.parse(fixed.stdout);
  assert.equal(f.verdict, "fixed", "only the code changed");
  assert.deepEqual(f.drift.map((d: { severity: string }) => d.severity), ["code"]);
  assert.equal(f.reproducing, 0);
  const fixedHuman = cli(["repro", "run", "42", "--cwd", dir]);
  assert.match(fixedHuman.stdout, /Environment drift since the capsule was recorded \(1\)\n\s+code\s+commit [0-9a-f]{7} → [0-9a-f]{7}/);
  assert.match(fixedHuman.stdout, /Fixed: the capsule no longer reproduces \(0\/3\) and only the code changed/);

  // Simulate a toolchain drift by editing the recorded fingerprint.
  const edited = structuredClone(cap);
  edited.env.fingerprint.runtimes.node = "0.0.1";
  writeFileSync(capsule, JSON.stringify(edited));
  const drift = cli(["repro", "run", "42", "--json", "--cwd", dir]);
  assert.equal(drift.code, 1);
  const e = JSON.parse(drift.stdout);
  assert.equal(e.verdict, "env-drift");
  assert.deepEqual(e.driftSummary, { code: 1, toolchain: 1, deps: 0, platform: 0 });
  assert.ok(e.drift.some((d: { message: string }) => d.message === `node 0.0.1 → ${process.versions.node}`));
  const human = cli(["repro", "run", "42", "--cwd", dir]);
  assert.match(human.stdout, /toolchain\s+node 0\.0\.1 → /);
  assert.match(human.stdout, /Environment drift: no longer reproduces \(0\/3\), but the toolchain drifted too/);
  assert.match(human.stderr + human.stdout, /--at-recorded/);
  cleanup(dir);
});

test("repro run --at-recorded: runs at the recorded commit in a temporary worktree, then removes it", async () => {
  const dir = buggyRepo();
  const capsule = await writeCapsule(dir);
  const recorded = git("rev-parse HEAD", dir);
  fix(dir);
  assert.equal(JSON.parse(cli(["repro", "run", "42", "--json", "--cwd", dir]).stdout).verdict, "fixed");

  const r = cli(["repro", "run", "42", "--at-recorded", "--json", "--cwd", dir]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.verdict, "reproduces", "the bug is still there at the recorded commit");
  assert.equal(j.atRecorded.commit, recorded);
  assert.deepEqual(j.drift, [], "no code drift at the recorded commit");
  assert.ok(!existsSync(j.atRecorded.worktree), "worktree directory removed");
  assert.equal(git("worktree list --porcelain", dir).split("\n").filter((l) => l.startsWith("worktree ")).length, 1, "worktree unregistered");
  assert.equal(git("rev-parse HEAD", dir), git("rev-parse main", dir), "the main checkout is untouched");

  const human = cli(["repro", "run", "42", "--at-recorded", "--runs", "1", "--cwd", dir]);
  assert.match(human.stdout, new RegExp(`tree\\s+recorded commit ${recorded.slice(0, 12)}`));

  // Toolchain drift at the recorded commit: no code drift left, so not reproducing means env-drift.
  const cap = JSON.parse(readFileSync(capsule, "utf8"));
  cap.env.fingerprint.runtimes.node = "0.0.1";
  cap.command = "node -e 0";
  writeFileSync(capsule, JSON.stringify(cap));
  const e = JSON.parse(cli(["repro", "run", "42", "--at-recorded", "--json", "--cwd", dir]).stdout);
  assert.equal(e.verdict, "env-drift");
  assert.deepEqual(e.driftSummary, { code: 0, toolchain: 1, deps: 0, platform: 0 });

  delete cap.env;
  writeFileSync(capsule, JSON.stringify(cap));
  const old = cli(["repro", "run", "42", "--at-recorded", "--cwd", dir]);
  assert.equal(old.code, 1);
  assert.match(old.stderr, /no recorded commit \(it predates environment fingerprints\)/);
  cleanup(dir);
});
