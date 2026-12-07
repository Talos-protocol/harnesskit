import { join } from "node:path";
import { credentialFor, hasCredential, ModelRouter, parseModelRef, type AdapterOptions } from "../adapters/index.ts";
import { defineHarness, type AgentPhase, type Harness, type HarnessSession, type Models } from "../kernel/index.ts";
import { multiHarness, type MultiInput } from "../recipes/multi/index.ts";
import { researchHarness, type ResearchInput } from "../recipes/research/index.ts";
import { sourcesAddTool, WebSourceProvider, SEARCH_PROVIDERS, type Lookup, type WebFetch } from "../recipes/research/web.ts";
import { detectGitHub, GitHubIssueTracker, type Exec, type ExecSync } from "../recipes/triage/github.ts";
import { triageHarness, type Policy, type TriageInput } from "../recipes/triage/index.ts";
import { LocalIssueTracker, type IssueTracker } from "../recipes/triage/tracker.ts";
import type { Tool } from "../runtime/tool.ts";
import { DEFAULT_MODELS } from "./config.ts";
import type { HarnessEntry, PreparedRun, ResourceContext } from "./harnesses.ts";

/**
 * Live resources for the served harnesses (doc 16 §3.9). Each entry's
 * factory runs on every open, new or resumed, and picks real providers from
 * the server's environment and harnesskit.json. Injected transports keep
 * tests off the network.
 */
export type ServeDeps = {
  /** GitHub REST calls. Default `globalThis.fetch`. */
  fetch?: typeof globalThis.fetch;
  /** git / gh processes. */
  exec?: Exec;
  execSync?: ExecSync;
  /** Page fetches for research (default: the SSRF-guarded node client). */
  webFetch?: WebFetch;
  /** Search API calls. */
  searchFetch?: typeof globalThis.fetch;
  lookup?: Lookup;
};

/** The local tracker file, relative to the repository. */
export const LOCAL_ISSUES = ".harnesskit/issues/issues.json";

/* --------------------------------- triage -------------------------------- */

const unit = { type: "number", minimum: 0, maximum: 1 };

