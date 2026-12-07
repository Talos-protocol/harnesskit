import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hash } from "../src/core/jcs.ts";
import { DurableContext } from "../src/durable/context.ts";
import { FileJournalStore } from "../src/durable/journal.ts";
import { diffFingerprints, reproVerdict, type Drift } from "../src/env/diff.ts";
import { ENV_FILE, ENV_SCHEMA, parseJsonc, probeEnvironment, readDevcontainer, recordRunEnv, version, type EnvFingerprint } from "../src/env/probe.ts";

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hk-env-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fx", engines: { node: ">=22" }, packageManager: "pnpm@10.12.1+sha512.abc" }));
  writeFileSync(join(dir, ".nvmrc"), "22.11.0\n");
  writeFileSync(join(dir, ".python-version"), "3.12\n");
  writeFileSync(join(dir, ".tool-versions"), "nodejs 22.11.0\npython 3.12.7 # pinned\n");
  writeFileSync(join(dir, "rust-toolchain.toml"), '[toolchain]\nchannel = "1.80.0"\n');
  writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  writeFileSync(join(dir, "requirements-dev.txt"), "pytest==8.3.3\n");
  mkdirSync(join(dir, "svc"));
  writeFileSync(join(dir, "svc/go.sum"), "example.com/x v1.0.0 h1:abc=\n");
  mkdirSync(join(dir, "node_modules/dep"), { recursive: true });
  writeFileSync(join(dir, "node_modules/dep/yarn.lock"), "# vendored, not ours\n");
  writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
  mkdirSync(join(dir, ".devcontainer"));
  writeFileSync(join(dir, ".devcontainer/devcontainer.json"), '{\n  // the team image\n  "name": "fx",\n  "image": "mcr.microsoft.com/devcontainers/javascript-node:22", /* pinned */\n  "features": {},\n}\n');
  writeFileSync(join(dir, "Dockerfile"), "FROM node:22\n");
  sh("git init -q -b main && git -c user.email=t@t -c user.name=t add -A && git -c user.email=t@t -c user.name=t commit -q -m init", dir);
  return dir;
}

test("probeEnvironment: capabilities and fingerprint of a temp repo", async () => {
  const dir = repo();
  const t = Date.now();
  const env = await probeEnvironment(dir);
  assert.ok(Date.now() - t < 10_000, "probe is quick");
  const fp = env.fingerprint;
  assert.equal(fp.schema, ENV_SCHEMA);
  assert.deepEqual(fp.platform, { os: process.platform, arch: process.arch, kernel: fp.platform.kernel });
  assert.ok(fp.platform.kernel);
  assert.equal(fp.runtimes["node"], process.versions.node, "node found on PATH");
  for (const k of ["node", "python", "go", "rust", "java"]) assert.ok(k in fp.runtimes, `runtime ${k} recorded (null when absent)`);
  for (const k of ["npm", "pnpm", "yarn", "pip", "uv", "cargo"]) assert.ok(k in fp.package_managers, `package manager ${k} recorded`);
  assert.deepEqual(Object.keys(fp.lockfiles), ["pnpm-lock.yaml", "requirements-dev.txt", "svc/go.sum"], "lockfiles anywhere in the project, never node_modules");
  assert.equal(fp.lockfiles["pnpm-lock.yaml"], createHash("sha256").update(readFileSync(join(dir, "pnpm-lock.yaml"))).digest("hex"));
  assert.deepEqual(fp.declared, {
    ".nvmrc": "22.11.0",
    ".python-version": "3.12",
    ".tool-versions#nodejs": "22.11.0",
    ".tool-versions#python": "3.12.7",
    "package.json#engines.node": ">=22",
    "package.json#packageManager": "pnpm@10.12.1",
    "rust-toolchain.toml": "1.80.0",
  });
  assert.equal(fp.definitions.devcontainer?.image, "mcr.microsoft.com/devcontainers/javascript-node:22");
  assert.equal(fp.definitions.devcontainer?.builds, false);
  assert.equal(fp.definitions.dockerfile?.path, "Dockerfile");
  assert.deepEqual(fp.git, { commit: sh("git rev-parse HEAD", dir), dirty: false, diff_sha256: null });
  assert.deepEqual(fp.locale, { tz: "UTC", lang: "C.UTF-8", lc_all: "C.UTF-8" }, "what the hermetic sandbox shows commands");
  assert.deepEqual(fp.sandbox, { driver: "local", image: null });

  assert.equal(env.capabilities.exec, true);
  assert.equal(env.capabilities.git.present, true);
  assert.match(env.capabilities.git.version ?? "", /^\d+\.\d+/);
  assert.equal(env.capabilities.harness_writable, true);
  assert.equal(env.capabilities.docker, null, "docker is only checked on request");
  assert.deepEqual(env.capabilities.network, { enforced: false, mode: "unrestricted" });
  assert.equal(env.env_hash, hash(fp), "env_hash is the canonical hash of the fingerprint");
  rmSync(dir, { recursive: true, force: true });
});

