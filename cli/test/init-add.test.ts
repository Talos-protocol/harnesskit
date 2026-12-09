import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO, cleanup, cli, tempDir } from "./helpers.ts";

const TSC = join(REPO, "ts", "node_modules", "typescript", "bin", "tsc");

function project(): string {
  const dir = tempDir("proj");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "proj", type: "module" }));
  return dir;
}

function typecheck(dir: string, include: string): { code: number; out: string } {
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2023",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        noEmit: true,
        allowImportingTsExtensions: true,
        erasableSyntaxOnly: true,
        verbatimModuleSyntax: true,
        noUncheckedIndexedAccess: true,
        skipLibCheck: true,
        types: ["node"],
        typeRoots: [join(REPO, "ts", "node_modules", "@types")],
      },
      include: [include],
    }),
  );
  const r = spawnSync(process.execPath, [TSC, "-p", dir], { encoding: "utf8" });
  return { code: r.status ?? -1, out: r.stdout + r.stderr };
}

test("init --yes writes a valid harnesskit.json and refuses to overwrite it", () => {
  const dir = project();
  const r = cli(["init", "--yes", "--cwd", dir]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Wrote harnesskit\.json/);
  const cfg = JSON.parse(readFileSync(join(dir, "harnesskit.json"), "utf8"));
  assert.deepEqual(cfg, {
    version: 1,
    language: "ts",
    installDir: "harness",
    registry: null,
    models: { main: "anthropic:claude-opus-5-5", reviewer: "anthropic:claude-sonnet-5-5", worker: "anthropic:claude-haiku-5-5" },
  });
  const again = cli(["init", "--yes", "--cwd", dir]);
  assert.equal(again.code, 1);
  assert.match(again.stderr, /already exists/);
  assert.match(again.stderr, /--force/);
  assert.equal(cli(["init", "--yes", "--force", "--dir", "src/agents", "--model", "anthropic:claude-sonnet-5-5", "--cwd", dir]).code, 0);
  const cfg2 = JSON.parse(readFileSync(join(dir, "harnesskit.json"), "utf8"));
  assert.equal(cfg2.installDir, "src/agents");
  assert.equal(cfg2.models.main, "anthropic:claude-sonnet-5-5");
  assert.equal(cli(["init", "--yes", "--force", "--model", "opus", "--cwd", dir]).code, 2, "invalid model ref is a usage error");
  cleanup(dir);
});

test("init warns when the project is not ESM", () => {
  const dir = tempDir("cjs");
  const r = cli(["init", "--yes", "--cwd", dir]);
  assert.equal(r.code, 0);
  assert.match(r.stderr, /"type": "module"/);
  cleanup(dir);
});

