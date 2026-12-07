import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Message, ToolResultPart } from "../src/core/types.ts";
import { ContextEngine, defaultProcessors, messageTokens, processors, type ContextInput, type Processor } from "../src/context/index.ts";
import { BlobStore } from "../src/storage/index.ts";
import { parseHandle } from "../src/tools/index.ts";

const PINNED = "You are a careful coding agent.\nNever edit protected files.";
const SKILLS = "Skills:\n- triage-reproduce: reproduce a bug as a red test\n- coding-implement: make the change";

const user = (t: string): Message => ({ role: "user", parts: [{ type: "text", text: t }] });
const call = (id: string, name: string, input: unknown = {}): Message => ({ role: "assistant", parts: [{ type: "text", text: `calling ${name}` }, { type: "tool_call", id, name, input }] });
const result = (id: string, text: string, isError = false): Message => ({ role: "tool", parts: [{ type: "tool_result", call_id: id, content: [{ type: "text", text }], is_error: isError }] });
const say = (t: string): Message => ({ role: "assistant", parts: [{ type: "text", text: t }] });

/** task + n turns of (assistant tool call, tool result). */
function history(n: number, bodyChars = 200): Message[] {
  const out: Message[] = [user("Fix the failing date parser test.")];
  for (let i = 0; i < n; i++) out.push(call(`c${i}`, "code_view", { path: `src/f${i}.ts` }), result(`c${i}`, `body ${i} ` + "x".repeat(bodyChars)));
  return out;
}

const resultText = (m: Message) => ((m.parts[0] as ToolResultPart).content[0]!.text);

test("context: the pinned prefix and skill index are a byte-identical prefix across compiles", async () => {
  const engine = new ContextEngine({ budgetTokens: 100_000 });
  const inputs: ContextInput[] = [
    { pinned: PINNED, skillIndex: SKILLS, history: history(1) },
    { pinned: PINNED, skillIndex: SKILLS, phaseSkill: "## Reproduce\nWrite a red test.", caseSummary: "Parser fails on ISO weeks.", memory: [{ id: "n1", text: "tests run with pnpm test" }], history: history(3) },
    { pinned: PINNED, skillIndex: SKILLS, phaseSkill: "## Implement\nMake it green.", caseSummary: "Root cause: off-by-one in week calc.", history: [...history(6), say("done")] },
  ];
  const out = [];
  for (const i of inputs) out.push(await engine.compile(i));
  const prefix = `${PINNED}\n\n${SKILLS}`;
  for (const o of out) {
    assert.equal(o.prefixLength, prefix.length);
    assert.ok(o.system.startsWith(prefix));
  }
  const bytes = out.map((o) => Buffer.from(o.system.slice(0, o.prefixLength), "utf8"));
  assert.ok(bytes[0]!.equals(bytes[1]!) && bytes[1]!.equals(bytes[2]!), "prefix bytes identical");
  assert.notEqual(out[1]!.system, out[2]!.system, "the suffix does vary");
  assert.equal(engine.prefix(inputs[2]!), prefix);
  // Deterministic: the same input compiles to the same output.
  assert.deepEqual(await engine.compile(inputs[1]!), out[1]);
});

test("context: phase skill, case summary and memory follow the prefix in fixed order", async () => {
  const engine = new ContextEngine({ budgetTokens: 100_000 });
  const o = await engine.compile({
    pinned: PINNED,
    skillIndex: SKILLS,
    phaseSkill: "PHASE",
    caseSummary: "CASE",
    memory: [{ id: "n1", text: "use pnpm" }, { id: "n2", text: "old note", stale: true }],
    history: history(1),
  });
  assert.deepEqual(o.systemParts.map((p) => p.tier), ["pinned", "skill_index", "phase", "case", "memory"]);
  const idx = (s: string) => o.system.indexOf(s);
  assert.ok(idx("PHASE") > idx(SKILLS) && idx("CASE") > idx("PHASE") && idx("use pnpm") > idx("CASE"));
  assert.match(o.system, /- \[n2\] old note \(stale/);
});

test("context: clear replaces tool-result bodies older than N turns with a one-line stub", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-ctx-"));
  const blobs = new BlobStore(dir);
  const engine = new ContextEngine({ budgetTokens: 100_000, clearAfterTurns: 2 });
  const h = history(5);
  const snapshot = JSON.stringify(h);
  const o = await engine.compile({ pinned: PINNED, skillIndex: SKILLS, history: h, blobs });
  assert.equal(JSON.stringify(h), snapshot, "input history is not mutated");
  const results = o.messages.filter((m) => m.role === "tool").map(resultText);
  for (const r of results.slice(0, 3)) {
    assert.equal(r.split("\n").length, 1, `one line: ${r}`);
    assert.match(r, /^\[cleared: code_view result, 2\d\d chars; handle: sha256:[0-9a-f]{64}\]$/);
  }
  assert.ok(results[3]!.startsWith("body 3 ") && results[4]!.startsWith("body 4 "), "the last 2 turns keep their bodies");
  // The cleared body is recoverable by handle.
  assert.equal(blobs.getText(parseHandle(results[0]!)!), resultText(h[2]!));
  // Calls stay paired with their (stubbed) results.
  assert.equal(o.messages.length, h.length);
  // Without a blob store the stub has no handle.
  const plain = await engine.compile({ pinned: PINNED, skillIndex: SKILLS, history: h });
  assert.match(resultText(plain.messages[2]!), /^\[cleared: code_view result, \d+ chars\]$/);
  rmSync(dir, { recursive: true, force: true });
});

