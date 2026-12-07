import type { Message } from "../core/types.ts";
import type { Tool } from "../runtime/tool.ts";
import { Bm25Index } from "./bm25.ts";
import { defineTool } from "./define.ts";

/**
 * Phase-scoped tool loading (design doc 16 §3.3).
 *
 * A phase allows tools by glob. When the allowed set is small, every tool is
 * loaded. When it exceeds a tool-count or schema-token threshold, the tools
 * are deferred: the model gets `tool.search` (plus any `alwaysLoad` tools),
 * searches the catalog in task words, and the matches are loaded for later
 * turns. Loading many tool definitions up front costs context and lowers
 * tool-selection accuracy; searching keeps both in check.
 *
 * Search is BM25 over name, description and examples: a pure function of the
 * static catalog, so it needs no durable activity. Because a replayed loop
 * returns the journaled `tool.search` result without running it, a resumed
 * phase calls `restore(history)` to rebuild the loaded set from the
 * `tool.search` calls in its history.
 */

export const SEARCH_TOOL = "tool.search";
export const DEFAULT_DEFER_ABOVE = { tools: 10, schemaTokens: 10_000 };

export type ToolRouterOptions = {
  /** Defer when the allowed set has more tools, or more schema tokens, than this. */
  deferAbove?: { tools?: number; schemaTokens?: number };
  /** Globs of tools that stay loaded even when the rest are deferred. */
  alwaysLoad?: string[];
  /** Token counter for schema size. Default: characters / 4. */
  countTokens?: (text: string) => number;
  /** Default number of tools `tool.search` returns. */
  searchLimit?: number;
};

export type ToolHit = { name: string; score: number };

/** The tools of one phase. `loaded` and `deferred` are live: `tool.search` moves tools from one to the other. */
export interface PhaseTools {
  loaded: Tool[];
  deferred: Tool[];
  search?: Tool;
  /** The tools to offer the model on this turn: loaded tools plus `tool.search` when tools are deferred. */
  current(): Tool[];
  isLoaded(name: string): boolean;
  loadedNames(): string[];
  /** Mark deferred tools loaded; returns the tools that were newly loaded. */
  load(names: string[]): Tool[];
  /** Re-apply the `tool.search` calls in `history` (for a resumed or replayed run). */
  restore(history: Message[]): void;
}

const charsOver4 = (s: string) => Math.ceil(s.length / 4);
const byName = (a: Tool, b: Tool) => (a.spec.name < b.spec.name ? -1 : a.spec.name > b.spec.name ? 1 : 0);

