import type { Context, Finding } from "../lib/types.ts";
import { htmlPages } from "../lib/types.ts";

/**
 * Unique <title>, a meta description, exactly one <h1>, <html lang>, and a
 * consistent canonical / Open Graph set wherever the layout provides one.
 */
export function metaCheck(ctx: Context): Finding[] {
  const findings: Finding[] = [];
  const pages = htmlPages(ctx.crawl!);
  const origin = new URL(ctx.crawl!.base).origin;

  const byTitle = new Map<string, string[]>();
  const byDesc = new Map<string, string[]>();
  for (const p of pages) {
    const d = p.data;
    const at = { page: p.path };
    if (!d.title.trim()) findings.push({ ...at, level: "error", rule: "title-missing", message: "page has no <title>", selector: "head > title" });
    else byTitle.set(d.title, [...(byTitle.get(d.title) ?? []), p.path]);
    if (!d.description?.trim())
      findings.push({ ...at, level: "error", rule: "description-missing", message: "page has no meta description", selector: 'head > meta[name="description"]' });
    else byDesc.set(d.description, [...(byDesc.get(d.description) ?? []), p.path]);
    if (d.h1.length !== 1)
      findings.push({ ...at, level: "error", rule: "h1-count", message: `page has ${d.h1.length} <h1> elements (expected 1)`, selector: "h1", text: d.h1.join(" | ") || undefined });
    if (!d.lang) findings.push({ ...at, level: "error", rule: "lang-missing", message: "<html> has no lang attribute", selector: "html" });
  }
  for (const [title, paths] of byTitle)
    if (paths.length > 1)
      for (const p of paths) findings.push({ page: p, level: "error", rule: "title-duplicate", message: `<title> is shared with ${paths.filter((x) => x !== p).join(", ")}`, selector: "head > title", text: title });
  for (const [desc, paths] of byDesc)
    if (paths.length > 1)
      for (const p of paths) findings.push({ page: p, level: "warn", rule: "description-duplicate", message: `meta description is shared with ${paths.filter((x) => x !== p).join(", ")}`, selector: 'head > meta[name="description"]', text: desc });

  // Canonical: enforced once any page has one; otherwise a single warning.
  const withCanonical = pages.filter((p) => p.data.canonical);
  if (withCanonical.length === 0) {
    findings.push({ level: "warn", rule: "canonical-absent", message: "layout sets no canonical URL (metadataBase + alternates.canonical); not enforced until it does" });
  }
  for (const p of pages) {
    const c = p.data.canonical;
    if (!c) {
      if (withCanonical.length) findings.push({ page: p.path, level: "error", rule: "canonical-missing", message: "other pages declare a canonical URL; this one does not", selector: 'link[rel="canonical"]' });
      continue;
    }
    let u: URL | null = null;
    try {
      u = new URL(c);
    } catch {
      findings.push({ page: p.path, level: "error", rule: "canonical-relative", message: "canonical URL is not absolute (set metadataBase)", selector: 'link[rel="canonical"]', text: c });
    }
    if (u && (u.pathname.replace(/\/$/, "") || "/") !== p.path.split("?")[0])
      findings.push({ page: p.path, level: "error", rule: "canonical-mismatch", message: `canonical path ${u.pathname} does not match the page`, selector: 'link[rel="canonical"]', text: c });
  }

  // Open Graph: whatever the home page (layout) provides, every page must have.
  const home = pages.find((p) => p.path === "/") ?? pages[0];
  const required = ["og:title", "og:description"].filter((k) => home?.data.og[k]);
  if (home && required.length === 0) findings.push({ level: "warn", rule: "og-absent", message: "layout provides no og:title / og:description" });
  for (const p of pages) {
    for (const k of required) {
      if (!p.data.og[k]) findings.push({ page: p.path, level: "error", rule: "og-missing", message: `missing ${k} (the layout provides it on ${home.path})`, selector: `meta[property="${k}"]` });
    }
    if (p !== home && home && p.data.og["og:title"] && p.data.og["og:title"] === home.data.og["og:title"])
      findings.push({ page: p.path, level: "warn", rule: "og-title-inherited", message: "og:title is the site default; set a page-specific one", selector: 'meta[property="og:title"]', text: p.data.og["og:title"] });
    const ogUrl = p.data.og["og:url"];
    if (ogUrl) {
      try {
        const u = new URL(ogUrl, origin);
        if ((u.pathname.replace(/\/$/, "") || "/") !== p.path.split("?")[0])
          findings.push({ page: p.path, level: "error", rule: "og-url-mismatch", message: `og:url path ${u.pathname} does not match the page`, selector: 'meta[property="og:url"]', text: ogUrl });
      } catch {
        /* ignore */
      }
    }
  }
  return findings;
}