test("context: offload moves oversized tool results to blobs with head, tail and handle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-ctx-"));
  const blobs = new BlobStore(dir);
  const engine = new ContextEngine({ budgetTokens: 1_000_000, offloadChars: 1000 });
  const big = Array.from({ length: 500 }, (_, i) => `row ${i}`).join("\n");
  const h = [user("go"), call("c1", "shell_run"), result("c1", big)];
  const o = await engine.compile({ pinned: PINNED, skillIndex: SKILLS, history: h, blobs });
  const text = resultText(o.messages[2]!);
  assert.ok(text.length < 1400);
  assert.equal(blobs.getText(parseHandle(text)!), big);
  done(dir);
});

function done(dir: string) {
  rmSync(dir, { recursive: true, force: true });
}

test("context: compaction summarises the oldest turns and never drops the case summary or prefix", async () => {
  const seen: Message[][] = [];
  const summarize = async (msgs: Message[]) => {
    seen.push(msgs);
    return `Viewed ${msgs.filter((m) => m.role === "assistant").length} files; f0.ts holds the parser.`;
  };
  const engine = new ContextEngine({ budgetTokens: 1000, clearAfterTurns: 100, keepRecentTurns: 2 });
  const h = history(12, 400); // ~12 * 110 tokens of history
  const input: ContextInput = { pinned: PINNED, skillIndex: SKILLS, caseSummary: "CASE: parser fails on ISO week 53.", history: h, summarize };
  const o = await engine.compile(input);
  assert.equal(seen.length, 1);
  assert.ok(o.compacted, "compaction ran");
  assert.ok(o.system.startsWith(`${PINNED}\n\n${SKILLS}`), "pinned prefix kept");
  assert.match(o.system, /CASE: parser fails on ISO week 53\./, "case summary kept");
  // The task message is kept, with the summary attached.
  assert.equal(o.messages[0]!.role, "user");
  const first = o.messages[0]!.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
  assert.match(first, /^Fix the failing date parser test\./);
  assert.match(first, /Summary of \d+ earlier messages[\s\S]*f0\.ts holds the parser/);
  // Summarised messages are the oldest ones, whole turns only (no orphan tool results).
  assert.equal(seen[0]![0]!.role, "assistant");
  assert.equal(seen[0]!.at(-1)!.role, "tool");
  assert.equal(o.messages[1]!.role, "assistant");
  const ids = new Set(o.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool_call" ? [p.id] : []))));
  for (const m of o.messages) for (const p of m.parts) if (p.type === "tool_result") assert.ok(ids.has(p.call_id), `result ${p.call_id} has its call`);
  // The most recent turns are untouched, and the result fits the budget.
  assert.deepEqual(o.messages.slice(-4), h.slice(-4));
  assert.ok(o.accounting.find((a) => a.tier === "total")!.tokens <= 1000, JSON.stringify(o.accounting));
  assert.equal(o.overBudget, false);
  // Recall over precision: only as many turns as needed are summarised.
  assert.ok(seen[0]!.length < h.length - 1 - 4);
  // Same input again: the summary is reused, not recomputed.
  await engine.compile(input);
  assert.equal(seen.length, 1);
});

test("context: over budget without a summarizer, nothing is dropped and the overrun is reported", async () => {
  const engine = new ContextEngine({ budgetTokens: 500, clearAfterTurns: 100 });
  const h = history(10, 400);
  const o = await engine.compile({ pinned: PINNED, skillIndex: SKILLS, history: h });
  assert.deepEqual(o.messages, h);
  assert.equal(o.compacted, undefined);
  assert.equal(o.overBudget, true);
  assert.ok(o.notes.some((n) => /over budget/.test(n) && /no summarizer/.test(n)));
});

test("context: account reports per-tier tokens with a pluggable counter", async () => {
  const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
  const engine = new ContextEngine({ budgetTokens: 10_000, countTokens: words });
  const h = [user("one two three"), say("four five")];
  const o = await engine.compile({ pinned: "a b", skillIndex: "c d e", phaseSkill: "f", caseSummary: "g h", memory: [{ id: "m", text: "i j" }], history: h });
  const by = Object.fromEntries(o.accounting.map((a) => [a.tier, a.tokens]));
  assert.equal(by["pinned"], 2);
  assert.equal(by["skill_index"], 3);
  assert.equal(by["phase"], 1);
  assert.equal(by["case"], words(o.systemParts.find((p) => p.tier === "case")!.text));
  assert.equal(by["memory"], words(o.systemParts.find((p) => p.tier === "memory")!.text));
  assert.equal(by["history"], 5);
  assert.equal(by["history"], h.reduce((n, m) => n + messageTokens(m, words), 0));
  assert.equal(by["total"], Object.entries(by).filter(([k]) => k !== "total").reduce((n, [, v]) => n + v, 0));
  // Default counter: characters / 4, rounded up.
  const dflt = await new ContextEngine({ budgetTokens: 10_000 }).compile({ pinned: "12345678", skillIndex: "", history: [] });
  assert.equal(dflt.accounting.find((a) => a.tier === "pinned")!.tokens, 2);
});

test("context: the processor pipeline is ordered and replaceable", async () => {
  assert.deepEqual(defaultProcessors().map((p) => p.name), ["pin", "phase", "recall", "offload", "clear", "compact", "account"]);
  const shout: Processor = { name: "shout", run: (s) => ({ ...s, system: s.system.map((p) => ({ ...p, text: p.text.toUpperCase() })) }) };
  const engine = new ContextEngine({ budgetTokens: 1000, processors: [processors.pin(), shout, processors.account()] });
  const o = await engine.compile({ pinned: "hi", skillIndex: "there", phaseSkill: "ignored", history: [] });
  assert.equal(o.system, "HI\n\nTHERE");
});