/** `*` matches any run of characters, `?` one character; everything else is literal. */
export function matchGlob(glob: string, name: string): boolean {
  const re = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${re}$`).test(name);
}

export class ToolRouter {
  readonly tools: Tool[];
  private readonly opts: ToolRouterOptions;
  private readonly countTokens: (text: string) => number;
  private readonly indexes = new Map<string, Bm25Index>();

  constructor(tools: Tool[], opts: ToolRouterOptions = {}) {
    const seen = new Set<string>();
    for (const t of tools) {
      if (seen.has(t.spec.name)) throw new Error(`duplicate tool name ${t.spec.name}`);
      if (t.spec.name === SEARCH_TOOL) throw new Error(`${SEARCH_TOOL} is provided by the router; do not register it`);
      seen.add(t.spec.name);
    }
    this.tools = [...tools].sort(byName);
    this.opts = opts;
    this.countTokens = opts.countTokens ?? charsOver4;
  }

  /** Estimated tokens the tools' definitions take in a request. */
  schemaTokens(tools: Tool[]): number {
    return tools.reduce((n, t) => n + this.countTokens(JSON.stringify({ name: t.spec.name, description: t.spec.description, input_schema: t.spec.input_schema })), 0);
  }

  allowed(allow: string[]): Tool[] {
    return this.tools.filter((t) => allow.some((g) => matchGlob(g, t.spec.name)));
  }

  /** BM25 over the allowed tools' names (weighted 3x), descriptions and rendered examples. */
  searchCatalog(query: string, allow: string[], k = this.opts.searchLimit ?? 5): ToolHit[] {
    return this.index(allow)
      .search(query, k)
      .map((h) => ({ name: h.id, score: h.score }));
  }

  forPhase(allow: string[]): PhaseTools {
    const allowed = this.allowed(allow);
    const limits = { ...DEFAULT_DEFER_ABOVE, ...this.opts.deferAbove };
    const defer = allowed.length > limits.tools || this.schemaTokens(allowed) > limits.schemaTokens;
    const pinned = (t: Tool) => (this.opts.alwaysLoad ?? []).some((g) => matchGlob(g, t.spec.name));
    const loaded = defer ? allowed.filter(pinned) : [...allowed];
    const deferred = defer ? allowed.filter((t) => !pinned(t)) : [];
    const router = this;

    const phase: PhaseTools = {
      loaded,
      deferred,
      current: () => (phase.search ? [...loaded, phase.search] : [...loaded]),
      isLoaded: (name) => loaded.some((t) => t.spec.name === name),
      loadedNames: () => loaded.map((t) => t.spec.name),
      load(names) {
        const fresh: Tool[] = [];
        for (const name of names) {
          const i = deferred.findIndex((t) => t.spec.name === name);
          if (i < 0) continue;
          fresh.push(...deferred.splice(i, 1));
        }
        loaded.push(...fresh);
        loaded.sort(byName);
        return fresh;
      },
      restore(history) {
        for (const m of history) {
          for (const p of m.parts) {
            if (p.type !== "tool_call" || p.name !== SEARCH_TOOL) continue;
            const input = (p.input ?? {}) as { query?: unknown; limit?: unknown };
            if (typeof input.query !== "string") continue;
            phase.load(router.searchCatalog(input.query, allow, clampLimit(input.limit, router.opts.searchLimit)).map((h) => h.name));
          }
        }
      },
    };
    if (defer) phase.search = searchTool(this, allow, phase);
    return phase;
  }

  private index(allow: string[]): Bm25Index {
    const key = JSON.stringify(allow);
    let idx = this.indexes.get(key);
    if (!idx) {
      idx = new Bm25Index(
        this.allowed(allow).map((t) => ({
          id: t.spec.name,
          fields: [
            { text: t.spec.name.replace(/[._]/g, " "), weight: 3 },
            { text: t.spec.description, weight: 1 },
          ],
        })),
      );
      this.indexes.set(key, idx);
    }
    return idx;
  }
}

function clampLimit(limit: unknown, dflt = 5): number {
  return typeof limit === "number" && Number.isInteger(limit) ? Math.min(10, Math.max(1, limit)) : dflt;
}

function searchTool(router: ToolRouter, allow: string[], phase: PhaseTools): Tool {
  return defineTool<{ query: string; limit?: number }>({
    name: SEARCH_TOOL,
    description:
      `Find tools for a task. ${phase.deferred.length} more tools are available but not loaded. Describe what you want to do in plain words; ` +
      "the best-matching tools are returned with their full definitions and become callable from your next turn.",
    input: {
      type: "object",
      properties: {
        query: { type: "string", description: "The task in plain words, e.g. what you want to read, change or find." },
        limit: { type: "integer", minimum: 1, maximum: 10, description: "How many tools to return (default 5)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    examples: [{ query: "run the failing tests" }, { query: "fetch a web page by url", limit: 3 }],
    effect: "pure",
    redact: false, // tool definitions only; no runtime data passes through
    async run({ query, limit }) {
      const hits = router.searchCatalog(query, allow, clampLimit(limit, undefined));
      if (hits.length === 0) return `No tools match ${JSON.stringify(query)}. Describe the action and its object in other words (e.g. "edit a file", "search the web").`;
      phase.load(hits.map((h) => h.name));
      const specs = hits.map((h) => router.tools.find((t) => t.spec.name === h.name)!.spec);
      return [
        `Found ${hits.length} tool(s) for ${JSON.stringify(query)}. They are loaded and callable from your next turn:`,
        ...specs.map((s) => JSON.stringify({ name: s.name, description: s.description, input_schema: s.input_schema })),
      ].join("\n");
    },
  });
}
