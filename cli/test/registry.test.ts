import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { unifiedDiff } from "../src/lib/diff.ts";
import { findImports, rewriteImports } from "../src/lib/imports.ts";
import { buildRegistry, validateRegistry } from "../src/lib/registry-build.ts";
import { PathRegistry, planFiles, resolveClosure, resolveRegistry } from "../src/lib/registry.ts";
import { CliError } from "../src/lib/errors.ts";
import { CLI_DIR, REPO, cleanup, cli, tempDir } from "./helpers.ts";

const REGISTRY = join(REPO, "registry");

test("the repo registry validates: files exist, imports stay in each closure, no cycles", () => {
  const v = validateRegistry(REGISTRY);
  assert.deepEqual(v.issues, []);
  assert.equal(v.items.size, 30);
  for (const name of [
    "core-types", "jcs", "durable", "runtime", "anthropic-adapter", "openai-adapter", "openai-compatible-adapter", "gemini-adapter", "model-adapters", "cassette-adapter", "scripted-adapter",
    "sandbox", "env-probe", "storage", "code-tools", "tools", "context", "memory", "orchestrate", "skills", "kernel", "verify", "serve", "hosts",
    "coding-harness", "triage-harness", "research-harness", "multi-agent-harness",
  ]) {
    assert.ok(v.items.has(name), name);
  }
  // The kernel library and the old harness-common path (common.ts) ship inside the kernel item.
  const kernel = v.items.get("kernel")!.files.map((f) => f.target);
  assert.ok(kernel.includes("kernel/library/guards.ts") && kernel.includes("common.ts"));
  // Recipes ship with their harness item, next to the shim index (as coding/recipe.ts does).
  const research = v.items.get("research-harness")!.files.map((f) => f.target);
  for (const t of ["research/index.ts", "research/recipe.ts", "research/sources.ts", "research/web.ts"]) assert.ok(research.includes(t), t);
  assert.ok(v.items.get("triage-harness")!.files.some((f) => f.target === "triage/github.ts"));
});

