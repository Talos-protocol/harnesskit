import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CAPABILITIES_DIR } from "./paths.ts";

/**
 * Cost reporting from dated capability tables. Every `capabilities/*.json` is read
 * and indexed by its `provider` field and any `aliases` (e.g. gemini.json answers
 * for both `gemini:` and `google:` refs).
 */

type Pricing = {
  input_per_mtok: number | null;
  output_per_mtok: number | null;
  cache_read_per_mtok?: number | null;
  /** Cache writes at the provider's default TTL (OpenAI: 30 minutes). */
  cache_write_per_mtok?: number | null;
  /** Anthropic's 5-minute cache-write rate; used when cache_write_per_mtok is absent. */
  cache_write_5m_per_mtok?: number | null;
  tiered_above_tokens?: number;
  as_of?: string;
};
type CapabilityFile = { provider: string; aliases?: string[]; as_of: string; models: Record<string, { pricing?: Pricing }> };

export type TokenUsage = { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number };
export type CostResult = { usd: number | null; as_of: string | null; notes: string[] };

let tables: Map<string, CapabilityFile> | null = null;

/** All capability files, by provider name and alias. */
export function capabilityTables(): Map<string, CapabilityFile> {
  if (tables) return tables;
  tables = new Map();
  if (!existsSync(CAPABILITIES_DIR)) return tables;
  for (const f of readdirSync(CAPABILITIES_DIR).filter((n) => n.endsWith(".json")).sort()) {
    const t = JSON.parse(readFileSync(join(CAPABILITIES_DIR, f), "utf8")) as CapabilityFile;
    const provider = t.provider ?? f.slice(0, -".json".length);
    for (const name of [provider, ...(t.aliases ?? [])]) if (!tables.has(name)) tables.set(name, t);
  }
  return tables;
}

/** USD for one model's usage, or null with the reason when any needed price is unknown. */
export function costOf(modelRef: string, u: TokenUsage): CostResult {
  const i = modelRef.indexOf(":");
  const provider = i < 0 ? "" : modelRef.slice(0, i);
  const id = i < 0 ? modelRef : modelRef.slice(i + 1);
  const t = capabilityTables().get(provider);
  const p = t?.models[id]?.pricing;
  if (!t || !p) return { usd: null, as_of: t?.as_of ?? null, notes: [`no pricing for ${modelRef} in capabilities/*.json`] };
  const notes: string[] = [];
  const write = p.cache_write_per_mtok !== undefined ? p.cache_write_per_mtok : p.cache_write_5m_per_mtok;
  const parts: [number, number | null | undefined, string][] = [
    [u.input_tokens, p.input_per_mtok, "input"],
    [u.output_tokens, p.output_per_mtok, "output"],
    [u.cache_read_tokens, p.cache_read_per_mtok, "cache_read"],
    [u.cache_write_tokens, write, p.cache_write_per_mtok !== undefined ? "cache_write" : "cache_write_5m"],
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
