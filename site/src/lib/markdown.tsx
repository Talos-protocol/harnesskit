/**
 * A small Markdown renderer for the docs: the subset the user guide (docs/guide) and the
 * README's results section use, rendered with the site's own prose components.
 *
 * Blocks: # headings (the first # is the page title), paragraphs, - and 1. lists (nested,
 * with any block inside an item), | tables |, ``` fences, > quotes (a callout), ---.
 * Inline: `code`, **strong**, *em*, [links](href), and \| inside table cells.
 *
 * Links go through `resolveHref`, so a guide page can link to another as `04-kits.md#…`.
 */
import { A, C, Callout, CodeBlock, H2, H3, OL, P, Table, UL } from "@/components/docs/prose";
import type { TocItem } from "@/components/docs/doc-page";
import type { Lang } from "@/lib/highlight";

type Block =
  | { kind: "heading"; depth: number; text: string; id: string }
  | { kind: "para"; text: string }
  | { kind: "list"; ordered: boolean; start: number; items: Block[][] }
  | { kind: "table"; head: string[]; rows: string[][] }
  | { kind: "code"; lang: string; code: string }
  | { kind: "quote"; blocks: Block[] }
  | { kind: "rule" };

/** GitHub's heading anchors, so links written for GitHub work on the site. */
export function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[`*_]/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[^\w\- ]/g, "")
    .replace(/ /g, "-");
}

const LIST_ITEM = /^( *)([-*]|\d+\.) +(.*)$/;
const FENCE = /^```(\S*)\s*$/;
const isTableRow = (l: string) => /^\|.*\|\s*$/.test(l.trim());
const isTableRule = (l: string) => /^\|[\s:|-]+\|\s*$/.test(l.trim());
const indentOf = (l: string) => l.length - l.trimStart().length;

function startsBlock(line: string): boolean {
  const t = line.trimStart();
  return /^#{1,6} /.test(t) || FENCE.test(t) || t.startsWith(">") || LIST_ITEM.test(line) || isTableRow(t) || /^---+\s*$/.test(t);
}

export function parse(markdown: string): Block[] {
  return parseLines(markdown.replace(/\r\n/g, "\n").split("\n"));
}

function parseLines(lines: string[]): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const t = line.trim();
    if (t === "") {
      i++;
      continue;
    }
    const fence = line.match(FENCE);
    if (fence) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !FENCE.test(lines[i].trim())) code.push(lines[i++]);
      i++;
      out.push({ kind: "code", lang: fence[1] || "text", code: code.join("\n") });
      continue;
    }
    const heading = line.match(/^(#{1,6}) (.+)$/);
    if (heading) {
      out.push({ kind: "heading", depth: heading[1].length, text: heading[2].trim(), id: slugify(heading[2]) });
      i++;
      continue;
    }
    if (/^---+\s*$/.test(t)) {
      out.push({ kind: "rule" });
      i++;
      continue;
    }
    if (t.startsWith(">")) {
      const quoted: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) quoted.push(lines[i++].trim().replace(/^> ?/, ""));
      out.push({ kind: "quote", blocks: parseLines(quoted) });
      continue;
    }
    if (isTableRow(t) && i + 1 < lines.length && isTableRule(lines[i + 1])) {
      const head = cells(t);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && isTableRow(lines[i])) rows.push(cells(lines[i++].trim()));
      out.push({ kind: "table", head, rows });
      continue;
    }
    const item = line.match(LIST_ITEM);
    if (item && indentOf(line) === 0) {
      const [list, next] = parseList(lines, i);
      out.push(list);
      i = next;
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() !== "" && !(para.length > 0 && startsBlock(lines[i]))) para.push(lines[i++].trim());
    out.push({ kind: "para", text: para.join(" ") });
  }
  return out;
}

function parseList(lines: string[], from: number): [Block, number] {
  const first = lines[from].match(LIST_ITEM)!;
  const ordered = /\d/.test(first[2]);
  const items: string[][] = [];
  let offset = 0;
  let i = from;
  while (i < lines.length) {
    const line = lines[i];
    const m = line.match(LIST_ITEM);
    if (m && indentOf(line) === 0 && /\d/.test(m[2]) === ordered) {
      offset = m[2].length + 1;
      items.push([m[3]]);
      i++;
      continue;
    }
    if (line.trim() === "") {
      // A blank line continues the item only if what follows belongs to it.
      let j = i + 1;
      while (j < lines.length && lines[j].trim() === "") j++;
      const next = lines[j];
      const nextItem = next?.match(LIST_ITEM);
      if (next !== undefined && (indentOf(next) >= offset || (nextItem && indentOf(next) === 0 && /\d/.test(nextItem[2]) === ordered))) {
        items[items.length - 1].push("");
        i++;
        continue;
      }
      break;
    }
    if (indentOf(line) >= offset) {
      items[items.length - 1].push(line.slice(Math.min(offset, indentOf(line))));
      i++;
      continue;
    }
    // A lazy continuation of the item's last paragraph.
    const prev = items[items.length - 1];
    if (prev[prev.length - 1] !== "" && !startsBlock(line)) {
      prev.push(line.trim());
      i++;
      continue;
    }
    break;
  }
  return [{ kind: "list", ordered, start: Number.parseInt(first[2], 10) || 1, items: items.map((it) => parseLines(it)) }, i];
}

