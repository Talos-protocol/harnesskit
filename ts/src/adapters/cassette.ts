import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { canonicalize, hash } from "../core/jcs.ts";
import type { ModelAdapter, StepRequest, StepResult } from "../core/types.ts";

/**
 * Record / replay model I/O keyed by the canonical request hash (design doc 03 §6).
 * Cassettes hold normalized data only, so one recording serves all three languages.
 */
export type CassetteMode = "live" | "record" | "replay";
type Entry = { request_hash: string; request: StepRequest; result: StepResult };

export class CassetteMissError extends Error {
  constructor(hashValue: string, closest: string | undefined) {
    super(`cassette miss for request ${hashValue}${closest ? `; closest recorded request differs at: ${closest}` : ""}`);
    this.name = "CassetteMissError";
  }
}

export class CassetteAdapter implements ModelAdapter {
  readonly provider: string;
  private readonly entries = new Map<string, Entry>();

  private readonly inner: ModelAdapter | null;
  private readonly path: string;
  private readonly mode: CassetteMode;

  constructor(inner: ModelAdapter | null, path: string, mode: CassetteMode) {
    this.inner = inner;
    this.path = path;
    this.mode = mode;
    this.provider = inner?.provider ?? "cassette";
    if (existsSync(path)) {
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line.trim()) continue;
        const e = JSON.parse(line) as Entry;
        this.entries.set(e.request_hash, e);
      }
    }
  }

  async step(req: StepRequest): Promise<StepResult> {
    const h = hash(req);
    if (this.mode !== "live") {
      const hit = this.entries.get(h);
      if (hit) return structuredClone(hit.result);
      if (this.mode === "replay") throw new CassetteMissError(h, this.closestDiff(req));
    }
    if (!this.inner) throw new Error("CassetteAdapter: no inner adapter for live/record mode");
    const result = await this.inner.step(req);
    if (this.mode === "record") {
      // Store a snapshot (the loop appends to req.messages after this call), and hand
      // back the canonical form replay will return, so a recorded run and its replay
      // see byte-identical results (key order included) and request the same hashes.
      const entry: Entry = { request_hash: h, request: JSON.parse(canonicalize(req)) as StepRequest, result: JSON.parse(canonicalize(result)) as StepResult };
      this.entries.set(h, entry);
      mkdirSync(dirname(this.path), { recursive: true });
      writeFileSync(this.path, [...this.entries.values()].map((e) => canonicalize(e)).join("\n") + "\n");
      return structuredClone(entry.result);
    }
    return result;
  }

  private closestDiff(req: StepRequest): string | undefined {
    let best: { score: number; field: string } | undefined;
    for (const e of this.entries.values()) {
      const fields = Object.keys({ ...e.request, ...req }) as (keyof StepRequest)[];
      const differing = fields.filter((f) => canonicalize(e.request[f] ?? null) !== canonicalize(req[f] ?? null));
      if (!best || differing.length < best.score) best = { score: differing.length, field: differing.join(", ") };
    }
    return best?.field;
  }
}
