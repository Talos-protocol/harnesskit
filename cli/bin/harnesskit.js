#!/usr/bin/env node
// Entry shim. In a checkout (or a linked install, whose real path is outside
// node_modules) Node strips the TypeScript sources directly. A published
// install runs the compiled JS in dist/, because Node refuses to type-strip
// files under node_modules (see README: Publishing).
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const src = new URL("../src/index.ts", import.meta.url);
const dist = new URL("../dist/cli/src/index.js", import.meta.url);
const underNodeModules = fileURLToPath(src).split(/[\\/]/).includes("node_modules");
await import((existsSync(src) && !underNodeModules) || !existsSync(dist) ? src.href : dist.href);
