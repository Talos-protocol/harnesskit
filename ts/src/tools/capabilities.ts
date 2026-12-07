import type { Effect } from "../core/types.ts";
import type { Tool, ToolOutput } from "../runtime/tool.ts";
import { defineTool, ToolError, type JsonSchema } from "./define.ts";

/**
 * Capability providers (design doc 16 §3.3): ask for the task, not the tool.
 *
 * A capability ("web.search", "page.fetch") has several providers. A harness
 * asks for the capability under a policy and gets an explicit, ordered chain:
 *
 *   1. the user's own configured providers, in the user's order;
 *   2. then the lowest `costUsd` (unset = 0);
 *   3. then the highest `priority` (unset = 0);
 *   4. then provider id, so the order is total and deterministic.
 *
 * Providers whose key is missing, that cost more than the cap, or that the
 * policy denies are left out and reported in `skipped` with the reason.
 * `call` walks the chain and falls back to the next provider on failure.
 */

export type ProviderOptions = {
  costUsd?: number;
  /** Higher wins among providers of equal cost. */
  priority?: number;
  /** Environment variable(s) the provider needs; it is skipped when any is unset or empty. */
  requiresKey?: string | string[];
};

export type CapabilityPolicy = {
  /** Provider ids the user configured, best first. They win over cost and priority. */
  configured?: string[];
  /** Provider ids never to use. */
  deny?: string[];
  /** Leave out providers that cost more than this per call. */
  maxCostUsd?: number;
  /** Where keys are looked up. Default: `process.env`. */
  env?: Record<string, string | undefined>;
};

export type Registered<P> = { id: string; provider: P; costUsd: number; priority: number; requiresKey: string[] };
export type Skipped = { id: string; reason: string };
/** The ordered fallback chain for a capability, and the providers left out with why. */
export type Resolution<P> = { capability: string; chain: Registered<P>[]; skipped: Skipped[] };
export type Attempt = { id: string; ok: boolean; error?: string };

export class CapabilityRegistry<P = { id: string }> {
  private readonly byCapability = new Map<string, Map<string, Registered<P>>>();
  private readonly idOf: (p: P) => string;

  constructor(opts: { idOf?: (provider: P) => string } = {}) {
    this.idOf = opts.idOf ?? ((p) => String((p as { id?: unknown }).id));
  }

  /** Add a provider for a capability. Registering the same id again replaces it. */
  registerProvider(capability: string, provider: P, opts: ProviderOptions = {}): void {
    const id = this.idOf(provider);
    if (!id || id === "undefined") throw new Error(`provider for ${capability} has no id; pass idOf to the registry`);
    let providers = this.byCapability.get(capability);
    if (!providers) this.byCapability.set(capability, (providers = new Map()));
    const keys = opts.requiresKey === undefined ? [] : Array.isArray(opts.requiresKey) ? opts.requiresKey : [opts.requiresKey];
    providers.set(id, { id, provider, costUsd: opts.costUsd ?? 0, priority: opts.priority ?? 0, requiresKey: keys });
  }

  capabilities(): string[] {
    return [...this.byCapability.keys()].sort();
  }

  resolve(capability: string, policy: CapabilityPolicy = {}): Resolution<P> {
    const env = policy.env ?? process.env;
    const all = [...(this.byCapability.get(capability)?.values() ?? [])].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const usable: Registered<P>[] = [];
    const skipped: Skipped[] = [];
    for (const r of all) {
      const missing = r.requiresKey.find((k) => !env[k]);
      if (policy.deny?.includes(r.id)) skipped.push({ id: r.id, reason: "denied by policy" });
      else if (missing) skipped.push({ id: r.id, reason: `missing key ${missing}` });
      else if (policy.maxCostUsd !== undefined && r.costUsd > policy.maxCostUsd) skipped.push({ id: r.id, reason: `costs $${r.costUsd} per call, above the $${policy.maxCostUsd} cap` });
      else usable.push(r);
    }
    const configured = policy.configured ?? [];
    const rank = (r: Registered<P>) => {
      const i = configured.indexOf(r.id);
      return i < 0 ? configured.length : i;
    };
    usable.sort((a, b) => rank(a) - rank(b) || a.costUsd - b.costUsd || b.priority - a.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { capability, chain: usable, skipped };
  }

  /**
   * Run `invoke` on each provider in the resolved chain until one succeeds.
   * A provider fails by throwing. Throws when every provider failed or none was usable.
   */
  async call<T>(capability: string, policy: CapabilityPolicy, invoke: (provider: P) => Promise<T>): Promise<{ value: T; provider: Registered<P>; attempts: Attempt[] }> {
    const { chain, skipped } = this.resolve(capability, policy);
    const attempts: Attempt[] = [];
    for (const r of chain) {
      try {
        const value = await invoke(r.provider);
        attempts.push({ id: r.id, ok: true });
        return { value, provider: r, attempts };
      } catch (err) {
        attempts.push({ id: r.id, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
    const failed = attempts.length ? `every provider failed (${attempts.map((a) => `${a.id}: ${a.error}`).join("; ")})` : "no provider available";
    const skip = skipped.length ? `; skipped ${skipped.map((s) => `${s.id} (${s.reason})`).join(", ")}` : "";
    throw new CapabilityError(capability, `${capability}: ${failed}${skip}`, attempts, skipped);
  }
}

export class CapabilityError extends Error {
  readonly capability: string;
  readonly attempts: Attempt[];
  readonly skipped: Skipped[];
  constructor(capability: string, message: string, attempts: Attempt[], skipped: Skipped[]) {
    super(message);
    this.name = "CapabilityError";
    this.capability = capability;
    this.attempts = attempts;
    this.skipped = skipped;
  }
}

/**
 * One task-named tool (named after the capability) whose providers are tools.
 * An `is_error` output or a throw counts as a failure and falls back to the next provider.
 */
export function capabilityTool<I>(
  registry: CapabilityRegistry<Tool<I>>,
  capability: string,
  init: { description: string; input: JsonSchema; examples?: I[]; effect: Effect; policy: CapabilityPolicy; name?: string },
): Tool<I> {
  return defineTool<I>({
    name: init.name ?? capability.replace(/\./g, "_"),
    description: init.description,
    input: init.input,
    ...(init.examples ? { examples: init.examples } : {}),
    effect: init.effect,
    async run(input, ctx) {
      try {
        const { value } = await registry.call(capability, init.policy, async (tool): Promise<ToolOutput> => {
          const out = await tool.run(input, ctx);
          if (out.is_error) throw new Error(out.content.split("\n")[0]);
          return out;
        });
        return value;
      } catch (err) {
        if (!(err instanceof CapabilityError)) throw err;
        throw new ToolError(
          `No provider for ${capability} succeeded: ${err.message.slice(capability.length + 2)}.`,
          err.skipped.some((s) => s.reason.startsWith("missing key"))
            ? `Retry later, or ask the user to configure a provider key (${err.skipped.filter((s) => s.reason.startsWith("missing key")).map((s) => s.reason.slice(12)).join(", ")}).`
            : "Retry later with a simpler input, or continue without this capability and say so.",
        );
      }
    },
  });
}
