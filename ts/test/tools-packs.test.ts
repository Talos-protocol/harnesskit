import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LocalSandbox } from "../src/sandbox/sandbox.ts";
import { BlobStore } from "../src/storage/index.ts";
import { codeTools } from "../src/tools/code.ts";
import { packs, ToolRouter } from "../src/tools/index.ts";

test("packs: code, shell and artifact packs wrap the existing tools unchanged and compose in a router", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-packs-"));
  const sb = new LocalSandbox(dir);
  sb.writeText("a.txt", "hello\n");

  const code = packs.code(sb, { viewLog: null });
  assert.deepEqual(code.map((t) => t.spec.name), ["code_list", "code_search", "code_view", "code_index", "code_edit", "code_create"]);
  const original = codeTools(sb, { viewLog: null }).filter((t) => t.spec.name !== "shell_run");
  assert.deepEqual(code.map((t) => t.spec), original.map((t) => t.spec), "same specs as codeTools");
  assert.deepEqual(packs.code(sb, { readOnly: true, viewLog: null }).map((t) => t.spec.name), ["code_list", "code_search", "code_view", "code_index"]);

  const view = await code.find((t) => t.spec.name === "code_view")!.run({ path: "a.txt" }, { key: "k" });
  assert.match(view.content, /1 {2}hello/);

  const shell = packs.shell(sb);
  assert.deepEqual(shell.map((t) => t.spec.name), ["shell_run"]);
  assert.equal(shell[0]!.spec.max_result_chars, 12_000);

  const blobs = new BlobStore(join(dir, ".harness", "blobs"));
  assert.deepEqual(packs.artifact(blobs).map((t) => t.spec.name), ["artifact_read"]);

  const router = new ToolRouter([...code, ...shell, ...packs.artifact(blobs)]);
  assert.deepEqual(router.forPhase(["code_view", "code_search", "shell_*"]).loaded.map((t) => t.spec.name), ["code_search", "code_view", "shell_run"]);
  rmSync(dir, { recursive: true, force: true });
});
