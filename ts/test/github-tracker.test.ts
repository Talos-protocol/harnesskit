import assert from "node:assert/strict";
import { test } from "node:test";
import {
  detectGitHub,
  GitHubError,
  GitHubIssueTracker,
  ghTransport,
  markerTag,
  parseGitHubRemote,
  parseIssueRef,
  restTransport,
  SYNC_FETCH_SCRIPT,
  type Exec,
  type ExecResult,
  type ExecSync,
  type GitHubRequest,
  type GitHubResponse,
} from "../src/recipes/triage/github.ts";

/*
 * GitHubIssueTracker (triage resource) against a fake GitHub: no network.
 * The same fake answers the REST transport (injected fetch and the injected
 * sync child) and the gh CLI transport (injected exec).
 */

const TOKEN = "ghp_FAKEfakeFAKEfakeFAKEfakeFAKEfake0001";

type Raw = { number: number; title: string; body: string | null; state: string; labels: Array<{ name: string } | string>; user?: { login: string }; created_at?: string; updated_at?: string; pull_request?: object };

function fakeGitHub(issues: Raw[], comments: Record<number, Array<{ body: string }>> = {}) {
  const log: GitHubRequest[] = [];
  const handle = (req: GitHubRequest): GitHubResponse => {
    log.push(req);
    const u = new URL(req.path, "https://api.github.com");
    const m = u.pathname.match(/^\/repos\/acme\/widgets\/issues(?:\/(\d+))?(?:\/(labels|comments))?$/);
    if (!m) return { status: 404, body: { message: "Not Found" } };
    const page = Number(u.searchParams.get("page") ?? "1");
    const per = Number(u.searchParams.get("per_page") ?? "30");
    const slice = <T>(xs: T[]) => xs.slice((page - 1) * per, page * per);
    if (!m[1]) {
      const label = u.searchParams.get("labels");
      return { status: 200, body: slice(issues.filter((i) => !label || i.labels.some((l) => (typeof l === "string" ? l : l.name) === label))) };
    }
    const n = Number(m[1]);
    const issue = issues.find((i) => i.number === n);
    if (!issue) return { status: 404, body: { message: "Not Found" } };
    if (!m[2]) return { status: 200, body: issue };
    if (m[2] === "labels" && req.method === "PUT") {
      issue.labels = (req.body as { labels: string[] }).labels.map((name) => ({ name }));
      return { status: 200, body: issue.labels };
    }
    if (m[2] === "comments" && req.method === "POST") {
      (comments[n] ??= []).push({ body: (req.body as { body: string }).body });
      return { status: 201, body: { id: 1 } };
    }
    if (m[2] === "comments") return { status: 200, body: slice(comments[n] ?? []) };
    return { status: 405, body: { message: "no" } };
  };
  return { handle, log, issues, comments };
}

const ISSUES = (): Raw[] => [
  { number: 42, title: "Crash on save", body: "TypeError at save.ts:10", state: "open", labels: [{ name: "bug" }], user: { login: "ana" }, created_at: "2026-11-01T00:00:00Z" },
  { number: 41, title: "Save crashes", body: "TypeError in save", state: "closed", labels: [], user: { login: "bo" } },
  { number: 40, title: "Dark mode", body: null, state: "open", labels: [{ name: "wontfix" }] },
  { number: 39, title: "PR: fix save", body: "", state: "open", labels: [], pull_request: {} },
];

