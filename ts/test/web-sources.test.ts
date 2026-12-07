import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyEvidence } from "../src/verify/index.ts";
import { braveSearch, checkUrl, exaSearch, HostSearch, htmlToText, isPrivateAddress, searxngSearch, sourcesAddTool, tavilySearch, WebSourceProvider, type Lookup, type WebFetch } from "../src/recipes/research/web.ts";

/*
 * WebSourceProvider (research resource): fetch with an SSRF guard and
 * deterministic HTML extraction; search through the `web.search` capability.
 * Every network call is an injected fetch or lookup: no network in tests.
 */

const publicDns: Lookup = async (host) => (host === "evil.test" ? ["10.0.0.5"] : host === "rebind.test" ? ["93.184.216.34", "127.0.0.1"] : ["93.184.216.34"]);

type Route = { status?: number; type?: string; body?: string; headers?: Record<string, string> };
function site(routes: Record<string, Route>, seen: string[] = []): WebFetch {
  return async (url, init) => {
    seen.push(url);
    assert.equal(init.redirect, "manual", "redirects are followed by the provider, which re-checks each hop");
    const r = routes[url];
    if (!r) return new Response("not found", { status: 404 });
    return new Response(r.body ?? "", { status: r.status ?? 200, headers: { ...(r.type ? { "content-type": r.type } : {}), ...(r.headers ?? {}) } });
  };
}

/* --------------------------------- SSRF ---------------------------------- */

test("ssrf: private, loopback, link-local and special addresses are refused; public ones pass", () => {
  for (const ip of ["127.0.0.1", "127.255.1.2", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1", "::", "::1", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "64:ff9b::a00:1", "2002:7f00:1::", "::127.0.0.1"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "2606:4700::1111", "::ffff:8.8.8.8"]) assert.equal(isPrivateAddress(ip), false, ip);
});

test("ssrf: checkUrl refuses non-http(s), credentials, localhost names, private literals and names that resolve privately", async () => {
  const bad: Array<[string, RegExp]> = [
    ["file:///etc/passwd", /http/],
    ["ftp://example.com/x", /http/],
    ["gopher://example.com/", /http/],
    ["javascript:alert(1)", /http/],
    ["not a url", /valid URL/],
    ["http://user:pw@example.com/", /credentials/],
    ["http://localhost:8080/", /local/],
    ["http://api.localhost/", /local/],
    ["http://127.0.0.1/", /private/],
    ["http://2130706433/", /private/],
    ["http://0x7f.1/", /private/],
    ["http://[::1]/", /private/],
    ["http://[::ffff:127.0.0.1]/", /private/],
    ["http://169.254.169.254/latest/meta-data/", /private/],
    ["http://evil.test/", /resolves to a private address/],
    ["http://rebind.test/", /resolves to a private address/],
  ];
  for (const [url, re] of bad) {
    const problem = await checkUrl(url, publicDns);
    assert.ok(problem, `${url} should be refused`);
    assert.match(problem!, re, url);
  }
  assert.equal(await checkUrl("https://example.com/a?b=c", publicDns), null);
  assert.equal(await checkUrl("http://93.184.216.34/", publicDns), null);
});

test("ssrf: a redirect to a private address is refused, and the private host is never fetched", async () => {
  const seen: string[] = [];
  const p = new WebSourceProvider({
    env: {},
    lookup: publicDns,
    fetch: site(
      {
        "https://example.com/go": { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } },
        "https://example.com/hop": { status: 301, headers: { location: "/final" } },
        "https://example.com/final": { type: "text/plain", body: "arrived" },
        "https://example.com/loop": { status: 302, headers: { location: "https://example.com/loop" } },
      },
      seen,
    ),
  });
  const r = await p.fetchResult("https://example.com/go");
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.reason : "", /redirect.*private/i);
  assert.ok(!seen.some((u) => u.includes("169.254")), "the metadata endpoint was never requested");
  const ok = await p.fetch("https://example.com/hop");
  assert.equal(ok?.text, "arrived");
  assert.equal(ok?.url, "https://example.com/hop", "the document keeps the URL it was asked for, so citations resolve");
  const loop = await p.fetchResult("https://example.com/loop");
  assert.match(!loop.ok ? loop.reason : "", /too many redirects/);
  assert.equal(await p.fetch("http://127.0.0.1:9/"), null);
});

