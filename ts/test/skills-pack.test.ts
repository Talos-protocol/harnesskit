import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { loadSkill, loadSkillPack, SkillLoadError } from "../src/skills/index.ts";

const FIX = join(import.meta.dirname, "fixtures", "skills");
const GOOD = join(FIX, "good");

test("pack: loads every skills/<harness>/<skill>/SKILL.md, sorted by harness then name", () => {
  const pack = loadSkillPack(GOOD);
  assert.deepEqual(
    pack.skills.map((s) => `${s.harness}/${s.name}`),
    ["shared/redact-secrets", "shared/writing-for-agents", "triage/triage-fix", "triage/triage-reproduce"],
  );
  assert.deepEqual(pack.problems, []);
  assert.equal(pack.root, GOOD);
});

test("pack: a skill carries its parsed frontmatter, body and harnesskit metadata", () => {
  const s = loadSkillPack(GOOD).skills.find((x) => x.name === "triage-reproduce")!;
  assert.equal(s.description, "Reproduce a reported bug as a red test before any fix. Use when triaging an issue, a failing report, or a regression that has no failing test yet.");
  assert.equal(s.dir, join(GOOD, "triage", "triage-reproduce"));
  assert.equal(s.path, join(s.dir, "SKILL.md"));
  assert.equal(s.dirName, "triage-reproduce");
  assert.equal(s.frontmatter.license, "MIT");
  assert.ok(s.body.startsWith("\n# Reproduce"));
  assert.equal(s.bodyStartLine, 16, "the first body line is the line after the closing ---");
  assert.deepEqual(s.metadata, {
    harness: "triage",
    phase: "reproduce",
    phases: ["reproduce"],
    gates: ["repro.red", "repro.symptom-match"],
    guards: ["no-source-edits"],
    tools: ["shell_run", "repro_run", "code_view"],
    version: "0.1.0",
  });
});

test("pack: shared skills without a phase have no phases; '*' means every phase", () => {
  const pack = loadSkillPack(GOOD);
  assert.deepEqual(pack.skills.find((s) => s.name === "redact-secrets")!.metadata?.phases, []);
  assert.deepEqual(pack.skills.find((s) => s.name === "writing-for-agents")!.metadata?.phases, ["*"]);
});

test("pack: forPhase returns the phase's skills, then shared skills marked for every phase", () => {
  const pack = loadSkillPack(GOOD);
  assert.deepEqual(
    pack.forPhase("triage", "reproduce").map((s) => s.name),
    ["triage-reproduce", "writing-for-agents"],
  );
  assert.deepEqual(
    pack.forPhase("triage", "fix").map((s) => s.name),
    ["triage-fix", "writing-for-agents"],
  );
  assert.deepEqual(pack.forPhase("coding", "plan").map((s) => s.name), ["writing-for-agents"]);
});

test("pack: index lists name and description for every skill", () => {
  const index = loadSkillPack(GOOD).index();
  assert.equal(index.length, 4);
  assert.deepEqual(Object.keys(index[0]!).sort(), ["description", "name"]);
  assert.deepEqual(
    index.map((e) => e.name),
    ["redact-secrets", "triage-fix", "triage-reproduce", "writing-for-agents"],
  );
});

test("pack: reference() loads references on demand and refuses paths outside references/", () => {
  const s = loadSkillPack(GOOD).skills.find((x) => x.name === "triage-reproduce")!;
  assert.match(s.reference("repro-patterns.md"), /^# Repro patterns/);
  assert.match(s.reference("repro-patterns"), /^# Repro patterns/, "the .md extension is optional");
  assert.match(s.reference("references/flaky.md"), /^# Flaky repros/, "a leading references/ is accepted");
  assert.deepEqual(s.references(), ["flaky.md", "repro-patterns.md"]);
  assert.throws(() => s.reference("nope.md"), /no reference "nope.md" in skill triage-reproduce/);
  assert.throws(() => s.reference("../SKILL.md"), /outside references/);
  assert.throws(() => s.reference("/etc/passwd"), /outside references/);
});

test("pack: unparseable skills become problems, not exceptions; dot directories and files are skipped", () => {
  const pack = loadSkillPack(join(FIX, "pack"));
  assert.deepEqual(pack.skills.map((s) => `${s.harness}/${s.name}`).sort(), [
    "alpha/dup-skill",
    "alpha/overlap-one",
    "alpha/overlap-two",
    "beta/dup-skill",
  ]);
  assert.equal(pack.problems.length, 2);
  const [broken, missing] = [...pack.problems].sort((a, b) => a.path.localeCompare(b.path));
  assert.match(broken!.path, /broken-yaml\/SKILL\.md$/);
  assert.equal(broken!.line, 3, "the YAML line is mapped to the SKILL.md line");
  assert.match(broken!.message, /quote/);
  assert.match(missing!.path, /no-frontmatter\/SKILL\.md$/);
  assert.match(missing!.message, /frontmatter/);
});

test("pack: loadSkill throws SkillLoadError with the SKILL.md line", () => {
  assert.throws(
    () => loadSkill(join(FIX, "pack", "alpha", "broken-yaml"), "alpha"),
    (e: unknown) => e instanceof SkillLoadError && e.line === 3,
  );
});

test("pack: a missing pack directory throws", () => {
  assert.throws(() => loadSkillPack(join(FIX, "does-not-exist")), /not a directory/);
});
