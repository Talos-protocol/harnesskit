import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadSkillPack, SHARED_HARNESS } from "../src/skills/index.ts";
import { PENDING_GATES } from "../src/verify/index.ts";
import { codingGates, multiGates, researchGates, triageGates } from "./gate-scenarios.ts";

/**
 * Every gate id a skill lists in `metadata.harnesskit.gates` is either
 * recorded by its harness (a `verify.result` with exactly that id in the
 * harness's scripted runs, `gate-scenarios.ts`) or listed in `PENDING_GATES`
 * with a reason. Shared skills' ids count when any harness records them.
 * A pending id that is recorded, or that no skill lists, is stale.
 */

const PACK = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills");

function skillGates(): Map<string, Map<string, string[]>> {
  const pack = loadSkillPack(PACK);
  assert.deepEqual(pack.problems, [], "the skill pack loads");
  const out = new Map<string, Map<string, string[]>>();
  for (const skill of pack.skills) {
    const harness = skill.metadata?.harness ?? skill.harness;
    const ids = out.get(harness) ?? new Map<string, string[]>();
    for (const gate of skill.metadata?.gates ?? []) ids.set(gate, [...(ids.get(gate) ?? []), skill.name]);
    out.set(harness, ids);
  }
  return out;
}

const wanted = skillGates();
const scenarios: Record<string, () => Promise<string[]>> = { coding: codingGates, multi: multiGates, research: researchGates, triage: triageGates };
const emitted = new Map<string, Set<string>>();

test("the skill pack names gates only for harnesses with a scripted scenario", () => {
  for (const h of wanted.keys()) assert.ok(h === SHARED_HARNESS || h in scenarios, `skills name harness ${h}, which has no gate scenario`);
  for (const h of Object.keys(PENDING_GATES)) assert.ok(wanted.has(h), `PENDING_GATES names harness ${h}, which no skill uses`);
});

for (const [harness, run] of Object.entries(scenarios)) {
  test(`${harness}: every gate its skills list is recorded or pending`, async () => {
    const got = new Set(await run());
    emitted.set(harness, got);
    const pending = PENDING_GATES[harness] ?? {};
    const missing = [...(wanted.get(harness) ?? new Map()).entries()].filter(([id]) => !got.has(id) && !(id in pending)).map(([id, skills]) => `${id} (${skills.join(", ")})`);
    assert.deepEqual(missing, [], `${harness} skills list gates it never records and PENDING_GATES does not explain`);
    const stale = Object.keys(pending).filter((id) => got.has(id) || !wanted.get(harness)?.has(id));
    assert.deepEqual(stale, [], `${harness}: PENDING_GATES entries that are recorded now, or that no skill lists`);
  });
}

test("shared skills: every gate they list is recorded by some harness or pending", () => {
  assert.equal(emitted.size, Object.keys(scenarios).length, "runs after the harness scenarios");
  const any = new Set([...emitted.values()].flatMap((s) => [...s]));
  const pending = PENDING_GATES[SHARED_HARNESS] ?? {};
  const ids = wanted.get(SHARED_HARNESS) ?? new Map<string, string[]>();
  const missing = [...ids.entries()].filter(([id]) => !any.has(id) && !(id in pending)).map(([id, skills]) => `${id} (${skills.join(", ")})`);
  assert.deepEqual(missing, []);
  assert.deepEqual(Object.keys(pending).filter((id) => any.has(id) || !ids.has(id)), [], "stale shared PENDING_GATES entries");
});
