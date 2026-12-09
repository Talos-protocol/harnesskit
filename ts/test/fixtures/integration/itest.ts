/**
 * A small recipe that opts into every integration field (skills, memory,
 * context, tool routing), for the kernel-integration tests. Its draft phase has
 * more tools than `deferAbove` allows, so the model must find them with
 * `tool_search`; one tool prints a large output that is offloaded to blobs.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Message, StepRequest, StepResult } from "../../../src/core/types.ts";
import { defineHarness, DONE, turn, type Harness, type HarnessSpec } from "../../../src/kernel/index.ts";
import { openMemory } from "../../../src/memory/index.ts";
import { toolSpec, type Tool } from "../../../src/runtime/tool.ts";

export const SKILLS = join(import.meta.dirname, "skills");

export type Input = { topic: string };
export type Case = { topic: string; title?: string; skills?: string[]; published?: boolean };
type State = Record<string, never>;

const LOG = Array.from({ length: 120 }, (_, i) => `line ${String(i).padStart(3, "0")}: all quiet`).join("\n");

function tool(name: string, description: string, run: (input: Record<string, unknown>) => string, effect: "pure" | "sandbox" = "pure"): Tool {
  return {
    spec: toolSpec({
      name,
      description,
      input_schema: { type: "object", properties: { path: { type: "string" }, text: { type: "string" }, url: { type: "string" } } },
      annotations: effect === "pure" ? {} : { read_only: false },
      effect,
    }),
    async run(input: Record<string, unknown>) {
      return { content: run(input) };
    },
  };
}

export function itest(over: Partial<HarnessSpec<Input, Case, State>> = {}): Harness<Input, Case, State> {
  return defineHarness<Input, Case, State>({
    name: "itest",
    version: "1.0.0",
    case: (input) => ({ topic: input.topic }),
    state: () => ({}),
    skills: { harness: "itest", root: SKILLS },
    memory: { mode: "live", untrustedInput: true },
    context: { budgetTokens: 700, offloadChars: 400 },
    tools: { deferAbove: { tools: 2 } },
    start: "draft",
    phases: {
      draft: {
        instructions: "Write a short note about the topic.",
        brief: (s) => `Topic: ${s.input.topic}`,
        tools: (s) => [
          tool("note_write", "Write a note file to the notes directory.", (i) => {
            s.sandbox.writeText(join("notes", String(i["path"])), String(i["text"]));
            return `wrote ${String(i["path"])}`;
          }, "sandbox"),
          tool("note_read", "Read a note file from the notes directory.", (i) => s.sandbox.readText(join("notes", String(i["path"]))) ?? "missing"),
          tool("log_dump", "Dump the service log.", () => LOG),
          tool("web_page_fetch", "Fetch a web page by url.", (i) => `page ${String(i["url"])}`),
        ],
        submit: {
          name: "submit_note",
          description: "Submit the note.",
          schema: { properties: { title: { type: "string", minLength: 1 }, body: { type: "string" } }, required: ["title", "body"] },
        },
        gates: [
          {
            id: "length",
            async check(s, p: { body: string }) {
              const hits = await s.memory.project.search("tabs", 3);
              const evidence = { chars: p.body.length, memory_hits: hits.map((h) => h.title), skills: s.skills.map((k) => k.name) };
              const wrote = s.toolCalls.some((c) => c.name === "note_write" && !c.is_error);
              if (!wrote) return { pass: false, evidence, feedback: "Write the note with note_write first." };
              return p.body.length >= 10 ? { pass: true, evidence } : { pass: false, evidence, feedback: "Too short: write at least 10 characters." };
            },
          },
        ],
        budgets: { maxSteps: 12, maxAttempts: 2 },
        accept: (s, p: { title: string }) => {
          s.case.set("title", p.title);
          s.case.set("skills", s.skills.map((k) => k.name));
        },
        next: () => "publish",
      },
      publish: {
        kind: "code",
        async run(s) {
          await s.step("publish.write", { title: s.case.data.title }, async () => s.sandbox.writeText("notes/PUBLISHED", s.case.data.title ?? ""), { effect: "sandbox" });
          s.case.set("published", true);
          return DONE;
        },
      },
    },
    ...over,
  });
}

/** Seed project memory in `repo` (through the memory engine, as a person): one note and one playbook bullet for the draft phase. */
export async function seedMemory(repo: string): Promise<void> {
  // A fixed clock: identical seeds give identical memory (and snapshot ids) in every repo.
  const m = openMemory({ root: repo, harness: "itest", mode: "live", clock: () => "2026-01-01T00:00:00.000Z" });
  const prov = { run_id: "seed", source: "human" as const, evidence: ["seed"], ts: "2026-01-01T00:00:00Z" };
  const n = await m.project.propose({ title: "Use tabs", body: "Indent notes with tabs, never spaces." }, prov);
  if (n.status !== "accepted") throw new Error(`seed note: ${n.status} ${n.reasons.join(", ")}`);
  const r = await m.procedural.propose({ op: "add", phase: "draft", text: "Keep notes under ten lines." }, prov);
  if (r.status !== "accepted") throw new Error(`seed bullet: ${r.status} ${r.reasons.join(", ")}`);
  await m.close();
}

