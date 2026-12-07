import { posix } from "node:path";

/**
 * Best-effort static analysis of POSIX shell commands, for the hook guards.
 *
 * It answers two questions about a `shell_run` command before it runs: which
 * paths might it write, and which programs does it invoke with which
 * arguments. It understands quoting, escapes, `;`/`&&`/`||`/`|`, subshells,
 * redirections, heredocs, `$(...)`/backticks/`<(...)`, simple variable
 * assignments, `cd`, wrappers (`env`, `sudo`, `xargs`, `sh -c`, `eval`, ...)
 * and the common file-writing utilities.
 *
 * It is NOT complete and cannot be: a command can compute paths at run time,
 * run a script, or call an interpreter. Writes it cannot place are listed in
 * `unresolved` instead of being guessed. The guarantee that protected files are
 * unchanged comes from the gate-time git-diff backstop
 * (`checkProtectedUnchanged` in harnesses/common.ts), not from this parser.
 */

type WordPart = { kind: "lit"; text: string; quoted: boolean } | { kind: "var"; name: string } | { kind: "dyn" };
export type Word = { parts: WordPart[] };
type Token = { type: "word"; word: Word } | { type: "op"; op: string };

/**
 * Where a write lands:
 * - `workspace`: `path` is normalized and relative to the sandbox root (`.` is the root);
 * - `outside`: outside the workspace (`/tmp/x`, `~/x`, `../x`); never protected;
 * - `absolute`: an absolute path that could not be placed (no roots given); matched by suffix;
 * - `relative`: relative to an unknown directory (after `cd "$X"`); matched by suffix.
 */
export type WriteScope = "workspace" | "outside" | "absolute" | "relative";

export type ShellWrite = {
  /** The program or construct that writes, e.g. `redirection`, `sed -i`, `git checkout`. */
  via: string;
  scope: WriteScope;
  /** Normalized path for display; `*` marks wildcards and unknown expansions. */
  path: string;
  /** True when everything below `path` may change too (`rm -r`, `git checkout dir`). */
  recursive: boolean;
  /** Encoded pattern used for matching (internal). */
  readonly pattern: string;
};

export type ShellCommand = { name: string; args: string[] };
export type ShellAssignment = { name: string; value: string };

export type ShellAnalysis = {
  /** Every program invocation found, after stripping wrappers, with literal argument text. */
  commands: ShellCommand[];
  /** Every variable assignment: `X=1 cmd`, `X=1`, `export X=1`, `env X=1 cmd`. */
  assignments: ShellAssignment[];
  writes: ShellWrite[];
  /** Constructs that may write files at paths this analysis cannot know. */
  unresolved: string[];
};

export type AnalyzeOptions = {
  /** Absolute paths that name the workspace root (host path, container mount, realpath). */
  roots?: readonly string[];
};

// Sentinels for wildcards inside encoded paths (private-use code points).
const ANY = "\uE000"; // unknown expansion: any characters, including '/'
const STAR = "\uE001"; // glob *
const QMARK = "\uE002"; // glob ?
const CLASS_OPEN = "\uE003";
const CLASS_CLOSE = "\uE004";

/* --------------------------------- lexer --------------------------------- */

const OPS = ["&&", "||", ";;", "|&", "&>>", "&>", ">>", ">|", ">&", "<<<", "<<-", "<<", "<>", "<&", "|", "&", ";", "(", ")", ">", "<"];
const REDIRECT_OPS = new Set(["&>>", "&>", ">>", ">|", ">&", "<<<", "<<-", "<<", "<>", "<&", ">", "<"]);
const WRITE_REDIRECTS = new Set(["&>>", "&>", ">>", ">|", "<>", ">"]);