/* ---------------------------- fetch and extract --------------------------- */

const PAGE = `<!DOCTYPE html>
<html><head><title>Rust &amp; WebAssembly &mdash; Guide</title>
<meta property="article:published_time" content="2026-03-04T10:00:00Z">
<style>body { color: red } .x > p { }</style>
<script>if (a < b && c > d) { document.write("</div><p>injected</p>"); }</script>
</head>
<body>
<nav class="top"><ul><li><a href="/">Home</a></li><li>Docs <nav>nested nav</nav> still nav</li></ul></nav>
<!-- a comment <p>hidden</p> -->
<main>
<h1 data-x="a > b">Getting   started</h1>
<p>Rust compiles to <code>wasm32</code>&nbsp;targets.<br>Use <a href="https://rustwasm.github.io">wasm-pack</a>.</p>
<ul><li>Fast</li><li>Safe &#8212; &#x27;memory&#x27; safe</li></ul>
<table><tr><th>Tool</th><th>Use</th></tr><tr><td>wasm-bindgen</td><td>JS glue</td></tr></table>
<noscript>Enable JS</noscript>
<template><p>tmpl</p></template>
<svg viewBox="0 0 1 1"><text>svg text</text></svg>
<p>Caf&eacute; &lt;tag&gt; &unknown; &#0; done.</p>
</main>
<footer>© 2026 Footer links</footer>
<aside>Related posts</aside>
<script src="x.js"></script>
</body></html>`;

const PAGE_TEXT = [
  "Getting started",
  "Rust compiles to wasm32 targets.",
  "Use wasm-pack.",
  "- Fast",
  "- Safe — 'memory' safe",
  "Tool Use",
  "wasm-bindgen JS glue",
  "Café <tag> &unknown; � done.",
].join("\n");

test("extract: golden HTML → readable text (scripts, styles, nav, comments stripped; entities decoded; whitespace collapsed)", () => {
  const out = htmlToText(PAGE);
  assert.equal(out.title, "Rust & WebAssembly — Guide");
  assert.equal(out.published, "2026-03-04");
  assert.equal(out.text, PAGE_TEXT);
  assert.deepEqual(htmlToText(PAGE), out, "deterministic");
});

test("extract: golden edge cases", () => {
  assert.deepEqual(htmlToText("<p>a</p><p>b</p>"), { title: "", text: "a\nb" });
  assert.equal(htmlToText("<div>x<script>never closed").text, "x");
  assert.equal(htmlToText("<p>one\n\n   two\t\tthree</p>").text, "one two three");
  assert.equal(htmlToText("<h1>Title</h1><p>body</p>").title, "Title", "falls back to the first h1");
  assert.equal(htmlToText("<p>&#x1F600; &#128512; &amp;amp;</p>").text, "😀 😀 &amp;");
  assert.equal(htmlToText("<pre>a  b\n  c</pre>").text, "a b\nc");
  assert.equal(htmlToText('<img alt="x > y" src="a.png">tail').text, "tail");
});

