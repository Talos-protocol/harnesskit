import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import type { ConsoleEvent, HarnessConfig, PageData } from "./types.ts";

let browserPromise: Promise<Browser> | null = null;

export function getBrowser(): Promise<Browser> {
  browserPromise ??= chromium.launch();
  return browserPromise;
}

export async function closeBrowser(): Promise<void> {
  if (!browserPromise) return;
  const b = await browserPromise;
  browserPromise = null;
  await b.close();
}

export async function newContext(opts: {
  width?: number;
  height?: number;
  colorScheme?: "light" | "dark";
  reducedMotion?: "reduce" | "no-preference";
}): Promise<BrowserContext> {
  const browser = await getBrowser();
  return browser.newContext({
    viewport: { width: opts.width ?? 1280, height: opts.height ?? 900 },
    colorScheme: opts.colorScheme ?? "dark",
    // Default: entrance animations settle quickly and deterministically.
    reducedMotion: opts.reducedMotion ?? "reduce",
  });
}

/** Record console errors, uncaught exceptions and failed requests for a page. */
export function attachConsoleSink(
  page: Page,
  pathForEvents: () => string,
  sink: ConsoleEvent[],
  config: HarnessConfig,
  width?: number,
): void {
  const ignored = (text: string, list: string[]) => list.some((p) => new RegExp(p, "i").test(text));
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    if (ignored(text, config.ignoreConsole)) return;
    sink.push({ kind: "console", page: pathForEvents(), text, width });
  });
  page.on("pageerror", (err) => {
    sink.push({ kind: "pageerror", page: pathForEvents(), text: String(err?.stack || err), width });
  });
  page.on("requestfailed", (req) => {
    const failure = req.failure()?.errorText ?? "failed";
    const text = `${req.method()} ${req.url()} — ${failure}`;
    if (ignored(text, config.ignoreRequests)) return;
    sink.push({ kind: "requestfailed", page: pathForEvents(), text, width });
  });
  page.on("response", (res) => {
    if (res.status() < 400) return;
    // The document response itself is reported by the links check.
    if (res.request().isNavigationRequest() && res.request().frame() === page.mainFrame()) return;
    const text = `${res.status()} ${res.request().method()} ${res.url()}`;
    if (ignored(text, config.ignoreRequests)) return;
    sink.push({ kind: "http-error", page: pathForEvents(), text, width });
  });
}

/**
 * Scroll through the page so every in-view entrance animation fires, then
 * wait until animated elements have reached full opacity.
 */
export async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const step = Math.max(200, Math.floor(window.innerHeight * 0.8));
    for (let y = 0; y < document.documentElement.scrollHeight; y += step) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 40));
    }
    window.scrollTo(0, document.documentElement.scrollHeight);
    await new Promise((r) => setTimeout(r, 60));
    window.scrollTo(0, 0);
  });
  await page
    .waitForFunction(
      () =>
        Array.from(document.querySelectorAll<HTMLElement>("[style*='opacity']")).every(
          (el) => Number(getComputedStyle(el).opacity) >= 0.99,
        ),
      undefined,
      { timeout: 4000, polling: 100 },
    )
    .catch(() => {
      /* best effort: some elements may stay translucent by design */
    });
}

/**
 * Runs in the page. Collects everything the static checks need in one pass.
 *
 * Text is grouped into "blocks": each text node belongs to its nearest
 * block-level ancestor (display other than inline/contents), and elements
 * carrying harness data attributes, `<pre>`, `<code>` and SVG `<text>` are
 * always block boundaries. A block's text never includes a nested block's
 * text, so a number inside `<span data-claim-source>` is attributed to that
 * span, not to the paragraph around it.
 */
