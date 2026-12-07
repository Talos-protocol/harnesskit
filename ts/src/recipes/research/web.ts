import { lookup as dnsLookup } from "node:dns";
import { promises as dns } from "node:dns";
import * as http from "node:http";
import * as https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";
import * as zlib from "node:zlib";
import { toolSpec, type Tool } from "../../runtime/tool.ts";
import { CapabilityRegistry } from "../../tools/capabilities.ts";
import type { Document, SearchHit, SourceProvider, SourceType } from "./sources.ts";

/**
 * The live web as the research `sources` resource (L9 integration).
 *
 * fetch(url): one HTTP GET with a timeout and a size cap; HTML becomes
 * readable text deterministically (scripts, styles, navigation and comments
 * stripped, entities decoded, whitespace collapsed); text/plain and JSON are
 * supported. Only http(s) to public addresses: private, loopback, link-local
 * and other special addresses are refused, for the URL itself, for every
 * redirect hop (followed here, never by the client) and, with the default
 * transport, for the address the socket actually connects to (no DNS
 * rebinding window).
 *
 * search(q): capability `web.search` through `CapabilityRegistry`. Providers:
 * Brave (BRAVE_API_KEY), Tavily (TAVILY_API_KEY), Exa (EXA_API_KEY), SearXNG
 * (SEARXNG_URL) and, last, `host`: results the host agent found with its own
 * search tool and handed in with `sources_add`. The server fetches each of
 * those itself, so quote checks are still verified against text we read.
 */

/** The fetch this provider needs: GET with manual redirects and an abort signal. */
export type WebFetch = (url: string, init: { method: "GET"; headers: Record<string, string>; redirect: "manual"; signal: AbortSignal }) => Promise<Response>;
/** Resolve a host name to its addresses. */
export type Lookup = (host: string) => Promise<string[]>;
export type FetchResult = { ok: true; doc: Document } | { ok: false; reason: string };

export type WebSourceOptions = {
  /** Where search keys come from. Default `process.env`. */
  env?: Record<string, string | undefined>;
  /** Page fetches. Default: a node:http(s) client whose DNS lookup refuses private addresses. */
  fetch?: WebFetch;
  /** Search API calls (trusted endpoints). Default `globalThis.fetch`. */
  searchFetch?: typeof globalThis.fetch;
  lookup?: Lookup;
  timeoutMs?: number;
  /** Bytes read per page before it is truncated. Default 2 MB. */
  maxBytes?: number;
  maxRedirects?: number;
  /** Search provider ids in the user's order (else `HARNESSKIT_WEB_SEARCH`, comma-separated). */
  searchOrder?: string[];
  /** The pool for host-supplied results. Default: a new one. */
  host?: HostSearch;
};

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const USER_AGENT = "HarnessKit-Research/0.3 (+https://harnesskit.dev)";

/* --------------------------------- SSRF ---------------------------------- */

function v4(ip: string): number[] | null {
  const p = ip.split(".");
  if (p.length !== 4) return null;
  const n = p.map((x) => (/^\d{1,3}$/.test(x) ? Number(x) : NaN));
  return n.every((x) => x >= 0 && x <= 255) ? n : null;
}

