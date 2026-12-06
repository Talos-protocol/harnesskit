import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalize } from "../core/jcs.ts";
import type { Event, ModelAdapter, StepRequest, StepResult, ToolSpec } from "../core/types.ts";
import { userMessage } from "../core/types.ts";
import { Crash, DurableContext, UnknownOutcome } from "../durable/context.ts";
import { FileJournalStore, type JournalStore } from "../durable/journal.ts";
import { runLoop } from "../runtime/loop.ts";
import type { Tool } from "../runtime/tool.ts";

export const CONFORMANCE_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../conformance");
export const RUN_ID = "conformance";

export type Case = {
  name: string;
  system: string;
  model: string;
  user: string;
  tools: string[];
  max_steps: number;
  max_output_tokens: number;
  script: StepResult[];
};

/** Scripted model: reply = script[number of assistant messages in the request]. Resume-safe. */
export class ConversationScriptAdapter implements ModelAdapter {
  readonly provider = "scripted";
  private readonly script: StepResult[];
  constructor(script: StepResult[]) {
    this.script = script;
  }
  async step(req: StepRequest): Promise<StepResult> {
    const n = req.messages.filter((m) => m.role === "assistant").length;
    const r = this.script[n];
    if (!r) throw new Error(`script exhausted at assistant turn ${n}`);
    return structuredClone(r);
  }
}

class ExternalStore {
  private readonly path: string;
  constructor(path: string) {
    this.path = path;
  }
  read(): Record<string, string> {
    return existsSync(this.path) ? (JSON.parse(readFileSync(this.path, "utf8")) as Record<string, string>) : {};
  }
  write(key: string, value: string): void {
    const s = this.read();
    s[key] = value;
    writeFileSync(this.path, JSON.stringify(s));
  }
}

export function loadToolSpecs(): Map<string, ToolSpec> {
  const specs = JSON.parse(readFileSync(join(CONFORMANCE_DIR, "tools.json"), "utf8")) as ToolSpec[];
  return new Map(specs.map((s) => [s.name, s]));
}

function fakeTools(names: string[], store: ExternalStore, crashInTool: string | undefined): Tool[] {
  const specs = loadToolSpecs();
  let crashed = false;
  const maybeCrash = (name: string) => {
    if (crashInTool === name && !crashed) {
      crashed = true;
      throw new Crash();
    }
  };
  const impl: Record<string, Omit<Tool, "spec">> = {
    add: { run: async (i: { a: number; b: number }) => ({ content: String(i.a + i.b) }) },
    echo: { run: async (i: { text: string }) => ({ content: i.text }) },
    fail: { run: async () => ({ content: "boom", is_error: true }) },
    submit: { terminal: true, run: async () => ({ content: "submitted" }) },
    post_comment: {
      run: async (i: { body: string }, ctx) => {
        store.write(ctx.key, i.body);
        maybeCrash("post_comment");
        return { content: `posted ${ctx.key}` };
      },
      reconcile: async (key) => (key in store.read() ? { content: `posted ${key}` } : undefined),
    },
    page_oncall: {
      run: async (i: { who: string }) => {
        maybeCrash("page_oncall");
        return { content: `paged ${i.who}` };
      },
    },
  };
  return names.map((n) => {
    const spec = specs.get(n);
    const body = impl[n];
    if (!spec || !body) throw new Error(`unknown conformance tool ${n}`);
    return { spec, ...body };
  });
}

export type RunCaseOptions = { journal: string; crashAfter?: number; crashInTool?: string };
export type RunCaseExit = 0 | 75 | 76;

export async function runCase(c: Case, opts: RunCaseOptions, store?: JournalStore): Promise<RunCaseExit> {
  const ctx = new DurableContext(store ?? new FileJournalStore(opts.journal), {
    runId: RUN_ID,
    ...(opts.crashAfter !== undefined ? { crashAfterAppends: opts.crashAfter } : {}),
  });
  const external = new ExternalStore(`${opts.journal}.external.json`);
  try {
    ctx.emit("run.started", { name: c.name, model: c.model, budgets: { max_steps: c.max_steps } });
    const result = await runLoop(ctx, {
      model: c.model,
      adapter: new ConversationScriptAdapter(c.script),
      system: c.system,
      messages: [userMessage(c.user)],
      tools: fakeTools(c.tools, external, opts.crashInTool),
      budgets: { max_steps: c.max_steps },
      max_output_tokens: c.max_output_tokens,
    });
    ctx.emit("run.finished", {
      outcome: result.outcome,
      steps: result.steps,
      usage: result.usage,
      ...(result.submitted ? { submitted: result.submitted } : {}),
    });
    return 0;
  } catch (err) {
    if (err instanceof Crash) return 75;
    if (err instanceof UnknownOutcome) return 76;
    throw err;
  }
}

export function normalize(events: Event[]): string[] {
  return events.map((e) => {
    const data = { ...e.data };
    delete data["reconciled"];
    return canonicalize({ seq: e.seq, type: e.type, data });
  });
}

export function loadCase(path: string): Case {
  return JSON.parse(readFileSync(path, "utf8")) as Case;
}
