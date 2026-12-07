import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "../src/core/types.ts";
import type { Tool } from "../src/runtime/tool.ts";
import { defineTool, matchGlob, ToolRouter } from "../src/tools/index.ts";

const ctx = { key: "run:1" };

function t(name: string, description: string, example: Record<string, unknown>, extraSchema: Record<string, unknown> = {}): Tool {
  const props = Object.fromEntries(Object.keys(example).map((k) => [k, { type: typeof example[k] === "number" ? "integer" : "string" }]));
  return defineTool({
    name,
    description,
    input: { type: "object", properties: { ...props, ...extraSchema }, required: Object.keys(example) },
    examples: [example],
    effect: "pure",
    async run() {
      return `${name} ran`;
    },
  });
}

const catalog: Tool[] = [
  t("code.view", "Show numbered lines of a source file so you can read it.", { path: "src/app.ts" }),
  t("code.search", "Search the contents of every file in the repository for a string; finds where a symbol or function is defined or used.", { query: "parseConfig" }),
  t("code.edit", "Replace one exact snippet of text in an existing file with new text.", { path: "src/app.ts", old: "a", new: "b" }),
  t("code.create", "Create a new file with the given content.", { path: "src/new.ts", content: "" }),
  t("code.list", "List the files in a directory of the repository.", { dir: "src" }),
  t("shell.run", "Run an arbitrary shell command in the sandbox and return its exit code and output.", { command: "ls" }),
  t("test.run", "Run the project's test suite, or a single test file, and report which tests failed.", { target: "test/app.test.ts" }),
  t("repro.run", "Execute the reproduction script for the reported bug and show whether the symptom still occurs.", { script: "repro.sh" }),
  t("web.search", "Search the internet with a web search engine and return result titles, URLs and snippets.", { query: "node 22 release notes" }),
  t("web.page_fetch", "Download a web page by URL and return its readable text content.", { url: "https://example.com" }),
  t("git.diff_show", "Show the uncommitted changes in the working tree as a unified diff.", { path: "." }),
  t("git.commit_create", "Record staged changes as a new git commit with a message.", { message: "fix: x" }),
  t("memory.search", "Recall notes saved in long-term project memory from earlier runs.", { query: "build command" }),
  t("memory.note", "Save a durable note to project memory for future runs.", { note: "uses pnpm" }),
  t("issue.comment_create", "Post a comment on the GitHub issue being triaged.", { body: "Reproduced on main." }),
  t("calendar.event_create", "Schedule a meeting on the calendar.", { title: "sync" }),
];

test("router: globs select the phase's tools", () => {
  assert.equal(matchGlob("code.*", "code.view"), true);
  assert.equal(matchGlob("code.*", "codex.view"), false);
  assert.equal(matchGlob("*.run", "shell.run"), true);
  assert.equal(matchGlob("git.diff_show", "git.diff_show"), true);
  assert.equal(matchGlob("git.diff?show", "git.diff_show"), true);
  assert.equal(matchGlob("code.(view)", "code.view"), false, "regex characters are literal");
});

test("router: under both thresholds every allowed tool is loaded and there is no search tool", () => {
  const router = new ToolRouter(catalog);
  const p = router.forPhase(["code.*", "shell.run"]);
  assert.deepEqual(p.loaded.map((x) => x.spec.name), ["code.create", "code.edit", "code.list", "code.search", "code.view", "shell.run"]);
  assert.deepEqual(p.deferred, []);
  assert.equal(p.search, undefined);
  assert.deepEqual(p.current().map((x) => x.spec.name), p.loaded.map((x) => x.spec.name));
});

test("router: more allowed tools than the tool-count threshold are deferred behind tool.search", () => {
  const router = new ToolRouter(catalog, { deferAbove: { tools: 10 }, alwaysLoad: ["code.view", "code.search"] });
  const p = router.forPhase(["*"]);
  assert.deepEqual(p.loaded.map((x) => x.spec.name), ["code.search", "code.view"]);
  assert.equal(p.deferred.length, catalog.length - 2);
  assert.equal(p.search?.spec.name, "tool.search");
  assert.deepEqual(p.current().map((x) => x.spec.name), ["code.search", "code.view", "tool.search"]);
  // Exactly at the threshold: nothing deferred.
  const ten = router.forPhase(catalog.slice(0, 10).map((x) => x.spec.name));
  assert.equal(ten.deferred.length, 0);
  assert.equal(ten.search, undefined);
});

