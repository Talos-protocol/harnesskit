/**
 * A small YAML subset parser and serializer, sized for SKILL.md frontmatter.
 *
 * Supported: block maps (any depth), block lists (indented or at the key's indent, items may be
 * maps or lists), plain scalars with core-schema typing (null, bool, int, float, else string),
 * plain scalars folded over continuation lines, single- and double-quoted strings, `|` / `>`
 * block scalars with `-` / `+` chomping, single-line flow lists of scalars, `{}` and `[]`,
 * comments.
 *
 * Rejected with a YamlError naming the line: anchors, aliases, tags, flow maps, nested or
 * multi-line flow lists, complex keys, multiple documents, block indentation indicators, tabs
 * in indentation, duplicate keys, and an unquoted ": " inside a plain scalar.
 */

export type YamlValue = string | number | boolean | null | YamlValue[] | { [key: string]: YamlValue };

export class YamlError extends Error {
  /** 1-based line number within the parsed text. */
  readonly line: number;
  constructor(message: string, line: number) {
    super(`line ${line}: ${message}`);
    this.name = "YamlError";
    this.line = line;
  }
}

interface Line {
  /** 1-based line number. */
  n: number;
  indent: number;
  /** Text after the indentation (comments not yet stripped). */
  text: string;
  raw: string;
}

const isBlank = (l: Line) => l.text === "" || l.text.startsWith("#");

export function parseYaml(source: string): Record<string, YamlValue> {
  const lines: Line[] = source.split(/\r?\n/).map((raw, i) => {
    const m = /^([ \t]*)(.*)$/.exec(raw)!;
    const lead = m[1]!;
    const text = m[2]!.replace(/\s+$/, "");
    if (lead.includes("\t") && text !== "") throw new YamlError("tab characters are not allowed in indentation; use spaces", i + 1);
    return { n: i + 1, indent: lead.length, text, raw };
  });
  // A leading "---" document marker is allowed (and ignored).
  const lead = lines.find((l) => !isBlank(l));
  if (lead && lead.indent === 0 && lead.text === "---") lead.text = "";
  const p = new Parser(lines);
  const first = p.peek();
  if (!first) return {};
  if (first.indent !== 0) throw new YamlError("unexpected indentation at the top level", first.n);
  const value = p.block();
  const rest = p.peek();
  if (rest) throw new YamlError(`unexpected content at indent ${rest.indent}; check the indentation`, rest.n);
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new YamlError("the document must be a map of keys to values", first.n);
  }
  return value;
}

class Parser {
  private readonly lines: Line[];
  private i = 0;

  constructor(lines: Line[]) {
    this.lines = lines;
  }

  /** Next significant line (skips blanks and comment-only lines). */
  peek(): Line | undefined {
    while (this.i < this.lines.length) {
      const l = this.lines[this.i]!;
      if (!isBlank(l)) {
        if (l.indent === 0 && (l.text === "---" || l.text === "...")) {
          throw new YamlError("multiple documents (--- or ...) are not supported", l.n);
        }
        return l;
      }
      this.i++;
    }
    return undefined;
  }

  /** Parse the block that starts at the next significant line. */
  block(): YamlValue {
    const l = this.peek()!;
    return isSeqItem(l.text) ? this.seq(l.indent) : this.map(l.indent);
  }

  map(indent: number): Record<string, YamlValue> {
    const out: Record<string, YamlValue> = {};
    for (;;) {
      const l = this.peek();
      if (!l || l.indent < indent) return out;
      if (l.indent > indent) throw new YamlError(`unexpected indentation (expected ${indent} spaces, found ${l.indent})`, l.n);
      if (isSeqItem(l.text)) throw new YamlError('expected a "key: value" line, found a list item', l.n);
      this.i++;
      const { key, rest } = splitKey(l);
      if (Object.hasOwn(out, key)) throw new YamlError(`duplicate key "${key}"`, l.n);
      out[key] = this.value(rest, indent, l, true);
    }
  }

