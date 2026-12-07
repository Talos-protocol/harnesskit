import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, test } from "node:test";
import { compileForHost, HOST_IDS, loadSkillPack, parseYaml, SkillCompileError } from "../src/skills/index.ts";

const FIX = join(import.meta.dirname, "fixtures", "skills");
const GOOD = join(FIX, "good");
const tmp = mkdtempSync(join(tmpdir(), "hk-skills-compile-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const fresh = () => {
  const d = join(tmp, String(n++));
  mkdirSync(d);
  return d;
};
const rel = (root: string, paths: string[]) => paths.map((p) => relative(root, p));
const frontmatter = (path: string) => parseYaml(readFileSync(path, "utf8").split("\n---\n")[0]!.replace(/^---\n/, ""));
const bodyOf = (path: string) => readFileSync(path, "utf8").split("\n---\n").slice(1).join("\n---\n");

const SKILL_FILES = [
  "harnesskit-redact-secrets/SKILL.md",
  "harnesskit-redact-secrets/scripts/redact.sh",
  "harnesskit-triage-fix/SKILL.md",
  "harnesskit-triage-reproduce/SKILL.md",
  "harnesskit-triage-reproduce/references/flaky.md",
  "harnesskit-triage-reproduce/references/repro-patterns.md",
  "harnesskit-triage-reproduce/scripts/run-repro.sh",
  "harnesskit-writing-for-agents/SKILL.md",
  "harnesskit-writing-for-agents/references/mechanics.md",
];

test("compile: claude-code writes .claude/skills/harnesskit-<name>/ with SKILL.md, references and scripts, never evals", () => {
  const out = fresh();
  const written = compileForHost(loadSkillPack(GOOD), "claude-code", out);
  assert.deepEqual(rel(out, written), [...SKILL_FILES.map((f) => `.claude/skills/${f}`), ".harnesskit/skills-manifest/claude.json"]);
  assert.equal(existsSync(join(out, ".claude/skills/harnesskit-triage-reproduce/evals")), false);
});

test("compile: agents writes .agents/skills/ and cursor, copilot and devin share it (doc 14 §4.3)", () => {
  for (const host of ["agents", "cursor", "copilot", "devin"] as const) {
    const out = fresh();
    const written = compileForHost(loadSkillPack(GOOD), host, out);
    assert.deepEqual(rel(out, written), [...SKILL_FILES.map((f) => `.agents/skills/${f}`), ".harnesskit/skills-manifest/agents.json"], host);
  }
  assert.deepEqual([...HOST_IDS].sort(), ["agents", "claude-code", "copilot", "cursor", "devin"]);
});

test("compile: agents frontmatter is limited to name and description; the name is namespaced", () => {
  const out = fresh();
  compileForHost(loadSkillPack(GOOD), "agents", out);
  const path = join(out, ".agents/skills/harnesskit-triage-reproduce/SKILL.md");
  assert.deepEqual(frontmatter(path), {
    name: "harnesskit-triage-reproduce",
    description: "Reproduce a reported bug as a red test before any fix. Use when triaging an issue, a failing report, or a regression that has no failing test yet.",
  });
  assert.equal(bodyOf(path), bodyOf(join(GOOD, "triage/triage-reproduce/SKILL.md")), "the body is copied verbatim");
});

test("compile: claude-code keeps spec and Claude Code fields, strips metadata and unknown keys", () => {
  const out = fresh();
  compileForHost(loadSkillPack(GOOD), "claude-code", out);
  assert.deepEqual(frontmatter(join(out, ".claude/skills/harnesskit-triage-reproduce/SKILL.md")), {
    name: "harnesskit-triage-reproduce",
    description: "Reproduce a reported bug as a red test before any fix. Use when triaging an issue, a failing report, or a regression that has no failing test yet.",
    license: "MIT",
  });
  assert.deepEqual(frontmatter(join(out, ".claude/skills/harnesskit-triage-fix/SKILL.md")), {
    name: "harnesskit-triage-fix",
    description: "Fix a reproduced bug so the red repro turns green with the smallest diff. Use after triage-reproduce has a passing repro.red gate.",
    "allowed-tools": "Bash Read Edit",
  });
});

test("compile: scripts keep their executable bit", () => {
  const out = fresh();
  compileForHost(loadSkillPack(GOOD), "claude-code", out);
  assert.ok(statSync(join(out, ".claude/skills/harnesskit-redact-secrets/scripts/redact.sh")).mode & 0o100);
});

test("compile: a re-run is idempotent and leaves files untouched", () => {
  const out = fresh();
  const pack = loadSkillPack(GOOD);
  const first = compileForHost(pack, "claude-code", out);
  const skill = join(out, ".claude/skills/harnesskit-triage-fix/SKILL.md");
  const manifest = join(out, ".harnesskit/skills-manifest/claude.json");
  const before = [statSync(skill).mtimeMs, readFileSync(manifest, "utf8")];
  const second = compileForHost(pack, "claude-code", out);
  assert.deepEqual(second, first);
  assert.deepEqual([statSync(skill).mtimeMs, readFileSync(manifest, "utf8")], before);
});

test("compile: skills deleted from the pack are removed; files a user added are kept", () => {
  const src = fresh();
  cpSync(GOOD, src, { recursive: true });
  const out = fresh();
  compileForHost(loadSkillPack(src), "agents", out);
  const fixDir = join(out, ".agents/skills/harnesskit-triage-fix");
  const reproDir = join(out, ".agents/skills/harnesskit-triage-reproduce");
  writeFileSync(join(reproDir, "NOTES.md"), "mine");

  rmSync(join(src, "triage/triage-fix"), { recursive: true });
  rmSync(join(src, "triage/triage-reproduce"), { recursive: true });
  const written = compileForHost(loadSkillPack(src), "agents", out);

  assert.equal(existsSync(fixDir), false, "a removed skill's directory is deleted");
  assert.equal(existsSync(join(reproDir, "SKILL.md")), false);
  assert.equal(existsSync(join(reproDir, "references")), false, "emptied subdirectories are pruned");
  assert.equal(readFileSync(join(reproDir, "NOTES.md"), "utf8"), "mine", "unmanaged files stay");
  assert.ok(written.every((p) => !p.includes("triage")));
  const manifest = JSON.parse(readFileSync(join(out, ".harnesskit/skills-manifest/agents.json"), "utf8"));
  assert.ok(Object.keys(manifest.files).every((p: string) => !p.includes("triage")));
});

test("compile: an edited managed file is regenerated from the pack", () => {
  const out = fresh();
  compileForHost(loadSkillPack(GOOD), "agents", out);
  const path = join(out, ".agents/skills/harnesskit-triage-fix/SKILL.md");
  const original = readFileSync(path, "utf8");
  writeFileSync(path, "edited");
  compileForHost(loadSkillPack(GOOD), "agents", out);
  assert.equal(readFileSync(path, "utf8"), original);
});

test("compile: refuses to overwrite a file it did not write, and writes nothing", () => {
  const out = fresh();
  const mine = join(out, ".claude/skills/harnesskit-triage-fix/SKILL.md");
  mkdirSync(join(mine, ".."), { recursive: true });
  writeFileSync(mine, "hand-written");
  assert.throws(() => compileForHost(loadSkillPack(GOOD), "claude-code", out), (e: unknown) => e instanceof SkillCompileError && /harnesskit-triage-fix\/SKILL\.md/.test(e.message));
  assert.equal(readFileSync(mine, "utf8"), "hand-written");
  assert.equal(existsSync(join(out, ".claude/skills/harnesskit-triage-reproduce")), false);
  assert.equal(existsSync(join(out, ".harnesskit")), false);
});

test("compile: refuses a pack with load problems or duplicate names", () => {
  assert.throws(() => compileForHost(loadSkillPack(join(FIX, "pack")), "agents", fresh()), (e: unknown) => e instanceof SkillCompileError && /broken-yaml|no-frontmatter/.test(e.message) && /dup-skill/.test(e.message));
});

test("compile: rejects an unknown host", () => {
  assert.throws(() => compileForHost(loadSkillPack(GOOD), "emacs" as never, fresh()), /unknown host "emacs"/);
});
