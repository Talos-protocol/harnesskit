import { spawn, spawnSync } from "node:child_process";
import type { Comment, Issue, IssueTracker } from "./tracker.ts";

/**
 * GitHub Issues as the triage `tracker` resource (L9 integration).
 *
 * Transport: the REST API with `GITHUB_TOKEN` or `GH_TOKEN`, else the `gh`
 * CLI (`gh api`) when it is installed and logged in. The token only ever goes
 * into a request header (or a child's stdin); it is never in a URL, an
 * argument list, an error message or a return value.
 *
 * `IssueTracker` is synchronous, and the triage recipe calls it without
 * `await`. So `GitHubIssueTracker.open` prefetches what the recipe reads (the
 * issue, the duplicate pool, prior won't-fix decisions, the issue's comments),
 * and the two writes (`setLabels`, `comment`) run synchronously through
 * `sendSync`: a short-lived child process, so a step is journaled as done only
 * after GitHub answered. Comments carry an HTML-comment marker, which makes
 * posting idempotent and lets `findComment` reconcile a post after a crash.
 */

export type GitHubRepo = { owner: string; name: string };
export type GitHubRequest = { method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; path: string; body?: unknown };
export type GitHubResponse = { status: number; body: unknown };

export interface GitHubTransport {
  readonly kind: "rest" | "gh";
  send(req: GitHubRequest): Promise<GitHubResponse>;
  /** The same request, blocking (for the synchronous `IssueTracker` writes). */
  sendSync(req: GitHubRequest): GitHubResponse;
}

export type ExecResult = { code: number; stdout: string; stderr: string };
export type ExecOptions = { input?: string; cwd?: string; timeoutMs?: number };
export type Exec = (file: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;
export type ExecSync = (file: string, args: string[], opts?: ExecOptions) => ExecResult;

export class GitHubError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
  }
}

const DEFAULT_TIMEOUT_MS = 20_000;
const API = "https://api.github.com";

/* ------------------------------- processes -------------------------------- */

/** Run a program without a shell, collecting its output. Never throws on a non-zero exit. */
export const defaultExec: Exec = (file, args, opts = {}) =>
  new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, args, { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"], timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS });
    } catch (err) {
      return resolve({ code: 127, stdout: "", stderr: err instanceof Error ? err.message : String(err) });
    }
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("error", (err) => resolve({ code: 127, stdout, stderr: stderr || err.message }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(opts.input ?? "");
  });

export const defaultExecSync: ExecSync = (file, args, opts = {}) => {
  const r = spawnSync(file, args, { cwd: opts.cwd, input: opts.input ?? "", encoding: "utf8", timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 });
  if (r.error) return { code: 127, stdout: r.stdout ?? "", stderr: r.error.message };
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};

/**
 * The child that performs one blocking HTTP request for `sendSync`: it reads
 * `{url, method, headers, body, timeoutMs}` on stdin (so the token never
 * appears in an argument list) and prints `{status, text}`.
 */
export const SYNC_FETCH_SCRIPT = `let s="";process.stdin.setEncoding("utf8");process.stdin.on("data",d=>s+=d);process.stdin.on("end",async()=>{let out;try{const r=JSON.parse(s);const res=await fetch(r.url,{method:r.method,headers:r.headers,body:r.body,signal:AbortSignal.timeout(r.timeoutMs||20000)});out={status:res.status,text:await res.text()}}catch(e){out={status:0,text:String(e&&e.message||e)}}process.stdout.write(JSON.stringify(out))});`;

/* ------------------------------- transports ------------------------------- */

