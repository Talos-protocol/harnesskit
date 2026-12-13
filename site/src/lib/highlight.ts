/**
 * Syntax highlighting for the docs' code blocks, done at build time: no dependency and no
 * client JavaScript. A block is split into tokens by a small scanner per language; the
 * tokens joined back are always the original text.
 *
 * Languages: bash, console (a transcript with `$ ` prompts), json, toml, yaml, python, ts.
 * Anything else is plain text.
 */

export type TokenKind =
  | "comment"
  | "string"
  | "number"
  | "keyword"
  | "key"
  | "fn"
  | "var"
  | "flag"
  | "punct"
  | "prompt"
  | "quiet";

export type Token = { kind: TokenKind | null; text: string };

export type Lang = "bash" | "console" | "json" | "toml" | "yaml" | "python" | "ts" | "text";

type Decide = (match: string, rest: string) => TokenKind | null;
type Rule = [RegExp, TokenKind | null | Decide];

/** Try each rule at the current position; the first that matches wins, else one plain character. */
function scan(code: string, rules: Rule[]): Token[] {
  const out: Token[] = [];
  const push = (kind: TokenKind | null, text: string) => {
    const last = out[out.length - 1];
    if (last && last.kind === kind) last.text += text;
    else out.push({ kind, text });
  };
  let i = 0;
  while (i < code.length) {
    let matched = false;
    for (const [re, kind] of rules) {
      re.lastIndex = i;
      const m = re.exec(code);
      if (!m || m.index !== i || m[0].length === 0) continue;
      push(typeof kind === "function" ? kind(m[0], code.slice(i + m[0].length)) : kind, m[0]);
      i += m[0].length;
      matched = true;
      break;
    }
    if (!matched) push(null, code[i++]);
  }
  return out;
}

const words = (list: string) => new Set(list.split(" "));

const DQ = /"(?:[^"\\\n]|\\.)*"/y;
const SQ = /'(?:[^'\\\n]|\\.)*'/y;
const NUMBER = /(?<![\w.-])-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?![\w-])/y;

const JSON_RULES: Rule[] = [
  [/"(?:[^"\\\n]|\\.)*"(?=\s*:)/y, "key"],
  [DQ, "string"],
  [NUMBER, "number"],
  [/\b(?:true|false|null)\b/y, "keyword"],
  [/[{}[\],:]/y, "punct"],
  [/…/y, "comment"],
];

const TOML_RULES: Rule[] = [
  [/#.*/y, "comment"],
  [/(?<=^[ \t]*)\[\[?[^\]\n]+\]\]?/my, "keyword"],
  [/"""[\s\S]*?"""/y, "string"],
  [DQ, "string"],
  [/'[^'\n]*'/y, "string"],
  [/(?<=^[ \t]*)[A-Za-z0-9_.-]+(?=\s*=)/my, "key"],
  [/\b(?:true|false)\b/y, "number"],
  [NUMBER, "number"],
  [/[=[\],{}]/y, "punct"],
];