test("router: a large schema footprint defers even a few tools", () => {
  const huge = t("data.table_query", "Query a table.", { sql: "select 1" }, Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`column_${i}`, { type: "string", description: "A column filter with a long explanation." }])));
  const router = new ToolRouter([huge, catalog[0]!, catalog[1]!], { deferAbove: { tools: 10, schemaTokens: 2000 } });
  const p = router.forPhase(["*"]);
  assert.ok(router.schemaTokens([huge]) > 2000);
  assert.equal(p.loaded.length, 0);
  assert.equal(p.deferred.length, 3);
  assert.ok(p.search);
  const small = new ToolRouter([catalog[0]!, catalog[1]!], { deferAbove: { schemaTokens: 2000 } }).forPhase(["*"]);
  assert.equal(small.deferred.length, 0);
  // A pluggable counter changes the decision.
  const strict = new ToolRouter([catalog[0]!, catalog[1]!], { deferAbove: { schemaTokens: 2000 }, countTokens: (s) => s.length * 10 }).forPhase(["*"]);
  assert.equal(strict.deferred.length, 2);
});

test("router: tool.search finds the right tool for task-phrased queries", () => {
  const router = new ToolRouter(catalog);
  const cases: Array<[string, string]> = [
    ["where is the parseConfig function defined", "code.search"],
    ["run the failing tests", "test.run"],
    ["look something up on the internet", "web.search"],
    ["download the text of a url", "web.page_fetch"],
    ["show what changed in my working tree", "git.diff_show"],
    ["replace a snippet in a file", "code.edit"],
    ["check whether the bug still reproduces", "repro.run"],
    ["remember this for future runs", "memory.note"],
    ["reply on the github issue", "issue.comment_create"],
    ["read lines of a source file", "code.view"],
  ];
  for (const [query, want] of cases) {
    const hits = router.searchCatalog(query, ["*"], 3);
    assert.equal(hits[0]?.name, want, `"${query}" -> ${hits.map((h) => `${h.name}:${h.score.toFixed(2)}`).join(", ")}`);
  }
  assert.deepEqual(router.searchCatalog("zzz qqq", ["*"]), []);
  assert.deepEqual(router.searchCatalog("schedule a meeting", ["code.*"]), [], "search only sees the phase's allowed tools");
});

test("router: tool.search returns specs, marks the tools loaded, and is deterministic", async () => {
  const router = new ToolRouter(catalog, { deferAbove: { tools: 4 } });
  const p = router.forPhase(["*"]);
  assert.equal(p.loaded.length, 0);
  const out = await p.search!.run({ query: "run the failing tests", limit: 2 }, ctx);
  assert.equal(out.is_error, undefined);
  assert.match(out.content, /"name":"test\.run"/);
  assert.match(out.content, /"input_schema":/);
  assert.equal(p.isLoaded("test.run"), true);
  assert.ok(p.loaded.some((x) => x.spec.name === "test.run"));
  assert.ok(!p.deferred.some((x) => x.spec.name === "test.run"));
  assert.ok(p.current().some((x) => x.spec.name === "test.run"));
  assert.equal(p.loadedNames().length, p.loaded.length);

  const again = await new ToolRouter(catalog, { deferAbove: { tools: 4 } }).forPhase(["*"]).search!.run({ query: "run the failing tests", limit: 2 }, ctx);
  assert.equal(again.content, out.content, "same catalog + query = same output");

  const none = await p.search!.run({ query: "zzz" }, ctx);
  assert.match(none.content, /No tools match/);
  // Phases do not share load state.
  assert.equal(router.forPhase(["*"]).isLoaded("test.run"), false);
});

test("router: restore() rebuilds the loaded set from history, so a replayed run sees the same tools", async () => {
  const router = new ToolRouter(catalog, { deferAbove: { tools: 4 } });
  const live = router.forPhase(["*"]);
  await live.search!.run({ query: "show what changed in my working tree" }, ctx);
  await live.search!.run({ query: "web page by url", limit: 1 }, ctx);
  const history: Message[] = [
    { role: "user", parts: [{ type: "text", text: "go" }] },
    { role: "assistant", parts: [{ type: "tool_call", id: "c1", name: "tool.search", input: { query: "show what changed in my working tree" } }] },
    { role: "tool", parts: [{ type: "tool_result", call_id: "c1", content: [{ type: "text", text: "…" }], is_error: false }] },
    { role: "assistant", parts: [{ type: "tool_call", id: "c2", name: "tool.search", input: { query: "web page by url", limit: 1 } }] },
  ];
  const replayed = router.forPhase(["*"]);
  replayed.restore(history);
  assert.deepEqual(replayed.loadedNames(), live.loadedNames());
});