function privateV4([a, b, c]: number[]): boolean {
  return (
    a === 0 || // "this" network
    a === 10 ||
    a === 127 ||
    (a === 100 && b! >= 64 && b! <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local, cloud metadata
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF protocol assignments, TEST-NET-1
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a! >= 224 // multicast, reserved, broadcast
  );
}

function v6(ip: string): number[] | null {
  let s = ip.toLowerCase().replace(/^\[|\]$/g, "");
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  const tail = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const q = v4(tail[2]!);
    if (!q) return null;
    s = `${tail[1]}${((q[0]! << 8) | q[1]!).toString(16)}:${((q[2]! << 8) | q[3]!).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parse = (x: string) => (x === "" ? [] : x.split(":").map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN)));
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const g = [...head, ...Array(fill).fill(0), ...rest];
  return g.length === 8 && g.every((x) => Number.isInteger(x)) ? g : null;
}

/** True for any address a server-side fetch must not reach: private, loopback, link-local, multicast, reserved, and IPv6 forms that embed one. */
export function isPrivateAddress(ip: string): boolean {
  const four = v4(ip);
  if (four) return privateV4(four);
  const g = v6(ip);
  if (!g) return true; // not an address we understand: refuse
  const embedded = (hi: number, lo: number) => privateV4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
  const zeros = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  if (zeros(0, 8)) return true; // ::
  if (zeros(0, 7) && g[7] === 1) return true; // ::1
  if (zeros(0, 5) && g[5] === 0xffff) return embedded(g[6]!, g[7]!); // IPv4-mapped
  if (zeros(0, 6)) return embedded(g[6]!, g[7]!); // IPv4-compatible (deprecated)
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return embedded(g[6]!, g[7]!); // NAT64
  if (g[0] === 0x2002) return embedded(g[1]!, g[2]!); // 6to4
  if ((g[0]! & 0xfe00) === 0xfc00) return true; // unique local
  if ((g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0) return true; // link-local, site-local
  if ((g[0]! & 0xff00) === 0xff00) return true; // multicast
  if (g[0] === 0x2001 && (g[1] === 0x0db8 || g[1] === 0)) return true; // documentation, Teredo
  if (g[0] === 0x100 && zeros(1, 4)) return true; // discard
  return false;
}

export const defaultLookup: Lookup = async (host) => (await dns.lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** Why `url` may not be fetched, or null when it may. Resolves host names through `lookup`. */
export async function checkUrl(url: string, lookup: Lookup = defaultLookup): Promise<string | null> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return `"${url.slice(0, 200)}" is not a valid URL`;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return `only http(s) URLs can be fetched, not ${u.protocol}`;
  if (u.username || u.password) return "URLs with credentials are refused";
  const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (host === "" || host === "localhost" || host.endsWith(".localhost")) return `local host names are refused (${host || "empty"})`;
  if (isIP(host)) return isPrivateAddress(host) ? `refusing private or loopback address ${host}` : null;
  let addrs: string[];
  try {
    addrs = await lookup(host);
  } catch {
    return `could not resolve ${host}`;
  }
  if (addrs.length === 0) return `could not resolve ${host}`;
  const bad = addrs.find(isPrivateAddress);
  return bad ? `${host} resolves to a private address (${bad})` : null;
}

/** DNS lookup for sockets that refuses private answers: the check happens on the address actually connected to. */
const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 4);
    const list = addresses as unknown as Array<{ address: string; family: number }>;
    const bad = list.find((a) => isPrivateAddress(a.address));
    if (bad || list.length === 0) return callback(Object.assign(new Error(`${hostname} resolves to a private address`), { code: "EPRIVATE" }), "", 4);
    if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: typeof list) => void)(null, list);
    callback(null, list[0]!.address, list[0]!.family);
  });
};

/** The default page transport: node:http(s), no redirects, decompression, private addresses refused at connect time. */
export const guardedFetch: WebFetch = (url, init) =>
  new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.request(u, { method: "GET", headers: { ...init.headers, "accept-encoding": "gzip, deflate, br" }, signal: init.signal, lookup: guardedLookup }, (res) => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
      const status = res.statusCode ?? 502;
      const enc = (res.headers["content-encoding"] ?? "").toLowerCase();
      const stream = enc === "gzip" ? res.pipe(zlib.createGunzip()) : enc === "deflate" ? res.pipe(zlib.createInflate()) : enc === "br" ? res.pipe(zlib.createBrotliDecompress()) : res;
      headers.delete("content-encoding");
      const empty = status === 204 || status === 205 || status === 304 || (status >= 300 && status < 400);
      if (empty) res.resume();
      resolve(new Response(empty ? null : (Readable.toWeb(stream as Readable) as unknown as ReadableStream), { status: status < 200 || status > 599 ? 502 : status, headers }));
    });
    req.on("error", reject);
    req.end();
  });

/* ---------------------------- HTML → plain text --------------------------- */

const ATTRS = `(?:"[^"]*"|'[^']*'|[^'">])*`;
const RAW_TEXT = new RegExp(`<(script|style|textarea|title|xmp|iframe|noembed|noframes)\\b${ATTRS}>[\\s\\S]*?(?:<\\/\\1\\s*>|$)`, "gi");
const STRIPPED = ["head", "nav", "footer", "aside", "form", "noscript", "template", "svg", "math", "object", "embed", "canvas", "button", "select", "dialog", "audio", "video", "picture", "map"];
const BLOCK = ["address", "article", "blockquote", "body", "caption", "dd", "details", "div", "dl", "dt", "fieldset", "figcaption", "figure", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "html", "legend", "main", "ol", "p", "pre", "section", "summary", "table", "tbody", "thead", "tfoot", "tr", "ul"];

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ", shy: "­",
  mdash: "—", ndash: "–", hellip: "…", lsquo: "‘", rsquo: "’", sbquo: "‚", ldquo: "“", rdquo: "”", bdquo: "„", laquo: "«", raquo: "»",
  copy: "©", reg: "®", trade: "™", deg: "°", plusmn: "±", times: "×", divide: "÷", middot: "·", bull: "•", para: "¶", sect: "§",
  cent: "¢", pound: "£", euro: "€", yen: "¥", micro: "µ", frac12: "½", frac14: "¼", frac34: "¾", sup2: "²", sup3: "³",
  larr: "←", rarr: "→", uarr: "↑", darr: "↓", harr: "↔", le: "≤", ge: "≥", ne: "≠", asymp: "≈", minus: "−", infin: "∞",
  aacute: "á", eacute: "é", iacute: "í", oacute: "ó", uacute: "ú", agrave: "à", egrave: "è", ograve: "ò", acirc: "â", ecirc: "ê", ocirc: "ô",
  auml: "ä", euml: "ë", iuml: "ï", ouml: "ö", uuml: "ü", ccedil: "ç", ntilde: "ñ", szlig: "ß", aring: "å", oslash: "ø", aelig: "æ",
  Aacute: "Á", Eacute: "É", Oacute: "Ó", Uacute: "Ú", Auml: "Ä", Ouml: "Ö", Uuml: "Ü", Ccedil: "Ç", Ntilde: "Ñ", Aring: "Å", Oslash: "Ø", AElig: "Æ",
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", lambda: "λ", mu: "μ", pi: "π", sigma: "σ", omega: "ω",
};

/** Decode character references once (`&amp;amp;` → `&amp;`). Unknown names stay as written; invalid code points become U+FFFD. */
export function decodeEntities(s: string): string {
  return s.replace(/&(#\d{1,8}|#[xX][0-9a-fA-F]{1,7}|[A-Za-z][A-Za-z0-9]{1,31});/g, (m, ref: string) => {
    if (ref[0] === "#") {
      const n = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return n === 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff) ? "�" : String.fromCodePoint(n);
    }
    return NAMED[ref] ?? m;
  });
}

/** Remove whole elements (with nesting) by name. An unclosed element runs to the end. */
function stripElements(html: string, names: string[]): string {
  const re = new RegExp(`<(\\/?)(${names.join("|")})\\b(${ATTRS})>`, "gi");
  let out = "";
  let at = 0;
  const stack: string[] = [];
  for (const m of html.matchAll(re)) {
    const close = m[1] === "/";
    const name = m[2]!.toLowerCase();
    const selfClosing = !close && /\/\s*$/.test(m[3]!);
    if (stack.length === 0) {
      out += html.slice(at, m.index);
      at = m.index! + m[0].length;
      if (!close && !selfClosing) stack.push(name);
      continue;
    }
    if (!close && !selfClosing) stack.push(name);
    else if (close) {
      const i = stack.lastIndexOf(name);
      if (i >= 0) stack.length = i;
    }
    if (stack.length === 0) at = m.index! + m[0].length;
  }
  return stack.length === 0 ? out + html.slice(at) : out;
}

function collapse(s: string): string {
  return s.replace(/[\s ]+/g, " ").trim();
}

function metaDate(html: string): string | undefined {
  const names = ["article:published_time", "datepublished", "date", "dc.date", "citation_publication_date", "pubdate"];
  for (const tag of html.match(new RegExp(`<meta\\b${ATTRS}>`, "gi")) ?? []) {
    const attr = (k: string) => tag.match(new RegExp(`\\b${k}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
    const key = attr("property") ?? attr("name") ?? attr("itemprop");
    const val = attr("content");
    const k = key ? (key[2] ?? key[3] ?? key[4] ?? "").toLowerCase() : "";
    const v = val ? (val[2] ?? val[3] ?? val[4] ?? "") : "";
    if (names.includes(k)) {
      const d = v.match(/^\d{4}-\d{2}-\d{2}/);
      if (d) return d[0];
      const slash = v.match(/^(\d{4})\/(\d{2})\/(\d{2})/);
      if (slash) return `${slash[1]}-${slash[2]}-${slash[3]}`;
    }
  }
  return undefined;
}

