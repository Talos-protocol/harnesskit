import type { Context, Finding } from "../lib/types.ts";
import { htmlPages } from "../lib/types.ts";
import { normalisePath, pool } from "../lib/util.ts";

export async function linksCheck(ctx: Context): Promise<Finding[]> {
  const crawl = ctx.crawl!;
  const findings: Finding[] = [];
  const origin = new URL(crawl.base).origin;
  const byPath = new Map(crawl.pages.map((p) => [p.path, p]));
  const placeholders = new Set(ctx.config.placeholderHrefs);

  // 1. Non-2xx responses (including expected routes that do not exist yet).
  for (const p of crawl.pages) {
    if (p.status >= 200 && p.status < 300) continue;
    const isExpected = ctx.config.expectedRoutes.includes(p.path);
    findings.push({
      level: "error",
      rule: isExpected && p.status === 404 ? "expected-route-missing" : "http-status",
      message: isExpected
        ? `expected route ${p.path} returned ${p.status || p.contentType}`
        : `${p.path} returned ${p.status || p.contentType}` + (p.from ? ` (linked from ${p.from.page})` : ""),
      page: p.from?.page ?? p.path,
      selector: p.from?.selector,
      text: p.from?.href ?? p.path,
    });
  }

  // 2. Placeholder hrefs and fragments.
  for (const page of htmlPages(crawl)) {
    const ids = new Set(page.data.ids);
    for (const link of page.data.links) {
      const href = link.href.trim();
      const base = { page: page.path, selector: link.selector };
      const label = link.text ? ` ("${link.text}")` : "";
      if (href === "" || href === "#") {
        findings.push({ ...base, level: "error", rule: "placeholder-href", message: `empty placeholder href${label}`, text: href || '""' });
        continue;
      }
      if (/todo|tbd|fixme|^javascript:/i.test(href)) {
        findings.push({ ...base, level: "error", rule: "placeholder-href", message: `placeholder href${label}`, text: href });
        continue;
      }
      if (href.startsWith("#")) {
        const id = decodeURIComponent(href.slice(1));
        if (placeholders.has(href)) {
          findings.push({ ...base, level: "error", rule: "placeholder-href", message: `known placeholder href${label}`, text: href });
        } else if (!ids.has(id)) {
          findings.push({
            ...base,
            level: "error",
            rule: "placeholder-href",
            message: `hash-only link with no element id="${id}" on the page${label}`,
            text: href,
          });
        } else if (ctx.config.expectedRoutes.includes(`/${id}`) && link.inNav) {
          findings.push({
            ...base,
            level: "warn",
            rule: "nav-hash-for-route",
            message: `navigation link targets an in-page section while route /${id} is expected${label}`,
            text: href,
          });
        }
        continue;
      }
      let u: URL;
      try {
        u = new URL(link.abs);
      } catch {
        findings.push({ ...base, level: "error", rule: "invalid-href", message: "unparseable href", text: href });
        continue;
      }
      if (u.origin !== origin || !u.hash) continue;
      const target = byPath.get(normalisePath(u));
      if (!target?.data) continue; // status problems are reported above
      const id = decodeURIComponent(u.hash.slice(1));
      if (!target.data.ids.includes(id)) {
        findings.push({
          ...base,
          level: "error",
          rule: "missing-fragment",
          message: `fragment #${id} does not exist on ${target.path}${label}`,
          text: href,
        });
      }
    }
  }

  // 3. External links: listed, fetched only with --external.
  const externals = [...new Map(crawl.external.map((e) => [e.href, e])).values()];
  if (!ctx.opts.external) {
    for (const e of externals)
      findings.push({ level: "info", rule: "external", message: "external link (not fetched; pass --external)", page: e.page, selector: e.selector, text: e.href });
  } else {
    await pool(externals, 6, async (e) => {
      if (!/^https?:/i.test(e.href)) {
        findings.push({ level: "info", rule: "external", message: "non-http link (not fetched)", page: e.page, selector: e.selector, text: e.href });
        return;
      }
      let status = 0;
      let error = "";
      for (const method of ["HEAD", "GET"]) {
        try {
          const res = await fetch(e.href, { method, redirect: "follow", signal: AbortSignal.timeout(15_000) });
          status = res.status;
          await res.arrayBuffer().catch(() => undefined);
          if (status < 400 || (method === "GET" && status !== 405)) break;
        } catch (err) {
          error = (err as Error).message;
        }
      }
      const ok = status >= 200 && status < 400;
      findings.push({
        level: ok ? "info" : "error",
        rule: ok ? "external" : "external-broken",
        message: ok ? `external link OK (${status})` : `external link returned ${status || error}`,
        page: e.page,
        selector: e.selector,
        text: e.href,
      });
    });
  }

  const pagesOk = crawl.pages.filter((p) => p.status >= 200 && p.status < 300).length;
  findings.push({ level: "info", rule: "crawl", message: `crawled ${crawl.pages.length} URL(s), ${pagesOk} OK`, text: crawl.pages.map((p) => `${p.status} ${p.path}`).join(", ") });
  return findings;
}
