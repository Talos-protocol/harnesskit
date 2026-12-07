import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CAPABILITIES_DIR } from "./paths.ts";

/** Cost reporting from dated capability tables (`capabilities/<provider>.json`). */

type Pricing = {
  input_per_mtok: number | null;
  output_per_mtok: number | null;
  cache_read_per_mtok?: number | null;
  cache_write_5m_per_mtok?: number | null;
  tiered_above_tokens?: number;
  as_of?: string;
};
type CapabilityFile = { as_of: string; models: Record<string, { pricing?: Pricing }> };

export type TokenUsage = { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number };
export type CostResult = { usd: number | null; as_of: string | null; notes: string[] };

const cache = new Map<string, CapabilityFile | null>();

function table(provider: string): CapabilityFile | null {
  if (!cache.has(provider)) {
    const p = join(CAPABILITIES_DIR, `${provider}.json`);
    cache.set(provider, existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as CapabilityFile) : null);
  }
  return cache.get(provider)!;
}

/** USD for one model's usage, or null with the reason when any needed price is unknown. */
export function costOf(modelRef: string, u: TokenUsage): CostResult {
  const i = modelRef.indexOf(":");
  const provider = i < 0 ? "" : modelRef.slice(0, i);
  const id = i < 0 ? modelRef : modelRef.slice(i + 1);
  const t = table(provider);
  const p = t?.models[id]?.pricing;
  if (!t || !p) return { usd: null, as_of: t?.as_of ?? null, notes: [`no pricing for ${modelRef} in capabilities/${provider}.json`] };
  const notes: string[] = [];
  const parts: [number, number | null | undefined, string][] = [
    [u.input_tokens, p.input_per_mtok, "input"],
    [u.output_tokens, p.output_per_mtok, "output"],
    [u.cache_read_tokens, p.cache_read_per_mtok, "cache_read"],
    [u.cache_write_tokens, p.cache_write_5m_per_mtok, "cache_write_5m"],
  ];
  let usd = 0;
  for (const [tokens, price, name] of parts) {
    if (tokens === 0) continue;
    if (price === null || price === undefined) {
      notes.push(`${name} price for ${id} is not recorded; cost not computed`);
      return { usd: null, as_of: p.as_of ?? t.as_of, notes };
    }
    usd += (tokens / 1e6) * price;
  }
  if (p.tiered_above_tokens) notes.push(`${id} is priced higher above ${p.tiered_above_tokens} prompt tokens; base rate used`);
  return { usd: Math.round(usd * 1e6) / 1e6, as_of: p.as_of ?? t.as_of, notes };
}
