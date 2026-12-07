/** Compact duration: 850ms, 4.2s, 12s, 3m05s, 1h02m. */
export function ms(v: number): string {
  if (v < 1000) return `${Math.round(v)}ms`;
  if (v < 60_000) return `${(v / 1000).toFixed(v < 10_000 ? 1 : 0)}s`;
  const s = Math.round(v / 1000);
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

/** Dollars: three decimals under $1 (agent steps are cheap), two above. */
export function usd(v: number): string {
  if (v === 0) return "$0";
  if (v < 0.001) return "<$0.001";
  return v < 1 ? `$${v.toFixed(3)}` : `$${v.toFixed(2)}`;
}

/** Terminal cell width: 2 for East Asian wide and fullwidth characters, else 1. */
export function cellWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x20 || (cp >= 0x300 && cp <= 0x36f) || cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) continue;
    w += (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd) ? 2 : 1;
  }
  return w;
}

/** Cut to at most `max` cells, ending in `…` when anything was dropped. */
export function fit(s: string, max: number): string {
  if (max <= 0) return "";
  if (cellWidth(s) <= max) return s;
  let out = "";
  for (const ch of s) {
    if (cellWidth(out + ch) > max - 1) break;
    out += ch;
  }
  return `${out}…`;
}

export const padEnd = (s: string, n: number) => s + " ".repeat(Math.max(0, n - cellWidth(s)));
export const padStart = (s: string, n: number) => " ".repeat(Math.max(0, n - cellWidth(s))) + s;

/** Greedy word wrap to `width` cells; long words are cut. */
export function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (cellWidth(next) <= width) line = next;
    else {
      if (line) lines.push(line);
      line = cellWidth(word) <= width ? word : fit(word, width);
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [""];
}

export type Style = "bold" | "dim" | "italic" | "green" | "red" | "yellow" | "blue" | "magenta" | "cyan" | "gray";
const SGR: Record<Style, string> = { bold: "1", dim: "2", italic: "3", green: "32", red: "31", yellow: "33", blue: "34", magenta: "35", cyan: "36", gray: "90" };

export const paint = (on: boolean) => (s: string, ...styles: Style[]) =>
  on && styles.length && s ? `\x1b[${styles.map((x) => SGR[x]).join(";")}m${s}\x1b[0m` : s;
