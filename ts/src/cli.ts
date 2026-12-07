import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { AnthropicAdapter } from "./adapters/anthropic.ts";
import { CassetteAdapter, type CassetteMode } from "./adapters/cassette.ts";
import type { ModelAdapter } from "./core/types.ts";
import type { Profile } from "./harnesses/common.ts";

/**
 * harnesskit CLI (TypeScript reference).
 *
 *   harnesskit run coding --repo <dir> --task "<text>" [--model anthropic:claude-opus-5-5]
 *                         [--reviewer <model>] [--profile standard] [--run-id <id>]
 *                         [--cassette <file> --cassette-mode record|replay]
 *   harnesskit run triage --issue <issue.json> --tracker <tracker.json> --repo <dir> [--observability <fixture.json>]
 *   harnesskit run research --question "<text>" --sources <corpus.json> [--workdir <dir>]
 *   harnesskit run multi --repo <dir> --goal "<text>"
 *
 * Re-running the same command with the same --run-id resumes a crashed or
 * interrupted run from its journal.
 */
const [cmd, harness, ...rest] = process.argv.slice(2);
const { values: v } = parseArgs({
  args: rest,
  options: {
    repo: { type: "string", default: "." },
    task: { type: "string" },
    goal: { type: "string" },
    question: { type: "string" },
    sources: { type: "string" },
    "task-file": { type: "string" },
    issue: { type: "string" },
    tracker: { type: "string" },
    observability: { type: "string" },
    model: { type: "string", default: "anthropic:claude-opus-5-5" },
    reviewer: { type: "string", default: "anthropic:claude-sonnet-5-5" },
    worker: { type: "string", default: "anthropic:claude-haiku-5-5" },
    profile: { type: "string", default: "standard" },
    "run-id": { type: "string" },
    cassette: { type: "string" },
    "cassette-mode": { type: "string", default: "record" },
    "no-commit": { type: "boolean", default: false },
  },
});

function adapterFor(model: string): ModelAdapter {
  const provider = model.split(":")[0];
  let inner: ModelAdapter | null;
  if (provider === "anthropic") inner = v["cassette-mode"] === "replay" ? null : new AnthropicAdapter();
  else throw new Error(`no adapter for provider "${provider}" yet (available: anthropic)`);
  return v.cassette ? new CassetteAdapter(inner, resolve(v.cassette), v["cassette-mode"] as CassetteMode) : inner!;
}

if (cmd !== "run" || !harness) {
  console.error("usage: harnesskit run <coding|triage|research|multi> [options]");
  process.exit(2);
}

if (harness === "coding") {
  const { runCodingAgent } = await import("./harnesses/coding/index.ts");
  const task = v.task ?? (v["task-file"] ? readFileSync(v["task-file"], "utf8") : undefined);
  if (!task) throw new Error("--task or --task-file is required");
  const out = await runCodingAgent({
    repo: resolve(v.repo!),
    task,
    models: { main: v.model!, reviewer: v.reviewer! },
    adapter: adapterFor(v.model!),
    reviewerAdapter: adapterFor(v.reviewer!),
    profile: v.profile as Profile,
    commit: !v["no-commit"],
    ...(v["run-id"] ? { runId: v["run-id"] } : {}),
  });
  report(out.outcome, out.reason, out.runDir, out.commits.length ? `commits: ${out.commits.join(", ")}` : "");
} else if (harness === "triage") {
  const { runTriageAgent } = await import("./harnesses/triage/index.ts");
  if (!v.issue || !v.tracker) throw new Error("--issue and --tracker are required");
  const out = await runTriageAgent({
    repo: resolve(v.repo!),
    issue: JSON.parse(readFileSync(v.issue, "utf8")),
    trackerPath: resolve(v.tracker),
    ...(v.observability ? { observabilityFixture: resolve(v.observability) } : {}),
    models: { main: v.model!, worker: v.worker! },
    adapter: adapterFor(v.model!),
    workerAdapter: adapterFor(v.worker!),
    profile: v.profile as Profile,
    ...(v["run-id"] ? { runId: v["run-id"] } : {}),
  });
  report(out.outcome, out.reason, out.runDir, out.decision ? `decision: ${JSON.stringify(out.decision)}` : "");
} else if (harness === "research") {
  const { runResearchAgent } = await import("./harnesses/research/index.ts");
  const { FixtureSources } = await import("./harnesses/research/sources.ts");
  if (!v.question || !v.sources) throw new Error("--question and --sources are required (live web search providers are not built yet)");
  const out = await runResearchAgent({
    workdir: resolve(v.repo!),
    question: v.question,
    sources: new FixtureSources(resolve(v.sources)),
    models: { main: v.model!, worker: v.worker! },
    adapter: adapterFor(v.model!),
    workerAdapter: adapterFor(v.worker!),
    profile: v.profile as Profile,
    ...(v["run-id"] ? { runId: v["run-id"] } : {}),
  });
  if (out.report) console.log(out.report);
  report(out.outcome, out.reason, out.runDir, "");
} else if (harness === "multi") {
  const { runMultiAgent } = await import("./harnesses/multi/index.ts");
  if (!v.goal) throw new Error("--goal is required");
  const out = await runMultiAgent({
    repo: resolve(v.repo!),
    goal: v.goal,
    models: { main: v.model!, reviewer: v.reviewer!, worker: v.worker! },
    adapter: adapterFor(v.model!),
    workerAdapter: adapterFor(v.worker!),
    taskProfile: v.profile as Profile,
    ...(v["run-id"] ? { runId: v["run-id"] } : {}),
  });
  report(out.outcome, out.reason, out.runDir, out.integrationBranch ? `integration branch: ${out.integrationBranch}` : "");
} else {
  console.error(`unknown harness ${harness}`);
  process.exit(2);
}

function report(outcome: string, reason: string | undefined, runDir: string, extra: string) {
  console.log(`outcome: ${outcome}${reason ? ` (${reason})` : ""}`);
  console.log(`run: ${runDir}`);
  console.log(`journal: ${join(runDir, "journal.jsonl")}`);
  if (extra) console.log(extra);
  process.exit(outcome === "success" ? 0 : outcome === "crashed" ? 75 : outcome === "suspended" ? 76 : 1);
}