function lex(src: string, subs: string[]): Token[] {
  const tokens: Token[] = [];
  let parts: WordPart[] | null = null;
  const pendingHeredocs: { delim: string; strip: boolean }[] = [];
  let i = 0;

  const lit = (text: string, quoted: boolean) => {
    parts ??= [];
    const last = parts[parts.length - 1];
    if (last && last.kind === "lit" && last.quoted === quoted) last.text += text;
    else parts.push({ kind: "lit", text, quoted });
  };
  const push = (p: WordPart) => {
    parts ??= [];
    parts.push(p);
  };
  const endWord = () => {
    if (parts === null) return;
    const word: Word = { parts };
    parts = null;
    const prev = tokens[tokens.length - 1];
    if (prev?.type === "op" && (prev.op === "<<" || prev.op === "<<-")) pendingHeredocs.push({ delim: literalText(word), strip: prev.op === "<<-" });
    tokens.push({ type: "word", word });
  };

  /** Read a balanced `( ... )` starting after the opening paren; returns [inner, index after ')']. */
  const balanced = (start: number): [string, number] => {
    let depth = 1;
    let j = start;
    while (j < src.length) {
      const c = src[j]!;
      if (c === "\\") j += 2;
      else if (c === "'") j = closeSingle(j);
      else if (c === '"') j = closeDouble(j);
      else if (c === "(") (depth++, j++);
      else if (c === ")") {
        depth--;
        if (depth === 0) return [src.slice(start, j), j + 1];
        j++;
      } else j++;
    }
    return [src.slice(start), src.length];
  };
  const closeSingle = (j: number) => {
    const k = src.indexOf("'", j + 1);
    return k < 0 ? src.length : k + 1;
  };
  const closeDouble = (j: number) => {
    let k = j + 1;
    while (k < src.length && src[k] !== '"') k += src[k] === "\\" ? 2 : 1;
    return Math.min(k + 1, src.length);
  };

  const readDollar = (j: number, quoted: boolean): number => {
    const n = src[j + 1];
    if (src.startsWith("$((", j)) {
      const [, end] = balanced(j + 2);
      push({ kind: "dyn" });
      return end;
    }
    if (n === "(") {
      const [inner, end] = balanced(j + 2);
      subs.push(inner);
      push({ kind: "dyn" });
      return end;
    }
    if (n === "{") {
      const k = src.indexOf("}", j + 2);
      const end = k < 0 ? src.length : k + 1;
      const body = src.slice(j + 2, end - 1);
      push(/^[A-Za-z_]\w*$/.test(body) ? { kind: "var", name: body } : { kind: "dyn" });
      return end;
    }
    if (n === "'" && !quoted) {
      const end = closeSingle(j + 1);
      lit(src.slice(j + 2, end - 1).replace(/\\(.)/g, "$1"), true);
      return end;
    }
    const m = /^[A-Za-z_]\w*/.exec(src.slice(j + 1));
    if (m) {
      push({ kind: "var", name: m[0] });
      return j + 1 + m[0].length;
    }
    if (n !== undefined && /[0-9@*#?$!-]/.test(n)) {
      push({ kind: "dyn" });
      return j + 2;
    }
    lit("$", quoted);
    return j + 1;
  };
  const readBacktick = (j: number): number => {
    let k = j + 1;
    let inner = "";
    while (k < src.length && src[k] !== "`") {
      if (src[k] === "\\" && k + 1 < src.length) {
        inner += src[k + 1];
        k += 2;
      } else inner += src[k++];
    }
    subs.push(inner);
    push({ kind: "dyn" });
    return k + 1;
  };

  while (i < src.length) {
    const c = src[i]!;
    if (c === " " || c === "\t" || c === "\r") {
      endWord();
      i++;
    } else if (c === "\n") {
      endWord();
      tokens.push({ type: "op", op: ";" });
      i++;
      // Heredoc bodies are data, not commands.
      while (pendingHeredocs.length > 0) {
        const { delim, strip } = pendingHeredocs.shift()!;
        while (i < src.length) {
          const nl = src.indexOf("\n", i);
          const line = src.slice(i, nl < 0 ? src.length : nl);
          i = nl < 0 ? src.length : nl + 1;
          if ((strip ? line.replace(/^\t+/, "") : line) === delim) break;
        }
      }
    } else if (c === "\\") {
      if (src[i + 1] !== "\n") lit(src[i + 1] ?? "", true);
      i += 2;
    } else if (c === "'") {
      const end = closeSingle(i);
      lit(src.slice(i + 1, end - 1), true);
      i = end;
    } else if (c === '"') {
      parts ??= [];
      let k = i + 1;
      while (k < src.length && src[k] !== '"') {
        const d = src[k]!;
        if (d === "\\" && k + 1 < src.length && '$`"\\\n'.includes(src[k + 1]!)) {
          if (src[k + 1] !== "\n") lit(src[k + 1]!, true);
          k += 2;
        } else if (d === "$") k = readDollar(k, true);
        else if (d === "`") k = readBacktick(k);
        else {
          lit(d, true);
          k++;
        }
      }
      i = k + 1;
    } else if (c === "$") {
      i = readDollar(i, false);
    } else if (c === "`") {
      i = readBacktick(i);
    } else if (c === "#" && parts === null) {
      const nl = src.indexOf("\n", i);
      i = nl < 0 ? src.length : nl;
    } else if ((c === "<" || c === ">") && src[i + 1] === "(") {
      // Process substitution: the inner command runs; the word is a /dev/fd path.
      const [inner, end] = balanced(i + 2);
      subs.push(inner);
      push({ kind: "dyn" });
      i = end;
    } else {
      const fd = parts === null ? /^\d+(?=[<>])/.exec(src.slice(i)) : null;
      const at = fd ? i + fd[0].length : i;
      const op = OPS.find((o) => src.startsWith(o, at));
      if (op) {
        endWord();
        tokens.push({ type: "op", op });
        i = at + op.length;
      } else {
        lit(c, false);
        i++;
      }
    }
  }
  endWord();
  return tokens;
}

/** The literal text of a word, ignoring expansions (used for heredoc delimiters and keywords). */
function literalText(w: Word): string {
  return w.parts.map((p) => (p.kind === "lit" ? p.text : "")).join("");
}

/* ------------------------------- analysis -------------------------------- */

type Cwd = { kind: "ws"; rel: string } | { kind: "abs"; path: string } | { kind: "unknown" };
type State = { cwd: Cwd; vars: Map<string, string | null>; roots: string[]; depth: number };

const KEYWORDS = new Set(["!", "{", "}", "then", "do", "else", "elif", "if", "while", "until", "fi", "done", "esac", "time"]);

export function analyzeShell(command: string, opts: AnalyzeOptions = {}): ShellAnalysis {
  const out: ShellAnalysis = { commands: [], assignments: [], writes: [], unresolved: [] };
  const roots = (opts.roots ?? []).map((r) => posix.normalize(r.replace(/\\/g, "/")).replace(/\/+$/, "")).filter((r) => r.length > 0);
  run(command, { cwd: { kind: "ws", rel: "." }, vars: new Map(), roots, depth: 0 }, out);
  return out;
}

function run(src: string, state: State, out: ShellAnalysis): void {
  if (state.depth > 8) {
    out.unresolved.push("deeply nested command");
    return;
  }
  const subs: string[] = [];
  const tokens = lex(src, subs);
  const cwdStack: Cwd[] = [];
  let words: Word[] = [];
  let redirects: { op: string; target: Word }[] = [];

  const flush = () => {
    if (words.length > 0 || redirects.length > 0) simpleCommand(words, redirects, state, out);
    words = [];
    redirects = [];
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.type === "word") {
      words.push(t.word);
      continue;
    }
    if (REDIRECT_OPS.has(t.op)) {
      const next = tokens[i + 1];
      if (next?.type === "word") {
        redirects.push({ op: t.op, target: next.word });
        i++;
      }
      continue;
    }
    flush();
    if (t.op === "(") cwdStack.push(state.cwd);
    else if (t.op === ")") state.cwd = cwdStack.pop() ?? state.cwd;
  }
  flush();
  for (const s of subs) run(s, { ...state, vars: new Map(state.vars), depth: state.depth + 1 }, out);
}

