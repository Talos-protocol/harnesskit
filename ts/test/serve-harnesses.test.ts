import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Lookup, WebFetch } from "../src/recipes/research/web.ts";
import { harnesses, multiEntry, researchEntry, SessionManager, triageEntry } from "../src/serve/index.ts";
import { call, codingFixture, connect, lookup, readJson, tempRepo } from "./serve-helpers.ts";

/*
 * Every harness served over MCP (in-memory transport), each with the live
 * resources its entry builds: triage (GitHub or the local tracker), research
 * (the web, host-supplied search), multi (model adapters from config + env).
 * Network is injected; no test leaves the process.
 */

const TOKEN = "tok-FAKE-0123456789-abcdef-SECRET"; // no well-known format: only env-value redaction can catch it

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out;
}

function assertNoSecret(dir: string, secret: string) {
  for (const f of filesUnder(dir)) assert.ok(!readFileSync(f, "utf8").includes(secret), `${f} contains the secret`);
}

test("serve: coding, triage, research and multi are registered", () => {
  assert.deepEqual(harnesses.names().sort(), ["coding", "multi", "research", "triage"]);
  for (const n of harnesses.names()) assert.ok(harnesses.get(n)!.summary);
  assert.equal(harnesses.get("coding")!.resources, undefined, "coding needs no live resources");
});

/* --------------------------------- triage -------------------------------- */

const LOCAL_ISSUES = {
  issues: [
    { id: "7", title: "Login button does nothing", body: "Clicking login on Safari does nothing. No console errors.", labels: [], state: "open" },
    { id: "3", title: "Dark mode", body: "Please add dark mode", labels: ["wontfix"], state: "closed" },
  ],
  comments: [],
};

test("serve triage: no GitHub → LocalIssueTracker over .harnesskit/issues/, with a note that says why", async () => {
  const repo = tempRepo("serve-triage-local");
  mkdirSync(join(repo, ".harnesskit/issues"), { recursive: true });
  writeFileSync(join(repo, ".harnesskit/issues/issues.json"), JSON.stringify(LOCAL_ISSUES));
  const client = await connect(new SessionManager({ root: repo, env: {}, harnesses: lookup({ triage: triageEntry() }) }));

  const missing = await call(client, "hk_open", { harness: "triage", input: { issue: 99 } });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /Issue 99 is not in \.harnesskit\/issues\/issues\.json/);
  assert.match(missing.text, /origin remote/, "says why GitHub was not used");

  const opened = await call(client, "hk_open", { harness: "triage", input: { issue: "#7", policy: { auto_label: 0.9 } } });
  assert.equal(opened.isError, false, opened.text);
  assert.equal(opened.data.harness, "bug-triage");
  assert.equal(opened.data.state, "active");
  assert.ok(opened.data.phase, "the run is in its first agent phase");
  assert.ok(opened.data.notes.some((n: string) => /LocalIssueTracker/.test(n) && /\.harnesskit\/issues\/issues\.json/.test(n) && /GITHUB_TOKEN|origin remote/.test(n)), JSON.stringify(opened.data.notes));
  assert.ok(opened.data.notes.some((n: string) => /Observability: none/.test(n)));
  const session = readJson(join(repo, ".harness/runs", opened.data.run_id, "session.json"));
  assert.equal(session.input.issue.title, "Login button does nothing", "the harness input is the issue itself");
  assert.equal(session.input.policy.auto_label, 0.9);
  await client.close();
  rmSync(repo, { recursive: true, force: true });
});

