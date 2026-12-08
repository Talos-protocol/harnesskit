import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileJournalStore } from "../src/durable/journal.ts";
import { PhaseScriptAdapter, turn, type Harness } from "../src/kernel/index.ts";
import { codingHarness, HARNESS_VERSION as CODING_VERSION, runCodingAgent } from "../src/recipes/coding/index.ts";
import { HARNESS_VERSION as MULTI_VERSION, multiHarness } from "../src/recipes/multi/index.ts";
import { HARNESS_VERSION as RESEARCH_VERSION, researchHarness } from "../src/recipes/research/index.ts";
import { HARNESS_VERSION as TRIAGE_VERSION, triageHarness } from "../src/recipes/triage/index.ts";

/* Wave R1: every recipe runs on the integrated platform path (skills, memory, context). */

const RECIPES: Array<[string, Harness, string, boolean, string]> = [
  ["coding", codingHarness, CODING_VERSION, false, "0.4.0"],
  ["triage", triageHarness, TRIAGE_VERSION, true, "0.7.0"],
  ["research", researchHarness, RESEARCH_VERSION, true, "0.7.0"],
  ["multi", multiHarness, MULTI_VERSION, false, "0.5.0"],
];

for (const [pack, h, version, untrusted, expected] of RECIPES) {
  test(`${pack}: skills, memory and context are set; the version is bumped`, () => {
    const spec = h.spec;
    assert.equal(spec.skills?.harness, pack);
    assert.ok(spec.memory, "memory is set");
    assert.equal(spec.memory.untrustedInput === true, untrusted, "untrustedInput only for recipes that read attacker-controllable text");
    assert.ok(spec.context?.budgetTokens && spec.context.budgetTokens > 0, "a context budget");
    assert.equal(spec.tools, undefined, "no phase has enough tools to defer");
    assert.equal(version, expected);
    assert.equal(spec.version, expected);
  });
}

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hk-recipes-platform-"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fx", type: "module", scripts: { test: "node -e 0" } }));
  writeFileSync(join(dir, "src/util.js"), "export const one = 1;\n");
  execSync("git init -q -b main && git -c user.email=t@t -c user.name=t add -A && git -c user.email=t@t -c user.name=t commit -q -m init && git config user.email t@t && git config user.name t", { cwd: dir });
  return dir;
}

/** A fast-profile chore: intake → localize → implement → finalize, no spec, no review, no commit. */
const chore = () =>
  new PhaseScriptAdapter({
    intake: [turn.call("i", "submit_intake", { task_type: "other", summary: "add two", requirements: ["export two"], mentioned_files: ["src/util.js"], difficulty: "low", intent: "two exists", assumptions: [] })],
    localize: [turn.call("l", "submit_localization", { hypotheses: [{ summary: "util", locations: [{ path: "src/util.js" }], confidence: 0.9 }], related_tests: [] })],
    implement: [
      turn.call("m1", "code_view", { path: "src/util.js" }),
      turn.call("m2", "code_edit", { path: "src/util.js", old: "export const one = 1;", new: "export const one = 1;\nexport const two = 2;" }),
      turn.call("m3", "submit_implementation", { summary: "two" }),
    ],
  });

test("coding run: the phase's skill and the skill index are in the system prompt; memory defaults to frozen", async () => {
  const dir = repo();
  const adapter = chore();
  const out = await runCodingAgent({ repo: dir, task: "Export two from src/util.js.", models: { main: "scripted:test" }, adapter, runId: "p", profile: "fast", commit: false });
  assert.equal(out.outcome, "success", out.reason);
  const started = new FileJournalStore(join(out.runDir, "journal.jsonl")).load()[0]!;
  assert.equal((started.data["memory"] as { mode: string }).mode, "frozen", "runs read committed memory and write none unless asked");
  const skills = started.data["skills"] as { harness: string; count: number };
  assert.equal(skills.harness, "coding");
  assert.ok(skills.count >= 6);
  assert.ok(started.data["context"], "context settings recorded");

  const intake = adapter.seen.find((r) => r.system.startsWith("[phase:intake]"))!;
  assert.match(intake.system, /## Skills\n/);
  assert.match(intake.system, /- coding-localize: /);
  assert.match(intake.system, /## Skill: coding-intake\n/);
  assert.ok(!/## Skill: coding-localize\n/.test(intake.system), "only the phase's own skill body");
  const localize = adapter.seen.find((r) => r.system.startsWith("[phase:localize]"))!;
  assert.match(localize.system, /## Skill: coding-localize\n/);
  const tools = intake.tools.map((t) => t.name);
  for (const t of ["code_view", "memory_search", "artifact_read", "submit_intake"]) assert.ok(tools.includes(t), `${t} offered: ${tools.join(", ")}`);
  assert.ok(!tools.includes("tool_search"), "nothing deferred");
  rmSync(dir, { recursive: true, force: true });
});

test("coding run: memoryMode off offers no memory tools and journals no memory reads", async () => {
  const dir = repo();
  const adapter = chore();
  const out = await runCodingAgent({ repo: dir, task: "Export two from src/util.js.", models: { main: "scripted:test" }, adapter, runId: "q", profile: "fast", commit: false, memoryMode: "off" });
  assert.equal(out.outcome, "success", out.reason);
  const events = new FileJournalStore(join(out.runDir, "journal.jsonl")).load();
  assert.deepEqual(events[0]!.data["memory"], { mode: "off", snapshot: "off" });
  assert.ok(!events.some((e) => e.type === "activity.started" && String(e.data["name"]).startsWith("memory.")));
  assert.ok(!adapter.seen[0]!.tools.some((t) => t.name.startsWith("memory_")));
  rmSync(dir, { recursive: true, force: true });
});
