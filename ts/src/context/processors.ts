import { createHash } from "node:crypto";
import type { Message, Part, TextPart, ToolResultPart } from "../core/types.ts";
import { offloadOutput, parseHandle } from "../tools/index.ts";
import type { Processor, SystemPart, TierAccounting } from "./types.ts";

/**
 * The default processors, in order: pin, phase, recall, offload, clear,
 * compact, account. Each takes the state and returns the next one without
 * touching the caller's input.
 */

export const SECTION_SEPARATOR = "\n\n";

/** Guidance for the injected summarizer: compaction prefers recall over precision. */
export const COMPACTION_GUIDANCE =
  "Summarise these earlier turns for your own later use. Prefer recall over precision: keep every file path, identifier, command, " +
  "error message, number, decision and its reason, open question and user instruction. When unsure whether something matters, keep it.";

/** Tokens in one message: text, tool calls (name + JSON input), tool results, opaque payloads. */
export function messageTokens(m: Message, count: (s: string) => number): number {
  let n = 0;
  for (const p of m.parts) n += count(partText(p));
  return n;
}

function partText(p: Part): string {
  switch (p.type) {
    case "text": return p.text;
    case "tool_call": return `${p.name} ${JSON.stringify(p.input ?? null)}`;
    case "tool_result": return p.content.map((c) => c.text).join("");
    case "opaque": return JSON.stringify(p.payload ?? null);
  }
}

const resultBody = (p: ToolResultPart) => p.content.map((c) => c.text).join("");
const withBody = (p: ToolResultPart, text: string): ToolResultPart => ({ ...p, content: [{ type: "text", text }] });

/** `pinned` then the skill index: the byte-stable prefix. Nothing that varies between calls goes here. */
export function pin(): Processor {
  return {
    name: "pin",
    run(s) {
      const parts: SystemPart[] = [{ tier: "pinned", text: s.input.pinned }];
      if (s.input.skillIndex) parts.push({ tier: "skill_index", text: s.input.skillIndex });
      return { ...s, system: [...parts, ...s.system] };
    },
  };
}

/** The current phase's skill, then the case summary. Both follow the prefix. */
export function phase(): Processor {
  return {
    name: "phase",
    run(s) {
      const parts: SystemPart[] = [];
      if (s.input.phaseSkill) parts.push({ tier: "phase", text: s.input.phaseSkill });
      if (s.input.caseSummary) parts.push({ tier: "case", text: `## Case summary\n${s.input.caseSummary}` });
      return { ...s, system: [...s.system, ...parts] };
    },
  };
}

/** Recalled memory items, in the order given (the caller ranks them). */
export function recall(): Processor {
  return {
    name: "recall",
    run(s) {
      const items = s.input.memory ?? [];
      if (items.length === 0) return s;
      const lines = items.map((m) => {
        const flags = [m.stale ? "stale: its anchors changed; re-check" : "", m.untrusted ? "untrusted source" : ""].filter(Boolean);
        return `- [${m.id}] ${m.text.replace(/\n+/g, " ")}${flags.length ? ` (${flags.join("; ")})` : ""}`;
      });
      return { ...s, system: [...s.system, { tier: "memory", text: `## Recalled memory (notes from earlier runs; verify before relying on them)\n${lines.join("\n")}` }] };
    },
  };
}

/** Tool results longer than `offloadChars` go to the blob store; the model sees head + tail + handle. Needs `input.blobs`. */
export function offload(): Processor {
  return {
    name: "offload",
    run(s, env) {
      const blobs = s.input.blobs;
      if (!blobs) return s;
      let n = 0;
      const messages = s.messages.map((m) => {
        if (m.role !== "tool") return m;
        let changed = false;
        const parts = m.parts.map((p) => {
          if (p.type !== "tool_result") return p;
          const body = resultBody(p);
          if (parseHandle(body)) return p;
          const out = offloadOutput({ content: body }, blobs, { maxChars: env.offloadChars, redact: env.redact });
          if (out.content === body) return p;
          changed = true;
          n++;
          return withBody(p, out.content);
        });
        return changed ? { ...m, parts } : m;
      });
      return n ? { ...s, messages, notes: [...s.notes, `offload: ${n} tool result(s) moved to blobs`] } : s;
    },
  };
}

/**
 * Tool results from turns older than the last `clearAfterTurns` assistant turns
 * become a one-line stub. With a blob store the body stays readable by handle.
 */
