import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool as McpTool } from "@modelcontextprotocol/sdk/types.js";
import { redactDeep } from "../runtime/redact.ts";
import { fullView } from "./views.ts";
import { SessionManager, ToolError } from "./sessions.ts";

/**
 * The HarnessKit MCP server (doc 16 §3.9, doc 14 §3, §6). Six tools over
 * HarnessSession; the session holds the state machine, the gates and the
 * journal. Every tool takes `run_id` explicitly (the 2026-07-28 MCP spec is
 * stateless); request ids make retries idempotent. Failures are tool
 * execution errors (`isError: true`) whose text says what to do next, so the
 * host model can correct itself.
 */

export const SERVER_NAME = "harnesskit";
export const TOOL_NAMES = ["hk_open", "hk_status", "hk_call_tool", "hk_submit", "hk_verify", "hk_finish"] as const;

const runId = { type: "string", description: "The run handle hk_open returned (also in .harness/active.json)." };
const requestId = { type: "string", minLength: 1, description: "A new unique id for each request. Reuse it only to retry the same request after a timeout or disconnect: the retry returns the recorded result without running anything again." };
const strict = (properties: Record<string, object>, required: string[]) => ({ type: "object" as const, properties, required, additionalProperties: false });
const ann = (title: string, readOnly: boolean, idempotent: boolean) => ({ title, readOnlyHint: readOnly, destructiveHint: false, idempotentHint: idempotent, openWorldHint: false });

function toolList(manager: SessionManager): McpTool[] {
  const names = manager.harnessNames();
  return [
    {
      name: "hk_open",
      description: `Start a harness run in this repository, or resume one by run_id. Returns the run_id and the first phase: its instructions, brief, tools and submission schema. Also records the run in .harness/active.json so HarnessKit's pre-tool hook applies its guards to your own edit and shell tools. Harnesses: ${names.join(", ") || "none"}.`,
      inputSchema: strict(
        {
          harness: { type: "string", enum: names, description: "Which harness to run." },
          input: { type: "object", description: 'The run input, e.g. {"task": "..."} for coding. Ignored when resuming.' },
          run_id: { type: "string", description: "Resume this run, or start a new run with this id. Omit to let the harness choose." },
        },
        ["harness"],
      ),
      annotations: ann("Open a harness run", false, true),
    },
    {
      name: "hk_status",
      description: 'Where a run stands, in about 1K tokens: state, current phase and brief, allowed tools, what completes the phase (submission fields and gates), the last gate feedback and a compact case file. Call it after a context compaction or whenever unsure. detail "full" adds the phase instructions and every schema.',
      inputSchema: strict({ run_id: runId, detail: { enum: ["compact", "full"], description: 'Default "compact".' } }, ["run_id"]),
      annotations: ann("Run status", true, true),
    },
    {
      name: "hk_call_tool",
      description: "Run one of the current phase's harness tools (names and schemas in hk_status). The phase's guards apply; the call and its result are journaled.",
      inputSchema: strict({ run_id: runId, tool: { type: "string" }, args: { type: "object", description: "The tool's input." }, request_id: requestId }, ["run_id", "tool", "args", "request_id"]),
      annotations: ann("Call a phase tool", false, false),
    },
    {
      name: "hk_submit",
      description: "Hand in the current phase's output. The server validates it, then runs the phase's gates itself (tests, diff checks). Accepted: the run moves on and the next phase's view is returned. Otherwise the error says what to fix; submit again with a new request_id.",
      inputSchema: strict({ run_id: runId, payload: { type: "object", description: "The submission, matching the phase's submission schema." }, request_id: requestId }, ["run_id", "payload", "request_id"]),
      annotations: ann("Submit the phase output", false, false),
    },
    {
      name: "hk_verify",
      description: "Run the harness's integrity checks now (e.g. protected tests unchanged since they were frozen), whatever tool changed the files.",
      inputSchema: strict({ run_id: runId, request_id: requestId }, ["run_id"]),
      annotations: ann("Verify run integrity", false, true),
    },
    {
      name: "hk_finish",
      description: "Close the run and return its outcome. A run whose last phase was accepted has already succeeded; finishing a run that is still active ends it as abandoned.",
      inputSchema: strict({ run_id: runId, request_id: requestId, reason: { type: "string", description: "Why the run is being abandoned (active runs only)." } }, ["run_id", "request_id"]),
      annotations: ann("Finish the run", false, true),
    },
  ];
}

