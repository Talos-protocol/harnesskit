import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { LINT_RULES, lintPack, lintSkill, loadSkill, loadSkillPack } from "../src/skills/index.ts";
import type { LintIssue } from "../src/skills/index.ts";

const FIX = join(import.meta.dirname, "fixtures", "skills");
const rules = (issues: LintIssue[]) => [...new Set(issues.map((i) => i.rule))].sort();

const tmp = mkdtempSync(join(tmpdir(), "hk-skills-lint-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

/** Copy a fixture's references/, scripts/ and evals/ to a temp skill and give it this SKILL.md. */
let n = 0;
function skillWith(skillMd: string, name = "probe") {
  const dir = join(tmp, String(n++), "demo", name);
  cpSync(join(FIX, "bad", "demo", "recovery-retry"), dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), skillMd);
  writeFileSync(join(dir, "evals", "ablation.json"), JSON.stringify({ sections: ["Recovery"], models: ["tier-a"] }));
  return loadSkill(dir, "demo");
}
const FM = (name = "probe", extra = "") =>
  [
    "---",
    `name: ${name}`,
    "description: Run the probe check. Use when testing the linter.",
    "metadata:",
    "  harnesskit:",
    "    harness: demo",
    "    phase: run",
    "    gates: [demo.passed]",
    "    version: 0.1.0",
    extra,
    "---",
  ]
    .filter((l) => l !== "")
    .join("\n");
const RECOVERY = "\n## Recovery\n\n| Symptom | Recovery |\n|---|---|\n| `scripts/check.sh` exits 1 | Read `references/details.md` and correct the input. |\n";

/* ------------------------------- good skills ------------------------------- */

test("lint: every skill in the good pack is clean, warnings included", () => {
  const pack = loadSkillPack(join(FIX, "good"));
  for (const s of pack.skills) assert.deepEqual(lintSkill(s), [], s.name);
  assert.deepEqual(lintPack(pack), []);
});

/* -------------------------------- bad skills ------------------------------- */

const EXPECTED: Record<string, string[]> = {
  Bad_Name: ["name-format"],
  "name-dir-mismatch": ["name-dir-mismatch"],
  "description-missing": ["description-missing"],
  "description-length": ["description-length"],
  "description-first-person": ["description-first-person"],
  "description-trigger": ["description-trigger"],
  "body-length": ["body-length"],
  "body-length-warn": ["body-length-warn"],
  "step-completion": ["step-completion"],
  "step-criterion-vague": ["step-criterion-vague"],
  "step-single-objective": ["step-single-objective"],
  "recovery-retry": ["recovery-retry"],
  "recovery-missing": ["recovery-missing"],
  "reference-missing": ["reference-missing"],
  "reference-orphan": ["reference-orphan"],
  "script-missing": ["script-missing"],
  "negation-density": ["negation-density"],
  "meta-missing": ["meta-missing"],
  "meta-harness": ["meta-harness"],
  "meta-phase": ["meta-phase"],
  "meta-ids": ["meta-ids"],
  "meta-version": ["meta-version"],
  "meta-unknown-key": ["meta-unknown-key"],
  "frontmatter-unknown-key": ["frontmatter-unknown-key"],
  "evals-missing": ["evals-missing"],
  "evals-cases": ["evals-cases"],
  "evals-ablation": ["evals-ablation"],
  "evals-ablation-section": ["evals-ablation-section"],
  "host-gate-tool": ["host-gate-tool"],
  "host-tool-unknown": ["host-tool-unknown"],
};

test("lint: each bad fixture triggers exactly its rule", () => {
  const pack = loadSkillPack(join(FIX, "bad"));
  assert.deepEqual(pack.problems, []);
  assert.deepEqual(pack.skills.map((s) => s.dirName).sort(), Object.keys(EXPECTED).sort(), "fixture list and expectations agree");
  for (const s of pack.skills) {
    const issues = lintSkill(s);
    assert.deepEqual(rules(issues), EXPECTED[s.dirName], `${s.dirName}: ${JSON.stringify(issues, null, 1)}`);
    for (const i of issues) assert.equal(i.severity, LINT_RULES[i.rule].severity, `${i.rule} severity is fixed per rule`);
  }
});

test("lint: every rule id is triggered by some fixture", () => {
  const seen = new Set<string>();
  for (const s of loadSkillPack(join(FIX, "bad")).skills) for (const i of lintSkill(s)) seen.add(i.rule);
  for (const i of lintPack(loadSkillPack(join(FIX, "pack")))) seen.add(i.rule);
  assert.deepEqual([...seen].sort(), Object.keys(LINT_RULES).sort());
});

test("lint: issues carry the SKILL.md line they are about", () => {
  const byDir = (d: string) => lintSkill(loadSkill(join(FIX, "bad", "demo", d), "demo"));
  assert.equal(byDir("step-completion")[0]!.line, 20, "the step's first line");
  assert.equal(byDir("step-criterion-vague")[0]!.line, 21, "the Done when line");
  assert.equal(byDir("reference-missing")[0]!.line, 25);
  assert.equal(byDir("meta-version")[0]!.line, 12);
  assert.equal(byDir("meta-unknown-key")[0]!.line, 13);
  assert.equal(byDir("frontmatter-unknown-key")[0]!.line, 5);
  assert.equal(byDir("recovery-retry")[0]!.line, 31);
  assert.equal(byDir("name-dir-mismatch")[0]!.line, 2);
  const missing = byDir("evals-missing")[0]!;
  assert.match(missing.file!, /evals\/cases\.jsonl$/, "issues about other files name the file");
});

test("lint: evals-cases reports each bad line and the count", () => {
  const issues = lintSkill(loadSkill(join(FIX, "bad", "demo", "evals-cases"), "demo"));
  const msgs = issues.map((i) => `${i.line ?? "-"} ${i.message}`);
  assert.ok(msgs.some((m) => /^2 .*kind/.test(m)), msgs.join("\n"));
  assert.ok(msgs.some((m) => /^3 .*JSON/.test(m)), msgs.join("\n"));
  assert.ok(msgs.some((m) => /at least 3 valid cases \(found 1\)/.test(m)), msgs.join("\n"));
});

test("lint: meta-ids names each malformed field", () => {
  const issues = lintSkill(loadSkill(join(FIX, "bad", "demo", "meta-ids"), "demo"));
  assert.equal(issues.length, 2);
  assert.match(issues[0]!.message, /gates must be a list/);
  assert.match(issues[1]!.message, /tools.*"Shell Run"/);
});

/* --------------------------- step detection rules --------------------------- */

test("lint steps: ordered lists in code fences and sub-lists of a heading step are not steps", () => {
  const body = [
    "",
    "# Probe",
    "",
    "### 1. Run the check",
    "",
    "1. Open the file.",
    "2. Read it.",
    "",
    "```sh",
    "1. not a step",
    "```",
    "",
    "**Done when:** `scripts/check.sh` exits 0, and the result is sent with `hk_submit`.",
    RECOVERY,
  ].join("\n");
  assert.deepEqual(lintSkill(skillWith(FM() + "\n" + body)), []);
});

test("lint steps: a numbered heading without Done when is an error; a step title with 'then' is a warning", () => {
  const body = ["", "# Probe", "", "## Step 1: Prepare, then run `hk_submit`", "", "Run it.", RECOVERY].join("\n");
  const issues = lintSkill(skillWith(FM() + "\n" + body));
  assert.deepEqual(rules(issues), ["step-completion", "step-single-objective"]);
});

test("lint steps: a Done when line with no text is an error", () => {
  const body = ["", "1. Run `scripts/check.sh` and send `hk_submit`.", "   Done when:", RECOVERY].join("\n");
  assert.deepEqual(rules(lintSkill(skillWith(FM() + "\n" + body))), ["step-completion"]);
});

test("lint negation: guardrails paired with a positive target are fine", () => {
  const lines = ["Never edit tests; edit the source instead.", "Don't guess the cause: rank three hypotheses.", "Do not print secrets, only `<REDACTED>`.", "Never skip the repro, rather run it twice."];
  const body = ["", "1. Run `scripts/check.sh` and send `hk_submit`.", "   Done when: `hk_submit` returns 200.", "", ...lines, RECOVERY].join("\n");
  assert.deepEqual(lintSkill(skillWith(FM() + "\n" + body)), []);
});

test("lint name: the compiled name harnesskit-<name> must fit in 64 characters", () => {
  const long = "a".repeat(54);
  const body = ["", "1. Run `scripts/check.sh` and send `hk_submit`.", "   Done when: it exits 0.", RECOVERY].join("\n");
  const issues = lintSkill(skillWith(FM(long) + "\n" + body, long));
  assert.deepEqual(rules(issues), ["name-format"]);
  assert.match(issues[0]!.message, /53/);
});

test("lint host: a gated skill passes by naming hk_verify too", () => {
  const body = ["", "1. Run `scripts/check.sh`, and call `hk_verify(run_id)`.", "   Done when: `hk_verify` reports `demo.passed`.", RECOVERY].join("\n");
  assert.deepEqual(lintSkill(skillWith(FM() + "\n" + body)), []);
});

/* ---------------------------------- pack ---------------------------------- */

test("lintPack: duplicate names, description overlap and load problems", () => {
  const issues = lintPack(loadSkillPack(join(FIX, "pack")));
  assert.deepEqual(rules(issues), ["frontmatter-parse", "pack-description-overlap", "pack-duplicate-name"]);
  const dup = issues.filter((i) => i.rule === "pack-duplicate-name");
  assert.equal(dup.length, 1);
  assert.match(dup[0]!.message, /"dup-skill".*alpha\/dup-skill.*beta\/dup-skill/);
  const overlap = issues.filter((i) => i.rule === "pack-description-overlap");
  assert.equal(overlap.length, 1);
  assert.match(overlap[0]!.message, /overlap-one.*overlap-two/);
  const parse = issues.filter((i) => i.rule === "frontmatter-parse");
  assert.equal(parse.length, 2);
  assert.ok(parse.every((i) => i.file && i.severity === "error"));
});

test("lint: fixtures directory listing matches the expectations table", () => {
  assert.deepEqual(readdirSync(join(FIX, "bad", "demo")).sort(), Object.keys(EXPECTED).sort());
});

/* -------------------- wire-safe tool ids, numbered headings ------------------- */

test("lint meta-ids: tool ids are wire-safe namespace_action names; dotted names are rejected", () => {
  const ok = lintSkill(skillWith(`${FM("probe", "    tools: [hk_status, code_view, web_page_fetch]")}\n\n# Probe\n\nRun \`hk_submit\`.\n${RECOVERY}`));
  assert.deepEqual(ok.filter((i) => i.rule === "meta-ids"), []);
  const bad = lintSkill(skillWith(`${FM("probe", "    tools: [code.view, view]")}\n\n# Probe\n\nRun \`hk_submit\`.\n${RECOVERY}`));
  const msgs = bad.filter((i) => i.rule === "meta-ids").map((i) => i.message);
  assert.equal(msgs.length, 2);
  assert.match(msgs[0]!, /"code\.view".*namespace_action/);
});

test("lint evals-ablation-section: a section matches a numbered step heading by its title", () => {
  const md = `${FM()}\n\n# Probe\n\nCall \`hk_submit\`.\n\n### 1. Run the probe\n\nRun \`scripts/check.sh\`.\n\nDone when: \`scripts/check.sh\` exits 0.\n\n## Step 2: Submit\n\nCall \`hk_submit\`.\n\nDone when: the \`demo.passed\` gate passes.\n${RECOVERY}`;
  const s = skillWith(md);
  writeFileSync(join(s.dir, "evals", "ablation.json"), JSON.stringify({ sections: ["Run the probe", "Submit", "Recovery"], models: ["tier-a"] }));
  assert.deepEqual(lintSkill(loadSkill(s.dir, "demo")).filter((i) => i.rule === "evals-ablation-section"), []);
});
