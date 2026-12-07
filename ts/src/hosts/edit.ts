/**
 * Small, conservative editors for host config files (doc 14 §5.3 merge
 * rules): only HarnessKit's own key, table or block changes; everything else
 * stays as it was. A file that does not parse is never rewritten.
 */

export class InitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InitError";
  }
}

/* ---------------------------------- JSON ---------------------------------- */

export type JsonDoc = { doc: Record<string, unknown>; indent: string | number };

export function parseJson(path: string, text: string | null, byHand: string): JsonDoc {
  if (text === null || text.trim() === "") return { doc: {}, indent: 2 };
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new InitError(`${path} is not valid JSON (JSONC comments are not rewritten), so HarnessKit left it alone. Fix it, or add this by hand:\n${byHand}`);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new InitError(`${path} is not a JSON object, so HarnessKit left it alone. Add this by hand:\n${byHand}`);
  const m = /^([ \t]+)"/m.exec(text);
  return { doc: doc as Record<string, unknown>, indent: m ? (m[1]!.includes("\t") ? "\t" : m[1]!.length) : 2 };
}

/** Serialize; an object left empty (or holding only `version`) means the file is no longer needed. */
export function renderJson(j: JsonDoc): string | null {
  const keys = Object.keys(j.doc);
  if (keys.length === 0 || (keys.length === 1 && keys[0] === "version")) return null;
  return `${JSON.stringify(j.doc, null, j.indent)}\n`;
}

/* ---------------------------------- TOML ---------------------------------- */

const HEADER = /^\s*\[/;

/** Line ranges [start, end) of `[<table>]` and its sub-tables, trailing blank lines excluded. */
function tableRanges(lines: string[], table: string): Array<[number, number]> {
  const [parent, key] = table.split(".") as [string, string];
  const own = new RegExp(`^\\s*\\[\\s*${parent}\\s*\\.\\s*(?:"${key}"|${key})\\s*(?:\\.[^\\]]*)?\\]\\s*(?:#.*)?$`);
  const out: Array<[number, number]> = [];
  for (let i = 0; i < lines.length; i++) {
    if (!own.test(lines[i]!)) continue;
    let end = i + 1;
    while (end < lines.length && !HEADER.test(lines[end]!)) end++;
    while (end > i + 1 && lines[end - 1]!.trim() === "") end--;
    out.push([i, end]);
    i = end - 1;
  }
  return out;
}

function tomlLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** Insert or replace `[<table>]` (e.g. `mcp_servers.harnesskit`) with `body` (its full text, header included). */
export function tomlUpsertTable(path: string, text: string | null, table: string, body: string): string {
  const key = table.split(".")[1]!;
  const src = text ?? "";
  if (new RegExp(`^\\s*(?:mcp_servers\\s*\\.\\s*)?"?${key}"?\\s*=`, "m").test(src)) {
    throw new InitError(`${path} defines ${key} as an inline table, so HarnessKit left it alone. Replace it by hand with:\n${body}`);
  }
  const lines = tomlLines(src);
  const ranges = tableRanges(lines, table);
  const block = tomlLines(body);
  if (ranges.length) {
    for (const [s, e] of ranges.slice(1).reverse()) lines.splice(s, e - s);
    const [s, e] = ranges[0]!;
    lines.splice(s, e - s, ...block);
    return `${lines.join("\n")}\n`;
  }
  if (lines.length === 0) return `${block.join("\n")}\n`;
  const sep = lines.at(-1)!.trim() === "" ? [] : [""];
  return `${[...lines, ...sep, ...block].join("\n")}\n`;
}

/** Remove `[<table>]` and its sub-tables; null when nothing else is left. */
export function tomlRemoveTable(text: string | null, table: string): string | null {
  if (text === null) return null;
  const lines = tomlLines(text);
  for (const [s0, e] of tableRanges(lines, table).reverse()) {
    let s = s0;
    const atEnd = lines.slice(e).every((l) => l.trim() === "");
    if (atEnd && s > 0 && lines[s - 1]!.trim() === "") s--;
    lines.splice(s, (atEnd ? lines.length : e) - s);
  }
  const out = lines.join("\n");
  return out.trim() === "" ? null : `${out}\n`;
}

export function tomlHasTable(text: string | null, table: string): boolean {
  return text !== null && tableRanges(tomlLines(text), table).length > 0;
}

/** A TOML basic string. */
export const tomlString = (s: string): string => JSON.stringify(s);

/* -------------------------------- Markdown -------------------------------- */

export const BLOCK_BEGIN = "<!-- harnesskit:begin v1 -->";
export const BLOCK_END = "<!-- harnesskit:end -->";
const BLOCK = /<!-- harnesskit:begin[^>]*-->\n?[\s\S]*?<!-- harnesskit:end -->\n?/;

export function mdHasBlock(text: string | null): boolean {
  return text !== null && BLOCK.test(text);
}

/** Insert or replace the managed block. A new block goes at the end, after a blank line. */
export function mdUpsertBlock(text: string | null, inner: string): string {
  const block = `${BLOCK_BEGIN}\n${inner.trimEnd()}\n${BLOCK_END}\n`;
  if (text === null || text === "") return block;
  if (BLOCK.test(text)) return text.replace(BLOCK, block);
  const base = text.endsWith("\n") ? text : `${text}\n`;
  return `${base}\n${block}`;
}

/** Remove the managed block (and the blank line that separated it); null when nothing else is left. */
export function mdRemoveBlock(text: string | null): string | null {
  if (text === null) return null;
  const m = BLOCK.exec(text);
  if (!m) return text;
  let before = text.slice(0, m.index);
  const after = text.slice(m.index + m[0].length);
  if (after === "" && before.endsWith("\n\n")) before = before.slice(0, -1);
  const out = before + after;
  return out.trim() === "" ? null : out;
}
