import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defineHarness, DONE, HarnessSession } from "../src/kernel/index.ts";
import { openMemory } from "../src/memory/index.ts";
import { itest, seedMemory, SKILLS } from "./fixtures/integration/itest.ts";

/* Integration wave I1, session side: spec fields, run.started manifest, s.memory / s.skills, status. */

const tmp = () => mkdtempSync(join(tmpdir(), "hk-integ-"));

const seen: unknown[] = [];
const plain = defineHarness<{ x: number }, { x: number }, object>({
  name: "plain",
  version: "1.0.0",
  case: (i) => ({ x: i.x }),
  state: () => ({}),
  start: "only",
  phases: {
    only: {
      instructions: "Do it.",
      brief: () => "go",
      submit: { name: "submit_it", description: "Submit.", schema: { properties: { ok: { type: "boolean" } }, required: ["ok"] } },
      gates: [
        {
          id: "look",
          async check(s) {
            seen.push(s.memory.mode, s.skills.length);
            return { pass: true };
          },
        },
      ],
      budgets: { maxSteps: 2 },
      next: () => DONE,
    },
  },
});

test("a harness without integration fields journals as before: no new run.started keys, memory off, no skills", async () => {
  const repo = tmp();
  const s = await HarnessSession.open(plain, { repo, input: { x: 1 }, redaction: false });
  const started = s.events()[0]!;
  assert.equal(started.type, "run.started");
  assert.deepEqual(Object.keys(started.data).sort(), ["driver", "env_hash", "harness", "profile", "sandbox", "version"]);
  assert.equal(s.status().skills, undefined);
  assert.equal(s.memory.mode, "off");
  const r = await s.submit({ ok: true }, { requestId: "r1" });
  assert.equal(r.status, "accepted");
  assert.ok(!s.events().some((e) => e.type === "activity.started" && String(e.data["name"]).startsWith("memory.")), "no memory activity");
  assert.deepEqual(seen, ["off", 0], "hooks see memory off and no skills");
  rmSync(repo, { recursive: true, force: true });
});

test("run.started records the memory snapshot, skills hash and context settings; hooks see s.memory (journaled) and s.skills; status names the phase's skills", async () => {
  const repo = tmp();
  await seedMemory(repo);
  const m = openMemory({ root: repo, harness: "itest", mode: "live" });
  const expected = await m.snapshot();
  await m.close();
  assert.match(expected, /^hk-memory:2:[0-9a-f]{16}$/);
  const s = await HarnessSession.open(itest(), { repo, input: { topic: "tabs" }, redaction: false });
  const data = s.events()[0]!.data;
  assert.deepEqual(data["memory"], { mode: "live", snapshot: expected });
  const skills = data["skills"] as { harness: string; hash: string; count: number };
  assert.equal(skills.harness, "itest");
  assert.match(skills.hash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(skills.count, 3, "itest skills plus shared skills; never another harness's");
  assert.deepEqual(data["context"], { budget_tokens: 700, clear_after_turns: 6, offload_chars: 400 });
  assert.deepEqual(s.status().skills, ["itest-draft", "shared-checklist"]);

  await s.callTool("note_write", { path: "a.md", text: "hello" }, { requestId: "w1" });
  const r = await s.submit({ title: "T", body: "long enough body" }, { requestId: "s1" });
  assert.equal(r.status, "accepted");
  const events = s.events();
  assert.ok(events.some((e) => e.type === "activity.started" && e.data["name"] === "memory.search"), "the gate's memory read is a journaled activity");
  const verdict = events.find((e) => e.type === "verify.result")!;
  assert.deepEqual(verdict.data["memory_hits"], ["Use tabs"]);
  assert.deepEqual(verdict.data["skills"], ["itest-draft", "shared-checklist"]);
  assert.deepEqual(s.status().case.skills, ["itest-draft", "shared-checklist"]);
  assert.equal(s.status().skills, undefined, "no phase, no skills");
  rmSync(repo, { recursive: true, force: true });
});

test("open options override the spec: memoryMode, skillsRoot, contextBudgetTokens", async () => {
  const repo = tmp();
  await seedMemory(repo);
  const frozen = await HarnessSession.open(itest(), { repo, input: { topic: "a" }, redaction: false, memoryMode: "frozen", contextBudgetTokens: 5000 });
  const d1 = frozen.events()[0]!.data;
  assert.equal((d1["memory"] as { mode: string }).mode, "frozen");
  assert.equal((d1["context"] as { budget_tokens: number }).budget_tokens, 5000);
  assert.equal(frozen.memory.mode, "frozen");

  const off = await HarnessSession.open(itest(), { repo, input: { topic: "b" }, redaction: false, memoryMode: "off" });
  assert.deepEqual(off.events()[0]!.data["memory"], { mode: "off", snapshot: "off" });

  const other = join(import.meta.dirname, "fixtures", "skills", "pack");
  const moved = await HarnessSession.open(itest(), { repo, input: { topic: "c" }, redaction: false, skillsRoot: other });
  const d3 = moved.events()[0]!.data["skills"] as { hash: string; count: number };
  assert.notEqual(d3.hash, (d1["skills"] as { hash: string }).hash);
  rmSync(repo, { recursive: true, force: true });
});

test("resume replays the recorded settings: memory that changed since the start does not break the run; a conflicting memoryMode is refused", async () => {
  const repo = tmp();
  await seedMemory(repo);
  const a = await HarnessSession.open(itest(), { repo, input: { topic: "r" }, runId: "r1", redaction: false });
  const before = a.events()[0]!.data["memory"];
  const late = openMemory({ root: repo, harness: "itest", mode: "live" });
  await late.project.propose({ title: "Late", body: "Added after the run started." }, { run_id: "late", source: "human", evidence: ["test"], ts: "2026-01-02T00:00:00Z" });
  await late.close();
  const b = await HarnessSession.open(itest(), { repo, runId: "r1", redaction: false });
  assert.deepEqual(b.events()[0]!.data["memory"], before);
  await assert.rejects(HarnessSession.open(itest(), { repo, runId: "r1", redaction: false, memoryMode: "off" }), /memory mode/);
  rmSync(repo, { recursive: true, force: true });
});

test("the default skills root is the repo's skills/ pack", async () => {
  const repo = tmp();
  const h = itest({ skills: { harness: "coding" } });
  const s = await HarnessSession.open(h, { repo, input: { topic: "d" }, redaction: false, memoryMode: "off" });
  const d = s.events()[0]!.data["skills"] as { harness: string; count: number };
  assert.equal(d.harness, "coding");
  assert.ok(d.count >= 6, `coding + shared skills from the repo pack (got ${d.count})`);
  assert.ok(SKILLS.endsWith("skills"));
  rmSync(repo, { recursive: true, force: true });
});
