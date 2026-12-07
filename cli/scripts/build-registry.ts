#!/usr/bin/env node
/**
 * Validate the registry manifests and emit a built registry with inlined
 * file contents, ready to serve over HTTP later.
 *
 *   node cli/scripts/build-registry.ts                 validate registry/ and write registry/r/
 *   node cli/scripts/build-registry.ts --check         validate only
 *   node cli/scripts/build-registry.ts --registry <dir> --out <dir>
 *
 * Exits 1 when validation fails (nothing is written).
 */
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildRegistry, validateRegistry } from "../src/lib/registry-build.ts";
import { cliRepoRoot } from "../src/lib/paths.ts";

const { values } = parseArgs({
  options: {
    registry: { type: "string" },
    out: { type: "string" },
    check: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
  },
});

const repo = cliRepoRoot();
const dir = resolve(values.registry ?? (repo ? join(repo, "registry") : "registry"));
const out = resolve(values.out ?? join(dir, "r"));
const v = validateRegistry(dir);

if (values.json) {
  console.log(JSON.stringify({ ok: v.issues.length === 0, items: v.items.size, issues: v.issues }, null, 2));
} else if (v.issues.length) {
  console.error(`✗ ${v.issues.length} registry problem(s) in ${relative(process.cwd(), dir) || "."}:`);
  for (const i of v.issues) console.error(`  ${i.item}: ${i.message}`);
} else {
  console.log(`✓ ${v.items.size} items valid (files exist, imports stay inside each item's closure, no cycles)`);
}
if (v.issues.length) process.exit(1);

if (!values.check) {
  const written = buildRegistry(v, out);
  if (!values.json) console.log(`✓ wrote ${written.length} files to ${relative(process.cwd(), out) || "."}`);
}