const YAML_RULES: Rule[] = [
  [/(?<!\S)#.*/y, "comment"],
  [/\$\{\{[\s\S]*?\}\}/y, "var"],
  [/(?<=^[ \t]*(?:-[ \t]+)?)[A-Za-z0-9_.-]+(?=:(?:\s|$))/my, "key"],
  [DQ, "string"],
  [/'[^'\n]*'/y, "string"],
  [/\b(?:true|false|null)\b/y, "number"],
  [NUMBER, "number"],
  [/(?<=^[ \t]*)-(?=\s)/my, "punct"],
];

const SHELL_KEYWORDS = words("if then else elif fi for in do done while until case esac function return export local set unset");

const BASH_RULES: Rule[] = [
  [/(?<!\S)#.*/y, "comment"],
  // A here-document: the marker line stays code, its body is quoted text.
  [/<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1/y, "punct"],
  [DQ, "string"],
  [/"(?:[^"\\]|\\.)*"/y, "string"],
  [/'[^']*'/y, "string"],
  [/\$\{[^}\n]*\}|\$[A-Za-z_]\w*|\$[?#@*$!0-9]/y, "var"],
  [/(?<=^[ \t]*)[A-Za-z_]\w*(?==)/my, "var"],
  [/(?<=\s)--?[A-Za-z][\w-]*/y, "flag"],
  [/(?<=(?:^|[|;&(]|\$\()[ \t]*)[A-Za-z_.~/][\w.~/@+-]*/my, (m) => (SHELL_KEYWORDS.has(m) ? "keyword" : "fn")],
  [/(?<=\b(?:then|do|else)[ \t]+)[A-Za-z_.~/][\w.~/@+-]*/y, "fn"],
  [/\b(?:then|do|done|fi|else|in)\b/y, "keyword"],
  [/&&|\|\||[|;]|\\$/my, "punct"],
  [/[^\s"'$|;&\\<#]+/y, null],
];

const PY_KEYWORDS = words(
  "and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case",
);
const PY_CONST = words("True False None");

const PYTHON_RULES: Rule[] = [
  [/#.*/y, "comment"],
  [/[rbfuRBFU]{0,2}(?:"""[\s\S]*?"""|'''[\s\S]*?''')/y, "string"],
  [/[rbfuRBFU]{0,2}"(?:[^"\\\n]|\\.)*"/y, "string"],
  [/[rbfuRBFU]{0,2}'(?:[^'\\\n]|\\.)*'/y, "string"],
  [/(?<=^[ \t]*)@[\w.]+/my, "key"],
  [/(?<=\b(?:def|class)[ \t]+)[A-Za-z_]\w*/y, "fn"],
  [
    /[A-Za-z_]\w*/y,
    (m, rest) => (PY_KEYWORDS.has(m) ? "keyword" : PY_CONST.has(m) ? "number" : rest.startsWith("(") ? "fn" : null),
  ],
  [NUMBER, "number"],
];

const TS_KEYWORDS = words(
  "as async await break case catch class const continue default delete do else export extends finally for from function if import in instanceof interface let new of return static switch throw try type typeof var void while yield",
);
const TS_CONST = words("true false null undefined this");

const TS_RULES: Rule[] = [
  [/\/\/.*/y, "comment"],
  [/\/\*[\s\S]*?\*\//y, "comment"],
  [/`(?:[^`\\]|\\.)*`/y, "string"],
  [DQ, "string"],
  [SQ, "string"],
  [/[A-Za-z_$][\w$]*(?=\s*:(?!:))/y, (m) => (TS_KEYWORDS.has(m) ? "keyword" : "key")],
  [
    /[A-Za-z_$][\w$]*/y,
    (m, rest) => (TS_KEYWORDS.has(m) ? "keyword" : TS_CONST.has(m) ? "number" : rest.startsWith("(") ? "fn" : null),
  ],
  [NUMBER, "number"],
];

const RULES: Partial<Record<Lang, Rule[]>> = {
  json: JSON_RULES,
  toml: TOML_RULES,
  yaml: YAML_RULES,
  python: PYTHON_RULES,
  ts: TS_RULES,
};

/** Shell, line by line, so a here-document's body is quoted text until its marker. */
function bash(code: string): Token[] {
  const out: Token[] = [];
  let until: string | null = null;
  const lines = code.split("\n");
  lines.forEach((line, n) => {
    const nl = n < lines.length - 1 ? "\n" : "";
    if (until !== null) {
      const ends = line.trim() === until;
      out.push({ kind: ends ? "punct" : "quiet", text: line + nl });
      if (ends) until = null;
      return;
    }
    out.push(...scan(line, BASH_RULES));
    if (nl) out.push({ kind: null, text: nl });
    const here = line.match(/<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1/);
    if (here) until = here[2];
  });
  return out;
}

/** A transcript: `$ ` lines are commands, the rest is output. */
function consoleTranscript(code: string): Token[] {
  const out: Token[] = [];
  const lines = code.split("\n");
  lines.forEach((line, n) => {
    const nl = n < lines.length - 1 ? "\n" : "";
    if (line.startsWith("$ ")) {
      out.push({ kind: "prompt", text: "$ " }, ...scan(line.slice(2), BASH_RULES));
      if (nl) out.push({ kind: null, text: nl });
    } else if (/^\s*>( |$)/.test(line)) {
      // What a person typed at a prompt.
      const at = line.indexOf(">") + 1;
      out.push({ kind: "prompt", text: line.slice(0, at) }, { kind: null, text: line.slice(at) + nl });
    } else {
      out.push({ kind: "quiet", text: line + nl });
    }
  });
  return out;
}

export function highlight(code: string, lang: Lang): Token[] {
  if (lang === "bash") return bash(code);
  if (lang === "console") return consoleTranscript(code);
  const rules = RULES[lang];
  return rules ? scan(code, rules) : [{ kind: null, text: code }];
}
