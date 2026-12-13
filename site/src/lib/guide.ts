/**
 * The user guide (docs/guide in the repository, copied to src/data/guide.json by
 * `pnpm sync-data`) as the site's docs: one page per file, at /docs/<slug>.
 */
import guide from "@/data/guide.json";
import { repoDir, repoFile } from "@/lib/site";

export type GuidePage = { file: string; slug: string; title: string; markdown: string };

export const GUIDE: GuidePage[] = guide;

export const docHref = (slug: string) => (slug ? `/docs/${slug}` : "/docs");

export function guidePage(slug: string): GuidePage | undefined {
  return GUIDE.find((p) => p.slug === slug);
}

const BY_FILE = new Map(GUIDE.map((p) => [p.file, p]));

/**
 * A link as written in a guide file (relative to docs/guide/), as a URL on the site:
 * another guide page → its /docs page, the README's results → /benchmarks, anything else in
 * the repository → GitHub.
 */
export function guideHref(href: string): string {
  if (/^(https?:|mailto:|#)/.test(href)) return href;
  const [file, anchor] = href.split("#");
  const page = BY_FILE.get(file);
  if (page) return docHref(page.slug) + (anchor ? `#${anchor}` : "");
  if (file === "../../README.md" && anchor === "results") return "/benchmarks";
  const rel = new URL(file, "https://repo/docs/guide/").pathname.slice(1);
  const isDir = !/\.[a-z0-9]+$/i.test(rel);
  return (isDir ? repoDir(rel.replace(/\/$/, "")) : repoFile(rel)) + (anchor ? `#${anchor}` : "");
}

/** A link in the README (relative to the repository root), as a URL on the site. */
export function readmeHref(href: string): string {
  if (/^(https?:|mailto:|#)/.test(href)) return href;
  if (href.startsWith("docs/guide/")) return guideHref(href.slice("docs/guide/".length));
  const [file, anchor] = href.split("#");
  const isDir = !/\.[a-z0-9]+$/i.test(file);
  return (isDir ? repoDir(file.replace(/\/$/, "")) : repoFile(file)) + (anchor ? `#${anchor}` : "");
}