function simpleCommand(words: Word[], redirects: { op: string; target: Word }[], state: State, out: ShellAnalysis): void {
  for (const r of redirects) {
    if (WRITE_REDIRECTS.has(r.op) || (r.op === ">&" && !/^(\d+|-)$/.test(literalText(r.target)))) {
      if (isDevice(r.target, state)) continue;
      addWrite(out, state, r.target, "redirection", false);
    }
  }
  let i = 0;
  const env: ShellAssignment[] = [];
  while (i < words.length && assignment(words[i]!, state)) {
    const a = assignment(words[i]!, state)!;
    env.push(a);
    out.assignments.push(a);
    i++;
  }
  if (i === words.length) {
    // Bare assignments set shell variables for the rest of the command line.
    for (const w of words) {
      const a = assignment(w, state)!;
      state.vars.set(a.name, a.exact ? a.value : null);
    }
    return;
  }
  argv(words.slice(i), state, out);
}

function assignment(w: Word, state: State): (ShellAssignment & { exact: boolean }) | null {
  const first = w.parts[0];
  if (!first || first.kind !== "lit" || first.quoted) return null;
  const m = /^([A-Za-z_]\w*)=/.exec(first.text);
  if (!m) return null;
  const rest: Word = { parts: [{ ...first, text: first.text.slice(m[0].length) }, ...w.parts.slice(1)] };
  const v = expand(rest, state);
  return { name: m[1]!, value: v.text, exact: v.exact };
}

/** Expand a word with known variables. `text` renders unknowns as `*`; `encoded` keeps wildcard sentinels. */
function expand(w: Word, state: State): { text: string; encoded: string; exact: boolean } {
  let text = "";
  let encoded = "";
  let exact = true;
  for (const p of w.parts) {
    if (p.kind === "lit") {
      text += p.text;
      if (p.quoted) encoded += p.text;
      else {
        let k = 0;
        while (k < p.text.length) {
          const c = p.text[k]!;
          if (c === "*") (encoded += STAR, (exact = false));
          else if (c === "?") (encoded += QMARK, (exact = false));
          else if (c === "[" && p.text.indexOf("]", k + 2) > k) {
            const close = p.text.indexOf("]", k + 2);
            encoded += CLASS_OPEN + p.text.slice(k + 1, close) + CLASS_CLOSE;
            exact = false;
            k = close;
          } else encoded += c;
          k++;
        }
      }
    } else if (p.kind === "var" && typeof state.vars.get(p.name) === "string") {
      const v = state.vars.get(p.name)!;
      text += v;
      encoded += v;
    } else {
      text += "*";
      encoded += ANY;
      exact = false;
    }
  }
  return { text, encoded, exact };
}

const isOption = (w: Word) => {
  const f = w.parts[0];
  return f?.kind === "lit" && !f.quoted && f.text.startsWith("-") && f.text !== "-";
};
const textOf = (w: Word, state: State) => expand(w, state).text;

function isDevice(w: Word, state: State): boolean {
  const t = textOf(w, state);
  return /^\/dev\/(null|stdout|stderr|tty|fd\/\d+|zero)$/.test(t);
}