  seq(indent: number): YamlValue[] {
    const out: YamlValue[] = [];
    for (;;) {
      const l = this.peek();
      if (!l || l.indent < indent) return out;
      if (l.indent > indent) throw new YamlError(`unexpected indentation (expected ${indent} spaces, found ${l.indent})`, l.n);
      if (!isSeqItem(l.text)) return out; // a key at the same indent ends a compact list
      const after = l.text.slice(1);
      const pad = after.length - after.trimStart().length;
      const rest = after.trimStart();
      if (rest !== "" && !rest.startsWith("#") && findKeyColon(rest) !== -1 && !/^["'[{|>]/.test(rest)) {
        // "- key: value": reinterpret the line as the first line of a map at the content column.
        this.lines[this.i] = { n: l.n, indent: l.indent + 1 + pad, text: rest, raw: l.raw };
        out.push(this.map(l.indent + 1 + pad));
        continue;
      }
      this.i++;
      out.push(this.value(rest, indent, l, false));
    }
  }

  /** Parse the value text after "key:" or "- ". `indent` is the indent of the owning line. */
  value(rest: string, indent: number, l: Line, inMap: boolean): YamlValue {
    if (rest === "" || rest.startsWith("#")) {
      const next = this.peek();
      if (!next) return null;
      if (next.indent > indent) return this.block();
      if (inMap && next.indent === indent && isSeqItem(next.text)) return this.seq(indent);
      return null;
    }
    const c = rest[0]!;
    if (c === "&") throw new YamlError("anchors (&name) are not supported", l.n);
    if (c === "*") throw new YamlError(`aliases (*name) are not supported; write a literal star as "*"`, l.n);
    if (c === "!") throw new YamlError("tags (!tag) are not supported", l.n);
    if (c === "@" || c === "`" || c === "%") throw new YamlError(`"${c}" is reserved and cannot start a plain value; quote it`, l.n);
    if (c === "|" || c === ">") return this.blockScalar(rest, indent, l);
    if (c === "[") return flowList(rest, l.n);
    if (c === "{") {
      if (/^\{\s*\}\s*(#.*)?$/.test(rest)) return {};
      throw new YamlError("flow maps ({a: 1}) are not supported; use an indented block map", l.n);
    }
    if (c === '"' || c === "'") {
      const { value, end } = quoted(rest, 0, l.n);
      const tail = rest.slice(end).trim();
      if (tail !== "" && !tail.startsWith("#")) throw new YamlError(`unexpected text after the closing quote: "${tail}"`, l.n);
      return value;
    }
    let text = stripComment(rest);
    checkPlain(text, l.n);
    // Fold more-indented continuation lines into the plain scalar.
    for (;;) {
      const next = this.lines[this.i];
      if (!next || isBlank(next) || next.indent <= indent) break;
      if (isSeqItem(next.text) || findKeyColon(next.text) > 0) {
        throw new YamlError(`unexpected indentation: this line is nested under a key that already has a value on line ${l.n}`, next.n);
      }
      const piece = stripComment(next.text);
      checkPlain(piece, next.n);
      text += " " + piece;
      this.i++;
    }
    return typed(text);
  }

  blockScalar(header: string, indent: number, l: Line): string {
    const m = /^([|>])([-+]?)([0-9]?)([-+]?)\s*(#.*)?$/.exec(header);
    if (!m) throw new YamlError(`malformed block scalar header "${header}"`, l.n);
    if (m[3]) throw new YamlError("block scalar indentation indicators (|2) are not supported", l.n);
    const folded = m[1] === ">";
    const chomp = m[2] || m[4] || "";
    const body: { indent: number; text: string }[] = [];
    let blockIndent = -1;
    while (this.i < this.lines.length) {
      const next = this.lines[this.i]!;
      const empty = next.raw.trim() === "";
      if (!empty) {
        if (next.indent <= indent) break;
        if (blockIndent === -1) blockIndent = next.indent;
        if (next.indent < blockIndent) throw new YamlError(`block scalar line is less indented than its first line`, next.n);
      }
      body.push({ indent: next.indent, text: empty ? "" : next.raw.slice(blockIndent).replace(/\s+$/, "") });
      this.i++;
    }
    // Trailing blank lines belong to chomping, not content.
    let trailing = 0;
    while (body.length && body[body.length - 1]!.text === "") {
      body.pop();
      trailing++;
    }
    let text: string;
    if (!folded) {
      text = body.map((b) => b.text).join("\n");
    } else {
      text = "";
      let prev: "none" | "normal" | "more" | "blank" = "none";
      for (const b of body) {
        const more = b.text !== "" && (b.text.startsWith(" ") || b.text.startsWith("\t"));
        if (b.text === "") {
          text += "\n";
          prev = "blank";
        } else if (prev === "none") {
          text += b.text;
          prev = more ? "more" : "normal";
        } else if (prev === "normal" && !more) {
          text += " " + b.text;
          prev = "normal";
        } else {
          text += (prev === "blank" ? "" : "\n") + b.text;
          prev = more ? "more" : "normal";
        }
      }
    }
    if (body.length === 0) return chomp === "+" ? "\n".repeat(trailing) : "";
    if (chomp === "-") return text;
    if (chomp === "+") return text + "\n" + "\n".repeat(trailing);
    return text + "\n";
  }
}

function isSeqItem(text: string): boolean {
  return text === "-" || text.startsWith("- ");
}

/** Index of the ": " (or trailing ":") that separates a plain key from its value, or -1. */
function findKeyColon(text: string): number {
  if (text.startsWith('"') || text.startsWith("'")) return -1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "#" && (i === 0 || text[i - 1] === " ")) return -1;
    if (text[i] === ":" && (i === text.length - 1 || text[i + 1] === " ")) return i;
  }
  return -1;
}

function splitKey(l: Line): { key: string; rest: string } {
  const text = l.text;
  if (text.startsWith("? ") || text === "?") throw new YamlError("complex keys (? key) are not supported", l.n);
  if (text.startsWith('"') || text.startsWith("'")) {
    const { value, end } = quoted(text, 0, l.n);
    const after = text.slice(end);
    if (!/^\s*:(\s|$)/.test(after)) throw new YamlError('expected ":" after a quoted key', l.n);
    return { key: value, rest: after.replace(/^\s*:/, "").trim() };
  }
  const idx = findKeyColon(text);
  if (idx <= 0) throw new YamlError(`expected a "key: value" line, found "${text}"`, l.n);
  const key = text.slice(0, idx).trim();
  if (/^[[{&*!|>@`%]/.test(key)) throw new YamlError(`unsupported key syntax "${key}"`, l.n);
  return { key, rest: text.slice(idx + 1).trim() };
}

function stripComment(text: string): string {
  const idx = text.search(/(^|\s)#/);
  return (idx === -1 ? text : text.slice(0, idx)).trim();
}

function checkPlain(text: string, n: number) {
  if (/:\s/.test(text) || text.endsWith(":")) {
    throw new YamlError(`plain value contains ": "; quote the whole value ("...") or use a >- block scalar`, n);
  }
  if (/^[&*!]/.test(text)) throw new YamlError(`anchors, aliases and tags are not supported`, n);
}

function quoted(text: string, start: number, n: number): { value: string; end: number } {
  const q = text[start]!;
  let out = "";
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i]!;
    if (q === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          out += "'";
          i++;
          continue;
        }
        return { value: out, end: i + 1 };
      }
      out += ch;
      continue;
    }
    if (ch === '"') return { value: out, end: i + 1 };
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const e = text[++i];
    const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0", '"': '"', "\\": "\\", "/": "/", " ": " ", b: "\b", f: "\f", e: "\x1b" };
    if (e !== undefined && e in simple) {
      out += simple[e];
    } else if (e === "u" || e === "x" || e === "U") {
      const len = e === "x" ? 2 : e === "u" ? 4 : 8;
      const hex = text.slice(i + 1, i + 1 + len);
      if (!new RegExp(`^[0-9a-fA-F]{${len}}$`).test(hex)) throw new YamlError(`invalid \\${e} escape`, n);
      out += String.fromCodePoint(parseInt(hex, 16));
      i += len;
    } else {
      throw new YamlError(`unsupported escape "\\${e ?? ""}" in a double-quoted string`, n);
    }
  }
  throw new YamlError("unterminated quoted string (quoted strings must close on the same line)", n);
}

function flowList(text: string, n: number): YamlValue[] {
  const out: YamlValue[] = [];
  let i = 1;
  const skip = () => {
    while (text[i] === " ") i++;
  };
  skip();
  if (text[i] === "]") {
    i++;
  } else {
    for (;;) {
      skip();
      const c = text[i];
      if (c === undefined) throw new YamlError("flow lists must open and close on a single line", n);
      if (c === "[" || c === "{") throw new YamlError("nested flow collections are not supported", n);
      if (c === '"' || c === "'") {
        const q = quoted(text, i, n);
        out.push(q.value);
        i = q.end;
      } else {
        let j = i;
        while (j < text.length && text[j] !== "," && text[j] !== "]") j++;
        if (j >= text.length) throw new YamlError("flow lists must open and close on a single line", n);
        const item = text.slice(i, j).trim();
        if (item === "") throw new YamlError("empty item in a flow list", n);
        if (/^[&*!]/.test(item)) throw new YamlError("anchors, aliases and tags are not supported", n);
        out.push(typed(item));
        i = j;
      }
      skip();
      if (text[i] === ",") {
        i++;
        continue;
      }
      if (text[i] === "]") {
        i++;
        break;
      }
      throw new YamlError("flow lists must open and close on a single line", n);
    }
  }
  const tail = text.slice(i).trim();
  if (tail !== "" && !tail.startsWith("#")) throw new YamlError(`unexpected text after the flow list: "${tail}"`, n);
  return out;
}

function typed(text: string): YamlValue {
  if (text === "" || text === "~" || /^(null|Null|NULL)$/.test(text)) return null;
  if (/^(true|True|TRUE)$/.test(text)) return true;
  if (/^(false|False|FALSE)$/.test(text)) return false;
  if (/^[-+]?[0-9]+$/.test(text)) return Number(text);
  if (/^0x[0-9a-fA-F]+$/.test(text)) return parseInt(text.slice(2), 16);
  if (/^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$/.test(text)) return Number(text);
  return text;
}

/* -------------------------------- serializer ------------------------------- */

/** Serialize a map to block YAML that `parseYaml` (and any YAML 1.2 parser) reads back. */
export function stringifyYaml(value: Record<string, YamlValue>): string {
  return writeMap(value, 0);
}

function writeMap(map: Record<string, YamlValue>, indent: number): string {
  const pad = " ".repeat(indent);
  let out = "";
  for (const [k, v] of Object.entries(map)) {
    const key = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(k) ? k : JSON.stringify(k);
    out += `${pad}${key}:${writeNested(v, indent)}`;
  }
  return out;
}

function writeNested(v: YamlValue, indent: number): string {
  if (Array.isArray(v)) {
    if (v.length === 0) return " []\n";
    if (v.every((x) => x === null || typeof x !== "object")) {
      const inline = ` [${v.map((x) => scalar(x, true)).join(", ")}]`;
      if (inline.length <= 100) return inline + "\n";
    }
    const pad = " ".repeat(indent + 2);
    return "\n" + v.map((x) => `${pad}-${writeNested(x, indent + 2)}`).join("");
  }
  if (v !== null && typeof v === "object") {
    if (Object.keys(v).length === 0) return " {}\n";
    return "\n" + writeMap(v, indent + 2);
  }
  return ` ${scalar(v, false)}\n`;
}

function scalar(v: YamlValue, inFlow: boolean): string {
  if (v === null) return "null";
  if (typeof v === "boolean" || typeof v === "number") return String(v);
  if (typeof v !== "string") throw new TypeError("not a scalar");
  const safe =
    v !== "" &&
    v === v.trim() &&
    typed(v) === v &&
    !/^[-?:,[\]{}#&*!|>'"%@`]/.test(v) &&
    !/[\n\t]|:\s|:$|\s#/.test(v) &&
    !(inFlow && /[,[\]{}]/.test(v));
  return safe ? v : JSON.stringify(v);
}