test("build-registry script: --check passes on the repo registry", () => {
  const r = spawnSync(process.execPath, [join(CLI_DIR, "scripts", "build-registry.ts"), "--check"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /30 items valid/);
});

/** A tiny source registry with a src/ tree, for breaking on purpose. */
function fixtureRegistry(): string {
  const dir = tempDir("reg");
  mkdirSync(join(dir, "src/a"), { recursive: true });
  mkdirSync(join(dir, "registry/items"), { recursive: true });
  writeFileSync(join(dir, "src/a/one.ts"), 'export const one = 1;\n');
  writeFileSync(join(dir, "src/a/two.ts"), 'import { one } from "./one.ts";\nexport const two = one + 1;\n');
  const item = (name: string, files: string[], deps: string[] = []) =>
    writeFileSync(join(dir, "registry/items", `${name}.json`), JSON.stringify({ name, type: "primitive", title: name, description: name, status: "stable", files: files.map((p) => ({ path: p, target: p.replace(/^a\//, "") })), dependencies: [], devDependencies: [], registryDependencies: deps }));
  item("one", ["a/one.ts"]);
  item("two", ["a/two.ts"], ["one"]);
  writeFileSync(join(dir, "registry/registry.json"), JSON.stringify({ schemaVersion: 1, name: "fx", sourceRoot: "../src", items: ["one", "two"].map((n) => ({ name: n, type: "primitive", title: n, description: n, status: "stable" })) }));
  return dir;
}

function setDeps(dir: string, name: string, deps: string[]): void {
  const p = join(dir, "registry/items", `${name}.json`);
  const m = JSON.parse(readFileSync(p, "utf8"));
  m.registryDependencies = deps;
  writeFileSync(p, JSON.stringify(m));
}

test("validation catches missing files, imports escaping the closure, cycles and undeclared packages", () => {
  const dir = fixtureRegistry();
  assert.deepEqual(validateRegistry(join(dir, "registry")).issues, []);

  setDeps(dir, "two", []);
  assert.match(validateRegistry(join(dir, "registry")).issues.map((i) => i.message).join("\n"), /imports \.\/one\.ts, owned by "one", which is outside its closure/);

  setDeps(dir, "two", ["one"]);
  setDeps(dir, "one", ["two"]);
  assert.match(validateRegistry(join(dir, "registry")).issues.map((i) => i.message).join("\n"), /dependency cycle: one → two → one/);
  setDeps(dir, "one", []);

  writeFileSync(join(dir, "src/a/one.ts"), 'import { x } from "left-pad";\nimport { readFileSync } from "node:fs";\nexport const one = 1;\n');
  const msgs = validateRegistry(join(dir, "registry")).issues.map((i) => i.message).join("\n");
  assert.match(msgs, /imports npm package left-pad, which is not in dependencies/);
  assert.match(msgs, /node:fs but its closure does not declare @types\/node/);
  writeFileSync(join(dir, "src/a/one.ts"), "export const one = 1;\n");

  const p = join(dir, "registry/items/two.json");
  const m = JSON.parse(readFileSync(p, "utf8"));
  m.files.push({ path: "a/ghost.ts", target: "ghost.ts" });
  writeFileSync(p, JSON.stringify(m));
  assert.match(validateRegistry(join(dir, "registry")).issues.map((i) => i.message).join("\n"), /file a\/ghost\.ts does not exist/);

  const r = spawnSync(process.execPath, [join(CLI_DIR, "scripts", "build-registry.ts"), "--registry", join(dir, "registry")], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ghost\.ts/);
  assert.equal(existsSync(join(dir, "registry/r")), false, "nothing is written when validation fails");
  cleanup(dir);
});

test("build emits r/ with inlined content that the CLI can use as a registry, from disk and over HTTP", async () => {
  const out = tempDir("built");
  const v = validateRegistry(REGISTRY);
  const written = buildRegistry(v, out);
  assert.equal(written.length, 31);
  const built = JSON.parse(readFileSync(join(out, "coding-harness.json"), "utf8"));
  assert.equal(built.files[0].content, readFileSync(join(REPO, "ts/src/harnesses/coding/index.ts"), "utf8"));
  const idx = JSON.parse(readFileSync(join(out, "registry.json"), "utf8"));
  assert.equal(idx.sourceRoot, undefined, "built index has no sourceRoot");

  const proj = tempDir("proj");
  writeFileSync(join(proj, "package.json"), '{"type":"module"}');
  const r = cli(["add", "durable", "--yes", "--registry", out, "--cwd", proj]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(existsSync(join(proj, "harness/durable/context.ts")));

  const server = createServer((req, res) => {
    const file = join(out, (req.url ?? "/").replace(/^\/r\//, ""));
    if (!req.url?.startsWith("/r/") || !existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(readFileSync(file));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/r`;
  try {
    const source = resolveRegistry({ flag: url, cwd: proj }).source;
    assert.equal(source.kind, "url");
    const items = await resolveClosure(source, ["runtime"]);
    assert.deepEqual(items.map((i) => i.name), ["core-types", "jcs", "durable", "runtime"]);
    await assert.rejects(resolveClosure(resolveRegistry({ flag: `${url}/nope`, cwd: proj }).source, ["jcs"]), /HTTP 404/);
  } finally {
    server.close();
  }
  cleanup(out, proj);
});

test("registry resolution order: --registry, then harnesskit.json, then HARNESSKIT_REGISTRY, then the checkout", () => {
  const cwd = tempDir("res");
  const base = { cwd, defaultPath: "/default/registry" };
  assert.equal(resolveRegistry({ ...base, flag: "/flag", config: { registry: "/cfg", dir: cwd }, env: "/env" }).from, "flag");
  assert.equal(resolveRegistry({ ...base, config: { registry: "/cfg", dir: cwd }, env: "/env" }).from, "config");
  assert.equal(resolveRegistry({ ...base, config: { registry: null, dir: cwd }, env: "/env" }).from, "env");
  assert.equal(resolveRegistry({ ...base, config: { registry: null, dir: cwd } }).from, "default");
  assert.equal(resolveRegistry({ ...base, config: { registry: "reg", dir: "/proj" } }).source.location, "/proj/reg", "config paths are relative to harnesskit.json");
  assert.throws(
    () => resolveRegistry({ cwd, defaultPath: null }),
    (e: CliError) => /not a HarnessKit checkout/.test(e.message) && /--registry <path\|url>/.test(e.hint ?? "") && /No hosted registry/.test(e.hint ?? ""),
  );
  assert.throws(() => resolveRegistry({ cwd, flag: "ftp://x" }), /Unsupported registry URL scheme/);
  const env = cli(["list", "--json"], { cwd, env: { HARNESSKIT_REGISTRY: REGISTRY } });
  assert.equal(JSON.parse(env.stdout).registry.from, "env");
  cleanup(cwd);
});

test("import scanning and rewriting", () => {
  const src = [
    'import { a } from "./a.ts";',
    "import type {",
    "  B,",
    '} from "../b/b.ts";',
    'export * from "./c.ts";',
    'import "./side.ts";',
    'const m = await import("../d.ts");',
    'import pkg from "left-pad";',
    "const s = `not an import from \"./x.ts\"`;",
  ].join("\n");
  assert.deepEqual(findImports(src).map((r) => r.specifier), ["./a.ts", "../b/b.ts", "./c.ts", "./side.ts", "../d.ts", "left-pad"]);
  const targets = new Map([
    ["x/y/a.ts", "a.ts"],
    ["x/b/b.ts", "lib/b.ts"],
    ["x/y/c.ts", "c.ts"],
    ["x/y/side.ts", "side.ts"],
    ["x/d.ts", "deep/d.ts"],
  ]);
  const r = rewriteImports(src, "x/y/main.ts", "main.ts", targets);
  assert.deepEqual(r.unresolved, []);
  assert.match(r.content, /from "\.\/lib\/b\.ts"/);
  assert.match(r.content, /import\("\.\/deep\/d\.ts"\)/);
  assert.match(r.content, /from "left-pad"/);
  assert.deepEqual(rewriteImports('import "./gone.ts";', "x/m.ts", "m.ts", targets).unresolved, ["./gone.ts"]);
});

test("planFiles maps every file of a closure under the install dir", async () => {
  const items = await resolveClosure(new PathRegistry(REGISTRY), ["triage-harness"]);
  const plan = planFiles(items, "agents/");
  assert.ok(plan.every((f) => f.target.startsWith("agents/")));
  const triage = plan.find((f) => f.target === "agents/triage/recipe.ts")!;
  assert.match(triage.content, /from "\.\.\/tools\/code\.ts"/);
  assert.match(triage.content, /from "\.\/fingerprint\.ts"/);
  assert.match(plan.find((f) => f.target === "agents/triage/index.ts")!.content, /from "\.\/recipe\.ts"/);
});

test("unified diff", () => {
  assert.equal(unifiedDiff("a\n", "a\n", "x", "y"), "");
  const d = unifiedDiff("1\n2\n3\n4\n5\n6\n7\n8\n9\n", "1\n2\n3\n4\nFIVE\n6\n7\n8\n9\n10\n", "a/f", "b/f");
  assert.equal(d, ["--- a/f", "+++ b/f", "@@ -2,8 +2,9 @@", " 2", " 3", " 4", "-5", "+FIVE", " 6", " 7", " 8", " 9", "+10", ""].join("\n"));
});

test("copying a whole registry dir elsewhere still works (sourceRoot is relative)", async () => {
  const dir = tempDir("copy");
  cpSync(REGISTRY, join(dir, "registry"), { recursive: true, filter: (s) => !/[\\/]registry[\\/]r($|[\\/])/.test(s) });
  cpSync(join(REPO, "ts/src"), join(dir, "ts/src"), { recursive: true });
  const items = await resolveClosure(new PathRegistry(join(dir, "registry")), ["jcs"]);
  assert.equal(items[0]!.files[0]!.content.length > 0, true);
  cleanup(dir);
});