test("e2e: init + add coding-harness produces a tree that type-checks and imports", () => {
  const dir = project();
  assert.equal(cli(["init", "--yes", "--cwd", dir]).code, 0);

  const dry = cli(["add", "coding-harness", "--dry-run", "--cwd", dir]);
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stdout, /Would add 71 files/);
  assert.equal(existsSync(join(dir, "harness")), false, "dry run writes nothing");

  const r = cli(["add", "coding-harness", "--cwd", dir]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /coding-harness \+ 16 dependencies/);
  assert.match(r.stdout, /Added 71 files to harness\//);
  assert.match(r.stdout, /npm install -D @types\/node@\^24/);
  for (const f of ["core/types.ts", "core/jcs.ts", "durable/context.ts", "runtime/loop.ts", "sandbox/sandbox.ts", "env/probe.ts", "env/diff.ts", "tools/code.ts", "common.ts", "coding/index.ts", "coding/prompts.ts"]) {
    assert.ok(existsSync(join(dir, "harness", f)), `copied ${f}`);
  }
  // recipes/coding/index.ts → coding/recipe.ts: "../../core/jcs.ts" must become "../core/jcs.ts".
  const recipe = readFileSync(join(dir, "harness/coding/recipe.ts"), "utf8");
  assert.match(recipe, /from "\.\.\/core\/jcs\.ts"/);
  assert.match(recipe, /from "\.\.\/kernel\/index\.ts"/);
  assert.doesNotMatch(recipe, /\.\.\/\.\.\//);
  // harnesses/coding/index.ts → coding/index.ts re-exports the recipe next to it.
  const index = readFileSync(join(dir, "harness/coding/index.ts"), "utf8");
  assert.match(index, /from "\.\/recipe\.ts"/);
  assert.doesNotMatch(index, /\.\.\/\.\.\//);

  const tc = typecheck(dir, "harness");
  assert.equal(tc.code, 0, `copied tree type-checks:\n${tc.out}`);
  const imp = spawnSync(process.execPath, ["--input-type=module", "-e", "const m = await import('./harness/coding/index.ts'); if (typeof m.runCodingAgent !== 'function') process.exit(1);"], { cwd: dir, encoding: "utf8" });
  assert.equal(imp.status, 0, `copied tree loads under Node type stripping: ${imp.stderr}`);

  const again = cli(["add", "coding-harness", "--cwd", dir]);
  assert.match(again.stdout, /Already up to date/);
  writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  assert.match(cli(["add", "coding-harness", "--cwd", dir]).stdout, /pnpm add -D @types\/node@\^24/, "package manager from the lockfile");
  cleanup(dir);
});

test("add: --path, --json, unknown items, modified files and --overwrite", () => {
  const dir = project();
  assert.equal(cli(["init", "--yes", "--cwd", dir]).code, 0);
  const r = cli(["add", "research-harness", "anthropic-adapter", "--path", "lib/agents", "--json", "--cwd", dir]);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.installDir, "lib/agents");
  assert.ok(out.items.includes("kernel") && out.items.includes("orchestrate") && out.items.includes("core-types"));
  assert.deepEqual(out.dependencies, ["@anthropic-ai/sdk@^1.17.0"]);
  assert.ok(out.files.every((f: { action: string }) => f.action === "create"));
  assert.ok(existsSync(join(dir, "lib/agents/research/index.ts")));

  const unknown = cli(["add", "coding-harnes", "--cwd", dir]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /Did you mean "coding-harness"\?/);

  const target = join(dir, "lib/agents/core/jcs.ts");
  writeFileSync(target, `${readFileSync(target, "utf8")}// local tweak\n`);
  const kept = cli(["add", "jcs", "--path", "lib/agents", "--cwd", dir]);
  assert.match(kept.stdout, /modified locally \(\+1 -0\), kept/);
  assert.match(readFileSync(target, "utf8"), /local tweak/);
  const over = cli(["add", "jcs", "--path", "lib/agents", "--overwrite", "--cwd", dir]);
  assert.match(over.stdout, /overwritten/);
  assert.doesNotMatch(readFileSync(target, "utf8"), /local tweak/);
  cleanup(dir);
});

test("add without harnesskit.json: error in CI, --yes creates one", () => {
  const dir = project();
  const r = cli(["add", "jcs", "--cwd", dir]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /harnesskit init/);
  const y = cli(["add", "jcs", "--yes", "--cwd", dir]);
  assert.equal(y.code, 0, y.stderr);
  assert.ok(existsSync(join(dir, "harnesskit.json")));
  assert.ok(existsSync(join(dir, "harness/core/jcs.ts")));
  cleanup(dir);
});

test("diff shows local edits as a unified diff; --exit-code fails on drift", () => {
  const dir = project();
  assert.equal(cli(["init", "--yes", "--cwd", dir]).code, 0);
  assert.equal(cli(["add", "coding-harness", "--cwd", dir]).code, 0);
  const clean = cli(["diff", "--exit-code", "--cwd", dir]);
  assert.equal(clean.code, 0);
  assert.match(clean.stdout, /✓ coding-harness matches the registry \(4 files\)/);

  const f = join(dir, "harness/tools/code.ts");
  writeFileSync(f, readFileSync(f, "utf8").replace("const VIEW_WINDOW = 100;", "const VIEW_WINDOW = 250; // wider"));
  const d = cli(["diff", "code-tools", "--cwd", dir]);
  assert.equal(d.code, 0);
  assert.match(d.stdout, /~ code-tools 1 file modified/);
  assert.match(d.stdout, /--- registry\/code-tools\/harness\/tools\/code\.ts/);
  assert.match(d.stdout, /\+\+\+ harness\/tools\/code\.ts/);
  assert.match(d.stdout, /@@ -\d+,7 \+\d+,7 @@/);
  assert.match(d.stdout, /^-const VIEW_WINDOW = 100;$/m);
  assert.match(d.stdout, /^\+const VIEW_WINDOW = 250; \/\/ wider$/m);

  assert.equal(cli(["diff", "--exit-code", "--cwd", dir]).code, 1);
  const json = JSON.parse(cli(["diff", "--json", "--cwd", dir]).stdout);
  assert.equal(json.changed, true);
  const tools = json.items.find((i: { item: string }) => i.item === "code-tools");
  assert.equal(tools.files[0].status, "modified");
  assert.ok(json.items.some((i: { item: string }) => i.item === "coding-harness"), "all installed items are checked");
  assert.ok(!json.items.some((i: { item: string }) => i.item === "triage-harness"), "items not installed are skipped");
  cleanup(dir);
});

test("list, search and view", () => {
  const list = JSON.parse(cli(["list", "--json"]).stdout);
  assert.equal(list.registry.from, "default");
  assert.deepEqual(list.items.filter((i: { type: string }) => i.type === "harness").map((i: { name: string }) => i.name), ["coding-harness", "triage-harness", "research-harness", "multi-agent-harness"]);
  assert.match(cli(["list", "--type", "adapter"]).stdout, /anthropic-adapter[\s\S]*cassette-adapter[\s\S]*scripted-adapter/);
  const s = JSON.parse(cli(["search", "replay", "--json"]).stdout);
  assert.deepEqual(s.items.map((i: { name: string }) => i.name).sort(), ["cassette-adapter", "durable"]);
  const v = JSON.parse(cli(["view", "multi-agent-harness", "--json"]).stdout);
  assert.ok(v.closure.includes("coding-harness"), "multi depends on the coding harness");
  assert.equal(v.files[0].installedAt, "harness/multi/index.ts");
  assert.match(v.files[0].content, /from "\.\/recipe\.ts"/);
  assert.match(v.files[1].content, /from "\.\.\/coding\/recipe\.ts"/, "the recipe runs a Coding Agent per task");
  assert.match(cli(["view", "coding-harness"]).stdout, /full closure/);
});
