import type { Context, Finding } from "../lib/types.ts";
import { truncate } from "../lib/util.ts";

/** Console errors, uncaught exceptions and failed requests seen on any visit. */
export function consoleCheck(ctx: Context): Finding[] {
  const events = [...ctx.crawl!.console, ...ctx.extraConsole];
  const seen = new Set<string>();
  const findings: Finding[] = [];
  for (const e of events) {
    const key = `${e.kind}|${e.page}|${e.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    findings.push({
      level: "error",
      rule: e.kind,
      message: e.kind === "pageerror" ? "uncaught exception" : e.kind === "console" ? "console.error" : "failed request",
      page: e.page,
      text: truncate(e.text, 300) + (e.width ? ` (at ${e.width}px)` : ""),
    });
  }
  return findings;
}