export function extractPageData(bannedSelectors: { rule: string; selector: string }[]): PageData {
  const BOUNDARY = "[data-claim-source],[data-feature-status],[data-registry-item],[data-benchmark-id],pre,code";
  const SKIP = "script,style,template,noscript";

  const cssPath = (el: Element): string => {
    const parts: string[] = [];
    let cur: Element | null = el;
    while (cur && parts.length < 12) {
      if (cur.id) {
        parts.unshift(`${cur.tagName.toLowerCase()}#${CSS.escape(cur.id)}`);
        break;
      }
      const tag = cur.tagName.toLowerCase();
      if (tag === "body" || tag === "html") {
        parts.unshift(tag);
        break;
      }
      let part = tag;
      const parent: Element | null = cur.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(cur) + 1})`;
      }
      parts.unshift(part);
      cur = parent;
    }
    return parts.join(" > ");
  };
  const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
  // innerText keeps cell / block separation ("ReAct Pending", not "ReActPending").
  const textOf = (el: Element) => norm((el as HTMLElement).innerText ?? el.textContent);

  const isBlock = (el: Element): boolean => {
    if (el === document.body) return true;
    if (el.matches(BOUNDARY)) return true;
    if (el instanceof SVGElement) return el.tagName.toLowerCase() === "text";
    const d = getComputedStyle(el).display;
    return !(d === "inline" || d === "contents");
  };
  const blockOf = (el: Element): Element => {
    let cur: Element | null = el;
    while (cur && !isBlock(cur)) cur = cur.parentElement;
    return cur ?? document.body;
  };

  const ids = new Map<Element, number>();
  const raw: { el: Element; chunks: string[] }[] = [];
  const idFor = (el: Element) => {
    let id = ids.get(el);
    if (id === undefined) {
      id = raw.length;
      ids.set(el, id);
      raw.push({ el, chunks: [] });
    }
    return id;
  };

  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType === Node.ELEMENT_NODE) {
      const el = n as Element;
      if (el.tagName === "BR") raw[idFor(blockOf(el))].chunks.push(" ");
      continue;
    }
    const parent = n.parentElement;
    if (!parent || parent.closest(SKIP)) continue;
    raw[idFor(blockOf(parent))].chunks.push((n as Text).data);
  }

  const blocks = raw
    .map((b, id) => {
      let parentId: number | null = null;
      for (let p = b.el.parentElement; p; p = p.parentElement) {
        const pid = ids.get(p);
        if (pid !== undefined) {
          parentId = pid;
          break;
        }
      }
      const claimEl = b.el.closest("[data-claim-source]");
      return {
        id,
        parent: parentId,
        selector: cssPath(b.el),
        text: norm(b.chunks.join("")),
        claim: claimEl
          ? {
              source: claimEl.getAttribute("data-claim-source") ?? "",
              value: claimEl.getAttribute("data-claim-value"),
              selector: cssPath(claimEl),
            }
          : null,
        planned: !!b.el.closest('[data-feature-status="planned"]'),
        dropped: !!b.el.closest('[data-feature-status="dropped"]'),
        code: !!b.el.closest("pre,code"),
      };
    })
    .filter((b) => b.text.length > 0);

  const meta = (sel: string) => document.querySelector(sel)?.getAttribute("content") ?? null;
  const og: Record<string, string> = {};
  document.querySelectorAll('meta[property^="og:"]').forEach((m) => {
    og[m.getAttribute("property")!] = m.getAttribute("content") ?? "";
  });

  return {
    title: document.title,
    lang: document.documentElement.getAttribute("lang") ?? "",
    description: meta('meta[name="description"]'),
    canonical: document.querySelector('link[rel="canonical"]')?.getAttribute("href") ?? null,
    og,
    h1: Array.from(document.querySelectorAll("h1")).map((h) => norm(h.textContent)),
    ids: [
      ...Array.from(document.querySelectorAll("[id]")).map((e) => e.id),
      ...Array.from(document.querySelectorAll("a[name]")).map((e) => e.getAttribute("name")!),
    ],
    links: Array.from(document.querySelectorAll("a[href]")).map((a) => ({
      href: a.getAttribute("href") ?? "",
      abs: (a as HTMLAnchorElement).href,
      selector: cssPath(a),
      text: norm(a.textContent) || a.getAttribute("aria-label") || "",
      inNav: !!a.closest("nav,header"),
    })),
    blocks,
    claims: Array.from(document.querySelectorAll("[data-claim-source]")).map((el) => ({
      selector: cssPath(el),
      source: el.getAttribute("data-claim-source") ?? "",
      value: el.getAttribute("data-claim-value"),
      text: textOf(el),
    })),
    codeBlocks: Array.from(document.querySelectorAll("pre, code"))
      .filter((el) => el.tagName === "PRE" || !el.closest("pre"))
      .map((el) => ({
        selector: cssPath(el),
        text: el.textContent ?? "",
        planned: !!el.closest('[data-feature-status="planned"]'),
        pre: el.tagName === "PRE",
      })),
    registryItems: Array.from(document.querySelectorAll("[data-registry-item]")).map((el) => ({
      name: el.getAttribute("data-registry-item") ?? "",
      selector: cssPath(el),
    })),
    benchmarkRows: Array.from(document.querySelectorAll("[data-benchmark-id]")).map((el) => ({
      id: el.getAttribute("data-benchmark-id") ?? "",
      selector: cssPath(el),
      text: textOf(el),
    })),
    bannedMarkup: bannedSelectors.flatMap(({ rule, selector }) =>
      Array.from(document.querySelectorAll(selector))
        .slice(0, 20)
        .map((el) => ({ rule, selector: cssPath(el), text: textOf(el).slice(0, 160) })),
    ),
  };
}