/**
 * Readable text from HTML, deterministically: the same bytes always give the
 * same text. Comments, raw-text elements (script, style…), navigation and
 * chrome (nav, footer, aside, form…) are removed; block elements become line
 * breaks; list items start with "- "; entities are decoded after tags are
 * gone; whitespace collapses within lines and empty lines are dropped.
 */
export function htmlToText(html: string): { title: string; text: string; published?: string } {
  let h = html.replace(/<!--[\s\S]*?(?:-->|$)/g, " ").replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, " ");
  const titleMatch = h.match(new RegExp(`<title\\b${ATTRS}>([\\s\\S]*?)<\\/title\\s*>`, "i"));
  const published = metaDate(h);
  h = h.replace(RAW_TEXT, " ");
  h = stripElements(h, STRIPPED);
  let title = titleMatch ? collapse(decodeEntities(titleMatch[1]!.replace(new RegExp(`<${ATTRS}>`, "g"), ""))) : "";
  if (!title) {
    const h1 = h.match(new RegExp(`<h1\\b${ATTRS}>([\\s\\S]*?)<\\/h1\\s*>`, "i"));
    if (h1) title = collapse(decodeEntities(h1[1]!.replace(new RegExp(`<${ATTRS}>`, "g"), " ")));
  }
  // Source whitespace is not layout, except inside <pre>: keep its line breaks, then collapse the rest.
  h = h.replace(new RegExp(`<pre\\b${ATTRS}>[\\s\\S]*?(?:<\\/pre\\s*>|$)`, "gi"), (m) => m.replace(/\r\n|\r|\n/g, "<br>")).replace(/\s+/g, " ");
  h = h
    .replace(new RegExp(`<br\\b${ATTRS}>`, "gi"), "\n")
    .replace(new RegExp(`<li\\b${ATTRS}>`, "gi"), "\n- ")
    .replace(new RegExp(`<\\/?(?:${BLOCK.join("|")})\\b${ATTRS}>`, "gi"), "\n")
    .replace(new RegExp(`<\\/?(?:td|th)\\b${ATTRS}>`, "gi"), " ")
    .replace(new RegExp(`<\\/?[A-Za-z][^\\s/>]*${ATTRS}>`, "g"), "")
    .replace(/<\/?[A-Za-z!?][^>]*>/g, "");
  const text = decodeEntities(h)
    .split(/\r\n|\r|\n/)
    .map((l) => l.replace(/[ \t\f\v  -   　]+/g, " ").trim())
    .filter((l) => l !== "" && l !== "-")
    .join("\n");
  return { title, text, ...(published ? { published } : {}) };
}

