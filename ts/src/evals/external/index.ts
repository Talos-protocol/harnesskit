import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EVALS_DIR, repoRel } from "../paths.ts";
import type { Benchmark } from "../lift/types.ts";
import { BrowseCompPlus } from "./browsecomp.ts";
import { ResearchBenchmark, TriageBenchmark } from "./process-bench.ts";
import { AiderPolyglotPython, ClassEval, MusiqueAns, SweBenchLiteLoc } from "./public-bench.ts";
import { SuiteBenchmark } from "./suite-bench.ts";
import { SwtBenchLite } from "./swtbench.ts";

/**
 * Public benchmark adapters. Each wraps the benchmark's OFFICIAL task loader and
 * grader (installed by evals/external/<bench>/setup.sh); none reimplements a grader.
 */
export const BENCHMARKS: Record<string, () => Benchmark> = {
  "swt-bench-lite": () => new SwtBenchLite(),
  "browsecomp-plus": () => new BrowseCompPlus(),
  // Our own suite, served for host-agent lift runs (internal, not a public benchmark).
  "hk-coding-tasks": () => new SuiteBenchmark("coding-tasks"),
  "hk-triage-labelled": () => new TriageBenchmark("triage-labelled"),
  "hk-research-qa": () => new ResearchBenchmark("research-qa"),
  "aider-polyglot-python": () => new AiderPolyglotPython(),
  "swe-bench-lite-loc": () => new SweBenchLiteLoc(),
  "musique-ans": () => new MusiqueAns(),
  "musique-ans-200": () => new MusiqueAns(200),
  "musique-ans-400": () => new MusiqueAns(400),
  classeval: () => new ClassEval(),
};

export const EXTERNAL_DIR = join(EVALS_DIR, "external");

/** A committed sanity result (oracle / wiring check) under evals/external/<bench>/results/. */
export type ExternalSanity = { benchmark: string; kind: string; is_sanity: true; file: string; date?: string; summary: Record<string, unknown> };

export function externalSanityResults(): ExternalSanity[] {
  const out: ExternalSanity[] = [];
  if (!existsSync(EXTERNAL_DIR)) return out;
  for (const bench of readdirSync(EXTERNAL_DIR).sort()) {
    const dir = join(EXTERNAL_DIR, bench, "results");
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
      try {
        const j = JSON.parse(readFileSync(join(dir, f), "utf8")) as Record<string, unknown>;
        const { instances: _i, ...summary } = j;
        out.push({ benchmark: String(j["benchmark"] ?? bench), kind: String(j["kind"] ?? "sanity"), is_sanity: true, file: repoRel(join(dir, f)), ...(j["date"] ? { date: String(j["date"]) } : {}), summary });
      } catch {
        /* skip unreadable */
      }
    }
  }
  return out;
}

export { BrowseCompPlus } from "./browsecomp.ts";
export { SwtBenchLite } from "./swtbench.ts";