test("fingerprint is deterministic; dirty state is hashed; .harness/ is ignored", async () => {
  const dir = repo();
  const a = await probeEnvironment(dir);
  const b = await probeEnvironment(dir);
  assert.equal(a.env_hash, b.env_hash);
  assert.deepEqual(a.fingerprint, b.fingerprint);

  mkdirSync(join(dir, ".harness/runs/x"), { recursive: true });
  writeFileSync(join(dir, ".harness/runs/x/journal.jsonl"), "{}\n");
  assert.equal((await probeEnvironment(dir)).env_hash, a.env_hash, "HarnessKit's own state is not part of the fingerprint");

  writeFileSync(join(dir, "Dockerfile"), "FROM node:24\n");
  const dirty = await probeEnvironment(dir);
  assert.equal(dirty.fingerprint.git?.dirty, true);
  assert.match(dirty.fingerprint.git?.diff_sha256 ?? "", /^[0-9a-f]{64}$/);
  assert.equal((await probeEnvironment(dir)).env_hash, dirty.env_hash, "same dirty tree, same hash");
  writeFileSync(join(dir, "notes.txt"), "untracked\n");
  const untracked = await probeEnvironment(dir);
  assert.notEqual(untracked.fingerprint.git?.diff_sha256, dirty.fingerprint.git?.diff_sha256, "untracked files count");

  const plain = mkdtempSync(join(tmpdir(), "hk-env-plain-"));
  writeFileSync(join(plain, "uv.lock"), "version = 1\n");
  const p = await probeEnvironment(plain);
  assert.equal(p.fingerprint.git, null, "not a git repository");
  assert.deepEqual(Object.keys(p.fingerprint.lockfiles), ["uv.lock"]);
  rmSync(dir, { recursive: true, force: true });
  rmSync(plain, { recursive: true, force: true });
});

function base(): EnvFingerprint {
  return {
    schema: ENV_SCHEMA,
    platform: { os: "linux", arch: "x64", kernel: "6.8.0" },
    runtimes: { node: "22.11.0", python: "3.12.7", go: null, rust: null, java: null },
    package_managers: { npm: "10.9.0", pnpm: "9.12.0", uv: null },
    lockfiles: { "pnpm-lock.yaml": "a".repeat(64), "Cargo.lock": "b".repeat(64) },
    declared: { ".nvmrc": "22" },
    definitions: { devcontainer: null, dockerfile: null },
    git: { commit: "abc1234aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", dirty: false, diff_sha256: null },
    locale: { tz: "UTC", lang: "C.UTF-8", lc_all: "C.UTF-8" },
    sandbox: { driver: "local", image: null },
  };
}

test("diffFingerprints: every drift category, with severities and messages", () => {
  const a = base();
  assert.deepEqual(diffFingerprints(a, structuredClone(a)), [], "identical fingerprints do not drift");

  const b = structuredClone(a);
  b.git = { commit: "def5678bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", dirty: true, diff_sha256: "c".repeat(64) };
  b.runtimes["node"] = "24.10.0";
  b.runtimes["go"] = "1.22.0";
  b.package_managers["pnpm"] = "10.12.1";
  b.declared[".nvmrc"] = "24";
  b.lockfiles["pnpm-lock.yaml"] = "d".repeat(64);
  delete b.lockfiles["Cargo.lock"];
  b.lockfiles["uv.lock"] = "e".repeat(64);
  b.platform = { os: "darwin", arch: "arm64", kernel: "25.6.0" };
  b.locale.tz = "Europe/Berlin";
  b.sandbox = { driver: "container", image: "node:24" };
  b.definitions.devcontainer = { path: ".devcontainer/devcontainer.json", sha256: "f".repeat(64), image: "node:24", builds: false };

  const d = diffFingerprints(a, b);
  const msgs = (sev: Drift["severity"]) => d.filter((x) => x.severity === sev).map((x) => x.message);
  assert.deepEqual(msgs("code"), ["commit abc1234 → def5678", "working tree clean → dirty"]);
  assert.deepEqual(msgs("toolchain"), ["go (none) → 1.22.0", "node 22.11.0 → 24.10.0", "pnpm 9.12.0 → 10.12.1", "declared .nvmrc 22 → 24"]);
  assert.deepEqual(msgs("deps"), ["Cargo.lock removed", "pnpm-lock.yaml changed", "uv.lock added"]);
  assert.deepEqual(msgs("platform"), [
    "os linux → darwin",
    "arch x64 → arm64",
    "kernel 6.8.0 → 25.6.0",
    "TZ UTC → Europe/Berlin",
    "driver local → container",
    "image (none) → node:24",
    ".devcontainer/devcontainer.json added",
  ]);
  assert.deepEqual([...new Set(d.map((x) => x.severity))], ["code", "toolchain", "deps", "platform"], "reported in severity order");
  const node = d.find((x) => x.key === "runtimes.node")!;
  assert.deepEqual(node, { severity: "toolchain", key: "runtimes.node", from: "22.11.0", to: "24.10.0", message: "node 22.11.0 → 24.10.0" });

  const c = structuredClone(b);
  c.git!.diff_sha256 = "9".repeat(64);
  assert.deepEqual(diffFingerprints(b, c).map((x) => x.message), ["uncommitted changes differ (diff ccccccc → 9999999)"]);
  const noGit = structuredClone(a);
  noGit.git = null;
  assert.equal(diffFingerprints(a, noGit)[0]?.severity, "code");
  assert.ok(diffFingerprints({}, a).length > 0, "partial (older) fingerprints still diff");
});

