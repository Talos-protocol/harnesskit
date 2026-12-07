import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { StepRequest } from "../src/core/types.ts";
import { FileJournalStore } from "../src/durable/journal.ts";
import { PhaseScriptAdapter, turn } from "../src/kernel/index.ts";
import { runResearchAgent } from "../src/recipes/research/index.ts";
import { acceptsHostResults, FixtureSources, type Document, type HostSuppliedSources, type SearchHit } from "../src/recipes/research/sources.ts";
import { WebSourceProvider } from "../src/recipes/research/web.ts";

/* `sources_add` is part of the research recipe: offered when the source provider takes host-supplied results. */

const URL = "https://example.com/borrow";
const DOC: Document = { url: URL, title: "The borrow checker", type: "primary", text: "The borrow checker rejects programs with data races at compile time." };

/** A provider with no search API: only results handed in with sources_add are searchable. */
class HostOnly implements HostSuppliedSources {
  readonly pool: SearchHit[] = [];
  fetches = 0;
  async search(q: string) {
    return this.pool.filter((h) => q.split(/\s+/).some((t) => `${h.title} ${h.snippet}`.toLowerCase().includes(t.toLowerCase())));
  }
  async fetch(url: string) {
    this.fetches++;
    return url === URL ? structuredClone(DOC) : null;
  }
  async addHostResult(hit: { url: string; title?: string; snippet?: string }) {
    const d = await this.fetch(hit.url);
    if (!d) return { ok: false as const, reason: `could not fetch ${hit.url}` };
    this.restoreHostResult({ url: hit.url, title: hit.title || d.title, snippet: hit.snippet || d.text.slice(0, 100) });
    return { ok: true as const, title: hit.title || d.title, chars: d.text.length, type: d.type };
  }
  restoreHostResult(hit: SearchHit) {
    if (!this.pool.some((h) => h.url === hit.url)) this.pool.push(hit);
  }
  hostOnly() {
    return true;
  }
}

const QUESTION = "How does Rust prevent data races?";
const script = () =>
  new PhaseScriptAdapter({
    scope: [turn.call("s", "submit_scope", { tier: "lookup", assumptions: [], boundaries: [] })],
    plan: [turn.call("p", "submit_plan", { sub_questions: [{ id: "s1", question: QUESTION, boundaries: "safe Rust", angle: "docs" }] })],
    "research.w1.s1": [
      turn.call("a1", "web_search", { query: "data races" }),
      turn.call("a2", "sources_add", { url: URL, title: "Borrow checker docs", snippet: "data races" }),
      turn.call("a3", "web_search", { query: "data races" }),
      turn.call("a4", "web_fetch", { url: URL }),
      turn.call("a5", "submit_findings", {
        findings: [{ text: "The borrow checker rejects programs with data races at compile time.", evidence: [{ url: URL, quote: "The borrow checker rejects programs with data races at compile time" }], confidence: 0.9 }],
        leads: [],
        dead_ends: [],
      }),
    ],
    write: [turn.call("w", "submit_report", { report: "The borrow checker rejects programs with data races at compile time [c1].", open_questions: [] })],
  });

const results = (runDir: string) => {
  const events = new FileJournalStore(join(runDir, "journal.jsonl")).load();
  const byId = new Map(events.filter((e) => e.type === "tool.result").map((e) => [String(e.data["call_id"]), String(e.data["content"])]));
  return { events, byId };
};

test("research: with a host-supplied provider the research phase offers sources_add and says when to use it", async () => {
  assert.equal(acceptsHostResults(new HostOnly()), true);
  assert.equal(acceptsHostResults(new FixtureSources([DOC])), false);
  assert.equal(acceptsHostResults(new WebSourceProvider({ env: {} })), true);

  const dir = mkdtempSync(join(tmpdir(), "hk-research-add-"));
  const adapter = script();
  const out = await runResearchAgent({ workdir: dir, question: QUESTION, sources: new HostOnly(), models: { main: "scripted:test" }, adapter, runId: "add", today: "2026-12-07" });
  assert.equal(out.outcome, "success", out.reason);
  const req = adapter.seen.find((r: StepRequest) => r.system.startsWith("[phase:research.w1.s1]"))!;
  assert.ok(req.tools.some((t) => t.name === "sources_add"), req.tools.map((t) => t.name).join(", "));
  assert.match(req.system.split("\n## ")[0]!, /sources_add/, "the phase instructions name sources_add");
  const { byId } = results(out.runDir);
  assert.match(byId.get("a1")!, /No sources yet[\s\S]*sources_add/, "an empty host-only search says how to supply sources");
  assert.match(byId.get("a2")!, /^Added: Borrow checker docs\n/);
  assert.match(byId.get("a3")!, /Borrow checker docs\n\s+https:\/\/example\.com\/borrow/);
  rmSync(dir, { recursive: true, force: true });
});