test("serve triage: a GitHub remote with a token → GitHubIssueTracker; the token never reaches the journal, case file or tool output", async () => {
  const repo = tempRepo("serve-triage-gh");
  execSync("git remote add origin https://github.com/acme/widgets.git", { cwd: repo });
  const issue = { number: 42, title: "Crash on save", body: `TypeError at save.ts:10. My config has token=${TOKEN} in it.`, state: "open", labels: [], user: { login: "ana" } };
  const seen: string[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    seen.push(String(url));
    assert.equal((init.headers as Record<string, string>)["authorization"], `Bearer ${TOKEN}`);
    const path = new URL(String(url)).pathname;
    const body = path === "/repos/acme/widgets/issues/42" ? issue : path.endsWith("/issues") || path.endsWith("/comments") ? [] : null;
    return new Response(JSON.stringify(body ?? { message: "Not Found" }), { status: body === null ? 404 : 200 });
  }) as typeof globalThis.fetch;
  const env = { GITHUB_TOKEN: TOKEN };
  const manager = new SessionManager({ root: repo, env, harnesses: lookup({ triage: triageEntry({ fetch }) }) });
  const client = await connect(manager);
  const opened = await call(client, "hk_open", { harness: "triage", input: { issue: 42 } });
  assert.equal(opened.isError, false, opened.text);
  assert.ok(opened.data.notes.some((n: string) => /GitHub acme\/widgets/.test(n) && /GITHUB_TOKEN/.test(n)), JSON.stringify(opened.data.notes));
  assert.ok(seen.every((u) => u.startsWith("https://api.github.com/repos/acme/widgets/")));
  assert.match(opened.text, /Crash on save/);
  const runId = opened.data.run_id as string;

  // The host model passes the secret in tool args; it is redacted before it is journaled.
  const leak = await call(client, "hk_call_tool", { run_id: runId, tool: "no_such_tool", args: { note: TOKEN }, request_id: "leak-1" });
  assert.equal(leak.isError, true);
  for (const out of [opened, leak, await call(client, "hk_status", { run_id: runId, detail: "full" })]) assert.ok(!out.text.includes(TOKEN), "tool output is redacted");
  assertNoSecret(join(repo, ".harness"), TOKEN);
  assert.match(readFileSync(join(repo, ".harness/runs", runId, "session.json"), "utf8"), /\[REDACTED:env:GITHUB_TOKEN\]/);
  await client.close();

  // A restarted server rebuilds the run's resources from the stored input.
  const again = await connect(new SessionManager({ root: repo, env, harnesses: lookup({ triage: triageEntry({ fetch }) }) }));
  const status = await call(again, "hk_status", { run_id: runId });
  assert.equal(status.isError, false, status.text);
  assert.equal(status.data.state, "active");
  await again.close();
  rmSync(repo, { recursive: true, force: true });
});

/* -------------------------------- research ------------------------------- */

const publicDns: Lookup = async () => ["93.184.216.34"];
const PAGES: Record<string, string> = {
  "https://example.com/borrow": "<title>The borrow checker</title><main><p>The borrow checker rejects programs with data races at compile time.</p></main>",
};
const web: WebFetch = async (url) => (PAGES[url] ? new Response(PAGES[url], { headers: { "content-type": "text/html" } }) : new Response("no", { status: 404 }));

async function toResearchPhase(client: Awaited<ReturnType<typeof connect>>, runId: string) {
  const scope = await call(client, "hk_submit", { run_id: runId, payload: { tier: "lookup", assumptions: [], boundaries: [] }, request_id: "scope" });
  assert.equal(scope.isError, false, scope.text);
  const plan = await call(client, "hk_submit", { run_id: runId, payload: { sub_questions: [{ id: "s1", question: "How does Rust prevent data races?", boundaries: "safe Rust only", angle: "primary docs" }] }, request_id: "plan" });
  assert.equal(plan.isError, false, plan.text);
  assert.equal(plan.data.next.phase, "research");
  return plan.data.next;
}

test("serve research: no search key → host-supplied search; sources_add is fetched by the server and survives a restart", async () => {
  const repo = tempRepo("serve-research-host");
  const entry = researchEntry({ webFetch: web, lookup: publicDns });
  const client = await connect(new SessionManager({ root: repo, env: {}, harnesses: lookup({ research: entry }) }));
  const opened = await call(client, "hk_open", { harness: "research", input: { question: "How does Rust prevent data races?", today: "2026-12-01" } });
  assert.equal(opened.isError, false, opened.text);
  assert.equal(opened.data.phase, "scope");
  assert.ok(opened.data.notes.some((n: string) => /host/.test(n) && /sources_add/.test(n) && /BRAVE_API_KEY/.test(n)), JSON.stringify(opened.data.notes));
  const runId = opened.data.run_id as string;
  const view = await toResearchPhase(client, runId);
  assert.deepEqual(view.tools.map((t: { name: string }) => t.name).sort(), ["sources_add", "web_fetch", "web_search"]);

  const empty = await call(client, "hk_call_tool", { run_id: runId, tool: "web_search", args: { query: "rust data races" }, request_id: "q0" });
  assert.match(empty.data.content, /Search with your own web search tool, then call sources_add/);
  const refused = await call(client, "hk_call_tool", { run_id: runId, tool: "sources_add", args: { url: "http://169.254.169.254/latest/meta-data/" }, request_id: "a0" });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /private/);
  const added = await call(client, "hk_call_tool", { run_id: runId, tool: "sources_add", args: { url: "https://example.com/borrow", title: "Borrow checker docs", snippet: "data races" }, request_id: "a1" });
  assert.equal(added.isError, false, added.text);
  await client.close();

  // Restart: the host-supplied pool is rebuilt from the journal.
  const again = await connect(new SessionManager({ root: repo, env: {}, harnesses: lookup({ research: researchEntry({ webFetch: web, lookup: publicDns }) }) }));
  const found = await call(again, "hk_call_tool", { run_id: runId, tool: "web_search", args: { query: "data races" }, request_id: "q1" });
  assert.equal(found.isError, false, found.text);
  assert.match(found.data.content, /Borrow checker docs\n\s+https:\/\/example\.com\/borrow/);
  const read = await call(again, "hk_call_tool", { run_id: runId, tool: "web_fetch", args: { url: "https://example.com/borrow" }, request_id: "f1" });
  assert.match(read.data.content, /rejects programs with data races at compile time/);
  // The quote check re-reads the source on the server.
  const findings = await call(again, "hk_submit", {
    run_id: runId,
    payload: { findings: [{ text: "The borrow checker rejects programs with data races at compile time.", evidence: [{ url: "https://example.com/borrow", quote: "The borrow checker rejects programs with data races at compile time" }], confidence: 0.9 }], leads: [], dead_ends: [] },
    request_id: "find",
  });
  assert.equal(findings.isError, false, findings.text);
  assert.equal(findings.data.next.phase, "write");
  await again.close();
  rmSync(repo, { recursive: true, force: true });
});

