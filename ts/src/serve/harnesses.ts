import type { Harness, HarnessSession, JsonSchema } from "../kernel/index.ts";
import { codingHarness } from "../recipes/coding/index.ts";
import type { ServeConfig } from "./config.ts";
import { multiEntry, researchEntry, triageEntry } from "./resources.ts";

/** What a harness's resource factory gets. */
export type ResourceContext = {
  /** The repository this server serves. */
  root: string;
  /** Where keys and settings come from (the server's environment). Never persisted. */
  env: Record<string, string | undefined>;
  /** harnesskit.json (models, openaiCompatible) plus embedder settings. */
  config: ServeConfig;
  /** New run: the `hk_open` input (validated against the entry's schema). Resume: the stored harness input. */
  input: unknown;
  resumed: boolean;
};

/** What a factory returns. */
export type PreparedRun = {
  /** Live objects for `HarnessSession.open({ resources })` (a tracker, a source provider, adapters). */
  resources?: Record<string, unknown>;
  /** New runs only: the harness input to store, when it differs from the `hk_open` input (an issue number becomes the issue). */
  input?: unknown;
  /** Shown in `hk_open`'s result: which provider was chosen and why, what is missing. */
  notes?: string[];
  /** Called once the session is open (e.g. rebuild state the journal holds but the resource does not). */
  ready?: (session: HarnessSession) => void;
};

/**
 * The serve package's harness registry (doc 16 §3.9): name → `Harness`, plus
 * what `hk_open` needs to describe and validate the run input. Only kernel
 * harnesses (defineHarness) can be served: HarnessSession drives them.
 */
export type HarnessEntry = {
  harness: Harness;
  /** One line for `hk_open`'s description and for errors. */
  summary: string;
  /** JSON Schema of the `input` that `hk_open` takes for a new run. */
  input: JsonSchema;
  /**
   * Build the run's live resources, on every open (new or resumed: resources
   * are not persisted). Throw an Error whose message names the fix when the
   * harness cannot run here (no credentials, issue not found).
   */
  resources?: (ctx: ResourceContext) => PreparedRun | Promise<PreparedRun>;
};

/** Where the server looks harnesses up. Tests and embedders pass their own. */
export type HarnessLookup = {
  get(name: string): HarnessEntry | undefined;
  names(): string[];
};

const REGISTRY = new Map<string, HarnessEntry>();

/** Register (or replace) a served harness. */
export function registerHarness(name: string, entry: HarnessEntry): void {
  if (!/^[a-z][\w-]*$/.test(name)) throw new Error(`registerHarness: invalid name ${JSON.stringify(name)}`);
  REGISTRY.set(name, entry);
}

/** The default registry. */
export const harnesses: HarnessLookup = {
  get: (name) => REGISTRY.get(name),
  names: () => [...REGISTRY.keys()],
};

const str = { type: "string" };

registerHarness("coding", {
  harness: codingHarness,
  summary: "Coding Agent: intake → spec test → localize → implement → review → commit, gated by real test runs.",
  input: {
    type: "object",
    properties: {
      task: { ...str, description: "The task, as the user stated it." },
      mode: { enum: ["interactive", "autonomous"] },
      commands: { type: "object", properties: { test: str, lint: str }, additionalProperties: false, description: "Override the detected test and lint commands." },
      maxVerifyAttempts: { type: "integer", minimum: 1 },
      reviewRounds: { type: "integer", minimum: 0 },
      commit: { type: "boolean", description: "Commit the result (default true)." },
      gitHooks: { enum: ["run", "skip"] },
      strategy: { enum: ["pipeline", "adaptive"], description: "adaptive: one continuous solve phase checked by outcome (tests mapped to requirements); pipeline (default): intake, specify, localize, implement, review." },
      stopAfter: { enum: ["specify"], description: "Stop once the failing spec test is accepted: reproduce only, no fix or commit." },
    },
    required: ["task"],
    additionalProperties: false,
  },
});

// Live resources per harness (serve/resources.ts): GitHub or local issues, the web, model adapters.
registerHarness("triage", triageEntry());
registerHarness("research", researchEntry());
registerHarness("multi", multiEntry());
