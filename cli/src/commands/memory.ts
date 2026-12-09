import type { CommandContext, CommandSpec } from "../lib/command.ts";
import { CliError } from "../lib/errors.ts";
import { plural, truncate } from "../lib/output.ts";
import { displayPath } from "../lib/paths.ts";
import { str } from "./shared.ts";

/**
 * `harnesskit memory`: human review of the project's memory (doc 16 §3.6, doc 21).
 * Agents only propose; proposed and quarantined items wait in the memory engine's
 * store (`.harness/memory/`) until a second independent run confirms them or a
 * person approves or rejects them here. The ts/ memory package is loaded on demand.
 */

type MemoryMod = typeof import("../../../ts/src/memory/index.ts");

async function open(ctx: CommandContext) {
  const mod: MemoryMod = await import("../../../ts/src/memory/index.ts");
  // The harness only selects a playbook; approving a bullet uses the playbook its proposal names.
  return mod.openMemory({ root: ctx.cwd, harness: "review", mode: "live" });
}

function fail(err: unknown): never {
  const message = err instanceof Error ? err.message : String(err);
  throw new CliError(`${message.charAt(0).toUpperCase()}${message.slice(1)}.`.replace(/\.\.$/, "."), {
    hint: "List the ids with `harnesskit memory review`.",
    code: /^no memory proposal/.test(message) ? "not_found" : "memory",
  });
}

const ID_ARG = { name: "id", description: "Proposal id (from `memory review`), or a unique prefix of one.", required: true };

const review: CommandSpec = {
  name: "review",
  summary: "List memory proposals and quarantined items with provenance and the gate's reason",
  description: [
    "Pending proposals are promoted by `memory consolidate` once two independent runs back them",
    "(or a human approves them). Quarantined items were held by the write gate (untrusted source,",
    "injection-like text): only a human can promote them.",
  ].join("\n"),
  examples: [
    { description: "What is waiting for review", command: "harnesskit memory review" },
    { description: "As JSON", command: "harnesskit memory review --json" },
  ],
  async run(ctx) {
    const { ui } = ctx;
    const c = ui.c;
    const mem = await open(ctx);
    const items = await mem.review.list();
    await mem.close();
    if (ui.opts.json) {
      ui.json({ root: ctx.cwd, items });
      return 0;
    }
    if (!items.length) {
      ui.log(`No memory proposals in ${displayPath(ctx.cwd)}/.harness/memory/.`);
      return 0;
    }
    for (const it of items) {
      const state = it.state === "quarantined" ? c.yellow("quarantined") : c.cyan("pending");
      ui.log(`${c.bold(it.id)}  ${it.kind}  ${state}  ${c.dim(it.created.replace("T", " ").replace(/\.\d+Z$|Z$/, ""))}`);
      const rows: [string, string][] = [[it.kind === "note" ? "title" : "delta", truncate(it.title, Math.max(40, ui.columns - 12))]];
      if (it.body) rows.push(["body", truncate(it.body.replace(/\s+/g, " "), Math.max(40, ui.columns - 12))]);
      if (it.harness) rows.push(["playbook", it.harness]);
      for (const p of it.provenance) rows.push(["from", `${p.source} ${p.run_id}${p.untrusted ? " (untrusted)" : ""}${p.evidence.length ? ` · ${p.evidence.join(", ")}` : ""}`]);
      rows.push(["gate", it.reasons.length ? it.reasons.join(", ") : c.dim("accepted (waits for another run or a person)")]);
      ui.kv(rows, 4);
      ui.log();
    }
    const q = items.filter((i) => i.state === "quarantined").length;
    ui.log(c.dim(`${plural(items.length, "item")}${q ? ` (${q} quarantined)` : ""} · harnesskit memory approve <id> · harnesskit memory reject <id>`));
    return 0;
  },
};

