import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { claudeModel, delegateFile, delegatePath } from "../src/hosts/delegates.ts";
import { applyChanges, planInit } from "../src/hosts/index.ts";
import { SessionManager } from "../src/serve/index.ts";
import { itest, SKILLS } from "./fixtures/integration/itest.ts";
import { call, connect, lookup, tempRepo } from "./serve-helpers.ts";

const LAUNCHER = { command: "node", args: ["harnesskit"] };
const WORKER = delegatePath("worker");
const REVIEWER = delegatePath("reviewer");

test("claudeModel: Claude refs and aliases pass; other providers do not", () => {
  assert.equal(claudeModel("anthropic:claude-haiku-5-5"), "claude-haiku-5-5");
  assert.equal(claudeModel("claude-sonnet-5-5"), "claude-sonnet-5-5");
  assert.equal(claudeModel("haiku"), "haiku");
  assert.equal(claudeModel("openai:gpt-5.6"), null);
  assert.equal(claudeModel("openai-compatible:modal/Qwen/Qwen3-Coder-30B-A3B-Instruct"), null);
  const f = delegateFile("worker", "claude-haiku-5-5");
  assert.match(f, /^---\nname: harnesskit-worker\n/);
  assert.match(f, /\nmodel: claude-haiku-5-5\n---\n/);
  assert.match(f, /hk_submit/);
  assert.doesNotMatch(f, /\ntools:/, "inherits every tool, the HarnessKit MCP tools included");
});

test("init (claude-code): subagents for worker and reviewer phases from harnesskit.json, else the defaults", () => {
  const repo = tempRepo("delegates");
  const plan = (o: Partial<Parameters<typeof planInit>[0]> = {}) => planInit({ root: repo, hosts: ["claude-code"], harnesses: ["research"], launcher: LAUNCHER, ...o });
  // Defaults: Haiku worker, Sonnet reviewer.
  applyChanges(repo, plan().changes);
  assert.match(readFileSync(join(repo, WORKER), "utf8"), /model: claude-haiku-5-5/);
  assert.match(readFileSync(join(repo, REVIEWER), "utf8"), /model: claude-sonnet-5-5/);
  assert.deepEqual(plan().changes, [], "re-running changes nothing");
  // harnesskit.json decides; a non-Claude worker leaves worker phases on the main model, with a note.
  writeFileSync(join(repo, "harnesskit.json"), JSON.stringify({ models: { worker: "openai:gpt-5.6-mini", reviewer: "anthropic:claude-opus-5-5" } }));
  const p = plan();
  applyChanges(repo, p.changes);
  assert.equal(existsSync(join(repo, WORKER)), false);
  assert.match(readFileSync(join(repo, REVIEWER), "utf8"), /model: claude-opus-5-5/);
  assert.ok(p.notes.some((n) => n.includes("worker model openai:gpt-5.6-mini")));
  // An explicit empty set installs none (the evals' single-model arms).
  applyChanges(repo, plan({ delegates: {} }).changes);
  assert.equal(existsSync(join(repo, REVIEWER)), false);
  // A file of the same name that is not ours is left alone.
  mkdirSync(join(repo, ".claude", "agents"), { recursive: true });
  writeFileSync(join(repo, WORKER), "---\nname: my-own-worker\n---\nmine\n");
  const q = plan({ delegates: { worker: "haiku" } });
  assert.ok(!q.changes.some((c) => c.path === WORKER));
  assert.ok(q.notes.some((n) => n.includes("not HarnessKit's")));
  rmSync(repo, { recursive: true, force: true });
});

test("init --remove takes the subagents out with the claude-code host; codex alone gets none", () => {
  const repo = tempRepo("delegates-rm");
  applyChanges(repo, planInit({ root: repo, hosts: ["claude-code"], harnesses: ["coding"], launcher: LAUNCHER }).changes);
  assert.ok(existsSync(join(repo, WORKER)));
  applyChanges(repo, planInit({ root: repo, hosts: ["claude-code"], harnesses: ["coding"], launcher: LAUNCHER, remove: true }).changes);
  assert.equal(existsSync(join(repo, WORKER)), false);
  assert.equal(existsSync(join(repo, REVIEWER)), false);
  const codex = planInit({ root: repo, hosts: ["codex"], harnesses: ["coding"], launcher: LAUNCHER });
  assert.ok(!codex.changes.some((c) => c.path.startsWith(".claude/agents/")));
  rmSync(repo, { recursive: true, force: true });
});

