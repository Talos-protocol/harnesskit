#!/usr/bin/env node
// Print the facts section of a handoff from a run's journal: entries, gate verdicts,
// case fields and the work tree. Usage: node handoff-facts.mjs <repo-root> <run_id>
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [repo, runId] = process.argv.slice(2);
if (!repo || !runId) {
  console.error("usage: handoff-facts.mjs <repo-root> <run_id>");
  process.exit(2);
}
const dir = join(repo, ".harness", "runs", runId);
const journal = join(dir, "journal.jsonl");
if (!existsSync(journal)) {
  console.error(`no journal at ${journal}`);
  process.exit(1);
}
const events = readFileSync(journal, "utf8").split("\n").filter(Boolean).flatMap((l) => {
  try {
    return [JSON.parse(l)];
  } catch {
    return []; // a torn final line
  }
});
const session = existsSync(join(dir, "session.json")) ? JSON.parse(readFileSync(join(dir, "session.json"), "utf8")) : {};
const entries = new Map();
for (const e of events.filter((e) => e.type === "phase.started")) entries.set(e.data.phase, (entries.get(e.data.phase) ?? 0) + 1);
const gates = events.filter((e) => e.type === "verify.result").map((e) => `- ${e.data.phase ?? "-"} ${e.data.gate ?? "-"}: ${e.data.pass ? "pass" : "FAIL"}`);
const fields = [...new Set(events.filter((e) => e.type === "case.updated").map((e) => e.data.field))];
const finished = events.find((e) => e.type === "run.finished");
const git = (args) => spawnSync("git", args, { cwd: repo, encoding: "utf8" }).stdout.trim();

console.log(`# Handoff: ${runId}

Written ${new Date().toISOString()} from the journal. Call hk_status before acting: the run may have moved on.

Harness: ${session.harness ?? "?"} · driver ${session.driver ?? "?"} · profile ${session.profile ?? "?"} · ${finished ? `ended ${finished.data.outcome}` : "active"}

## Entries (label: attempts)
${[...entries].map(([l, n]) => `- ${l}: ${n}`).join("\n") || "- none"}

## Gate verdicts
${gates.join("\n") || "- none"}

## Case fields set
${fields.map((f) => `- ${f}`).join("\n") || "- none"}

## Work tree
\`\`\`
${git(["status", "--porcelain"]) || "(clean)"}
${git(["diff", "--stat"])}
\`\`\``);