/** An MCP server over `manager`. Connect it to any transport (stdio, Streamable HTTP, in-memory). */
export function createMcpServer(manager: SessionManager, info: { version?: string } = {}): Server {
  const server = new Server(
    { name: SERVER_NAME, version: info.version ?? "0.1.0" },
    {
      capabilities: { tools: { listChanged: false } },
      instructions:
        "HarnessKit runs a harness (phases, guards, gates) around your work. Start with hk_open; do each phase's work; end each phase with hk_submit, whose gates the server runs itself. After compaction call hk_status (the run id is in .harness/active.json). A run is done only when its state is succeeded.",
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolList(manager) }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    // Every response is redacted: briefs quote issue bodies and sources, errors quote inputs.
    try {
      return redactDeep(await dispatch(manager, req.params.name, args), manager.redact);
    } catch (err) {
      if (err instanceof ToolError) return redactDeep(result({ error: err.message, ...(err.data !== undefined ? { data: err.data } : {}) }, true, err.message), manager.redact);
      throw err;
    }
  });
  return server;
}

async function dispatch(m: SessionManager, name: string, a: Record<string, unknown>): Promise<CallToolResult> {
  const id = () => need(a, "run_id");
  switch (name) {
    case "hk_open": {
      const { session, resumed, notes } = await m.start(need(a, "harness"), a["input"] ?? {}, opt(a, "run_id"));
      return result({ ...fullView(session, m.delegates()), resumed, ...(notes.length ? { notes } : {}) });
    }
    case "hk_status": {
      const detail = a["detail"] === "full" ? "full" : "compact";
      return result(await m.status(id(), detail));
    }
    case "hk_call_tool": {
      const out = await m.callTool(id(), need(a, "tool"), a["args"], need(a, "request_id"));
      return result(out, out.is_error, out.content);
    }
    case "hk_submit": {
      const runId = id();
      const r = await m.submit(runId, a["payload"], need(a, "request_id"));
      if (r.status === "accepted") {
        const next = r.next !== null ? fullView(await m.get(runId), m.delegates()) : undefined;
        return result({ ...r, ...(next ? { next } : {}) });
      }
      const why = r.status === "failed" ? `The run failed: ${r.reason}` : `${r.status === "rejected" ? "Not accepted" : `Gate failed; attempt ${r.attempt} has started`}: ${r.feedback}`;
      return result(r, true, why);
    }
    case "hk_verify": {
      const r = await m.verify(id(), opt(a, "request_id"));
      return result(r, !r.ok, r.ok ? undefined : `Integrity check failed: ${JSON.stringify(r.checks.filter((c) => !c.ok))}. Undo those changes; protected files must stay as they were frozen.`);
    }
    case "hk_finish":
      return result(await m.finish(id(), need(a, "request_id"), opt(a, "reason")));
    default:
      throw new ToolError(`Unknown tool ${name}. HarnessKit tools: ${TOOL_NAMES.join(", ")}.`);
  }
}

function result(data: unknown, isError = false, headline?: string): CallToolResult {
  const json = JSON.stringify(data, null, 2);
  return {
    content: [{ type: "text", text: headline !== undefined ? `${headline}\n\n${json}` : json }],
    structuredContent: data as Record<string, unknown>,
    ...(isError ? { isError: true } : {}),
  };
}

function need(a: Record<string, unknown>, key: string): string {
  const v = a[key];
  if (typeof v !== "string" || v === "") throw new ToolError(`${key} is required (a non-empty string).`);
  return v;
}

function opt(a: Record<string, unknown>, key: string): string | undefined {
  const v = a[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new ToolError(`${key} must be a string.`);
  return v;
}
