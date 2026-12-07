import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { detectHosts } from "../src/hosts/index.ts";

/* Host detection (doc 14 §5.2): binaries on PATH, home config dirs, project dirs. Advisory only. */

test("detect: binaries, home dirs and project dirs", () => {
  const base = mkdtempSync(join(tmpdir(), "hk-detect-"));
  const bin = join(base, "bin");
  const home = join(base, "home");
  const project = join(base, "project");
  for (const d of [bin, home, project]) mkdirSync(d);
  for (const b of ["claude", "codex"]) {
    writeFileSync(join(bin, b), "#!/bin/sh\n");
    chmodSync(join(bin, b), 0o755);
  }
  writeFileSync(join(bin, "agy"), "not executable");
  mkdirSync(join(home, ".cursor"));
  mkdirSync(join(project, ".devin"));
  mkdirSync(join(base, "codex-home"));

  const found = detectHosts({ cwd: project, home, env: { PATH: bin, CODEX_HOME: join(base, "codex-home") }, platform: "linux" });
  const by = Object.fromEntries(found.map((h) => [h.id, h]));
  assert.deepEqual(found.map((h) => h.id), ["claude-code", "codex", "cursor", "copilot", "antigravity", "devin"]);
  assert.equal(by["claude-code"]!.detected, true);
  assert.deepEqual(by["claude-code"]!.evidence, [`binary ${join(bin, "claude")}`]);
  assert.deepEqual(by["codex"]!.evidence, [`binary ${join(bin, "codex")}`, `home ${join(base, "codex-home")}`]);
  assert.deepEqual(by["cursor"]!.evidence, [`home ${join(home, ".cursor")}`]);
  assert.deepEqual(by["devin"]!.evidence, [`project ${join(project, ".devin")}`]);
  assert.equal(by["antigravity"]!.detected, false, "a non-executable file is not a binary");
  assert.equal(by["copilot"]!.detected, false);
  rmSync(base, { recursive: true, force: true });
});
