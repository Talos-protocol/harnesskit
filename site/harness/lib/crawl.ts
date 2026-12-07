import { attachConsoleSink, extractPageData, newContext, settle } from "./browser.ts";
import { harnessDir, normalisePath, readJsonIfExists } from "./util.ts";
import path from "node:path";
import type { ConsoleEvent, Crawl, CrawledPage, HarnessConfig } from "./types.ts";

interface ClaimsRules {
  bannedMarkup: { id: string; selector: string }[];
}

/**
 * Breadth-first crawl from the configured seeds. Every internal URL is
 * fetched for its status; 2xx HTML pages are rendered in Chromium and their
 * DOM data extracted. External links are collected, not followed.
 */
export async function crawlSite(base: string, config: HarnessConfig): Promise<Crawl> {
  const origin = new URL(base).origin;
  const rules = readJsonIfExists<ClaimsRules>(path.join(harnessDir, "claims.json"));
  const banned = (rules?.bannedMarkup ?? []).map((b) => ({ rule: b.id, selector: b.selector }));

  const pages: CrawledPage[] = [];
  const seen = new Set<string>();
  const external: Crawl["external"] = [];
  const consoleEvents: ConsoleEvent[] = [];
  const queue: { path: string; from: CrawledPage["from"]; seed: boolean }[] = [];

  const enqueue = (p: string, from: CrawledPage["from"], seed: boolean) => {
    if (seen.has(p)) return;
    seen.add(p);
    queue.push({ path: p, from, seed });
  };
  for (const s of [...config.seeds, ...config.expectedRoutes]) enqueue(s, null, true);

  const ctx = await newContext({ width: 1280 });
  const page = await ctx.newPage();
  let current = "/";
  attachConsoleSink(page, () => current, consoleEvents, config, 1280);

  try {
    while (queue.length) {
      const item = queue.shift()!;
      const url = origin + item.path;
      let status = 0;
      let contentType = "";
      try {
        const res = await fetch(url, { redirect: "follow" });
        status = res.status;
        contentType = res.headers.get("content-type") ?? "";
        await res.arrayBuffer();
      } catch (err) {
        contentType = `fetch error: ${(err as Error).message}`;
      }
      const entry: CrawledPage = { path: item.path, status, contentType, from: item.from, seed: item.seed };
      pages.push(entry);
      if (status < 200 || status >= 300 || !contentType.includes("text/html")) continue;

      current = item.path;
      await page.goto(url, { waitUntil: "networkidle" });
      await settle(page);
      entry.data = await page.evaluate(extractPageData, banned);

      for (const link of entry.data.links) {
        let u: URL;
        try {
          u = new URL(link.abs);
        } catch {
          continue;
        }
        if (u.protocol !== "http:" && u.protocol !== "https:") {
          if (u.protocol === "mailto:" || u.protocol === "tel:")
            external.push({ href: link.href, page: item.path, selector: link.selector });
          continue;
        }
        if (u.origin !== origin) {
          external.push({ href: link.href, page: item.path, selector: link.selector });
          continue;
        }
        if (u.pathname.startsWith("/_next/")) continue;
        enqueue(normalisePath(u), { page: item.path, selector: link.selector, href: link.href }, false);
      }
    }
  } finally {
    await ctx.close();
  }

  return { base, pages, external, console: consoleEvents };
}