test("reproVerdict: reproduces, fixed, env-drift, flaky", () => {
  const code: Drift = { severity: "code", key: "git.commit", from: "a", to: "b", message: "commit a → b" };
  const tool: Drift = { severity: "toolchain", key: "runtimes.node", from: "22", to: "24", message: "node 22 → 24" };
  assert.equal(reproVerdict(3, 3, [code, tool]), "reproduces");
  assert.equal(reproVerdict(1, 3, []), "flaky");
  assert.equal(reproVerdict(0, 3, [code]), "fixed", "only the code changed");
  assert.equal(reproVerdict(0, 3, [code, tool]), "env-drift", "the environment changed too: not credited to the code");
  assert.equal(reproVerdict(0, 3, []), "flaky", "same code, same environment, different outcome");
  assert.equal(reproVerdict(0, 3, null), "fixed", "drift unknown for capsules without a fingerprint");
});

test("recordRunEnv: writes env.json once; a resumed run replays the recorded hash", async () => {
  const dir = repo();
  const runDir = join(dir, ".harness/runs/r1");
  const start = async (crashAfterAppends?: number) => {
    const ctx = new DurableContext(new FileJournalStore(join(runDir, "journal.jsonl")), { runId: "r1", ...(crashAfterAppends ? { crashAfterAppends } : {}) });
    ctx.emit("run.started", { harness: "test", env_hash: await recordRunEnv(runDir, dir) });
    ctx.emit("run.finished", { outcome: "success" });
  };
  await assert.rejects(start(1), /simulated crash/);
  const rec = JSON.parse(readFileSync(join(runDir, ENV_FILE), "utf8"));
  assert.equal(rec.env_hash, hash(rec.fingerprint));
  writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.1'\n"); // the environment drifts before the resume
  await start(); // would throw NondeterminismError if the hash were re-probed
  const events = new FileJournalStore(join(runDir, "journal.jsonl")).load();
  assert.equal(events[0]!.data["env_hash"], rec.env_hash);
  assert.equal(events.length, 2);

  const legacy = join(dir, ".harness/runs/old");
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "journal.jsonl"), `${JSON.stringify({ v: "harnesskit/0.1", run_id: "old", seq: 0, ts: "t", type: "run.started", data: { harness: "test" } })}\n`);
  assert.equal(await recordRunEnv(legacy, dir), undefined, "journals from before env fingerprints keep their run.started");
  assert.ok(!existsSync(join(legacy, ENV_FILE)));
  rmSync(dir, { recursive: true, force: true });
});

test("helpers: version normalisation, JSONC and devcontainer detection", () => {
  assert.equal(version("v22.11.0"), "22.11.0");
  assert.equal(version("go version go1.22.0 darwin/arm64"), "1.22.0");
  assert.equal(version("rustc 1.80.0 (051478957 2024-07-21)"), "1.80.0");
  assert.equal(version('openjdk version "1.8.0_392"'), "1.8.0_392");
  assert.equal(version("Python 3.12.7"), "3.12.7");
  assert.equal(version(""), null);
  assert.deepEqual(parseJsonc('{ "a": "x // not a comment", /* c */ "b": [1, 2,], }'), { a: "x // not a comment", b: [1, 2] });
  const dir = mkdtempSync(join(tmpdir(), "hk-env-dc-"));
  assert.equal(readDevcontainer(dir), null);
  writeFileSync(join(dir, ".devcontainer.json"), '{ "build": { "dockerfile": "Dockerfile" } }');
  assert.deepEqual(readDevcontainer(dir), { path: ".devcontainer.json", image: null, builds: true });
  rmSync(dir, { recursive: true, force: true });
});
