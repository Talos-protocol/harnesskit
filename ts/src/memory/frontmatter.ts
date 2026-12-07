/**
 * Minimal frontmatter for note files. We write every value as JSON, which is
 * valid YAML flow syntax, so files stay readable and diffable; we read that plus
 * the plain YAML a human is likely to type: unquoted scalars, `[a, b]` flow
 * lists and `- item` block lists. Nested YAML maps are not supported.
 */

export type Frontmatter = Record<string, unknown>;

function scalar(raw: string): unknown {
  const v = raw.trim();
  if (v === "") return "";
  try {
    return JSON.parse(v);
  } catch {
    // fall through to YAML-ish forms
  }
  if (v.startsWith("[") && v.endsWith("]")) {
    const inner = v.slice(1, -1).trim();
    return inner === "" ? [] : inner.split(",").map((s) => scalar(s));
  }
  if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) return v.slice(1, -1);
  return v;
}

export function parseFrontmatter(text: string): { data: Frontmatter; body: string } {
  const src = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!src.startsWith("---\n")) return { data: {}, body: src };
  const end = src.indexOf("\n---", 3); // 3: also finds the close of an empty block
  if (end < 0) return { data: {}, body: src };
  const head = src.slice(4, end).split("\n");
  const after = src.slice(end + 4);
  const body = after.startsWith("\n") ? after.slice(1) : after;
  const data: Frontmatter = {};
  let listKey: string | undefined;
  for (const line of head) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const item = /^\s+-\s*(.*)$/.exec(line);
    if (item && listKey) {
      (data[listKey] as unknown[]).push(scalar(item[1]!));
      continue;
    }
    const kv = /^([A-Za-z_][\w-]*)\s*:\s?(.*)$/.exec(line);
    if (!kv) continue;
    const [, key, value] = kv;
    if (value!.trim() === "") {
      data[key!] = [];
      listKey = key;
    } else {
      data[key!] = scalar(value!);
      listKey = undefined;
    }
  }
  return { data, body };
}

export function serializeFrontmatter(data: Frontmatter, body: string): string {
  const lines = Object.entries(data)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`);
  return `---\n${lines.join("\n")}\n---\n${body.endsWith("\n") ? body : `${body}\n`}`;
}