test("serve research: with a search key the note names the provider chain, and the key stays out of the run files", async () => {
  const repo = tempRepo("serve-research-key");
  const searchFetch = (async () => new Response(JSON.stringify({ web: { results: [{ url: "https://example.com/borrow", title: "Borrow", description: "races" }] } }), { status: 200 })) as typeof globalThis.fetch;
  const env = { BRAVE_API_KEY: TOKEN };
  const client = await connect(new SessionManager({ root: repo, env, harnesses: lookup({ research: researchEntry({ webFetch: web, lookup: publicDns, searchFetch }) }) }));
  const opened = await call(client, "hk_open", { harness: "research", input: { question: "Rust data races?", today: "2026-12-01" } });
  assert.equal(opened.isError, false, opened.text);
  assert.ok(opened.data.notes.some((n: string) => /brave → host/.test(n)), JSON.stringify(opened.data.notes));
  await toResearchPhase(client, opened.data.run_id);
  const hits = await call(client, "hk_call_tool", { run_id: opened.data.run_id, tool: "web_search", args: { query: `rust ${TOKEN}` }, request_id: "q" });
  assert.match(hits.data.content, /Borrow/);
  assert.ok(!hits.text.includes(TOKEN));
  assertNoSecret(join(repo, ".harness"), TOKEN);
  await client.close();
  rmSync(repo, { recursive: true, force: true });
});

/* ---------------------------------- multi -------------------------------- */

test("serve multi: without model credentials hk_open fails and names the fix", async () => {
  const repo = codingFixture();
  const client = await connect(new SessionManager({ root: repo, env: {}, harnesses: lookup({ multi: multiEntry() }) }));
  const r = await call(client, "hk_open", { harness: "multi", input: { goal: "Add a multiply function" } });
  assert.equal(r.isError, true);
  assert.match(r.text, /ANTHROPIC_API_KEY/);
  assert.match(r.text, /harnesskit\.json/);
  assert.match(r.text, /MCP server/);
  await client.close();
  rmSync(repo, { recursive: true, force: true });
});

test("serve multi: models from harnesskit.json, keys from env; the run opens at decompose and the key is not recorded", async () => {
  const repo = codingFixture();
  writeFileSync(
    join(repo, "harnesskit.json"),
    JSON.stringify({ version: 1, language: "ts", installDir: "harness", registry: null, models: { main: "openai:gpt-6", reviewer: "openai:gpt-6", worker: "openai:gpt-6-mini" } }),
  );
  const env = { OPENAI_API_KEY: TOKEN };
  const client = await connect(new SessionManager({ root: repo, env, harnesses: lookup({ multi: multiEntry() }) }));
  const r = await call(client, "hk_open", { harness: "multi", input: { goal: "Add a multiply function", maxAttempts: 1 } });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.data.phase, "decompose");
  assert.ok(r.data.notes.some((n: string) => /openai:gpt-6/.test(n) && /OPENAI_API_KEY/.test(n)));
  const session = readJson(join(repo, ".harness/runs", r.data.run_id, "session.json"));
  assert.deepEqual(session.input.models, { main: "openai:gpt-6", reviewer: "openai:gpt-6", worker: "openai:gpt-6-mini" });
  assertNoSecret(join(repo, ".harness"), TOKEN);
  await client.close();
  rmSync(repo, { recursive: true, force: true });
});
