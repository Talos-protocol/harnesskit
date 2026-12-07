import type { Harness, JsonSchema } from "../kernel/index.ts";
import { codingHarness } from "../recipes/coding/index.ts";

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
    },
    required: ["task"],
    additionalProperties: false,
  },
});

/*
 * INTEGRATION SLOTS: triage, research and multi are being ported to the
 * kernel (doc 15 §8). When a recipe exports a kernel Harness from
 * ts/src/recipes/<name>/index.ts, register it here, e.g.:
 *
 *   import { triageHarness } from "../recipes/triage/index.ts";
 *   registerHarness("triage", { harness: triageHarness, summary: "...", input: { ... } });
 *
 * INTEGRATION SLOT: triage
 * INTEGRATION SLOT: research
 * INTEGRATION SLOT: multi
 */