test("fetch: HTML, plain text and JSON become documents; other types and failures are refused with a reason", async () => {
  const p = new WebSourceProvider({
    env: {},
    lookup: publicDns,
    fetch: site({
      "https://example.com/page": { type: "text/html; charset=utf-8", body: PAGE },
      "https://example.com/notes.txt": { type: "text/plain", body: "line one  \r\nline two\r\n\r\n\r\n\r\nline three\n" },
      "https://api.example.com/data.json": { type: "application/json", body: '{"b":1,"a":[1,2]}' },
      "https://example.com/blob.pdf": { type: "application/pdf", body: "%PDF" },
      "https://example.com/oops": { status: 500, type: "text/plain", body: "boom" },
      "https://en.wikipedia.org/wiki/Rust": { type: "text/html", body: "<title>Rust</title><p>x</p>" },
      "https://www.nist.gov/report": { type: "text/html", body: "<title>R</title><p>y</p>" },
    }),
  });
  const page = await p.fetch("https://example.com/page");
  assert.deepEqual(page, { url: "https://example.com/page", title: "Rust & WebAssembly — Guide", text: PAGE_TEXT, type: "secondary", publisher: "example.com", published: "2026-03-04" });
  assert.equal((await p.fetch("https://example.com/notes.txt"))?.text, "line one\nline two\n\nline three");
  assert.equal((await p.fetch("https://api.example.com/data.json"))?.text, '{\n  "b": 1,\n  "a": [\n    1,\n    2\n  ]\n}');
  const pdf = await p.fetchResult("https://example.com/blob.pdf");
  assert.match(!pdf.ok ? pdf.reason : "", /unsupported content type application\/pdf/);
  const oops = await p.fetchResult("https://example.com/oops");
  assert.match(!oops.ok ? oops.reason : "", /HTTP 500/);
  assert.equal((await p.fetch("https://en.wikipedia.org/wiki/Rust"))?.type, "tertiary");
  assert.equal((await p.fetch("https://www.nist.gov/report"))?.type, "primary");
});

test("fetch: the size cap truncates and the timeout aborts", async () => {
  const big = "a".repeat(5000);
  const p = new WebSourceProvider({ env: {}, lookup: publicDns, maxBytes: 1000, fetch: site({ "https://example.com/big": { type: "text/plain", body: big } }) });
  assert.equal((await p.fetch("https://example.com/big"))?.text.length, 1000);
  const slow: WebFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
  const q = new WebSourceProvider({ env: {}, lookup: publicDns, timeoutMs: 30, fetch: slow });
  const r = await q.fetchResult("https://example.com/slow");
  assert.match(!r.ok ? r.reason : "", /timed out/);
});

test("fetch: documents are cached per provider, so the quote check sees the text the researcher read", async () => {
  let n = 0;
  const p = new WebSourceProvider({ env: {}, lookup: publicDns, fetch: async () => new Response(`<p>Version ${++n} of the page says the sky is blue today.</p>`, { headers: { "content-type": "text/html" } }) });
  const first = await p.fetch("https://example.com/v");
  assert.match(first!.text, /Version 1/);
  const v = await verifyEvidence(p, [{ url: "https://example.com/v", quote: "Version 1 of the page says the sky is blue" }], "Version 1 of the page says the sky is blue");
  assert.equal(v.problem, null);
});

/* --------------------------------- search -------------------------------- */

function api(answer: (url: string, init: RequestInit) => unknown, seen: Array<{ url: string; init: RequestInit }>): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    seen.push({ url: String(url), init });
    return new Response(JSON.stringify(answer(String(url), init)), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

test("search providers: Brave, Tavily, Exa and SearXNG requests and result parsing", async () => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const brave = braveSearch({ key: "BRAVEKEY-123456", fetch: api(() => ({ web: { results: [{ url: "https://a.com/x", title: "A <strong>x</strong>", description: "about <strong>x</strong> &amp; y" }, { url: "javascript:1", title: "bad", description: "" }] } }), seen) });
  assert.deepEqual(await brave.search("rust wasm"), [{ url: "https://a.com/x", title: "A x", snippet: "about x & y" }]);
  assert.match(seen[0]!.url, /^https:\/\/api\.search\.brave\.com\/res\/v1\/web\/search\?q=rust\+wasm/);
  assert.equal((seen[0]!.init.headers as Record<string, string>)["x-subscription-token"], "BRAVEKEY-123456");

  const tavily = tavilySearch({ key: "tvly-KEY-123456", fetch: api(() => ({ results: [{ url: "https://b.com", title: "B", content: "bee" }] }), seen) });
  assert.deepEqual(await tavily.search("q"), [{ url: "https://b.com", title: "B", snippet: "bee" }]);
  assert.equal(seen[1]!.url, "https://api.tavily.com/search");
  assert.equal((seen[1]!.init.headers as Record<string, string>)["authorization"], "Bearer tvly-KEY-123456");
  assert.equal(JSON.parse(String(seen[1]!.init.body)).query, "q");

  const exa = exaSearch({ key: "EXAKEY-123456", fetch: api(() => ({ results: [{ url: "https://c.com", title: null, highlights: ["see"] }] }), seen) });
  assert.deepEqual(await exa.search("q"), [{ url: "https://c.com", title: "https://c.com", snippet: "see" }]);
  assert.equal(seen[2]!.url, "https://api.exa.ai/search");
  assert.equal((seen[2]!.init.headers as Record<string, string>)["x-api-key"], "EXAKEY-123456");

  const searx = searxngSearch({ url: "http://localhost:8888/", fetch: api(() => ({ results: [{ url: "https://d.com", title: "D", content: "dee" }] }), seen) });
  assert.deepEqual(await searx.search("q w"), [{ url: "https://d.com", title: "D", snippet: "dee" }]);
  assert.equal(seen[3]!.url, "http://localhost:8888/search?q=q+w&format=json");
});