/** Split arguments into options and operands; `valued` options consume the next word. */
function operands(args: Word[], state: State, valued: Set<string> = new Set()): { opts: string[]; values: Map<string, Word>; ops: Word[] } {
  const opts: string[] = [];
  const values = new Map<string, Word>();
  const ops: Word[] = [];
  let dashdash = false;
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    if (!dashdash && isOption(w)) {
      const t = textOf(w, state);
      if (t === "--") {
        dashdash = true;
        continue;
      }
      opts.push(t);
      const name = t.includes("=") ? t.slice(0, t.indexOf("=")) : t;
      if (valued.has(name) && !t.includes("=") && i + 1 < args.length) values.set(name, args[++i]!);
      continue;
    }
    ops.push(w);
  }
  return { opts, values, ops };
}

const WRAPPERS = new Set(["sudo", "doas", "npx", "bunx", "pnpx", "uvx", "command", "builtin", "exec", "nohup", "nice", "time", "timeout", "stdbuf", "ionice", "chronic", "unbuffer"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"]);
const INTERPRETERS: Record<string, string[]> = {
  node: ["-e", "--eval", "-p", "--print"],
  python: ["-c"],
  python3: ["-c"],
  ruby: ["-e"],
  deno: ["eval"],
  bun: ["-e", "--eval"],
  php: ["-r"],
  osascript: ["-e"],
};
/** In-place formatters: `write` lists the flags that make them write (none = always); `sub` the subcommands that write. */
const FORMATTERS: Record<string, { write?: string[]; sub?: string[] }> = {
  prettier: { write: ["--write", "-w"] },
  eslint: { write: ["--fix"] },
  biome: { sub: ["format", "check", "lint"], write: ["--write", "--apply", "--fix"] },
  black: {},
  isort: {},
  autopep8: { write: ["-i", "--in-place"] },
  ruff: { sub: ["format"] },
  gofmt: { write: ["-w"] },
  rustfmt: {},
  "clang-format": { write: ["-i"] },
};
const WRITE_ALL = new Set(["rm", "unlink", "rmdir", "shred", "truncate", "touch", "chmod", "chown", "chgrp", "tee", "vi", "vim", "nvim", "nano", "emacs", "ed", "ex"]);

function argv(words: Word[], state: State, out: ShellAnalysis): void {
  while (words.length > 0 && KEYWORDS.has(literalText(words[0]!)) && words[0]!.parts.every((p) => p.kind === "lit" && !p.quoted)) words = words.slice(1);
  if (words.length === 0) return;
  const head = expand(words[0]!, state);
  if (!head.exact) {
    out.unresolved.push(`dynamic command ${head.text}`);
    return;
  }
  const name = posix.basename(head.text);
  const args = words.slice(1);
  out.commands.push({ name, args: args.map((w) => textOf(w, state)) });
  const write = (w: Word, via: string, recursive = false) => addWrite(out, state, w, via, recursive);

  if (name === "for" || name === "case" || name === "function" || name === "select") return;

  if (WRAPPERS.has(name)) {
    // Skip the wrapper's own options (and their values where they take one), then analyze the rest.
    let k = 0;
    const valued = new Set(["-u", "-g", "-C", "-D", "-n", "-s", "-k", "-c", "-p", "-h", "-U", "-r", "-t"]);
    while (k < args.length && isOption(args[k]!)) k += valued.has(textOf(args[k]!, state)) && name !== "command" ? 2 : 1;
    if (name === "timeout" && k < args.length) k++; // duration
    if (name === "nice" && k < args.length && /^-?\d+$/.test(textOf(args[k]!, state))) k++;
    argv(args.slice(k), state, out);
    return;
  }
  if (name === "env") {
    let k = 0;
    let cwd = state.cwd;
    while (k < args.length) {
      const t = textOf(args[k]!, state);
      if (t === "-u" || t === "--unset") k += 2;
      else if (t === "-C" || t === "--chdir") {
        if (k + 1 < args.length) cwd = changeDir(state, args[k + 1]!, cwd);
        k += 2;
      } else if (t === "-S" || t === "--split-string") {
        if (k + 1 < args.length) run(textOf(args[k + 1]!, state), { ...state, cwd, depth: state.depth + 1 }, out);
        return;
      } else if (isOption(args[k]!)) k++;
      else if (assignment(args[k]!, state)) {
        out.assignments.push(assignment(args[k]!, state)!);
        k++;
      } else break;
    }
    argv(args.slice(k), { ...state, cwd }, out);
    return;
  }
  if (SHELLS.has(name)) {
    const c = args.findIndex((w) => isOption(w) && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(textOf(w, state)));
    if (c >= 0 && c + 1 < args.length) run(textOf(args[c + 1]!, state), { ...state, vars: new Map(state.vars), depth: state.depth + 1 }, out);
    else out.unresolved.push(`${name} script`);
    return;
  }
  if (name === "eval") {
    run(args.map((w) => textOf(w, state)).join(" "), { ...state, depth: state.depth + 1 }, out);
    return;
  }
  if (name === "source" || name === ".") {
    out.unresolved.push(`${name} script`);
    return;
  }
  if (name === "cd" || name === "pushd") {
    const target = args.find((w) => !isOption(w));
    state.cwd = target ? changeDir(state, target, state.cwd) : { kind: "unknown" };
    return;
  }
  if (name === "popd") {
    state.cwd = { kind: "unknown" };
    return;
  }
  if (name === "export" || name === "declare" || name === "typeset" || name === "local" || name === "readonly") {
    for (const w of args) {
      const a = assignment(w, state);
      if (a) {
        out.assignments.push(a);
        state.vars.set(a.name, a.exact ? a.value : null);
      }
    }
    return;
  }
  if (name === "unset") {
    for (const w of args) state.vars.delete(textOf(w, state));
    return;
  }
  if (name === "xargs") {
    let k = 0;
    const valued = new Set(["-n", "-I", "-L", "-P", "-d", "-E", "-s", "-a", "--max-args", "--replace", "--max-lines", "--max-procs", "--delimiter", "--arg-file"]);
    while (k < args.length && isOption(args[k]!)) k += valued.has(textOf(args[k]!, state)) ? 2 : 1;
    const inner: ShellAnalysis = { commands: [], assignments: [], writes: [], unresolved: [] };
    argv(args.slice(k), state, inner);
    merge(out, inner);
    if (inner.writes.length > 0 || isWriter(args.slice(k), state)) out.unresolved.push(`xargs ${textOf(args[k] ?? { parts: [] }, state)} (targets from stdin)`);
    return;
  }
  if (name === "find") {
    let k = 0;
    while (k < args.length && !/^[-(!]/.test(textOf(args[k]!, state))) k++;
    const starts = args.slice(0, k);
    const expr = args.slice(k).map((w) => textOf(w, state));
    let writes = expr.includes("-delete");
    for (let e = 0; e < expr.length; e++) {
      if (["-exec", "-execdir", "-ok", "-okdir"].includes(expr[e]!)) {
        let end = e + 1;
        while (end < expr.length && expr[end] !== ";" && expr[end] !== "+") end++;
        const innerWords = args.slice(k + e + 1, k + end);
        const inner: ShellAnalysis = { commands: [], assignments: [], writes: [], unresolved: [] };
        argv(innerWords, state, inner);
        out.commands.push(...inner.commands);
        out.assignments.push(...inner.assignments);
        if (inner.writes.length > 0 || inner.unresolved.length > 0) writes = true;
        e = end;
      }
    }
    if (writes) for (const s of starts.length ? starts : [lw(".")]) write(s, "find", true);
    return;
  }
  if (name in INTERPRETERS) {
    const flags = INTERPRETERS[name]!;
    if (args.some((w) => flags.includes(textOf(w, state)) || flags.some((f) => f.startsWith("--") && textOf(w, state).startsWith(`${f}=`)))) out.unresolved.push(`${name} inline script`);
    return;
  }

  if (WRITE_ALL.has(name)) {
    const valued = new Set(["-r", "--reference", "-s", "--size", "-n", "-t", "-d"]);
    const { opts, ops } = operands(args, state, name === "tee" || name === "rm" ? new Set() : valued);
    const recursive = opts.some((o) => /^-[a-zA-Z]*[rR]/.test(o) && !o.startsWith("--") || o === "--recursive") && name !== "touch" && name !== "truncate";
    for (const w of ops) write(w, name, recursive || name === "rmdir");
    return;
  }
  if (name === "cp" || name === "mv" || name === "ln" || name === "install" || name === "rsync") {
    const { opts, values, ops } = operands(args, state, new Set(["-t", "--target-directory", "-S", "--suffix", "-m", "--mode", "-o", "--owner", "-g", "--group", "-e", "--rsh"]));
    const targetOpt = values.get("-t") ?? values.get("--target-directory") ?? optValue(opts, "--target-directory");
    const sources = targetOpt ? ops : ops.slice(0, -1);
    const dest = targetOpt ?? ops[ops.length - 1];
    if (!dest) return;
    const recursive = name === "rsync" || opts.some((o) => /^-[a-zA-Z]*[rRa]/.test(o) && !o.startsWith("--") || o === "--recursive");
    write(dest, name, false);
    for (const s of sources) write(joinWord(dest, basenameWord(s)), name, recursive);
    if (name === "mv" || (name === "rsync" && opts.includes("--remove-source-files"))) for (const s of sources) write(s, name, true);
    return;
  }
  if (name === "sed" || name === "gsed" || name === "perl" || name === "ruby") {
    const inPlace = args.some((w) => {
      const t = textOf(w, state);
      if (!isOption(w)) return false;
      if (t.startsWith("--in-place")) return true;
      if (t.startsWith("--")) return false;
      // The in-place flag may be clustered (`-ni`, `-pi`) or carry a suffix (`-i.bak`); letters before it must not take a value.
      const m = (name === "sed" || name === "gsed" ? /^-([a-zA-Z]*?)[iI]/ : /^-([a-zA-Z]*?)i/).exec(t);
      return m !== null && !/[efEl]/.test(m[1]!);
    });
    if (!inPlace) return;
    const sed = name === "sed" || name === "gsed";
    // BSD `sed -i ''` / `sed -i .bak`: the in-place flag's separate suffix argument is not a file.
    const rest = args.filter((w, k) => {
      const prev = k > 0 ? textOf(args[k - 1]!, state) : "";
      const t = textOf(w, state);
      return !(sed && (prev === "-i" || prev === "-I") && !isOption(w) && (t === "" || t.startsWith(".")));
    });
    const scriptOpts = sed ? ["-e", "--expression", "-f", "--file"] : ["-e", "-E"];
    const { opts, ops } = operands(rest, state, new Set([...scriptOpts, ...(sed ? ["-l"] : ["-I"])]));
    const scriptGiven = opts.some((o) => scriptOpts.some((s) => o === s || o.startsWith(`${s}=`)) || (!sed && /^-[a-zA-Z]*[eE]$/.test(o)));
    for (const w of scriptGiven ? ops : ops.slice(1)) write(w, `${name} -i`);
    return;
  }
  if (name === "awk" || name === "gawk") {
    const texts = args.map((w) => textOf(w, state));
    const inplace = texts.some((t, k) => (t === "-i" && texts[k + 1] === "inplace") || t === "-iinplace" || t === "--include=inplace");
    if (!inplace) return;
    const { ops } = operands(args, state, new Set(["-i", "-f", "-v", "--include", "--file", "--assign"]));
    for (const w of ops) write(w, `${name} -i inplace`);
    return;
  }
  if (FORMATTERS[name]) {
    // Formatters and fixers rewrite their operands (directories recursively) when the write flag is present.
    const flag = FORMATTERS[name]!;
    const texts = args.map((w) => textOf(w, state));
    const sub = flag.sub ? texts[0] : undefined;
    if (flag.sub && !flag.sub.includes(sub ?? "")) return;
    if (flag.write && !texts.some((t) => flag.write!.includes(t))) return;
    const { ops } = operands(flag.sub ? args.slice(1) : args, state, new Set(["--config", "-c", "--ignore-path", "--parser"]));
    for (const w of ops.length ? ops : [lw(".")]) write(w, name, true);
    return;
  }
  if (name === "dd") {
    for (const w of args) {
      const t = textOf(w, state);
      if (t.startsWith("of=")) write(stripPrefix(w, 3), "dd");
    }
    return;
  }
  if (name === "curl" || name === "wget") {
    const { opts, values } = operands(args, state, new Set(["-o", "--output", "-O", "--output-document", "-P", "--directory-prefix", "-H", "-d", "-X", "-u", "-A", "-e", "--data", "--header"]));
    const target = name === "curl" ? (values.get("-o") ?? values.get("--output")) : (values.get("-O") ?? values.get("--output-document"));
    if (target) write(target, name);
    else if (name === "curl" && opts.some((o) => o === "-O" || o === "--remote-name" || o === "-J")) out.unresolved.push("curl -O (remote file name)");
    else if (name === "wget" && !opts.some((o) => o === "--spider")) out.unresolved.push("wget (remote file name)");
    return;
  }
  if (name === "tar" || name === "unzip") {
    const texts = args.map((w) => textOf(w, state));
    if (name === "tar") {
      // Old-style bundles (`tar xzf a.tgz`) and short clusters (`-xzf`).
      const isFlags = (t: string, k: number) => /^-[a-zA-Z]+$/.test(t) || (k === 0 && /^[a-zA-Z]+$/.test(t));
      const flags = texts.filter(isFlags).join("");
      const extract = flags.includes("x") || texts.includes("--extract") || texts.includes("--get");
      if (!extract) {
        if (!flags.includes("c") && !texts.includes("--create")) return;
        const f = texts.findIndex((t, k) => isFlags(t, k) && t.endsWith("f"));
        const file = texts.find((t) => t.startsWith("--file="));
        if (file) write(lw(file.slice(7)), "tar");
        else if (f >= 0 && args[f + 1]) write(args[f + 1]!, "tar");
        return;
      }
      const c = texts.findIndex((t) => t === "-C" || t === "--directory");
      write(c >= 0 && args[c + 1] ? args[c + 1]! : lw("."), "tar -x", true);
    } else {
      if (texts.some((t) => /^-[a-zA-Z]*[lptvZ]/.test(t))) return;
      const d = texts.indexOf("-d");
      write(d >= 0 && args[d + 1] ? args[d + 1]! : lw("."), "unzip", true);
    }
    return;
  }
  if (name === "patch") {
    const { values, ops } = operands(args, state, new Set(["-o", "--output", "-p", "-i", "--input", "-d", "--directory", "-r", "-B", "-z"]));
    const o = values.get("-o") ?? values.get("--output");
    if (o) write(o, "patch");
    else if (ops[0]) write(ops[0], "patch");
    else out.unresolved.push("patch (targets from the diff)");
    return;
  }
  if (name === "git") {
    gitWrites(args, state, out);
    return;
  }
}

function gitWrites(args: Word[], state: State, out: ShellAnalysis): void {
  let k = 0;
  let cwd = state.cwd;
  const valued = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--exec-path"]);
  while (k < args.length && isOption(args[k]!)) {
    const t = textOf(args[k]!, state);
    if (t === "-C" && args[k + 1]) cwd = changeDir(state, args[k + 1]!, cwd);
    k += valued.has(t) ? 2 : 1;
  }
  const sub = args[k] ? textOf(args[k]!, state) : "";
  const rest = args.slice(k + 1);
  const st: State = { ...state, cwd };
  const texts = rest.map((w) => textOf(w, st));
  const add = (w: Word, recursive = true) => addWrite(out, st, w, `git ${sub}`, recursive);
  const pathArgs = (valuedOpts: string[]) => {
    const dd = texts.indexOf("--");
    if (dd >= 0) return rest.slice(dd + 1);
    return operands(rest, st, new Set(valuedOpts)).ops;
  };
  switch (sub) {
    case "checkout":
      for (const w of pathArgs(["-b", "-B", "--orphan", "--conflict", "--pathspec-from-file"])) add(w);
      return;
    case "restore": {
      if (texts.some((t) => t === "--staged" || t === "-S") && !texts.some((t) => t === "--worktree" || t === "-W")) return;
      for (const w of pathArgs(["-s", "--source", "--pathspec-from-file"])) add(w);
      return;
    }
    case "rm":
      if (texts.includes("--cached")) return;
      for (const w of pathArgs([])) add(w);
      return;
    case "mv":
      for (const w of pathArgs([])) add(w);
      return;
    case "clean": {
      const paths = pathArgs(["-e", "--exclude"]);
      for (const w of paths.length ? paths : [lw(".")]) add(w);
      return;
    }
    case "stash": {
      const op = texts[0] ?? "push";
      if (["list", "show", "create", "store", "branch"].includes(op)) return;
      add(lw("."));
      return;
    }
    case "reset":
      if (texts.some((t) => t === "--hard" || t === "--merge" || t === "--keep")) add(lw("."));
      return;
    case "switch":
    case "merge":
    case "rebase":
    case "pull":
    case "cherry-pick":
    case "revert":
      add(lw("."));
      return;
    case "apply":
    case "am":
      if (!texts.some((t) => t === "--check" || t === "--stat" || t === "--numstat" || t === "--summary" || t === "--cached")) out.unresolved.push(`git ${sub} (targets from the patch)`);
      return;
    default:
      return;
  }
}

function isWriter(words: Word[], state: State): boolean {
  const name = words[0] ? posix.basename(textOf(words[0], state)) : "";
  return WRITE_ALL.has(name) || ["cp", "mv", "ln", "install", "sed", "perl", "dd", "git"].includes(name);
}

function merge(out: ShellAnalysis, inner: ShellAnalysis) {
  out.commands.push(...inner.commands);
  out.assignments.push(...inner.assignments);
  out.writes.push(...inner.writes);
  out.unresolved.push(...inner.unresolved);
}

function optValue(opts: string[], name: string): Word | undefined {
  const o = opts.find((x) => x.startsWith(`${name}=`));
  return o ? lw(o.slice(name.length + 1)) : undefined;
}

/** A literal (quoted) word. */
function lw(text: string): Word {
  return { parts: [{ kind: "lit", text, quoted: true }] };
}

function stripPrefix(w: Word, n: number): Word {
  const [first, ...rest] = w.parts;
  if (!first || first.kind !== "lit") return w;
  return { parts: [{ ...first, text: first.text.slice(n) }, ...rest] };
}

function joinWord(dir: Word, name: Word): Word {
  return { parts: [...dir.parts, { kind: "lit", text: "/", quoted: true }, ...name.parts] };
}

function basenameWord(w: Word): Word {
  const parts: WordPart[] = [];
  for (let k = w.parts.length - 1; k >= 0; k--) {
    const p = w.parts[k]!;
    if (p.kind === "lit") {
      const trimmed = parts.length === 0 ? p.text.replace(/\/+$/, "") : p.text;
      const slash = trimmed.lastIndexOf("/");
      if (slash >= 0) {
        parts.unshift({ ...p, text: trimmed.slice(slash + 1) });
        break;
      }
      parts.unshift({ ...p, text: trimmed });
    } else parts.unshift(p);
  }
  return { parts };
}

function changeDir(state: State, target: Word, from: Cwd): Cwd {
  const v = expand(target, state);
  if (!v.exact || v.text === "-" || v.text.startsWith("~")) return { kind: "unknown" };
  let abs: string;
  if (v.text.startsWith("/")) abs = posix.normalize(v.text);
  else if (from.kind === "abs") abs = posix.normalize(posix.join(from.path, v.text));
  else if (from.kind === "unknown") return { kind: "unknown" };
  else {
    const rel = posix.normalize(posix.join(from.rel, v.text)).replace(/\/+$/, "") || ".";
    if (rel !== ".." && !rel.startsWith("../")) return { kind: "ws", rel };
    if (!state.roots[0]) return { kind: "unknown" };
    abs = posix.normalize(posix.join(state.roots[0], rel));
  }
  const placed = placeAbsolute(abs, state.roots);
  return placed.scope === "workspace" ? { kind: "ws", rel: placed.path } : { kind: "abs", path: abs };
}

/** Place an (encoded) path relative to a working directory and the workspace roots. */
function place(encoded: string, cwd: Cwd, roots: readonly string[]): { scope: WriteScope; path: string } {
  if (encoded.startsWith("~")) return { scope: "outside", path: encoded };
  if (encoded.startsWith("/")) return placeAbsolute(posix.normalize(encoded), roots);
  if (cwd.kind === "abs") return placeAbsolute(posix.normalize(posix.join(cwd.path, encoded)), roots);
  if (cwd.kind === "unknown") return { scope: "relative", path: posix.normalize(encoded).replace(/^(\.\.\/)+/, "").replace(/^\.\//, "") };
  const rel = posix.normalize(posix.join(cwd.rel, encoded)).replace(/\/+$/, "") || ".";
  if (rel === ".." || rel.startsWith("../")) return { scope: "outside", path: rel };
  return { scope: "workspace", path: rel };
}

function placeAbsolute(abs: string, roots: readonly string[]): { scope: WriteScope; path: string } {
  const lower = abs.toLowerCase();
  for (const r of roots) {
    const rl = r.toLowerCase();
    if (lower === rl) return { scope: "workspace", path: "." };
    if (lower.startsWith(`${rl}/`)) return { scope: "workspace", path: abs.slice(r.length + 1).replace(/\/+$/, "") || "." };
  }
  return roots.length > 0 ? { scope: "outside", path: abs } : { scope: "absolute", path: abs };
}

function addWrite(out: ShellAnalysis, state: State, w: Word, via: string, recursive: boolean): void {
  const v = expand(w, state);
  if (v.encoded === "") return;
  if (/^[\uE000/]+$/.test(v.encoded)) {
    // Entirely unknown (`> "$OUT"`): report instead of guessing.
    out.unresolved.push(`${via} to ${v.text}`);
    return;
  }
  const placed = place(v.encoded, state.cwd, state.roots);
  out.writes.push({ via, scope: placed.scope, path: display(placed.path), recursive, pattern: placed.path });
}

/** Resolve a tool-supplied path (code_edit, code_create) the same way shell targets are resolved. */
export function pathTarget(path: string, opts: AnalyzeOptions & { via?: string } = {}): ShellWrite {
  const roots = (opts.roots ?? []).map((r) => posix.normalize(r).replace(/\/+$/, "")).filter((r) => r.length > 0);
  const placed = place(path.replace(/\\/g, "/"), { kind: "ws", rel: "." }, roots);
  return { via: opts.via ?? "tool", scope: placed.scope, path: placed.path, recursive: false, pattern: placed.path.replace(/[\uE000-\uE004]/g, "") };
}

function display(encoded: string): string {
  return encoded.replace(/[\uE000\uE001]/g, "*").replace(/\uE002/g, "?").replace(/\uE003/g, "[").replace(/\uE004/g, "]");
}

function toRegexSource(encoded: string): string {
  let s = "";
  let inClass = false;
  for (const c of encoded) {
    if (c === ANY) s += ".*";
    else if (c === STAR) s += "[^/]*";
    else if (c === QMARK) s += "[^/]";
    else if (c === CLASS_OPEN) {
      s += "[";
      inClass = true;
    } else if (c === CLASS_CLOSE) {
      s += "]";
      inClass = false;
    } else if (inClass) s += c === "!" && s.endsWith("[") ? "^" : c === "\\" || c === "]" ? `\\${c}` : c;
    else s += c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  }
  return s;
}

const regexCache = new Map<string, RegExp>();
function fullMatch(encoded: string, candidate: string): boolean {
  let re = regexCache.get(encoded);
  if (!re) {
    try {
      re = new RegExp(`^${toRegexSource(encoded)}$`, "i");
    } catch {
      re = new RegExp(`^${display(encoded).replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}$`, "i");
    }
    if (regexCache.size > 2000) regexCache.clear();
    regexCache.set(encoded, re);
  }
  return re.test(candidate);
}

const segments = (p: string) => p.split("/").filter((s) => s.length > 0 && s !== ".");

/**
 * Could this write change `file` (a workspace-relative path)? Comparison is
 * case-insensitive, because the same file has many spellings on
 * case-insensitive filesystems. Conservative: unknown parts match anything.
 */
export function writeHits(w: ShellWrite, file: string): boolean {
  const target = posix.normalize(file.replace(/\\/g, "/")).replace(/^\.\//, "");
  const segs = segments(target);
  // The file itself, plus its ancestor directories when everything below a target may change.
  const selfAndAncestors = w.recursive ? segs.map((_, k) => segs.slice(0, k + 1).join("/")) : [segs.join("/")];
  switch (w.scope) {
    case "outside":
      return false;
    case "workspace":
      if (w.pattern === "." || w.pattern === "") return true;
      return selfAndAncestors.some((c) => fullMatch(w.pattern, c));
    case "absolute": {
      // `/somewhere/<file>`: some suffix of the absolute path names the file.
      const ps = segments(w.pattern);
      return ps.some((_, k) => selfAndAncestors.some((c) => fullMatch(ps.slice(k).join("/"), c)));
    }
    case "relative": {
      // Relative to an unknown directory: the target names some suffix of the file's path.
      const suffixes = selfAndAncestors.flatMap((c) => {
        const s = segments(c);
        return s.map((_, k) => s.slice(k).join("/"));
      });
      return suffixes.some((c) => fullMatch(w.pattern, c));
    }
  }
}
