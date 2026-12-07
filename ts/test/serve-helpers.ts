import { execSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { defineHarness, DONE } from "../src/kernel/index.ts";
import { toolSpec, type Tool } from "../src/runtime/tool.ts";
import { createMcpServer, SessionManager, type HarnessEntry, type HarnessLookup } from "../src/serve/index.ts";

/** A tiny two-phase harness: a tool with a side effect, a guard, a schema, and a gate that fails until the text says "ok". */
export function tinyHarness(repo: string): HarnessEntry {
  const note: Tool = {
    spec: toolSpec({
      name: "note_write",
      description: "Append text to notes.txt.",
      input_schema: { type: "object", properties: { text: { type: "string" }, path: { type: "string" } }, required: ["text"], additionalProperties: false },
      annotations: { read_only: false, idempotent: false },
    }),
    async run(input) {
      appendFileSync(join(repo, "notes.txt"), `${(input as { text: string }).text}\n`);
      return { content: "written" };
    },
  };
  const harness = defineHarness<{ task: string }, { draft?: string }, Record<string, never>>({
    name: "tiny",
    version: "0.0.1",
    runId: () => "tiny-default",
    case: () => ({}),
    state: () => ({}),
    start: "draft",
    phases: {
      draft: {
        instructions: "Write a draft. It passes when it says ok.",
        brief: (s) => `Task: ${s.input.task}`,
        tools: () => [note],
        guards: [(call) => ((call.input as { path?: string })?.path === "secret.txt" ? { deny: "secret.txt is off limits" } : {})],
        submit: { name: "submit_draft", description: "Submit the draft.", schema: { properties: { text: { type: "string" } }, required: ["text"] } },
        gates: [{ id: "says_ok", check: async (_s, p: { text: string }) => (p.text.includes("ok") ? { pass: true } : { pass: false, feedback: "The draft must say ok." }) }],
        budgets: { maxSteps: 5, maxAttempts: 3 },
        accept: (s, p: { text: string }) => s.case.set("draft", p.text),
        next: () => "polish",
      },
      polish: {
        instructions: "Polish.",
        brief: (s) => `Polish: ${s.case.data.draft}`,
        tools: () => [note],
        submit: { name: "submit_polish", description: "Submit.", schema: { properties: { done: { type: "boolean" } }, required: ["done"] } },
        budgets: { maxSteps: 5 },
        next: () => DONE,
      },
    },
  });
  return { harness, summary: "Tiny test harness.", input: { type: "object", properties: { task: { type: "string" } }, required: ["task"], additionalProperties: false } };
}

export function lookup(entries: Record<string, HarnessEntry>): HarnessLookup {
  return { get: (n) => entries[n], names: () => Object.keys(entries) };
}

export async function connect(manager: SessionManager): Promise<Client> {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(manager);
  await server.connect(serverT);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientT);
  return client;
}

export type CallOut = { isError: boolean; text: string; data: any };

export async function call(client: Client, name: string, args: Record<string, unknown>): Promise<CallOut> {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ type: string; text: string }>; structuredContent?: unknown };
  const text = r.content.map((c) => c.text).join("");
  return { isError: r.isError === true, text, data: r.structuredContent };
}

export function tempRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hk-${prefix}-`));
  execSync("git init -q -b main", { cwd: dir });
  return dir;
}

export function readJson(path: string): any {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
}

/** The add() bug fixture from kernel-service.test.ts. */
export function codingFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "hk-serve-coding-"));
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test" } }, null, 2));
  writeFileSync(join(dir, "src/math.js"), "export function add(a, b) {\n  return a - b;\n}\n\nexport function sub(a, b) {\n  return a - b;\n}\n");
  writeFileSync(join(dir, "test/sub.test.js"), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { sub } from "../src/math.js";\ntest("sub", () => assert.equal(sub(5, 3), 2));\n');
  execSync("git init -q -b main && git -c user.email=t@t -c user.name=t add -A && git -c user.email=t@t -c user.name=t commit -q -m init", { cwd: dir });
  execSync("git config user.email t@t && git config user.name t", { cwd: dir });
  return dir;
}

export const ADD_TEST = 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/math.js";\ntest("add returns the sum", () => assert.equal(add(2, 3), 5));\n';
export const INTAKE = {
  task_type: "bugfix",
  summary: "add() subtracts instead of adding",
  requirements: ["add(a, b) returns a + b"],
  mentioned_files: ["src/math.js"],
  difficulty: "low",
  intent: "add() returns the arithmetic sum of its arguments",
  assumptions: [],
};
export const LOCALIZATION = { hypotheses: [{ summary: "add() uses -", locations: [{ path: "src/math.js", symbol: "add", lines: "1-3" }], confidence: 0.9 }], related_tests: ["test/add.test.js"] };
export const TASK = "add(2, 3) returns -1 instead of 5. Fix it.";