test("search: the capability chain prefers the user's keys, falls back on failure, and ends with the host-supplied provider", async () => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const failingBrave = (async (url: string, init: RequestInit) => {
    seen.push({ url: String(url), init });
    if (String(url).includes("brave")) return new Response("down", { status: 503 });
    return new Response(JSON.stringify({ results: [{ url: "https://e.com", title: "E", highlights: ["exa hit"] }] }), { status: 200 });
  }) as typeof fetch;
  const p = new WebSourceProvider({ env: { BRAVE_API_KEY: "BRAVEKEY-123456", EXA_API_KEY: "EXAKEY-123456" }, lookup: publicDns, fetch: site({}), searchFetch: failingBrave });
  assert.deepEqual(p.searchStatus().chain, ["brave", "exa", "host"]);
  assert.equal(p.searchStatus().mode, "api");
  assert.deepEqual(await p.search("anything"), [{ url: "https://e.com", title: "E", snippet: "exa hit" }]);
  assert.deepEqual(seen.map((s) => new URL(s.url).host), ["api.search.brave.com", "api.exa.ai"]);

  const ordered = new WebSourceProvider({ env: { BRAVE_API_KEY: "k-12345678", TAVILY_API_KEY: "k-12345679", HARNESSKIT_WEB_SEARCH: "tavily,brave" }, lookup: publicDns, fetch: site({}) });
  assert.deepEqual(ordered.searchStatus().chain, ["tavily", "brave", "host"]);

  const hostOnly = new WebSourceProvider({ env: {}, lookup: publicDns, fetch: site({}) });
  assert.deepEqual(hostOnly.searchStatus().chain, ["host"]);
  assert.equal(hostOnly.searchStatus().mode, "host");
  assert.deepEqual(await hostOnly.search("rust"), []);
});

test("search: host-supplied sources are fetched by the server before they count, then searchable", async () => {
  const p = new WebSourceProvider({
    env: {},
    lookup: publicDns,
    fetch: site({ "https://example.com/rust": { type: "text/html", body: "<title>Rust book</title><p>Ownership rules prevent data races.</p>" } }),
  });
  const tool = sourcesAddTool(p);
  assert.equal(tool.spec.name, "sources_add");
  const ok = await tool.run({ url: "https://example.com/rust", title: "", snippet: "ownership" }, { key: "k1" });
  assert.equal(ok.is_error, undefined);
  assert.match(ok.content, /^Added: Rust book\n/);
  const refused = await tool.run({ url: "http://169.254.169.254/latest/meta-data/" }, { key: "k2" });
  assert.equal(refused.is_error, true);
  assert.match(refused.content, /private/);
  const missing = await tool.run({ url: "https://example.com/missing" }, { key: "k3" });
  assert.equal(missing.is_error, true);
  assert.deepEqual(await p.search("ownership races"), [{ url: "https://example.com/rust", title: "Rust book", snippet: "ownership" }]);
  assert.deepEqual(await p.search("unrelated"), [{ url: "https://example.com/rust", title: "Rust book", snippet: "ownership" }], "no term overlap: every added source, so the host still sees its own results");

  const pool = new HostSearch();
  pool.add({ url: "https://a.com", title: "A", snippet: "" });
  pool.add({ url: "https://a.com", title: "A again", snippet: "dup" });
  assert.equal(pool.size, 1, "adding the same URL twice keeps one entry");
});