const approve: CommandSpec = {
  name: "approve",
  summary: "Accept a proposal or quarantined item into memory",
  args: [ID_ARG],
  flags: [{ name: "note", type: "string", valueName: "text", description: "Evidence to record with the approval (why it is right)." }],
  examples: [
    { description: "Approve a quarantined note", command: "harnesskit memory approve p-3f2a9c1d" },
    { description: "Record why", command: 'harnesskit memory approve q-81be --note "checked against the migration docs"' },
  ],
  async run(ctx) {
    const { ui } = ctx;
    const mem = await open(ctx);
    const why = str(ctx, "note");
    let r;
    try {
      r = await mem.review.approve(ctx.args[0]!, why ? { evidence: [why] } : {});
    } catch (err) {
      fail(err);
    } finally {
      await mem.close();
    }
    if (ui.opts.json) {
      ui.json(r);
      return 0;
    }
    ui.success(`Approved ${r.id} (${r.kind}); it is served from now on`);
    return 0;
  },
};

const reject: CommandSpec = {
  name: "reject",
  summary: "Retire a proposal or quarantined item",
  args: [ID_ARG],
  examples: [{ description: "Drop a quarantined item", command: "harnesskit memory reject q-81be" }],
  async run(ctx) {
    const { ui } = ctx;
    const mem = await open(ctx);
    let r;
    try {
      r = await mem.review.reject(ctx.args[0]!);
    } catch (err) {
      fail(err);
    } finally {
      await mem.close();
    }
    if (ui.opts.json) {
      ui.json(r);
      return 0;
    }
    ui.success(`Rejected ${r.id} (${r.kind}); it is retired and never served`);
    return 0;
  },
};

const consolidate: CommandSpec = {
  name: "consolidate",
  summary: "Promote (≥ 2 independent runs or a human), expire, retire harmful procedures, re-anchor and report stale notes",
  description: "Runs memory.consolidate() offline (no model): the same pass a harness can run between sessions.",
  examples: [
    { description: "Consolidate and print the report", command: "harnesskit memory consolidate" },
    { description: "The ConsolidationReport as JSON", command: "harnesskit memory consolidate --json" },
  ],
  async run(ctx) {
    const { ui } = ctx;
    const c = ui.c;
    const mem = await open(ctx);
    const r = await mem.consolidate();
    await mem.close();
    if (ui.opts.json) {
      ui.json(r);
      return 0;
    }
    ui.log(`${c.bold("▲ memory consolidate")} ${c.dim(`· ${displayPath(ctx.cwd)}/.harness/memory`)}`);
    ui.log();
    ui.kv([
      ["promoted", `${r.promoted.length}${r.promoted.length ? `  ${r.promoted.map((p) => `${p.note} (${p.reason})`).join(", ")}` : ""}`],
      ["expired", `${r.expired.length}${r.expired.length ? `  ${r.expired.join(", ")}` : ""}`],
      ["stale", `${r.stale.length}${r.stale.length ? `  ${r.stale.map((s) => `${s.id} (${s.anchors.join(", ")})`).join(", ")}` : ""}`],
      ["harmful", `${r.harmful.length}${r.harmful.length ? `  ${r.harmful.join(", ")}` : ""}`],
      ["reanchored", String(r.reanchored.length)],
      ["pending", String(r.pending)],
      ["quarantined", String(r.quarantined)],
    ]);
    if (r.pending || r.quarantined) ui.hint("Review what is left with `harnesskit memory review`.");
    return 0;
  },
};

export const memory: CommandSpec = {
  name: "memory",
  group: "project",
  summary: "Review, approve, reject and consolidate the project's memory",
  defaultSubcommand: "review",
  subcommands: [review, approve, reject, consolidate],
  examples: [
    { description: "What is waiting for review", command: "harnesskit memory review" },
    { description: "Promote a quarantined item", command: "harnesskit memory approve q-81be" },
    { description: "Consolidate", command: "harnesskit memory consolidate" },
  ],
};