/**
 * The draft phase's model, as a script keyed by turn: the next turn is one past
 * the highest answered call id `cN` in the request. Unlike counting assistant
 * messages, this survives compaction; like it, it survives resume.
 */
export function draftScript(): (req: StepRequest) => StepResult {
  const turns: Array<StepResult | ((req: StepRequest) => StepResult)> = [
    turn.call("c1", "tool_search", { query: "write a note file", limit: 2 }),
    turn.call("c2", "note_write", { path: "a.md", text: "hello" }),
    turn.call("c3", "memory_search", { query: "tabs" }),
    turn.call("c4", "memory_note", { title: "Notes dir", body: "Notes live in notes/.", evidence: ["c2"] }),
    turn.call("c5", "tool_search", { query: "dump the service log", limit: 1 }),
    turn.call("c6", "log_dump", {}),
    (req) => {
      const handle = /handle: (sha256:[0-9a-f]{64})/.exec(lastResult(req.messages, "c6"))?.[1] ?? "missing";
      return turn.call("c7", "artifact_read", { handle, offset: 0, length: 40 });
    },
    turn.call("c8", "submit_note", { title: "Tabs", body: "short" }),
    turn.call("c9", "submit_note", { title: "Tabs", body: "Indent with tabs." }),
  ];
  return (req) => {
    let n = 0;
    for (const m of req.messages) for (const p of m.parts) if (p.type === "tool_result") n = Math.max(n, Number(/^c(\d+)$/.exec(p.call_id)?.[1] ?? 0));
    const entry = turns[n];
    if (!entry) throw new Error(`draft script exhausted at turn ${n}`);
    return structuredClone(typeof entry === "function" ? entry(req) : entry);
  };
}

function lastResult(messages: Message[], callId: string): string {
  for (const m of messages) for (const p of m.parts) if (p.type === "tool_result" && p.call_id === callId) return p.content.map((c) => c.text).join("");
  return "";
}

/** A summarizer that names how many transcript lines it was given. */
export function summarizer(): { provider: string; requests: StepRequest[]; step(req: StepRequest): Promise<StepResult> } {
  const requests: StepRequest[] = [];
  return {
    provider: "scripted",
    requests,
    async step(req) {
      requests.push(structuredClone(req));
      const text = req.messages.map((m) => m.parts.map((p) => (p.type === "text" ? p.text : "")).join("")).join("\n");
      return turn.say(`Earlier: ${text.split("\n").filter((l) => l.startsWith("[")).length} transcript lines; wrote notes/a.md.`);
    },
  };
}
