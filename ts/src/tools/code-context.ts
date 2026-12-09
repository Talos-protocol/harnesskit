/**
 * The code context tool over the Rust context engine (doc 20): ranked localization, a ranked
 * outline, definitions, relations and source slices, so an agent spends its steps on judgement
 * instead of grep. Read-only and deterministic for a given checkout; the engine re-indexes changed
 * files before each query, so edits made earlier in the run are seen.
 *
 * The engine indexes the sandbox's checkout on the host (`sb.root`). Every tool fails softly (an
 * error result the model can read) if the engine is unavailable, so a harness never breaks because
 * of it.
 */
import { existsSync } from "node:fs";
import { openWorkspace, type ExpandHit, type UnitHit, type Workspace } from "../engine/index.ts";
import type { Sandbox } from "../sandbox/sandbox.ts";
import { toolSpec, type Tool, type ToolOutput } from "../runtime/tool.ts";

const err = (content: string): ToolOutput => ({ content, is_error: true });

/** One engine handle per checkout root, opened on first use and shared by every tool on it. */
const handles = new Map<string, Promise<Workspace>>();

/** The workspace for a checkout root (shared; the engine process stops itself when idle). */
export function codeWorkspace(root: string): Promise<Workspace> {
  let h = handles.get(root);
  if (!h) {
    h = openWorkspace({ root, refreshIntervalMs: 0 });
    h.catch(() => handles.delete(root));
    handles.set(root, h);
  }
  return h;
}

function unitLine(u: UnitHit): string {
  return `${u.path}:${u.start_line}  ${u.kind} ${u.signature}  [${u.id}]`;
}

async function guarded(root: string, fn: (ws: Workspace) => Promise<string>): Promise<ToolOutput> {
  if (!existsSync(root)) return err(`The checkout ${root} is not on this machine, so the code index is unavailable; use code_search and code_view.`);
  try {
    return { content: await fn(await codeWorkspace(root)) };
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    return err(m.includes("unknown unit") ? `${m}. Get ids from code_locate, code_symbol or code_map.` : `Code index error: ${m}`);
  }
}

type CodeIndexInput = {
  command: "locate" | "map" | "symbol" | "expand" | "slice";
  query?: string;
  name?: string;
  id?: string;
  direction?: "in" | "out" | "both";
  edges?: Array<"contains" | "imports" | "calls" | "inherits">;
  hops?: number;
  form?: "signature" | "skeleton" | "body";
  max_tokens?: number;
  budget_tokens?: number;
  limit?: number;
};

const need = (v: unknown, field: string, command: string): string => {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s) throw new Error(`\`${command}\` needs \`${field}\``);
  return s;
};

/**
 * The code context tool for a sandbox: one tool, `code_index`, with five commands, so phases keep
 * their tool count (and stay under the router's deferral threshold).
 */
export function codeContextTools(sb: Pick<Sandbox, "root">): Tool[] {
  const root = sb.root;
  const tool: Tool<CodeIndexInput> = {
    spec: toolSpec({
      name: "code_index",
      description:
        "The repository's code index (functions, methods and classes with their calls, imports and inheritance), kept up to date as files change. " +
        "Use it instead of grepping to find and read code:\n" +
        "- `locate` {query}: rank the files and definitions a task, issue, error or stack trace is about (paste identifiers, paths and tracebacks verbatim). Start here.\n" +
        "- `map` {query, budget_tokens?}: a ranked outline of the relevant files with `line: signature` per definition.\n" +
        "- `symbol` {name}: definitions by name, `Class.method`, dotted module path or unit id.\n" +
        "- `expand` {id, direction?, edges?, hops?}: callers, importers, subclasses and container (`in`) or what it calls, imports and contains (`out`).\n" +
        "- `slice` {id, form?}: one definition as `signature`, `skeleton` or `body` (numbered lines), cheaper than viewing the file.\n" +
        "Ids look like `path::Class.method` and come from locate, map or symbol.",
      input_schema: {
        type: "object",
        properties: {
          command: { type: "string", enum: ["locate", "map", "symbol", "expand", "slice"] },
          query: { type: "string", description: "locate, map: the task or problem in words, with identifiers and paths as written." },
          name: { type: "string", description: "symbol: the name to find." },
          id: { type: "string", description: "expand, slice: a unit id (`path::qualname`)." },
          direction: { type: "string", enum: ["in", "out", "both"], description: "expand. Default both." },
          edges: { type: "array", items: { type: "string", enum: ["contains", "imports", "calls", "inherits"] }, description: "expand: edge kinds (all when omitted)." },
          hops: { type: "integer", minimum: 1, maximum: 3, description: "expand. Default 1." },
          form: { type: "string", enum: ["signature", "skeleton", "body"], description: "slice. Default body." },
          max_tokens: { type: "integer", minimum: 50, maximum: 20000, description: "slice: cut the text to this size." },
          budget_tokens: { type: "integer", minimum: 100, maximum: 8000, description: "map. Default 1200." },
          limit: { type: "integer", minimum: 1, maximum: 50, description: "locate (definitions), symbol, expand: most results." },
        },
        required: ["command"],
        additionalProperties: false,
      },
      annotations: { read_only: true, idempotent: true },
      effect: "pure",
    }),
    run: (input) =>
      guarded(root, async (ws) => {
        const c = input?.command;
        switch (c) {
          case "locate": {
            const r = await ws.code.locate(need(input.query, "query", c), { maxFiles: 10, maxUnits: input.limit ?? 15 });
            if (r.units.length === 0 && r.files.length === 0) return "No indexed code matches.";
            return [
              "Files:",
              ...r.files.map((f, i) => `${String(i + 1).padStart(3)}. ${f.path}${f.is_test ? "  (test)" : ""}`),
              "Definitions:",
              ...r.units.map((u, i) => `${String(i + 1).padStart(3)}. ${unitLine(u)}`),
            ].join("\n");
          }
          case "map": {
            const r = await ws.code.map(need(input.query, "query", c), { budgetTokens: input.budget_tokens ?? 1200 });
            return r.text || "No indexed code matches.";
          }
          case "symbol": {
            const units = await ws.code.symbol(need(input.name, "name", c), { limit: input.limit ?? 10 });
            return units.length ? units.map(unitLine).join("\n") : `No definition named "${input.name}".`;
          }
          case "expand": {
            const hits: ExpandHit[] = await ws.code.expand(need(input.id, "id", c), {
              direction: input.direction ?? "both",
              ...(input.edges?.length ? { edges: input.edges } : {}),
              hops: input.hops ?? 1,
              limit: input.limit ?? 40,
            });
            return hits.length ? hits.map((h) => `${h.edge} ${h.direction} (${h.hops} hop${h.hops === 1 ? "" : "s"})  ${unitLine(h.unit)}`).join("\n") : "No related definitions.";
          }
          case "slice": {
            const r = await ws.code.slice(need(input.id, "id", c), { form: input.form ?? "body", ...(input.max_tokens ? { maxTokens: input.max_tokens } : {}) });
            const lines =
              r.form === "body"
                ? [`${r.path}:${r.start_line}-${r.end_line}`, ...r.text.split("\n").map((l, i) => `${String(r.start_line + i).padStart(6)}  ${l}`)]
                : [r.text];
            if (r.truncated) lines.push("[truncated to max_tokens]");
            if (r.stale) lines.push("[the file changed since it was indexed; line numbers may be off]");
            return lines.join("\n");
          }
          default:
            throw new Error("`command` must be one of locate, map, symbol, expand, slice");
        }
      }),
  };
  return [tool];
}