test("research: a provider without host-supplied results gets no sources_add and no mention of it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-research-add-"));
  const adapter = new PhaseScriptAdapter({
    scope: [turn.call("s", "submit_scope", { tier: "lookup", assumptions: [], boundaries: [] })],
    plan: [turn.call("p", "submit_plan", { sub_questions: [{ id: "s1", question: QUESTION, boundaries: "safe Rust", angle: "docs" }] })],
    "research.w1.s1": [
      turn.call("a1", "web_search", { query: "nothing matches this" }),
      turn.call("a4", "web_fetch", { url: URL }),
      turn.call("a5", "submit_findings", { findings: [{ text: "The borrow checker rejects programs with data races at compile time.", evidence: [{ url: URL, quote: "The borrow checker rejects programs with data races at compile time" }], confidence: 0.9 }], leads: [], dead_ends: [] }),
    ],
    write: [turn.call("w", "submit_report", { report: "The borrow checker rejects programs with data races at compile time [c1].", open_questions: [] })],
  });
  const out = await runResearchAgent({ workdir: dir, question: QUESTION, sources: new FixtureSources([DOC]), models: { main: "scripted:test" }, adapter, runId: "plain", today: "2026-12-07" });
  assert.equal(out.outcome, "success", out.reason);
  const req = adapter.seen.find((r: StepRequest) => r.system.startsWith("[phase:research.w1.s1]"))!;
  assert.ok(!req.tools.some((t) => t.name === "sources_add"));
  assert.ok(!req.system.split("\n## ")[0]!.includes("sources_add"));
  assert.match(results(out.runDir).byId.get("a1")!, /^No results\./);
  rmSync(dir, { recursive: true, force: true });
});

test("research: host-supplied results survive a crash around sources_add; resume rebuilds the pool from the journal", async () => {
  const ref = mkdtempSync(join(tmpdir(), "hk-research-add-"));
  const full = await runResearchAgent({ workdir: ref, question: QUESTION, sources: new HostOnly(), models: { main: "scripted:test" }, adapter: script(), runId: "c", today: "2026-12-07" });
  assert.equal(full.outcome, "success", full.reason);
  const ev = results(full.runDir).events;
  rmSync(ref, { recursive: true, force: true });
  // Every append from the sources_add call to the second search's result (HK_ALL_CRASH_POINTS=1: every append).
  const from = ev.findIndex((e) => e.type === "tool.call" && e.data["name"] === "sources_add");
  const to = ev.findIndex((e) => e.type === "tool.result" && e.data["call_id"] === "a3");
  assert.ok(from > 0 && to > from);
  const points = process.env["HK_ALL_CRASH_POINTS"] === "1" ? ev.map((_, i) => i).slice(1) : ev.map((_, i) => i).filter((i) => i >= from && i <= to + 1);
  for (const n of points) {
    const dir = mkdtempSync(join(tmpdir(), "hk-research-add-"));
    const crashed = await runResearchAgent({ workdir: dir, question: QUESTION, sources: new HostOnly(), models: { main: "scripted:test" }, adapter: script(), runId: "c", today: "2026-12-07", crashAfterAppends: n });
    assert.equal(crashed.outcome, "crashed", `crash at ${n}`);
    const resumed = await runResearchAgent({ workdir: dir, question: QUESTION, sources: new HostOnly(), models: { main: "scripted:test" }, adapter: script(), runId: "c", today: "2026-12-07" });
    assert.equal(resumed.outcome, "success", `resume after a crash at ${n}: ${resumed.reason}`);
    const evs = results(resumed.runDir).events;
    assert.match(results(resumed.runDir).byId.get("a3")!, /Borrow checker docs/, `the second search found the added source after a crash at ${n}\n${evs.slice(n - 8, n + 4).map((e, i) => `${n - 8 + i} ${e.type} ${JSON.stringify(e.data).slice(0, 200)}`).join("\n")}`);
    rmSync(dir, { recursive: true, force: true });
  }
});
