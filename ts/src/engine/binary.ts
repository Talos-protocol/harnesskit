/**
 * Finding the engine binary, so callers never have to.
 *
 * Order:
 * 1. `HK_ENGINE_BIN`, when set (an explicit path always wins);
 * 2. the prebuilt binary of the platform package `@harnesskit/engine-<platform>-<arch>`
 *    (installed as an optional dependency, the way esbuild and Biome ship theirs);
 * 3. inside the HarnessKit repository, `rust/target/{release,debug}/hk-engine`, rebuilt with
 *    `cargo build --release -p hk-engine` when missing or older than the Rust sources (set
 *    `HK_ENGINE_AUTOBUILD=0` to turn that off);
 * 4. `hk-engine` on `PATH`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EngineError, ErrorCode } from "./errors.ts";

const EXE = process.platform === "win32" ? "hk-engine.exe" : "hk-engine";

/** Name of the platform package that carries the prebuilt binary for this machine. */
export function platformPackage(platform = process.platform, arch = process.arch): string {
  return `@harnesskit/engine-${platform}-${arch}`;
}

function fromPlatformPackage(): string | undefined {
  try {
    const require = createRequire(import.meta.url);
    const p = require.resolve(`${platformPackage()}/bin/${EXE}`);
    return existsSync(p) ? p : undefined;
  } catch {
    return undefined;
  }
}

/** The HarnessKit repository's `rust/` directory, when this file runs from a checkout. */
export function repoRustDir(start = dirname(fileURLToPath(import.meta.url))): string | undefined {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    const candidate = join(dir, "rust");
    if (existsSync(join(candidate, "crates", "hk-engine", "Cargo.toml"))) return candidate;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return undefined;
}

function newestSource(dir: string): number {
  let newest = 0;
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".rs") || e.name === "Cargo.toml") newest = Math.max(newest, statSync(p).mtimeMs);
    }
  };
  walk(join(dir, "crates"));
  for (const f of ["Cargo.toml", "Cargo.lock"]) {
    const p = join(dir, f);
    if (existsSync(p)) newest = Math.max(newest, statSync(p).mtimeMs);
  }
  return newest;
}

let built: string | undefined;

function fromRepo(): string | undefined {
  const rust = repoRustDir();
  if (!rust) return undefined;
  const release = join(rust, "target", "release", EXE);
  const debug = join(rust, "target", "debug", EXE);
  if (built) return built;
  const autobuild = process.env.HK_ENGINE_AUTOBUILD !== "0";
  const fresh = (p: string) => existsSync(p) && statSync(p).mtimeMs >= newestSource(rust);
  if (fresh(release)) return release;
  if (autobuild && hasCargo()) {
    process.stderr.write("harnesskit: building the engine (cargo build --release -p hk-engine); this happens once per change\n");
    const r = spawnSync("cargo", ["build", "--release", "-q", "-p", "hk-engine"], { cwd: rust, stdio: ["ignore", "inherit", "inherit"] });
    if (r.status === 0 && existsSync(release)) {
      built = release;
      return release;
    }
    throw new EngineError(ErrorCode.NotFound, `building the engine failed (cargo exited with ${r.status ?? r.signal}); see the output above`);
  }
  if (existsSync(release)) return release;
  if (existsSync(debug)) return debug;
  return undefined;
}

function hasCargo(): boolean {
  try {
    return spawnSync("cargo", ["--version"], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

function fromPath(): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, EXE);
    if (existsSync(p)) return p;
  }
  return undefined;
}

/** Resolve the engine binary, or throw an `EngineError` that says how to get one. */
export function resolveEngineBinary(): string {
  const env = process.env.HK_ENGINE_BIN;
  if (env) {
    const p = resolve(env);
    if (!existsSync(p)) throw new EngineError(ErrorCode.NotFound, `HK_ENGINE_BIN points at ${p}, which does not exist`);
    return p;
  }
  const found = fromPlatformPackage() ?? fromRepo() ?? fromPath();
  if (found) return found;
  throw new EngineError(
    ErrorCode.NotFound,
    `no HarnessKit engine binary for ${process.platform}-${process.arch}. Install ${platformPackage()}, ` +
      "put hk-engine on PATH, set HK_ENGINE_BIN, or build it with `cargo build --release -p hk-engine` in rust/",
  );
}
