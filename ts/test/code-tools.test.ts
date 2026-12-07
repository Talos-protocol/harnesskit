import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Crash } from "../src/durable/context.ts";
import type { Tool } from "../src/runtime/tool.ts";
import { ContainerSandbox, LocalSandbox } from "../src/sandbox/sandbox.ts";
import { codeTools, shellDescription, toolPath, type ReadTracker } from "../src/tools/code.ts";

function workspace(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "hk-code-"));
  const sb = new LocalSandbox(dir);
  for (const [p, c] of Object.entries(files)) sb.writeText(p, c);
  return { dir, sb };
}

/** One "process": a fresh in-memory tracker, as after a restart. */
function tools(sb: LocalSandbox, resumed: boolean, tracker: ReadTracker = new Map()) {
  const m = new Map<string, Tool>(codeTools(sb, { tracker, trustUnviewed: () => resumed }).map((t) => [t.spec.name, t]));
  return {
    view: (path: string) => m.get("code_view")!.run({ path }, { key: "k" }),
    edit: (path: string, old: string, replacement: string) => m.get("code_edit")!.run({ path, old, new: replacement }, { key: "k" }),
    create: (path: string, content: string) => m.get("code_create")!.run({ path, content }, { key: "k" }),
  };
}

test("code tools: one tracking key per file, whatever the spelling", async () => {
  const { dir, sb } = workspace({ "a.js": "const a = 1;\n", "src/b.js": "const b = 1;\n" });
  assert.equal(toolPath(sb, "./a.js"), "a.js");
  assert.equal(toolPath(sb, "src/../a.js"), "a.js");
  assert.equal(toolPath(sb, join(dir, "src/b.js")), "src/b.js");
  const t = tools(sb, false);
  await t.view("./a.js");
  assert.equal((await t.edit("a.js", "a = 1", "a = 2")).is_error ?? false, false);
  await t.view("src//b.js");
  assert.equal((await t.edit(join(dir, "src/b.js"), "b = 1", "b = 2")).is_error ?? false, false);
  await t.create("./c.js", "const c = 1;\n");
  assert.equal((await t.edit("c.js", "c = 1", "c = 2")).is_error ?? false, false, "a created file counts as viewed under any spelling");
  rmSync(dir, { recursive: true, force: true });
});

test("code_edit after resume: an external change since the pre-crash view is detected", async () => {
  const { dir, sb } = workspace({ "a.js": "const a = 1;\nconst b = 2;\n" });
  await tools(sb, false).view("a.js");
  writeFileSync(join(dir, "a.js"), "const a = 1;\nconst b = 3;\n"); // formatter, user, other agent
  const out = await tools(sb, true).edit("a.js", "a = 1", "a = 10");
  assert.equal(out.is_error, true);
  assert.match(out.content, /changed since you last viewed it/);
  assert.equal(readFileSync(join(dir, "a.js"), "utf8"), "const a = 1;\nconst b = 3;\n");
  rmSync(dir, { recursive: true, force: true });
});

test("code_edit after resume: an unchanged file viewed before the crash is editable", async () => {
  const { dir, sb } = workspace({ "a.js": "const a = 1;\n" });
  await tools(sb, false).view("./a.js");
  assert.equal((await tools(sb, true).edit("a.js", "a = 1", "a = 2")).is_error ?? false, false);
  assert.equal(readFileSync(join(dir, "a.js"), "utf8"), "const a = 2;\n");
  rmSync(dir, { recursive: true, force: true });
});

test("code_edit crash idempotency (43ba79a) still holds with durable view hashes", async () => {
  // Crash right after the write, before anything else is recorded: the view log still has the pre-edit hash.
  class DyingSandbox extends LocalSandbox {
    dieOnWrite = true;
    override writeText(path: string, content: string): void {
      super.writeText(path, content);
      if (this.dieOnWrite) throw new Crash();
    }
  }
  const dir = mkdtempSync(join(tmpdir(), "hk-code-"));
  const sb = new DyingSandbox(dir);
  sb.dieOnWrite = false;
  sb.writeText("a.js", "export function add(a, b) {\n  return a - b;\n}\n");
  sb.dieOnWrite = true;
  const first = tools(sb, false);
  await first.view("a.js");
  await assert.rejects(first.edit("a.js", "return a - b;", "return a + b;"), Crash);
  sb.dieOnWrite = false;
  const again = await tools(sb, true).edit("a.js", "return a - b;", "return a + b;");
  assert.deepEqual(again, { content: "Edit already applied to a.js." });

  // The resumed run's next edit sees a current view.
  assert.equal((await tools(sb, true).edit("a.js", "export function add", "export function sum")).is_error ?? false, false);
  rmSync(dir, { recursive: true, force: true });
});

test("code_edit after resume: a re-applied edit whose new hash was already recorded is idempotent", async () => {
  const { dir, sb } = workspace({ "a.js": "const a = 1;\n" });
  const before = tools(sb, false);
  await before.view("a.js");
  await before.edit("a.js", "a = 1", "a = 2"); // write + hash recorded; completion "never journaled"
  assert.deepEqual(await tools(sb, true).edit("a.js", "a = 1", "a = 2"), { content: "Edit already applied to a.js." });
  rmSync(dir, { recursive: true, force: true });
});

test("code_edit without resume still demands a view and rejects stale views", async () => {
  const { dir, sb } = workspace({ "a.js": "const a = 1;\n" });
  await tools(sb, false).view("a.js"); // another process's view must not count in a live run
  assert.equal((await tools(sb, false).edit("a.js", "a = 1", "a = 2")).is_error, true);
  rmSync(dir, { recursive: true, force: true });
});

test("sandbox capabilities: only the container driver claims a blocked network", () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-sb-"));
  const local = new LocalSandbox(dir);
  const container = new ContainerSandbox(dir, "node:24");
  assert.deepEqual(local.capabilities, { network: "unrestricted", filesystem: "host" });
  assert.deepEqual(container.capabilities, { network: "blocked", filesystem: "workspace-only" });
  assert.doesNotMatch(shellDescription(local), /No network access/);
  assert.match(shellDescription(local), /network is not blocked/);
  assert.match(shellDescription(container), /No network access/);
  const shell = codeTools(local).find((t) => t.spec.name === "shell_run")!;
  assert.equal(shell.spec.description, shellDescription(local));
  rmSync(dir, { recursive: true, force: true });
});
