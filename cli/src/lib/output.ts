import { StringDecoder } from "node:string_decoder";

/**
 * Terminal output: hand-rolled ANSI colours, a spinner and a few layout
 * helpers. Human output goes to stdout, errors and the spinner to stderr.
 *
 * Colour is on only for a TTY, and off for NO_COLOR, --no-color, TERM=dumb
 * and --json (FORCE_COLOR overrides). The spinner additionally needs a TTY
 * on stderr and no CI. --silent drops everything but errors and --json.
 */

export type Style = (s: string) => string;

const ESC = "\x1b[";
const wrap = (open: number, close: number): Style => (s) => `${ESC}${open}m${s}${ESC}${close}m`;
const plain: Style = (s) => s;

export type Colors = {
  enabled: boolean;
  bold: Style; dim: Style; italic: Style; underline: Style;
  red: Style; green: Style; yellow: Style; blue: Style; magenta: Style; cyan: Style; gray: Style;
};

export function makeColors(enabled: boolean): Colors {
  const f = (open: number, close: number) => (enabled ? wrap(open, close) : plain);
  return {
    enabled,
    bold: f(1, 22), dim: f(2, 22), italic: f(3, 23), underline: f(4, 24),
    red: f(31, 39), green: f(32, 39), yellow: f(33, 39), blue: f(34, 39), magenta: f(35, 39), cyan: f(36, 39), gray: f(90, 39),
  };
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
export const stripAnsi = (s: string): string => s.replace(ANSI, "");
export const visibleLength = (s: string): number => [...stripAnsi(s)].length;

export function padEnd(s: string, n: number): string {
  return s + " ".repeat(Math.max(0, n - visibleLength(s)));
}

/** Truncate plain text (no ANSI) to `max` code points with an ellipsis. */
export function truncate(s: string, max: number): string {
  const cps = [...s];
  if (cps.length <= max) return s;
  return max <= 1 ? "…" : cps.slice(0, max - 1).join("") + "…";
}

export function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function fmtMs(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  if (m < 60) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

export function fmtTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function plural(n: number, word: string, pluralWord = `${word}s`): string {
  return `${n} ${n === 1 ? word : pluralWord}`;
}

export type UiOptions = { json: boolean; silent: boolean; color: boolean; spinner: boolean; interactive: boolean; debug: boolean };

export function detectUiOptions(flags: { json?: boolean; silent?: boolean; noColor?: boolean; debug?: boolean }, env: NodeJS.ProcessEnv = process.env): UiOptions {
  const json = flags.json === true;
  const silent = flags.silent === true;
  const ci = isCI(env);
  const dumb = env["TERM"] === "dumb";
  const force = env["FORCE_COLOR"] !== undefined && env["FORCE_COLOR"] !== "0" && env["FORCE_COLOR"] !== "false";
  const noColor = flags.noColor === true || (env["NO_COLOR"] !== undefined && env["NO_COLOR"] !== "");
  const color = !json && !noColor && (force || (process.stdout.isTTY === true && !dumb));
  const spinner = !json && !silent && !ci && !dumb && process.stderr.isTTY === true;
  const interactive = !json && !ci && process.stdin.isTTY === true && process.stdout.isTTY === true;
  return { json, silent, color, spinner, interactive, debug: flags.debug === true };
}

export function isCI(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env["CI"];
  return v !== undefined && v !== "" && v !== "0" && v !== "false";
}

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export class Spinner {
  private readonly ui: Ui;
  private text = "";
  private suffix: () => string = () => "";
  private frame = 0;
  private timer: NodeJS.Timeout | undefined;
  private drawn = false;

  constructor(ui: Ui) {
    this.ui = ui;
  }

  get active(): boolean {
    return this.timer !== undefined;
  }

  start(text: string, suffix?: () => string): this {
    this.text = text;
    if (suffix) this.suffix = suffix;
    if (!this.ui.opts.spinner) return this;
    if (!this.timer) {
      process.stderr.write(`${ESC}?25l`);
      this.timer = setInterval(() => this.render(true), 80);
      this.timer.unref?.();
    }
    this.render();
    return this;
  }

  update(text: string): void {
    this.text = text;
  }

  clear(): void {
    if (this.drawn) {
      process.stderr.write(`\r${ESC}2K`);
      this.drawn = false;
    }
  }

  render(advance = false): void {
    if (!this.timer) return;
    if (advance) this.frame++;
    const c = this.ui.c;
    const suffix = this.suffix();
    const cols = process.stderr.columns || 80;
    const room = cols - 4 - (suffix ? visibleLength(suffix) + 2 : 0);
    const line = `${c.cyan(FRAMES[this.frame % FRAMES.length]!)} ${truncate(this.text, Math.max(10, room))}${suffix ? `  ${c.dim(suffix)}` : ""}`;
    process.stderr.write(`\r${ESC}2K${line}`);
    this.drawn = true;
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
      this.clear();
      process.stderr.write(`${ESC}?25h`);
    }
  }
}

export class Ui {
  opts: UiOptions;
  c: Colors;
  readonly spinner: Spinner;

  constructor(opts: UiOptions) {
    this.opts = opts;
    this.c = makeColors(opts.color);
    this.spinner = new Spinner(this);
  }

  configure(opts: UiOptions): void {
    this.opts = opts;
    this.c = makeColors(opts.color);
  }

  get quiet(): boolean {
    return this.opts.json || this.opts.silent;
  }

  get columns(): number {
    return process.stdout.isTTY ? process.stdout.columns || 100 : 120;
  }

  /** A human-readable line on stdout (suppressed by --json and --silent). */
  log(line = ""): void {
    if (this.quiet) return;
    this.write(process.stdout, `${line}\n`);
  }

  /** Primary data output that --silent keeps (e.g. a diff), but --json replaces. */
  print(text: string): void {
    if (this.opts.json) return;
    this.write(process.stdout, text.endsWith("\n") ? text : `${text}\n`);
  }

  success(msg: string): void {
    this.log(`${this.c.green("✓")} ${msg}`);
  }
  info(msg: string): void {
    this.log(`${this.c.cyan("●")} ${msg}`);
  }
  warn(msg: string): void {
    if (this.opts.json) return;
    this.write(process.stderr, `${this.c.yellow("▲")} ${msg}\n`);
  }
  hint(msg: string): void {
    this.log(`  ${this.c.dim("hint:")} ${msg}`);
  }

  json(value: unknown): void {
    this.write(process.stdout, `${JSON.stringify(value, null, 2)}\n`);
  }

  error(message: string, hint?: string, detail?: string): void {
    const c = this.c;
    const lines = [`${c.red("✗")} ${c.bold("Error:")} ${message}`];
    if (hint) lines.push(`  ${c.dim("hint:")} ${hint}`);
    if (detail) lines.push(c.dim(detail));
    this.write(process.stderr, `${lines.join("\n")}\n`);
  }

  /** A two-column key/value block. */
  kv(rows: [string, string][], indent = 2): void {
    const w = Math.max(...rows.map(([k]) => visibleLength(k)));
    for (const [k, v] of rows) this.log(`${" ".repeat(indent)}${padEnd(this.c.dim(k), w)}  ${v}`);
  }

  /** A simple table: header row dimmed, columns padded to their widest cell. */
  table(header: string[], rows: string[][], indent = 2): void {
    const widths = header.map((h, i) => Math.max(visibleLength(h), ...rows.map((r) => visibleLength(r[i] ?? ""))));
    const fmt = (cells: string[]) =>
      " ".repeat(indent) + cells.map((cell, i) => (i === cells.length - 1 ? cell : padEnd(cell, widths[i]!))).join("  ");
    this.log(this.c.dim(fmt(header)));
    for (const r of rows) this.log(fmt(r));
  }

  private write(stream: NodeJS.WriteStream, text: string): void {
    const live = this.spinner.active;
    if (live) this.spinner.clear();
    stream.write(text);
    if (live) this.spinner.render();
  }
}

export const ui = new Ui(detectUiOptions({}));

/** Incremental UTF-8 line splitter (used to tail journals). */
export class LineSplitter {
  private readonly decoder = new StringDecoder("utf8");
  private rest = "";
  push(chunk: Buffer): string[] {
    const text = this.rest + this.decoder.write(chunk);
    const lines = text.split("\n");
    this.rest = lines.pop() ?? "";
    return lines;
  }
}