export function clear(): Processor {
  return {
    name: "clear",
    run(s, env) {
      const turnOf: number[] = [];
      let turns = 0;
      for (const m of s.messages) {
        if (m.role === "assistant") turns++;
        turnOf.push(turns);
      }
      // Results of turns <= cutoff are cleared. In batches, the cutoff moves only every `clearBatch` turns,
      // so the messages before it stay byte-identical between batches (prompt caches keep hitting).
      const batch = Math.max(1, env.clearBatch ?? 1);
      const cutoff = Math.floor((turns - env.clearAfterTurns) / batch) * batch;
      if (cutoff <= 0) return s;
      const names = new Map<string, string>();
      let n = 0;
      const messages = s.messages.map((m, i) => {
        for (const p of m.parts) if (p.type === "tool_call") names.set(p.id, p.name);
        if (m.role !== "tool" || turnOf[i]! > cutoff) return m;
        let changed = false;
        const parts = m.parts.map((p) => {
          if (p.type !== "tool_result") return p;
          const body = resultBody(p);
          if (body.startsWith("[cleared: ")) return p;
          const handle = parseHandle(body) ?? s.input.blobs?.put(env.redact(body));
          const stub = `[cleared: ${names.get(p.call_id) ?? "tool"} result${p.is_error ? " (error)" : ""}, ${Array.from(body).length} chars${handle ? `; handle: ${handle}` : ""}]`;
          changed = true;
          n++;
          return withBody(p, stub);
        });
        return changed ? { ...m, parts } : m;
      });
      return n ? { ...s, messages, notes: [...s.notes, `clear: ${n} tool result(s) older than ${env.clearAfterTurns} turns stubbed`] } : s;
    },
  };
}

/**
 * When over budget, summarise the oldest whole turns through `input.summarize`.
 * Keeps the system prompt (pinned prefix, case summary), the first user message
 * (the task, which receives the summary) and the last `keepRecentTurns` turns.
 * Summarises only as many turns as needed to fit, leaving room for the summary.
 */
export function compact(opts: { reserveRatio?: number } = {}): Processor {
  const reserveRatio = opts.reserveRatio ?? 0.1;
  return {
    name: "compact",
    async run(s, env) {
      const systemTokens = s.system.reduce((n, p) => n + env.countTokens(p.text), 0);
      const tokens = s.messages.map((m) => messageTokens(m, env.countTokens));
      const total = systemTokens + tokens.reduce((a, b) => a + b, 0);
      if (total <= env.budgetTokens) return s;
      if (!s.input.summarize) return { ...s, notes: [...s.notes, `compact: over budget (${total} > ${env.budgetTokens} tokens) but no summarizer was given; nothing dropped`] };

      const hasHead = s.messages[0]?.role === "user";
      const start = hasHead ? 1 : 0;
      // Whole turns: a group starts at each non-tool message; tool results stay with their call.
      const groups: Array<[number, number]> = [];
      for (let i = start; i < s.messages.length; i++) {
        if (s.messages[i]!.role !== "tool" || groups.length === 0) groups.push([i, i + 1]);
        else groups[groups.length - 1]![1] = i + 1;
      }
      const compactable = Math.max(0, groups.length - env.keepRecentTurns);
      const target = env.budgetTokens - Math.ceil(env.budgetTokens * reserveRatio);
      let removed = 0;
      let take = 0;
      while (take < compactable && total - removed > target) {
        const [a, b] = groups[take]!;
        for (let i = a; i < b; i++) removed += tokens[i]!;
        take++;
      }
      if (take === 0) return { ...s, notes: [...s.notes, `compact: over budget (${total} > ${env.budgetTokens} tokens) but only the last ${env.keepRecentTurns} turns remain`] };

      const end = groups[take - 1]![1];
      const old = s.messages.slice(start, end);
      const key = createHash("sha256").update(JSON.stringify(old)).digest("hex");
      let summary = env.summaryCache.get(key);
      if (summary === undefined) {
        summary = await s.input.summarize(old);
        env.summaryCache.set(key, summary);
      }
      const block = `[Summary of ${old.length} earlier messages]\n${summary}`;
      const head: Message = hasHead
        ? { ...s.messages[0]!, parts: [...s.messages[0]!.parts, { type: "text", text: `${SECTION_SEPARATOR}${block}` } satisfies TextPart] }
        : { role: "user", parts: [{ type: "text", text: block }] };
      return {
        ...s,
        messages: [head, ...s.messages.slice(end)],
        compacted: { messages: old.length, summary },
        notes: [...s.notes, `compact: summarised ${old.length} message(s) in ${take} turn(s)`],
      };
    },
  };
}

/** Per-tier token counts. */
export function account(): Processor {
  return {
    name: "account",
    run(s, env) {
      const tiers: TierAccounting[] = [];
      for (const tier of ["pinned", "skill_index", "phase", "case", "memory"] as const) {
        tiers.push({ tier, tokens: s.system.filter((p) => p.tier === tier).reduce((n, p) => n + env.countTokens(p.text), 0) });
      }
      tiers.push({ tier: "history", tokens: s.messages.reduce((n, m) => n + messageTokens(m, env.countTokens), 0) });
      tiers.push({ tier: "total", tokens: tiers.reduce((n, t) => n + t.tokens, 0) });
      return { ...s, accounting: tiers };
    },
  };
}

export const processors = { pin, phase, recall, offload, clear, compact, account };

export function defaultProcessors(): Processor[] {
  return [pin(), phase(), recall(), offload(), clear(), compact(), account()];
}
