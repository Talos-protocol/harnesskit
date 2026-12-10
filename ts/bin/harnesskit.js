#!/usr/bin/env node
// The `harnesskit` command from npm: runs the engine binary for this platform (from the
// @harnesskit/engine-<platform>-<arch> package), and tells it how this project starts it, so
// `harnesskit init --agent …` writes agent configs that work from this project only.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const exe = process.platform === "win32" ? "harnesskit.exe" : "harnesskit";
const here = dirname(fileURLToPath(import.meta.url));

function binary() {
  const env = process.env.HARNESSKIT_BIN ?? process.env.HK_HARNESS_BIN;
  if (env) return env;
  try {
    return createRequire(import.meta.url).resolve(`@harnesskit/engine-${process.platform}-${process.arch}/bin/${exe}`);
  } catch {
    /* not installed for this platform */
  }
  // A checkout of the HarnessKit repository.
  const dev = join(here, "..", "..", "rust", "target", "release", exe);
  if (existsSync(dev)) return dev;
  return null;
}

const bin = binary();
if (!bin) {
  process.stderr.write(`harnesskit: no engine binary for ${process.platform}-${process.arch}. Reinstall (npm i -D harnesskit) so the optional dependency @harnesskit/engine-${process.platform}-${process.arch} is installed, or set HARNESSKIT_BIN.\n`);
  process.exit(2);
}
const env = { ...process.env };
// Agents start harnesskit the way this project installed it.
env.HARNESSKIT_LAUNCHER ??= here.includes("node_modules") ? "npx --no-install harnesskit" : `${process.execPath} ${join(here, "harnesskit.js")}`;
const r = spawnSync(bin, process.argv.slice(2), { stdio: "inherit", env });
if (r.error) {
  process.stderr.write(`harnesskit: ${r.error.message}\n`);
  process.exit(2);
}
process.exit(r.status ?? (r.signal ? 128 : 1));