/** Split a table row on unescaped pipes outside backticks. */
function cells(row: string): string[] {
  const inner = row.trim().replace(/^\|/, "").replace(/\|$/, "");
  const out: string[] = [];
  let cur = "";
  let code = false;
  for (let k = 0; k < inner.length; k++) {
    const ch = inner[k];
    if (ch === "\\" && inner[k + 1] === "|") {
      cur += "|";
      k++;
    } else if (ch === "`") {
      code = !code;
      cur += ch;
    } else if (ch === "|" && !code) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

export type HrefResolver = (href: string) => string;

const INLINE = /(`+)([\s\S]+?)\1|\*\*([\s\S]+?)\*\*|\*([^*\s][^*]*?)\*|\[((?:[^\]`]|`[^`]*`)+)\]\(([^)\s]+)\)/g;

function inline(text: string, href: HrefResolver, key = "i"): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let last = 0;
  let n = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = `${key}-${n++}`;
    if (m[1]) out.push(<C key={k}>{m[2].replace(/\\\|/g, "|")}</C>);
    else if (m[3] !== undefined) out.push(<strong key={k}>{inline(m[3], href, k)}</strong>);
    else if (m[4] !== undefined) out.push(<em key={k}>{inline(m[4], href, k)}</em>);
    else if (m[5] !== undefined)
      out.push(
        <A key={k} href={href(m[6])}>
          {inline(m[5], href, k)}
        </A>,
      );
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** In table cells, inline code breaks only at spaces: `solve` stays whole in a narrow column. */
const NOWRAP_CODE = "[&_code]:[overflow-wrap:normal] [&_code]:break-normal";

const LANGS: Record<string, Lang> = {
  bash: "bash",
  sh: "bash",
  shell: "bash",
  console: "console",
  json: "json",
  ts: "ts",
  typescript: "ts",
  js: "ts",
  javascript: "ts",
  python: "python",
  py: "python",
  toml: "toml",
  yaml: "yaml",
  yml: "yaml",
};

/** The language a fence is highlighted as. A plain block with `$ ` lines is a terminal transcript. */
function langOf(fence: string, code: string): { lang: Lang; title?: string } {
  const lang = LANGS[fence];
  if (lang) return { lang };
  if (fence === "text" || fence === "") return { lang: /^\$ /m.test(code) ? "console" : "text" };
  return { lang: "text", title: fence.charAt(0).toUpperCase() + fence.slice(1) };
}

function renderBlocks(blocks: Block[], href: HrefResolver, tight = false): React.ReactNode[] {
  return blocks.map((b, i) => {
    const key = `b${i}`;
    switch (b.kind) {
      case "heading":
        if (b.depth <= 2) return <H2 key={key} id={b.id}>{inline(b.text, href)}</H2>;
        return <H3 key={key} id={b.id}>{inline(b.text, href)}</H3>;
      case "para":
        return tight ? <span key={key}>{inline(b.text, href)}</span> : <P key={key}>{inline(b.text, href)}</P>;
      case "list": {
        const items = b.items.map((item, j) => {
          const only = item.length === 1 && item[0].kind === "para";
          return <li key={j}>{only ? inline((item[0] as { text: string }).text, href) : <div className="[&>*:first-child]:mt-0 [&>*:last-child]:mb-0">{renderBlocks(item, href, false)}</div>}</li>;
        });
        if (b.ordered) return b.start === 1 ? <OL key={key}>{items}</OL> : <ol key={key} start={b.start} className="my-4 list-decimal space-y-2 pl-5 text-[15px] leading-[1.7] text-muted-foreground">{items}</ol>;
        return <UL key={key}>{items}</UL>;
      }
      case "table":
        return <Table key={key} head={b.head.map((h, j) => (h ? <span key={j}>{inline(h, href)}</span> : <span key={j} className="sr-only">Item</span>))} rows={b.rows.map((r) => r.map((c, j) => <span key={j} className={NOWRAP_CODE}>{inline(c, href)}</span>))} />;
      case "code": {
        const l = langOf(b.lang, b.code);
        return <CodeBlock key={key} code={b.code} lang={l.lang} title={l.title} />;
      }
      case "quote": {
        // "> **Watch the name.** …": the bold lead becomes the callout's title.
        const [firstBlock, ...rest] = b.blocks;
        const lead = firstBlock?.kind === "para" ? firstBlock.text.match(/^\*\*([^*]+)\*\*\s*([\s\S]*)$/) : null;
        const body: Block[] = lead ? [{ kind: "para", text: lead[2] }, ...rest] : b.blocks;
        return (
          <Callout key={key} title={lead ? lead[1].replace(/[.:]$/, "") : undefined}>
            {renderBlocks(body, href, true)}
          </Callout>
        );
      }
      case "rule":
        return <hr key={key} className="my-10 border-border" />;
    }
  });
}

/** A page: its title (the first # heading), its "On this page" entries and its rendered body. */
export function renderMarkdown(markdown: string, href: HrefResolver): { title: string | null; toc: TocItem[]; body: React.ReactNode } {
  const blocks = parse(markdown);
  const titleAt = blocks.findIndex((b) => b.kind === "heading" && b.depth === 1);
  const title = titleAt >= 0 ? (blocks[titleAt] as { text: string }).text : null;
  const rest = titleAt >= 0 ? blocks.filter((_, i) => i !== titleAt) : blocks;
  const toc: TocItem[] = rest
    .filter((b): b is Extract<Block, { kind: "heading" }> => b.kind === "heading" && (b.depth === 2 || b.depth === 3))
    .map((b) => ({ id: b.id, title: b.text.replace(/[`*]/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1"), depth: b.depth as 2 | 3 }));
  return { title, toc, body: <>{renderBlocks(rest, href)}</> };
}
