import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { CompiledSkillInstaller, DEFAULT_SKILLS_ROOT } from "../src/hosts/index.ts";

const FIX = join(import.meta.dirname, "fixtures", "skills", "good");

test("compiled installer: the real skill pack compiles for both targets, selected harnesses plus shared", () => {
  const inst = new CompiledSkillInstaller({ sourceRoot: DEFAULT_SKILLS_ROOT });
  const agents = inst.files(["triage"], "agents");
  const folders = new Set([...agents.keys()].map((p) => p.split(/[\\/]/)[0]));
  assert.ok(folders.has("harnesskit-triage-reproduce"), [...folders].join(","));
  assert.ok(folders.has("harnesskit-status-recovery"), "shared skills come along");
  assert.ok(![...folders].some((f) => f!.startsWith("harnesskit-coding-")), "other harnesses stay out");
  assert.ok(![...agents.keys()].some((p) => p.includes("/evals/")), "evals never ship");
  const md = agents.get(join("harnesskit-triage-reproduce", "SKILL.md"))!;
  assert.match(md, /^---\nname: harnesskit-triage-reproduce\n/);
  assert.doesNotMatch(md, /\nmetadata:/, "every .agents host accepts only name and description (doc 14 §5.3); enforcement lives in the MCP server");
  const claude = inst.files(["triage"], "claude-code").get(join("harnesskit-triage-reproduce", "SKILL.md"))!;
  assert.doesNotMatch(claude, /\n {2}harnesskit:/, "the Claude Code copy strips metadata");
  assert.deepEqual(inst.notes(), []);
});

test("compiled installer: a missing pack is a note, not a crash", () => {
  const inst = new CompiledSkillInstaller({ sourceRoot: join(FIX, "does-not-exist") });
  assert.equal(inst.files(["triage"], "agents").size, 0);
  assert.match(inst.notes().join("\n"), /No skill pack/);
});
