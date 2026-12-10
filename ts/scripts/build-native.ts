/**
 * Build the engine for Node from this checkout: the in-process extension and the binary.
 *
 *   node ts/scripts/build-native.ts
 *
 * Puts `harnesskit.<platform>-<arch>.node` (N-API) into `src/harness/native/`, so the
 * TypeScript client runs the engine in process; without it the client falls back to the
 * `harnesskit` binary.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ts = join(dirname(fileURLToPath(import.meta.url)), "..");
const rust = join(ts, "..", "rust");
const r = spawnSync("cargo", ["build", "--release", "-q", "-p", "hk-node", "-p", "hk-harness"], { cwd: rust, stdio: "inherit" });
if (r.status !== 0) process.exit(r.status ?? 1);
const lib = process.platform === "darwin" ? "libhk_node.dylib" : process.platform === "win32" ? "hk_node.dll" : "libhk_node.so";
const out = join(ts, "src", "harness", "native", `harnesskit.${process.platform}-${process.arch}.node`);
mkdirSync(dirname(out), { recursive: true });
copyFileSync(join(rust, "target", "release", lib), out);
console.log(`wrote ${out}`);
