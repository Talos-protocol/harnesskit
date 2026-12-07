import type { CheckResult, Finding } from "./types.ts";

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const color = (code: number) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const red = color(31);
const green = color(32);
const yellow = color(33);
const dim = color(2);
const bold = color(1);

const STATUS = { pass: green("PASS"), fail: red("FAIL"), skip: yellow("SKIP") };

function pad(s: string, n: number): string {
  const visible = s.replace(/\x1b\[\d+m/g, "").length;
  return s + " ".repeat(Math.max(0, n - visible));
}

function formatFinding(f: Finding): string {
  const tag = f.level === "error" ? red("✗") : f.level === "warn" ? yellow("!") : dim("·");
  const where = [f.page, f.selector].filter(Boolean).join("  ");
  const lines = [`  ${tag} ${bold(f.rule)}  ${f.message}`];
  if (where) lines.push(`      ${dim("at")} ${where}`);
  if (f.text) lines.push(`      ${dim("›")} ${f.text.split("\n").join("\n        ")}`);
  return lines.join("\n");
}

export function printReport(results: CheckResult[], verbose: boolean): void {
  const rows = results.map((r) => {
    const e = r.findings.filter((f) => f.level === "error").length;
    const w = r.findings.filter((f) => f.level === "warn").length;
    return [r.id, STATUS[r.status], String(e), String(w), `${(r.durationMs / 1000).toFixed(1)}s`, r.summary];
  });
  const head = ["check", "status", "errors", "warn", "time", "summary"];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].replace(/\x1b\[\d+m/g, "").length)));
  widths[5] = Math.min(widths[5], 70);
  const line = (cells: string[]) => cells.map((c, i) => pad(c, widths[i])).join("  ");

  for (const r of results) {
    const shown = r.findings.filter((f) => f.level === "error" || (verbose ? true : f.level === "warn" || f.rule.startsWith("skip")));
    if (shown.length === 0) continue;
    console.log(`\n${bold(`── ${r.id}`)} ${STATUS[r.status]}  ${dim(r.title)}`);
    const warnCap = verbose ? Infinity : 15;
    let warns = 0;
    for (const f of shown) {
      if (f.level === "warn" && ++warns > warnCap) continue;
      console.log(formatFinding(f));
    }
    if (warns > warnCap) console.log(dim(`  … ${warns - warnCap} more warning(s); pass --verbose`));
  }

  console.log("\n" + bold(line(head)));
  console.log(dim(widths.map((w) => "─".repeat(w)).join("  ")));
  for (const r of rows) console.log(line(r));
  const failed = results.filter((r) => r.status === "fail").map((r) => r.id);
  console.log(
    "\n" + (failed.length ? red(`✗ ${failed.length} check(s) failed: ${failed.join(", ")}`) : green("✓ all selected checks passed")),
  );
}