function plainText(s: string): string {
  return s
    .replace(/\r\n|\r/g, "\n")
    .split("\n")
    .map((l) => l.replace(/[ \t\f\v ]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/* -------------------------------- documents ------------------------------- */

function classify(host: string, path: string): SourceType {
  if (/(^|\.)(wikipedia|wikimedia|wiktionary|britannica)\.(org|com)$/.test(host)) return "tertiary";
  if (/\.(gov|mil|edu|int)(\.[a-z]{2})?$/.test(host) || /(^|\.)(arxiv\.org|doi\.org|ietf\.org|rfc-editor\.org|w3\.org|who\.int|europa\.eu|nature\.com|science\.org|acm\.org|ieee\.org)$/.test(host)) return "primary";
  if (host === "github.com" && path.split("/").filter(Boolean).length >= 2) return "primary";
  return "secondary";
}

function charsetOf(type: string): string {
  const m = type.match(/charset\s*=\s*"?([\w.:-]+)/i);
  return m ? m[1]!.toLowerCase() : "utf-8";
}

function decodeBytes(bytes: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < max) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = value.byteLength > max - total ? value.subarray(0, max - total) : value;
      parts.push(take);
      total += take.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

/* --------------------------------- search -------------------------------- */

export type SearchProvider = { id: string; search(query: string): Promise<SearchHit[]> };

const MAX_HITS = 10;
const isHttp = (u: unknown): u is string => typeof u === "string" && /^https?:\/\//i.test(u);
const clean = (s: unknown, max: number) => (typeof s === "string" ? collapse(decodeEntities(s.replace(/<[^>]*>/g, ""))).slice(0, max) : "");

function hits(rows: unknown, pick: (r: Record<string, unknown>) => { url: unknown; title: unknown; snippet: unknown }): SearchHit[] {
  if (!Array.isArray(rows)) return [];
  const out: SearchHit[] = [];
  for (const r of rows) {
    if (typeof r !== "object" || r === null) continue;
    const h = pick(r as Record<string, unknown>);
    if (!isHttp(h.url)) continue;
    out.push({ url: h.url, title: clean(h.title, 200) || h.url, snippet: clean(h.snippet, 400) });
  }
  return out.slice(0, MAX_HITS);
}

async function getJson(f: typeof globalThis.fetch, url: string, init: RequestInit, who: string): Promise<Record<string, unknown>> {
  const res = await f(url, { ...init, signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${who} answered HTTP ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

export function braveSearch(opts: { key: string; fetch?: typeof globalThis.fetch }): SearchProvider {
  const f = opts.fetch ?? globalThis.fetch;
  return {
    id: "brave",
    async search(q) {
      const url = `https://api.search.brave.com/res/v1/web/search?${new URLSearchParams({ q, count: String(MAX_HITS) })}`;
      const j = await getJson(f, url, { headers: { accept: "application/json", "x-subscription-token": opts.key } }, "Brave Search");
      return hits((j["web"] as { results?: unknown } | undefined)?.results, (r) => ({ url: r["url"], title: r["title"], snippet: r["description"] }));
    },
  };
}

export function tavilySearch(opts: { key: string; fetch?: typeof globalThis.fetch }): SearchProvider {
  const f = opts.fetch ?? globalThis.fetch;
  return {
    id: "tavily",
    async search(q) {
      const j = await getJson(f, "https://api.tavily.com/search", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${opts.key}` }, body: JSON.stringify({ query: q, max_results: MAX_HITS }) }, "Tavily");
      return hits(j["results"], (r) => ({ url: r["url"], title: r["title"], snippet: r["content"] }));
    },
  };
}

export function exaSearch(opts: { key: string; fetch?: typeof globalThis.fetch }): SearchProvider {
  const f = opts.fetch ?? globalThis.fetch;
  return {
    id: "exa",
    async search(q) {
      const j = await getJson(f, "https://api.exa.ai/search", { method: "POST", headers: { "content-type": "application/json", "x-api-key": opts.key }, body: JSON.stringify({ query: q, numResults: MAX_HITS, contents: { highlights: true } }) }, "Exa");
      return hits(j["results"], (r) => ({ url: r["url"], title: r["title"], snippet: (Array.isArray(r["highlights"]) ? r["highlights"][0] : undefined) ?? r["summary"] ?? r["text"] }));
    },
  };
}

export function searxngSearch(opts: { url: string; fetch?: typeof globalThis.fetch }): SearchProvider {
  const f = opts.fetch ?? globalThis.fetch;
  const base = opts.url.replace(/\/+$/, "");
  return {
    id: "searxng",
    async search(q) {
      const j = await getJson(f, `${base}/search?${new URLSearchParams({ q, format: "json" })}`, { headers: { accept: "application/json" } }, "SearXNG");
      return hits(j["results"], (r) => ({ url: r["url"], title: r["title"], snippet: r["content"] }));
    },
  };
}

/** Results the host agent found with its own search tool (`sources_add`). Never fails: an empty pool is an empty result. */
export class HostSearch implements SearchProvider {
  readonly id = "host";
  private readonly pool: SearchHit[] = [];

  /** Add a hit; the same URL again keeps the first entry. */
  add(hit: SearchHit): void {
    if (!this.pool.some((h) => h.url === hit.url)) this.pool.push({ ...hit });
  }

  get size(): number {
    return this.pool.length;
  }

  list(): SearchHit[] {
    return this.pool.map((h) => ({ ...h }));
  }

  /** Hits sharing query terms, best first; with no overlap, every added source (the host searched for them). */
  async search(q: string): Promise<SearchHit[]> {
    const terms = q.toLowerCase().split(/\W+/).filter((t) => t.length > 2);
    const scored = this.pool.map((h, i) => ({ h, i, score: terms.filter((t) => `${h.title} ${h.snippet} ${h.url}`.toLowerCase().includes(t)).length }));
    const matched = scored.filter((x) => x.score > 0).sort((a, b) => b.score - a.score || a.i - b.i);
    return (matched.length ? matched : scored).slice(0, 8).map((x) => ({ ...x.h }));
  }
}

/** Search providers by id, in default preference order, with the env var each needs. */
export const SEARCH_PROVIDERS = [
  { id: "brave", env: "BRAVE_API_KEY", priority: 40 },
  { id: "tavily", env: "TAVILY_API_KEY", priority: 30 },
  { id: "exa", env: "EXA_API_KEY", priority: 20 },
  { id: "searxng", env: "SEARXNG_URL", priority: 10 },
] as const;

/* -------------------------------- provider -------------------------------- */

export class WebSourceProvider implements SourceProvider {
  readonly host: HostSearch;
  private readonly env: Record<string, string | undefined>;
  private readonly doFetch: WebFetch;
  private readonly lookup: Lookup;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly maxRedirects: number;
  private readonly registry = new CapabilityRegistry<SearchProvider>();
  private readonly order: string[];
  private readonly cache = new Map<string, Document>();

  constructor(opts: WebSourceOptions = {}) {
    this.env = opts.env ?? process.env;
    this.doFetch = opts.fetch ?? guardedFetch;
    this.lookup = opts.lookup ?? defaultLookup;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxRedirects = opts.maxRedirects ?? 5;
    this.host = opts.host ?? new HostSearch();
    this.order = opts.searchOrder ?? (this.env["HARNESSKIT_WEB_SEARCH"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const sf = opts.searchFetch ?? globalThis.fetch;
    // Keys are read lazily, at search time, from this.env; the registry only records which env var each provider needs.
    const key = (name: string) => this.env[name] ?? "";
    const lazy = (id: string, make: () => SearchProvider): SearchProvider => ({ id, search: (q) => make().search(q) });
    this.registry.registerProvider("web.search", lazy("brave", () => braveSearch({ key: key("BRAVE_API_KEY"), fetch: sf })), { requiresKey: "BRAVE_API_KEY", priority: 40 });
    this.registry.registerProvider("web.search", lazy("tavily", () => tavilySearch({ key: key("TAVILY_API_KEY"), fetch: sf })), { requiresKey: "TAVILY_API_KEY", priority: 30 });
    this.registry.registerProvider("web.search", lazy("exa", () => exaSearch({ key: key("EXA_API_KEY"), fetch: sf })), { requiresKey: "EXA_API_KEY", priority: 20 });
    this.registry.registerProvider("web.search", lazy("searxng", () => searxngSearch({ url: key("SEARXNG_URL"), fetch: sf })), { requiresKey: "SEARXNG_URL", priority: 10 });
    this.registry.registerProvider("web.search", this.host, { priority: -100 });
  }

  /** Which search providers a query would try, in order. `mode` is "host" when only host-supplied results are available. */
  searchStatus(): { chain: string[]; skipped: Array<{ id: string; reason: string }>; mode: "api" | "host" } {
    const r = this.registry.resolve("web.search", { env: this.env, configured: this.order });
    const chain = r.chain.map((c) => c.id);
    return { chain, skipped: r.skipped, mode: chain.some((id) => id !== "host") ? "api" : "host" };
  }

  async search(query: string): Promise<SearchHit[]> {
    const { value } = await this.registry.call("web.search", { env: this.env, configured: this.order }, (p) => p.search(query));
    return value;
  }

  async fetch(url: string): Promise<Document | null> {
    const r = await this.fetchResult(url);
    return r.ok ? r.doc : null;
  }

  /** Fetch with the reason on failure. Successful documents are cached for this provider's lifetime (one run open). */
  async fetchResult(url: string): Promise<FetchResult> {
    const cached = this.cache.get(url);
    if (cached) return { ok: true, doc: structuredClone(cached) };
    const r = await this.load(url);
    if (r.ok) {
      if (this.cache.size >= 500) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(url, r.doc);
      return { ok: true, doc: structuredClone(r.doc) };
    }
    return r;
  }

  private async load(url: string): Promise<FetchResult> {
    const first = await checkUrl(url, this.lookup);
    if (first) return { ok: false, reason: first };
    const signal = AbortSignal.timeout(this.timeoutMs);
    let current = url;
    try {
      for (let hop = 0; ; hop++) {
        const res = await this.doFetch(current, { method: "GET", headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.9,*/*;q=0.1" }, redirect: "manual", signal });
        if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
          await res.body?.cancel().catch(() => {});
          if (hop >= this.maxRedirects) return { ok: false, reason: `too many redirects (more than ${this.maxRedirects})` };
          const next = new URL(res.headers.get("location")!, current).toString();
          const problem = await checkUrl(next, this.lookup);
          if (problem) return { ok: false, reason: `redirect to ${next.slice(0, 200)} refused: ${problem}` };
          current = next;
          continue;
        }
        if (res.status < 200 || res.status >= 300) {
          await res.body?.cancel().catch(() => {});
          return { ok: false, reason: `HTTP ${res.status} from ${current.slice(0, 200)}` };
        }
        return this.toDocument(url, current, res.headers.get("content-type") ?? "", await readCapped(res, this.maxBytes));
      }
    } catch (err) {
      const e = err as { name?: string; message?: string; cause?: { code?: string } };
      if (e?.name === "TimeoutError" || (e?.name === "AbortError" && signal.aborted)) return { ok: false, reason: `timed out after ${this.timeoutMs} ms` };
      if (e?.cause?.code === "EPRIVATE" || /private address/.test(e?.message ?? "")) return { ok: false, reason: "the host resolves to a private address" };
      return { ok: false, reason: `fetch failed: ${(e?.message ?? String(err)).slice(0, 200)}` };
    }
  }

  private toDocument(asked: string, final: string, contentType: string, bytes: Uint8Array): FetchResult {
    const type = contentType.split(";")[0]!.trim().toLowerCase();
    const raw = decodeBytes(bytes, charsetOf(contentType));
    const u = new URL(final);
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const base = { url: asked, type: classify(host, u.pathname), publisher: host };
    const sniffHtml = type === "" && /^\s*(<!doctype html|<html|<head|<body)/i.test(raw);
    if (type === "text/html" || type === "application/xhtml+xml" || sniffHtml) {
      const h = htmlToText(raw);
      if (!h.text) return { ok: false, reason: `no readable text at ${final.slice(0, 200)}` };
      return { ok: true, doc: { ...base, title: h.title || host, text: h.text, ...(h.published ? { published: h.published } : {}) } };
    }
    if (type === "application/json" || type.endsWith("+json")) {
      let text: string;
      try {
        text = JSON.stringify(JSON.parse(raw), null, 2);
      } catch {
        text = plainText(raw);
      }
      return { ok: true, doc: { ...base, title: u.pathname.split("/").filter(Boolean).at(-1) ?? host, text } };
    }
    if (type.startsWith("text/") || type === "") {
      const text = plainText(raw);
      if (!text) return { ok: false, reason: `empty document at ${final.slice(0, 200)}` };
      return { ok: true, doc: { ...base, title: u.pathname.split("/").filter(Boolean).at(-1) ?? host, text } };
    }
    return { ok: false, reason: `unsupported content type ${type}` };
  }
}

/* ------------------------------ sources_add ------------------------------- */

export type SourcesAddInput = { url: string; title?: string; snippet?: string };

/**
 * `sources_add`: the host agent hands in a search result it found with its
 * own tools. The server fetches the URL itself (SSRF rules apply); only a
 * fetched source joins the pool that `web_search` returns from.
 */
export function sourcesAddTool(p: WebSourceProvider): Tool<SourcesAddInput> {
  return {
    spec: toolSpec({
      name: "sources_add",
      description:
        "Add a search result you found with your own web search tool. The server fetches the URL itself and only then accepts it; read it with web_fetch and quote it verbatim. Call once per result.",
      input_schema: {
        type: "object",
        properties: { url: { type: "string", description: "http(s) URL of the result." }, title: { type: "string" }, snippet: { type: "string", description: "The search engine's snippet, if any." } },
        required: ["url"],
        additionalProperties: false,
      },
      annotations: { read_only: true, open_world: true },
      effect: "pure",
    }),
    async run({ url, title, snippet }) {
      const r = await p.fetchResult(url);
      if (!r.ok) return { content: `Not added: ${r.reason}.`, is_error: true };
      const hitTitle = title?.trim() || r.doc.title;
      p.host.add({ url, title: hitTitle, snippet: snippet?.trim() || r.doc.text.slice(0, 200) });
      return { content: `Added: ${hitTitle}\n${url}\n${r.doc.text.length} characters fetched by the server (${r.doc.type} source). Read it with web_fetch; quote it verbatim.` };
    },
  };
}
