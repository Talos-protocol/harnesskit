#!/usr/bin/env node
/**
 * Publish build. Node refuses to type-strip .ts files under node_modules
 * (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING), so an npm-installed CLI
 * must ship JavaScript. Inside the monorepo none of this is needed: the
 * sources run directly.
 *
 * tsc emits dist/ with `rewriteRelativeImportExtensions` (.ts → .js
 * specifiers). Because the sources are erasable-syntax-only, the emit is
 * the same code with types removed. rootDir is the repo root, so the
 * ts/src modules the CLI imports (harnesses, adapters, runtime) are emitted
 * alongside: dist/cli/src/... and dist/ts/src/...
 */
import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
rmSync(dist, { recursive: true, force: true });
const tsc = createRequire(join(root, "package.json")).resolve("typescript/bin/tsc");
execFileSync(process.execPath, [tsc, "-p", join(root, "tsconfig.build.json")], { stdio: "inherit" });

const entry = join(dist, "cli", "src", "index.js");
if (!existsSync(entry)) throw new Error(`build did not produce ${entry}`);
const v = execFileSync(process.execPath, [entry, "--version"], { encoding: "utf8" }).trim();
console.log(`✓ built dist/ (harnesskit ${v}); entry dist/cli/src/index.js`);