export function triageEntry(deps: ServeDeps = {}): HarnessEntry {
  return {
    harness: triageHarness,
    summary: "Bug Triage: fingerprint, dedupe, reproduce, observe, root cause, classify, then label and comment on the issue (GitHub, or .harnesskit/issues/).",
    input: {
      type: "object",
      properties: {
        issue: { type: ["string", "integer"], description: 'The issue to triage: its number (42, "#42"), its GitHub URL, or a local issue id.' },
        policy: {
          type: "object",
          properties: { auto_label: unit, auto_duplicate: unit, ready_for_agent: unit },
          additionalProperties: false,
          description: "Confidence thresholds for acting without a human.",
        },
      },
      required: ["issue"],
      additionalProperties: false,
    },
    async resources(ctx) {
      const stored = ctx.resumed ? (ctx.input as TriageInput) : undefined;
      const raw = ctx.input as { issue: string | number; policy?: Partial<Policy> };
      const ref = stored ? stored.issue.id : String(raw.issue).trim().replace(/^#/, "");
      const notes: string[] = [];
      const gh = await detectGitHub({
        root: ctx.root,
        env: ctx.env,
        ...(ctx.config.github?.repo ? { repo: ctx.config.github.repo } : {}),
        ...(deps.exec ? { exec: deps.exec } : {}),
        ...(deps.execSync ? { execSync: deps.execSync } : {}),
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
      });
      let tracker: IssueTracker;
      let issue = stored?.issue;
      if (gh.ok) {
        const t = await GitHubIssueTracker.open({ repo: gh.repo, transport: gh.transport, issue: stored ? stored.issue.id : raw.issue });
        tracker = t;
        issue ??= t.get(t.issueId);
        notes.push(`Issue tracker: GitHub ${t.slug} (credentials: ${gh.auth === "token" ? "GITHUB_TOKEN/GH_TOKEN" : "the gh CLI login"}). The act phase sets labels on issue #${t.issueId} and posts one triage comment.`);
      } else {
        tracker = new LocalIssueTracker(join(ctx.root, LOCAL_ISSUES));
        if (!stored) {
          issue = tracker.get(ref);
          if (!issue) {
            throw new Error(
              `Issue ${ref} is not in ${LOCAL_ISSUES}, and GitHub cannot be used (${gh.reason}). Fix GitHub access, or add the issue to ${LOCAL_ISSUES} as {"issues":[{"id":"${ref}","title":"…","body":"…","labels":[],"state":"open"}]}.`,
            );
          }
        }
        notes.push(`Issue tracker: LocalIssueTracker over ${LOCAL_ISSUES}, because ${gh.reason}. Labels and the triage comment are written to that file, not to GitHub.`);
      }
      notes.push("Observability: none configured, so the observe phase has no metrics, logs or deploy history to query.");
      const input: TriageInput | undefined = stored ? undefined : { issue: issue!, ...(raw.policy ? { policy: raw.policy } : {}) };
      return { resources: { tracker, obs: undefined }, ...(input ? { input } : {}), notes };
    },
  };
}

/* -------------------------------- research ------------------------------- */

const NO_RESULTS = /^No results\./;

/** web_search in host mode: an empty result tells the host how to supply sources. */
function hostAwareSearch(tool: Tool, web: WebSourceProvider): Tool {
  return {
    ...tool,
    async run(input, ctx) {
      const out = await tool.run(input, ctx);
      if (!out.is_error && NO_RESULTS.test(out.content) && web.searchStatus().mode === "host") {
        return {
          content: `No sources yet. This server has no search API key (${SEARCH_PROVIDERS.map((p) => p.env).join(", ")}). Search with your own web search tool, then call sources_add for each result you want to use; web_search then returns them.`,
        };
      }
      return out;
    },
  };
}

/** The research recipe with `sources_add` in its research phase (the host hands in its own search results). */
export function servedResearchHarness(): Harness {
  const spec = researchHarness.spec;
  const phase = spec.phases["research"] as AgentPhase;
  return defineHarness({
    ...spec,
    phases: {
      ...spec.phases,
      research: {
        ...phase,
        tools: (s) => {
          const base = phase.tools?.(s) ?? [];
          const web = s.resource<unknown>("sources");
          if (!(web instanceof WebSourceProvider)) return base;
          return [...base.map((t) => (t.spec.name === "web_search" ? hostAwareSearch(t, web) : t)), sourcesAddTool(web)];
        },
      },
    },
  });
}

/** Rebuild the host-supplied pool from the journal: `sources_add` results replay without running. */
function restoreHostSources(session: HarnessSession, web: WebSourceProvider): void {
  const calls = new Map<string, { url?: unknown; snippet?: unknown }>();
  for (const e of session.events()) {
    const d = e.data as Record<string, unknown>;
    if (e.type === "tool.call" && d["name"] === "sources_add") calls.set(String(d["call_id"]), (d["input"] ?? {}) as { url?: unknown; snippet?: unknown });
    else if (e.type === "tool.result" && d["is_error"] === false && calls.has(String(d["call_id"]))) {
      const input = calls.get(String(d["call_id"]))!;
      const content = String(d["content"] ?? "");
      if (typeof input.url !== "string" || !content.startsWith("Added: ")) continue;
      web.host.add({ url: input.url, title: content.slice(7).split("\n")[0]!, snippet: typeof input.snippet === "string" ? input.snippet : "" });
    }
  }
}

export function researchEntry(deps: ServeDeps = {}): HarnessEntry {
  return {
    harness: servedResearchHarness(),
    summary: "Deep Research: scope → plan → research waves → write, where every claim needs a verbatim quote the server re-reads from the source.",
    input: {
      type: "object",
      properties: {
        question: { type: "string", minLength: 3, description: "The research question, as the user asked it." },
        today: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Today's date (YYYY-MM-DD). Default: the server's clock." },
      },
      required: ["question"],
      additionalProperties: false,
    },
    resources(ctx): PreparedRun {
      const web = new WebSourceProvider({
        env: ctx.env,
        ...(ctx.config.search?.order ? { searchOrder: ctx.config.search.order } : {}),
        ...(deps.webFetch ? { fetch: deps.webFetch } : {}),
        ...(deps.searchFetch ? { searchFetch: deps.searchFetch } : {}),
        ...(deps.lookup ? { lookup: deps.lookup } : {}),
      });
      const st = web.searchStatus();
      const notes =
        st.mode === "host"
          ? [
              `Search: host mode. No search API key is set (${SEARCH_PROVIDERS.map((p) => p.env).join(", ")}), so search with your own web search tool and hand each result to the server with hk_call_tool(run_id, "sources_add", {url, title, snippet}) during a research phase. The server fetches every URL itself, and quotes are checked against what it read.`,
            ]
          : [`Search: ${st.chain.join(" → ")} (first that answers wins). You can also add results you find yourself with sources_add.`];
      notes.push("Fetching: http(s) only; private, loopback and link-local addresses are refused, including through redirects.");
      return {
        resources: { sources: web },
        ...(ctx.resumed ? {} : { input: ctx.input as ResearchInput }),
        notes,
        ready: (session) => restoreHostSources(session, web),
      };
    },
  };
}

/* ---------------------------------- multi -------------------------------- */

export function multiEntry(): HarnessEntry {
  return {
    harness: multiHarness,
    summary: "Multi-Agent Orchestration: decompose a goal into a task DAG, run a Coding Agent per task in its own worktree (server-side, with your configured models), merge behind gates.",
    input: {
      type: "object",
      properties: {
        goal: { type: "string", minLength: 3, description: "The goal, as the user stated it." },
        maxAttempts: { type: "integer", minimum: 1, maximum: 5, description: "Attempts per task (default 2)." },
        taskProfile: { enum: ["fast", "standard", "elite"] },
      },
      required: ["goal"],
      additionalProperties: false,
    },
    async resources(ctx) {
      const stored = ctx.resumed ? (ctx.input as MultiInput) : undefined;
      const models: Models = stored?.models ?? {
        main: ctx.config.models?.main ?? DEFAULT_MODELS.main,
        reviewer: ctx.config.models?.reviewer ?? DEFAULT_MODELS.reviewer,
        worker: ctx.config.models?.worker ?? DEFAULT_MODELS.worker,
      };
      const source = ctx.config.models ? "harnesskit.json" : "the defaults (no models in harnesskit.json)";
      const openaiCompatible = ctx.config.openaiCompatible as AdapterOptions["openaiCompatible"];
      const refs = [...new Set([models.main, models.reviewer, models.worker].filter((r): r is string => !!r))];
      const missing: string[] = [];
      const used: string[] = [];
      for (const ref of refs) {
        try {
          parseModelRef(ref);
        } catch (err) {
          throw new Error(`multi cannot use model "${ref}" from ${source}: ${err instanceof Error ? err.message : String(err)} Fix "models" in harnesskit.json.`);
        }
        const cred = await credentialFor(ref, openaiCompatible ? { openaiCompatible } : {});
        if (!hasCredential(cred, ctx.env)) missing.push(`${ref} needs ${cred.envVars.join(" or ")}`);
        else used.push(`${ref} (${cred.envVars.find((v) => ctx.env[v]) ?? "no key needed"})`);
      }
      if (missing.length) {
        throw new Error(
          `multi runs a Coding Agent per task on the server, so it needs model credentials the HarnessKit MCP server can use: ${missing.join("; ")}. Fix: set the key in the environment the MCP server runs in (the "env" of the harnesskit entry in your host's MCP config, or your shell before starting it), or point "models" in harnesskit.json at a provider you have a key for. Models come from ${source}.`,
        );
      }
      const adapter = new ModelRouter({ env: ctx.env, ...(openaiCompatible ? { openaiCompatible } : {}) });
      const raw = ctx.input as { goal: string; maxAttempts?: number; taskProfile?: MultiInput["taskProfile"] };
      const input: MultiInput | undefined = stored ? undefined : { goal: raw.goal, models, ...(raw.maxAttempts !== undefined ? { maxAttempts: raw.maxAttempts } : {}), ...(raw.taskProfile !== undefined ? { taskProfile: raw.taskProfile } : {}) };
      return {
        resources: { adapter, taskAdapter: undefined, workerAdapter: undefined },
        ...(input ? { input } : {}),
        notes: [`Models from ${source}: ${used.join(", ")}. Task agents run on the server with these models; you drive decompose and supervise.`],
      };
    },
  };
}