function parseBody(text: string): unknown {
  if (text.trim() === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** The GitHub REST API over `fetch`, authenticated with a token. */
export function restTransport(opts: { token: string; apiUrl?: string; fetch?: typeof globalThis.fetch; execSync?: ExecSync; timeoutMs?: number }): GitHubTransport {
  const base = (opts.apiUrl ?? API).replace(/\/+$/, "");
  const doFetch = opts.fetch ?? globalThis.fetch;
  const execSync = opts.execSync ?? defaultExecSync;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const headers = (withBody: boolean): Record<string, string> => ({
    accept: "application/vnd.github+json",
    authorization: `Bearer ${opts.token}`,
    "x-github-api-version": "2022-11-28",
    "user-agent": "harnesskit-triage",
    ...(withBody ? { "content-type": "application/json" } : {}),
  });
  return {
    kind: "rest",
    async send(req) {
      const res = await doFetch(`${base}${req.path}`, {
        method: req.method,
        headers: headers(req.body !== undefined),
        ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { status: res.status, body: parseBody(await res.text()) };
    },
    sendSync(req) {
      const input = JSON.stringify({ url: `${base}${req.path}`, method: req.method, headers: headers(req.body !== undefined), ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}), timeoutMs });
      const r = execSync(process.execPath, ["-e", SYNC_FETCH_SCRIPT], { input, timeoutMs: timeoutMs + 5000 });
      if (r.code !== 0) return { status: 0, body: { message: "request process failed" } };
      try {
        const out = JSON.parse(r.stdout) as { status: number; text: string };
        return { status: out.status, body: out.status === 0 ? { message: out.text } : parseBody(out.text) };
      } catch {
        return { status: 0, body: { message: "request process returned no result" } };
      }
    },
  };
}

/** The `gh` CLI (`gh api`), which brings its own login. */
export function ghTransport(opts: { exec?: Exec; execSync?: ExecSync; cwd?: string } = {}): GitHubTransport {
  const exec = opts.exec ?? defaultExec;
  const execSync = opts.execSync ?? defaultExecSync;
  const argv = (req: GitHubRequest) => ["api", req.path, "--method", req.method, "-H", "Accept: application/vnd.github+json", ...(req.body !== undefined ? ["--input", "-"] : [])];
  const eo = (req: GitHubRequest): ExecOptions => ({ ...(req.body !== undefined ? { input: JSON.stringify(req.body) } : {}), ...(opts.cwd ? { cwd: opts.cwd } : {}) });
  const toResponse = (r: ExecResult): GitHubResponse => {
    if (r.code === 0) return { status: 200, body: parseBody(r.stdout) };
    const m = r.stderr.match(/HTTP (\d{3})/);
    return { status: m ? Number(m[1]) : 0, body: parseBody(r.stdout) ?? { message: r.stderr.trim().slice(0, 300) } };
  };
  return {
    kind: "gh",
    async send(req) {
      return toResponse(await exec("gh", argv(req), eo(req)));
    },
    sendSync(req) {
      return toResponse(execSync("gh", argv(req), eo(req)));
    },
  };
}

/* -------------------------------- detection ------------------------------- */

/** `owner/name` from a GitHub remote URL (https, ssh, scp-like, git://). Credentials in the URL are ignored. */
export function parseGitHubRemote(url: string, host = "github.com"): GitHubRepo | undefined {
  const u = url.trim();
  const h = host.replace(/\./g, "\\.");
  const m = u.match(new RegExp(`^(?:[a-z+]+://)?(?:[^@/]+@)?${h}(?::\\d+)?[:/]([^/\\s]+)/([^/\\s]+?)(?:\\.git)?/?$`, "i"));
  if (!m) return undefined;
  return { owner: m[1]!, name: m[2]! };
}

/** An issue number from 42, "42", "#42" or an issue URL. */
export function parseIssueRef(ref: unknown): number | undefined {
  if (typeof ref === "number") return Number.isInteger(ref) && ref > 0 ? ref : undefined;
  if (typeof ref !== "string") return undefined;
  const m = ref.trim().match(/^(?:#?(\d+)|https?:\/\/[^\s]+\/issues\/(\d+)\/?)$/);
  const n = m ? Number(m[1] ?? m[2]) : NaN;
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

export type Detected = { ok: true; repo: GitHubRepo; transport: GitHubTransport; auth: "token" | "gh" } | { ok: false; reason: string };

/**
 * Find the repository (config `repo`, else `GITHUB_REPOSITORY`, else the
 * `origin` remote) and a way to authenticate (`GITHUB_TOKEN` / `GH_TOKEN`,
 * else a logged-in `gh`). Never reads the gh token itself.
 */
export async function detectGitHub(opts: { root: string; env: Record<string, string | undefined>; repo?: string; exec?: Exec; execSync?: ExecSync; fetch?: typeof globalThis.fetch }): Promise<Detected> {
  const exec = opts.exec ?? defaultExec;
  let repo: GitHubRepo | undefined;
  const named = opts.repo ?? opts.env["GITHUB_REPOSITORY"];
  if (named) {
    const m = named.match(/^([\w.-]+)\/([\w.-]+)$/);
    if (!m) return { ok: false, reason: `"${named}" is not an owner/name GitHub repository` };
    repo = { owner: m[1]!, name: m[2]! };
  } else {
    const r = await exec("git", ["config", "--get", "remote.origin.url"], { cwd: opts.root });
    const url = r.code === 0 ? r.stdout.trim() : "";
    if (!url) return { ok: false, reason: "no GitHub remote: this repository has no origin remote" };
    repo = parseGitHubRemote(url);
    if (!repo) return { ok: false, reason: "the origin remote is not a GitHub remote" };
  }
  const token = opts.env["GITHUB_TOKEN"] || opts.env["GH_TOKEN"];
  if (token) {
    const apiUrl = opts.env["GITHUB_API_URL"];
    return { ok: true, repo, auth: "token", transport: restTransport({ token, ...(apiUrl ? { apiUrl } : {}), ...(opts.fetch ? { fetch: opts.fetch } : {}), ...(opts.execSync ? { execSync: opts.execSync } : {}) }) };
  }
  const status = await exec("gh", ["auth", "status", "--hostname", "github.com"], { cwd: opts.root });
  if (status.code === 0) return { ok: true, repo, auth: "gh", transport: ghTransport({ exec, ...(opts.execSync ? { execSync: opts.execSync } : {}), cwd: opts.root }) };
  return { ok: false, reason: `no GitHub credentials for ${repo.owner}/${repo.name}: set GITHUB_TOKEN (or GH_TOKEN) in the server's environment, or install the GitHub CLI and run \`gh auth login\`` };
}

/* --------------------------------- tracker -------------------------------- */

const MARKER_OPEN = "<!-- harnesskit:marker ";
const MARKER_CLOSE = " -->";

/** The hidden tag appended to a comment body. The marker is URI-encoded, so it cannot close the HTML comment. */
export function markerTag(marker: string): string {
  return `${MARKER_OPEN}${encodeURIComponent(marker)}${MARKER_CLOSE}`;
}

function splitMarker(body: string): { body: string; marker?: string } {
  const m = body.match(/\n*<!-- harnesskit:marker (\S+) -->\s*$/);
  if (!m) return { body };
  try {
    return { body: body.slice(0, m.index), marker: decodeURIComponent(m[1]!) };
  } catch {
    return { body };
  }
}

type RawIssue = { number: number; title?: string; body?: string | null; state?: string; labels?: Array<{ name?: string } | string>; user?: { login?: string } | null; created_at?: string; pull_request?: unknown };

function toIssue(r: RawIssue): Issue {
  return {
    id: String(r.number),
    title: r.title ?? "",
    body: r.body ?? "",
    labels: (r.labels ?? []).map((l) => (typeof l === "string" ? l : (l.name ?? ""))).filter(Boolean),
    state: r.state === "closed" ? "closed" : "open",
    ...(r.user?.login ? { reporter: r.user.login } : {}),
    ...(r.created_at ? { created_at: r.created_at } : {}),
  };
}

export type GitHubTrackerOptions = {
  repo: GitHubRepo;
  transport: GitHubTransport;
  /** The issue being triaged (number, "#n" or URL). */
  issue: string | number;
  /** How many recently updated issues form the duplicate pool. Default 200. */
  poolSize?: number;
  /** The label that records a won't-fix decision. Default "wontfix". */
  wontfixLabel?: string;
};

export class GitHubIssueTracker implements IssueTracker {
  readonly repo: GitHubRepo;
  readonly issueId: string;
  private readonly transport: GitHubTransport;
  private readonly wontfixLabel: string;
  private readonly issues = new Map<string, Issue>();
  private readonly pool: string[] = [];
  private readonly rejected: string[] = [];
  private readonly comments = new Map<string, Comment[]>();

  private constructor(opts: GitHubTrackerOptions, issueId: string) {
    this.repo = opts.repo;
    this.transport = opts.transport;
    this.wontfixLabel = opts.wontfixLabel ?? "wontfix";
    this.issueId = issueId;
  }

  /** Load the issue, the duplicate pool, prior won't-fix decisions and the issue's comments. */
  static async open(opts: GitHubTrackerOptions): Promise<GitHubIssueTracker> {
    const n = parseIssueRef(opts.issue);
    if (n === undefined) throw new GitHubError(0, `"${String(opts.issue)}" is not an issue number`);
    const t = new GitHubIssueTracker(opts, String(n));
    const self = await t.request({ method: "GET", path: t.path(`/issues/${n}`) });
    if (self.status === 404) throw new GitHubError(404, `Issue #${n} was not found in ${t.slug}. Check the number, and that the credentials can read this repository.`);
    t.check(self, `read issue #${n}`);
    t.remember(self.body as RawIssue);
    const poolSize = opts.poolSize ?? 200;
    for (const raw of await t.list(`/issues?state=all&sort=updated&direction=desc`, poolSize)) {
      if (raw.pull_request !== undefined) continue;
      t.pool.push(t.remember(raw).id);
    }
    for (const raw of await t.list(`/issues?state=all&labels=${encodeURIComponent(t.wontfixLabel)}`, 100)) {
      if (raw.pull_request !== undefined) continue;
      t.rejected.push(t.remember(raw).id);
    }
    t.comments.set(t.issueId, await t.loadComments(n));
    return t;
  }

  get slug(): string {
    return `${this.repo.owner}/${this.repo.name}`;
  }

  get(id: string): Issue | undefined {
    const known = this.issues.get(id);
    if (known) return structuredClone(known);
    const n = parseIssueRef(id);
    if (n === undefined) return undefined;
    const r = this.transport.sendSync({ method: "GET", path: this.path(`/issues/${n}`) });
    if (r.status === 404) return undefined;
    this.check(r, `read issue #${n}`);
    return structuredClone(this.remember(r.body as RawIssue));
  }

  candidates(excludeId: string): Issue[] {
    return this.pool
      .filter((id) => id !== excludeId)
      .map((id) => this.issues.get(id)!)
      .filter((i) => !i.labels.includes(this.wontfixLabel))
      .map((i) => structuredClone(i));
  }

  wontfix(): Issue[] {
    return this.rejected.map((id) => structuredClone(this.issues.get(id)!));
  }

  setLabels(id: string, labels: string[]): void {
    const n = this.number(id);
    const set = [...new Set(labels)].sort();
    const r = this.transport.sendSync({ method: "PUT", path: this.path(`/issues/${n}/labels`), body: { labels: set } });
    this.check(r, `set labels on #${n}`);
    const known = this.issues.get(String(n));
    if (known) known.labels = set;
  }

  comment(id: string, body: string, marker: string): void {
    if (this.findComment(id, marker)) return;
    const n = this.number(id);
    const r = this.transport.sendSync({ method: "POST", path: this.path(`/issues/${n}/comments`), body: { body: `${body}\n\n${markerTag(marker)}` } });
    this.check(r, `comment on #${n}`);
    const list = this.comments.get(String(n)) ?? [];
    list.push({ issue_id: String(n), body, marker });
    this.comments.set(String(n), list);
  }

  /** The comment carrying `marker`. A miss re-reads the issue's comments, so a post made elsewhere is found. */
  findComment(id: string, marker: string): Comment | undefined {
    const n = this.number(id);
    const hit = (this.comments.get(String(n)) ?? []).find((c) => c.marker === marker);
    if (hit) return { ...hit };
    const fresh: Comment[] = [];
    for (let page = 1; page <= 10; page++) {
      const r = this.transport.sendSync({ method: "GET", path: this.path(`/issues/${n}/comments?per_page=100&page=${page}`) });
      this.check(r, `read comments on #${n}`);
      const rows = Array.isArray(r.body) ? (r.body as Array<{ body?: string }>) : [];
      for (const c of rows) fresh.push(this.toComment(String(n), c.body ?? ""));
      if (rows.length < 100) break;
    }
    this.comments.set(String(n), fresh.filter((c) => c.marker !== ""));
    const found = fresh.find((c) => c.marker === marker);
    return found ? { ...found } : undefined;
  }

  /* -------------------------------- internals ------------------------------- */

  private path(rest: string): string {
    return `/repos/${encodeURIComponent(this.repo.owner)}/${encodeURIComponent(this.repo.name)}${rest}`;
  }

  private number(id: string): number {
    const n = parseIssueRef(id);
    if (n === undefined) throw new GitHubError(0, `"${id}" is not a GitHub issue number`);
    return n;
  }

  private remember(raw: RawIssue): Issue {
    const issue = toIssue(raw);
    this.issues.set(issue.id, issue);
    return issue;
  }

  private toComment(issueId: string, raw: string): Comment {
    const { body, marker } = splitMarker(raw);
    return { issue_id: issueId, body, marker: marker ?? "" };
  }

  private async request(req: GitHubRequest): Promise<GitHubResponse> {
    try {
      return await this.transport.send(req);
    } catch (err) {
      throw new GitHubError(0, `GitHub request failed (${err instanceof Error ? err.name : "error"}): check the network and try again`);
    }
  }

  private async list(path: string, max: number): Promise<RawIssue[]> {
    const out: RawIssue[] = [];
    const sep = path.includes("?") ? "&" : "?";
    for (let page = 1; out.length < max; page++) {
      const r = await this.request({ method: "GET", path: this.path(`${path}${sep}per_page=100&page=${page}`) });
      this.check(r, "list issues");
      const rows = Array.isArray(r.body) ? (r.body as RawIssue[]) : [];
      out.push(...rows);
      if (rows.length < 100) break;
    }
    return out.slice(0, max);
  }

  private async loadComments(n: number): Promise<Comment[]> {
    const out: Comment[] = [];
    for (let page = 1; page <= 10; page++) {
      const r = await this.request({ method: "GET", path: this.path(`/issues/${n}/comments?per_page=100&page=${page}`) });
      this.check(r, `read comments on #${n}`);
      const rows = Array.isArray(r.body) ? (r.body as Array<{ body?: string }>) : [];
      for (const c of rows) {
        const k = this.toComment(String(n), c.body ?? "");
        if (k.marker !== "") out.push(k);
      }
      if (rows.length < 100) break;
    }
    return out;
  }

  /** Throw a GitHubError that says what to do, for any non-2xx answer. Never includes request headers. */
  private check(r: GitHubResponse, what: string): void {
    if (r.status >= 200 && r.status < 300) return;
    const msg = typeof r.body === "object" && r.body !== null && typeof (r.body as { message?: unknown }).message === "string" ? (r.body as { message: string }).message.slice(0, 200) : "";
    const fix =
      r.status === 401
        ? "The credentials were rejected: set a valid GITHUB_TOKEN (or GH_TOKEN), or run `gh auth login`."
        : r.status === 403 || r.status === 404
          ? `The credentials cannot ${what} in ${this.slug}: the token needs the Issues read/write permission on this repository (or \`gh auth refresh -s repo\`).`
          : r.status === 0
            ? "GitHub could not be reached: check the network and try again."
            : r.status === 429
              ? "GitHub rate limit: wait and retry."
              : "Retry later.";
    throw new GitHubError(r.status, `GitHub: could not ${what} in ${this.slug} (HTTP ${r.status}${msg ? `: ${msg}` : ""}). ${fix}`);
  }
}
