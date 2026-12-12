#!/usr/bin/env node
// The `harnesskit` command from npm (@harnesskit/cli): runs the engine binary for this platform
// (from the @harnesskit/engine-<platform>-<arch> package), and tells it how this project starts
// it, so `harnesskit init --agent …` writes agent configs that work from this project only.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { constants } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const exe = process.platform === "win32" ? "harnesskit.exe" : "harnesskit";
const here = dirname(fileURLToPath(import.meta.url));
const platformPkg = `@harnesskit/engine-${process.platform}-${process.arch}`;
const SUPPORTED = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "win32-x64"];

function binary() {
  const env = process.env.HARNESSKIT_BIN ?? process.env.HK_HARNESS_BIN;
  if (env) {
    if (!existsSync(env)) fail(`HARNESSKIT_BIN points at ${env}, which does not exist.`);
    return env;
  }
  try {
    return createRequire(import.meta.url).resolve(`${platformPkg}/bin/${exe}`);
  } catch {
    /* not installed for this platform */
  }
  // A checkout of the HarnessKit repository.
  const dev = join(here, "..", "..", "rust", "target", "release", exe);
  if (existsSync(dev)) return dev;
  return null;
}

function fail(message) {
  process.stderr.write(`harnesskit: ${message}\n`);
  process.exit(2);
}

const bin = binary();
if (!bin) {
  const key = `${process.platform}-${process.arch}`;
  fail(
    SUPPORTED.includes(key)
      ? `the engine for ${key} is not installed. Reinstall without skipping optional dependencies (npm i -D @harnesskit/cli; not --omit=optional or --no-optional), so ${platformPkg} is installed, or set HARNESSKIT_BIN.`
      : `there is no prebuilt engine for ${key} (prebuilt: ${SUPPORTED.join(", ")}). Build it from source (cargo build --release -p hk-harness) and set HARNESSKIT_BIN to it.`,
  );
}
// Some unpackers drop the executable bit.
if (process.platform !== "win32") {
  try {
    const mode = statSync(bin).mode;
    if ((mode & 0o111) === 0) chmodSync(bin, mode | 0o755);
  } catch {
    /* the spawn below reports it */
  }
}

const env = { ...process.env };
// Agents start harnesskit the way this project installed it.
env.HARNESSKIT_LAUNCHER ??= here.includes("node_modules") ? "npx --no-install harnesskit" : `${process.execPath} ${join(here, "harnesskit.js")}`;

const child = spawn(bin, process.argv.slice(2), { stdio: "inherit", env });
// The child gets terminal signals itself (same process group); this process waits for it to
// finish rather than dying first and leaving it orphaned. Signals sent to this process alone
// (a supervisor's SIGTERM) are passed on.
const forward = (sig) => () => {
  try {
    child.kill(sig);
  } catch {
    /* already gone */
  }
};
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, forward(sig));
child.on("error", (e) => fail(`cannot start ${bin}: ${e.message}`));
child.on("exit", (code, signal) => {
  if (signal) process.exit(128 + (constants.signals[signal] ?? 1));
  process.exit(code ?? 1);
});