/** A fetch that answers from the fake and records what it was sent. */
function fakeFetch(gh: ReturnType<typeof fakeGitHub>, seen: Array<{ url: string; init: RequestInit }> = []): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    const path = String(url).replace("https://api.github.com", "");
    const r = gh.handle({ method: (init.method ?? "GET") as GitHubRequest["method"], path, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

/** The sync child the REST transport spawns for writes: reads the request on stdin, answers from the fake. */
function fakeNodeChild(gh: ReturnType<typeof fakeGitHub>, calls: Array<{ file: string; args: string[]; input?: string }> = []): ExecSync {
  return (file, args, opts) => {
    calls.push({ file, args, ...(opts?.input !== undefined ? { input: opts.input } : {}) });
    const req = JSON.parse(opts!.input!) as { url: string; method: GitHubRequest["method"]; body?: string };
    const r = gh.handle({ method: req.method, path: req.url.replace("https://api.github.com", ""), ...(req.body ? { body: JSON.parse(req.body) } : {}) });
    return { code: 0, stdout: JSON.stringify({ status: r.status, text: JSON.stringify(r.body) }), stderr: "" };
  };
}

function rest(gh: ReturnType<typeof fakeGitHub>) {
  return restTransport({ token: TOKEN, fetch: fakeFetch(gh), execSync: fakeNodeChild(gh) });
}

test("github: parse remotes and issue refs", () => {
  for (const url of ["git@github.com:acme/widgets.git", "https://github.com/acme/widgets", "https://github.com/acme/widgets.git", "ssh://git@github.com/acme/widgets.git", `https://x-access-token:${TOKEN}@github.com/acme/widgets.git`, "git://github.com/acme/widgets"]) {
    assert.deepEqual(parseGitHubRemote(url), { owner: "acme", name: "widgets" }, url);
  }
  assert.equal(parseGitHubRemote("git@gitlab.com:acme/widgets.git"), undefined);
  assert.equal(parseGitHubRemote("https://github.com/acme"), undefined);
  assert.equal(parseIssueRef(42), 42);
  assert.equal(parseIssueRef("42"), 42);
  assert.equal(parseIssueRef("#42"), 42);
  assert.equal(parseIssueRef("https://github.com/acme/widgets/issues/42"), 42);
  assert.equal(parseIssueRef("abc"), undefined);
  assert.equal(parseIssueRef(0), undefined);
});

test("github: REST transport sends the token as a header, never in the URL; writes go through a sync child with the token on stdin", async () => {
  const gh = fakeGitHub(ISSUES());
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const calls: Array<{ file: string; args: string[]; input?: string }> = [];
  const t = restTransport({ token: TOKEN, fetch: fakeFetch(gh, seen), execSync: fakeNodeChild(gh, calls) });
  const r = await t.send({ method: "GET", path: "/repos/acme/widgets/issues/42" });
  assert.equal(r.status, 200);
  assert.equal((r.body as Raw).title, "Crash on save");
  assert.equal(seen[0]!.url, "https://api.github.com/repos/acme/widgets/issues/42");
  const h = seen[0]!.init.headers as Record<string, string>;
  assert.equal(h["authorization"], `Bearer ${TOKEN}`);
  assert.equal(h["accept"], "application/vnd.github+json");
  assert.ok(h["user-agent"]);
  const w = t.sendSync({ method: "PUT", path: "/repos/acme/widgets/issues/42/labels", body: { labels: ["bug"] } });
  assert.equal(w.status, 200);
  assert.equal(calls[0]!.file, process.execPath);
  assert.ok(!calls[0]!.args.join(" ").includes(TOKEN), "the token is not on the child's command line");
  assert.ok(calls[0]!.input!.includes(TOKEN), "the token goes to the child on stdin");
});

test("github: the sync child script performs the request and prints status and body", async () => {
  const { spawnSync } = await import("node:child_process");
  const input = JSON.stringify({ url: "data:application/json,%7B%22ok%22%3Atrue%7D", method: "GET", headers: {}, timeoutMs: 5000 });
  const r = spawnSync(process.execPath, ["-e", SYNC_FETCH_SCRIPT], { input, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { status: 200, text: '{"ok":true}' });
});

test("github: gh CLI transport maps requests to `gh api` and HTTP errors to statuses", async () => {
  const gh = fakeGitHub(ISSUES());
  const calls: Array<{ file: string; args: string[]; input?: string }> = [];
  const run = (file: string, args: string[], input?: string): ExecResult => {
    calls.push({ file, args, ...(input !== undefined ? { input } : {}) });
    const i = args.indexOf("--method");
    const r = gh.handle({ method: args[i + 1] as GitHubRequest["method"], path: args[1]!, ...(input ? { body: JSON.parse(input) } : {}) });
    return r.status < 300 ? { code: 0, stdout: JSON.stringify(r.body), stderr: "" } : { code: 1, stdout: JSON.stringify(r.body), stderr: `gh: Not Found (HTTP ${r.status})` };
  };
  const exec: Exec = async (file, args, opts) => run(file, args, opts?.input);
  const execSync: ExecSync = (file, args, opts) => run(file, args, opts?.input);
  const t = ghTransport({ exec, execSync });
  const ok = await t.send({ method: "GET", path: "/repos/acme/widgets/issues/42" });
  assert.equal(ok.status, 200);
  assert.equal(calls[0]!.file, "gh");
  assert.deepEqual(calls[0]!.args.slice(0, 1), ["api"]);
  const missing = await t.send({ method: "GET", path: "/repos/acme/widgets/issues/999" });
  assert.equal(missing.status, 404);
  const post = t.sendSync({ method: "POST", path: "/repos/acme/widgets/issues/42/comments", body: { body: "hi" } });
  assert.equal(post.status, 200, "gh reports success without the exact 2xx code");
  assert.ok(calls.at(-1)!.args.includes("--input"));
  assert.equal(calls.at(-1)!.input, JSON.stringify({ body: "hi" }));
});

test("github tracker: loads the issue, candidates and prior wontfix decisions; PRs and wontfix are not candidates", async () => {
  const gh = fakeGitHub(ISSUES());
  const t = await GitHubIssueTracker.open({ repo: { owner: "acme", name: "widgets" }, transport: rest(gh), issue: "#42" });
  const issue = t.get("42");
  assert.deepEqual(issue, { id: "42", title: "Crash on save", body: "TypeError at save.ts:10", labels: ["bug"], state: "open", reporter: "ana", created_at: "2026-11-01T00:00:00Z" });
  assert.deepEqual(t.candidates("42").map((i) => i.id), ["41"]);
  assert.deepEqual(t.wontfix().map((i) => i.id), ["40"]);
  assert.equal(t.wontfix()[0]!.body, "", "a null body is an empty string");
  assert.equal(t.issueId, "42");
});

test("github tracker: an unknown issue fails open with a clear error", async () => {
  const gh = fakeGitHub(ISSUES());
  await assert.rejects(GitHubIssueTracker.open({ repo: { owner: "acme", name: "widgets" }, transport: rest(gh), issue: 999 }), /Issue #999 was not found in acme\/widgets/);
});

test("github tracker: setLabels replaces the label set; comment is idempotent by marker; findComment works for reconcile", async () => {
  const gh = fakeGitHub(ISSUES());
  const t = await GitHubIssueTracker.open({ repo: { owner: "acme", name: "widgets" }, transport: rest(gh), issue: 42 });
  t.setLabels("42", ["severity:s2", "bug", "bug"]);
  const put = gh.log.find((r) => r.method === "PUT")!;
  assert.equal(put.path, "/repos/acme/widgets/issues/42/labels");
  assert.deepEqual(put.body, { labels: ["bug", "severity:s2"] });
  assert.deepEqual(t.get("42")!.labels, ["bug", "severity:s2"]);

  assert.equal(t.findComment("42", "run-1:7"), undefined);
  t.comment("42", "Triage: bug", "run-1:7");
  t.comment("42", "Triage: bug", "run-1:7");
  const posts = gh.log.filter((r) => r.method === "POST");
  assert.equal(posts.length, 1, "the second post with the same marker is skipped");
  assert.equal((posts[0]!.body as { body: string }).body, `Triage: bug\n\n${markerTag("run-1:7")}`);
  assert.deepEqual(t.findComment("42", "run-1:7"), { issue_id: "42", body: "Triage: bug", marker: "run-1:7" });

  // A new process (resume after a crash) finds the comment the old one posted.
  const t2 = await GitHubIssueTracker.open({ repo: { owner: "acme", name: "widgets" }, transport: rest(gh), issue: 42 });
  assert.deepEqual(t2.findComment("42", "run-1:7"), { issue_id: "42", body: "Triage: bug", marker: "run-1:7" });
  // One posted by someone else after open is found by a fresh read on a miss.
  gh.comments[42]!.push({ body: `elsewhere\n\n${markerTag("run-2:1")}` });
  assert.equal(t2.findComment("42", "run-2:1")?.body, "elsewhere");
  // Markers cannot break out of the HTML comment.
  assert.ok(!markerTag("a-->b").slice(4, -3).includes("-->"));
});

test("github tracker: works over the gh CLI the same way", async () => {
  const gh = fakeGitHub(ISSUES());
  const run = (args: string[], input?: string): ExecResult => {
    const r = gh.handle({ method: args[args.indexOf("--method") + 1] as GitHubRequest["method"], path: args[1]!, ...(input ? { body: JSON.parse(input) } : {}) });
    return r.status < 300 ? { code: 0, stdout: JSON.stringify(r.body), stderr: "" } : { code: 1, stdout: JSON.stringify(r.body), stderr: `gh: (HTTP ${r.status})` };
  };
  const t = await GitHubIssueTracker.open({
    repo: { owner: "acme", name: "widgets" },
    transport: ghTransport({ exec: async (_f, args, o) => run(args, o?.input), execSync: (_f, args, o) => run(args, o?.input) }),
    issue: 42,
  });
  t.comment("42", "hello", "k1");
  assert.equal(t.findComment("42", "k1")?.body, "hello");
});

test("github tracker: HTTP errors name the fix and never echo the token", async () => {
  const deny: typeof fetch = (async () => new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 })) as typeof fetch;
  const t = restTransport({ token: TOKEN, fetch: deny, execSync: () => ({ code: 0, stdout: JSON.stringify({ status: 401, text: '{"message":"Bad credentials"}' }), stderr: "" }) });
  const err = await GitHubIssueTracker.open({ repo: { owner: "acme", name: "widgets" }, transport: t, issue: 42 }).catch((e: unknown) => e);
  assert.ok(err instanceof GitHubError);
  assert.equal(err.status, 401);
  assert.match(err.message, /GITHUB_TOKEN|gh auth login/);
  assert.ok(!err.message.includes(TOKEN));
});

test("github: detect picks the token, then an authenticated gh, else says how to fix it", async () => {
  const origin = (url: string | null): Exec => async (file, args) => {
    if (file === "git") return url ? { code: 0, stdout: `${url}\n`, stderr: "" } : { code: 2, stdout: "", stderr: "" };
    if (file === "gh" && args[0] === "auth") return { code: 1, stdout: "", stderr: "not logged in" };
    return { code: 127, stdout: "", stderr: "not found" };
  };
  const withToken = await detectGitHub({ root: "/r", env: { GH_TOKEN: TOKEN }, exec: origin("git@github.com:acme/widgets.git") });
  assert.equal(withToken.ok, true);
  if (withToken.ok) {
    assert.equal(withToken.auth, "token");
    assert.deepEqual(withToken.repo, { owner: "acme", name: "widgets" });
    assert.equal(withToken.transport.kind, "rest");
  }
  const ghOk: Exec = async (file, args) => (file === "git" ? { code: 0, stdout: "https://github.com/acme/widgets\n", stderr: "" } : args[0] === "auth" ? { code: 0, stdout: "", stderr: "Logged in" } : { code: 0, stdout: "", stderr: "" });
  const viaGh = await detectGitHub({ root: "/r", env: {}, exec: ghOk });
  assert.equal(viaGh.ok && viaGh.auth, "gh");
  const none = await detectGitHub({ root: "/r", env: {}, exec: origin("https://github.com/acme/widgets") });
  assert.equal(none.ok, false);
  if (!none.ok) assert.match(none.reason, /GITHUB_TOKEN.*gh auth login/);
  const notGitHub = await detectGitHub({ root: "/r", env: { GITHUB_TOKEN: TOKEN }, exec: origin("git@gitlab.com:a/b.git") });
  assert.equal(notGitHub.ok, false);
  if (!notGitHub.ok) assert.match(notGitHub.reason, /not a GitHub remote|no GitHub remote/);
  const fromConfig = await detectGitHub({ root: "/r", env: { GITHUB_TOKEN: TOKEN }, repo: "acme/gadgets", exec: origin(null) });
  assert.equal(fromConfig.ok && `${fromConfig.repo.owner}/${fromConfig.repo.name}`, "acme/gadgets");
  const fromEnv = await detectGitHub({ root: "/r", env: { GITHUB_TOKEN: TOKEN, GITHUB_REPOSITORY: "acme/env" }, exec: origin(null) });
  assert.equal(fromEnv.ok && fromEnv.repo.name, "env");
});