/** itest with its one phase marked as a worker phase. */
function workerEntry() {
  const base = itest({ skills: { harness: "itest", root: SKILLS } });
  const phases = { ...base.spec.phases, draft: { ...base.spec.phases["draft"]!, role: "worker" } };
  return { harness: itest({ skills: { harness: "itest", root: SKILLS }, phases: phases as never }), summary: "itest", input: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"] } };
}

test("hk_open / hk_status: a worker phase is delegated to the installed subagent, and only then", async () => {
  const repo = tempRepo("serve-delegate");
  const client = await connect(new SessionManager({ root: repo, harnesses: lookup({ itest: workerEntry() }), redaction: false }));
  const opened = await call(client, "hk_open", { harness: "itest", input: { topic: "x" } });
  assert.equal(opened.isError, false, opened.text);
  const runId = (opened.data as { run_id: string }).run_id;
  // No subagent installed: the host works the phase itself.
  let st = (await call(client, "hk_status", { run_id: runId })).data as { delegate?: unknown; next: string };
  assert.equal(st.delegate, undefined);
  assert.doesNotMatch(st.next, /subagent_type/);
  // Installed: hk_status (compact and full) names it and tells the host to hand the phase over.
  applyChanges(repo, planInit({ root: repo, hosts: ["claude-code"], harnesses: [], launcher: LAUNCHER }).changes);
  st = (await call(client, "hk_status", { run_id: runId })).data as { delegate?: unknown; next: string };
  assert.deepEqual(st.delegate, { role: "worker", subagent: "harnesskit-worker" });
  assert.match(st.next, /subagent_type "harnesskit-worker"/);
  assert.match(st.next, new RegExp(`HarnessKit run ${runId}`));
  assert.match(st.next, /If you are harnesskit-worker: work the phase yourself/);
  const full = (await call(client, "hk_status", { run_id: runId, detail: "full" })).data as { delegate?: unknown; instructions?: string };
  assert.deepEqual(full.delegate, { role: "worker", subagent: "harnesskit-worker" });
  assert.ok(full.instructions, "the full view still carries the phase, for the subagent to work it");
  rmSync(repo, { recursive: true, force: true });
});

test("a main-role phase is never delegated, even with subagents installed", async () => {
  const repo = tempRepo("serve-nodelegate");
  applyChanges(repo, planInit({ root: repo, hosts: ["claude-code"], harnesses: [], launcher: LAUNCHER }).changes);
  const entry = { harness: itest({ skills: { harness: "itest", root: SKILLS } }), summary: "itest", input: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"] } };
  const client = await connect(new SessionManager({ root: repo, harnesses: lookup({ itest: entry }), redaction: false }));
  const opened = await call(client, "hk_open", { harness: "itest", input: { topic: "x" } });
  assert.equal((opened.data as { delegate?: unknown }).delegate, undefined);
  rmSync(repo, { recursive: true, force: true });
});

test("the subagents' default models are the server's default worker and reviewer models", async () => {
  const { DEFAULT_DELEGATES } = await import("../src/hosts/delegates.ts");
  const { DEFAULT_MODELS } = await import("../src/serve/config.ts");
  assert.deepEqual(DEFAULT_DELEGATES, { worker: DEFAULT_MODELS.worker, reviewer: DEFAULT_MODELS.reviewer });
});

test("init (antigravity): the worker subagent goes to .agents/agents on the flash tier; refs without a smaller tier get none", async () => {
  const { antigravityTier } = await import("../src/hosts/delegates.ts");
  assert.equal(antigravityTier("anthropic:claude-haiku-5-5"), "flash");
  assert.equal(antigravityTier("antigravity:gemini-4-hydrogen-medium"), "flash");
  assert.equal(antigravityTier("pro"), "pro");
  assert.equal(antigravityTier("anthropic:claude-sonnet-5-5"), null);
  const repo = tempRepo("delegates-agy");
  const p = planInit({ root: repo, hosts: ["antigravity"], harnesses: ["triage"], launcher: LAUNCHER });
  applyChanges(repo, p.changes);
  assert.match(readFileSync(join(repo, ".agents/agents/harnesskit-worker.md"), "utf8"), /\nmodel: flash\n/);
  assert.equal(existsSync(join(repo, ".agents/agents/harnesskit-reviewer.md")), false);
  assert.equal(existsSync(join(repo, WORKER)), false, "no Claude Code files for an Antigravity-only install");
  assert.ok(p.notes.some((n) => n.includes("no smaller tier")));
  // The server sees it and names both hosts' delegation mechanisms.
  const client = await connect(new SessionManager({ root: repo, harnesses: lookup({ itest: workerEntry() }), redaction: false }));
  const opened = await call(client, "hk_open", { harness: "itest", input: { topic: "x" } });
  const st = opened.data as { delegate?: unknown; next: string };
  assert.deepEqual(st.delegate, { role: "worker", subagent: "harnesskit-worker" });
  assert.match(st.next, /invoke_subagent with harnesskit-worker/);
  applyChanges(repo, planInit({ root: repo, hosts: ["antigravity"], harnesses: ["triage"], launcher: LAUNCHER, remove: true }).changes);
  assert.equal(existsSync(join(repo, ".agents/agents/harnesskit-worker.md")), false);
  rmSync(repo, { recursive: true, force: true });
});
