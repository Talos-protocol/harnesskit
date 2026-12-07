import assert from "node:assert/strict";
import { cpSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cli, tempDir } from "./helpers.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("skills lint: the repo's skill pack is clean (exit 0) and the report ends with a summary", () => {
  const r = cli(["skills", "lint", join(REPO, "skills")]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /24 skills checked: 0 errors/);
});

test("skills lint: an error exits 1 and names the rule; --json is machine-readable", () => {
  const dir = tempDir("skills-bad");
  cpSync(join(REPO, "skills", "shared"), join(dir, "shared"), { recursive: true });
  const md = join(dir, "shared", "handoff", "SKILL.md");
  writeFileSync(md, "---\nname: Wrong Name\ndescription: x\n---\n\n# x\n");
  const r = cli(["skills", "lint", dir]);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /name-format|name-dir-mismatch/);
  const j = cli(["skills", "lint", dir, "--json"]);
  assert.ok(JSON.parse(j.stdout).issues.some((i: { rule: string }) => i.rule === "name-format" || i.rule === "name-dir-mismatch"));
});

test("help --json lists skills lint", () => {
  const doc = JSON.parse(cli(["help", "--json"]).stdout);
  const skills = doc.commands.find((c: { name: string }) => c.name === "skills");
  assert.deepEqual(skills.subcommands.map((s: { path: string }) => s.path), ["skills lint"]);
});
