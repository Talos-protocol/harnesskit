/** Docs sidebar, in reading order: the user guide's pages. Prev/next links follow this order. */
import { docHref, GUIDE } from "@/lib/guide";

export type DocLink = { title: string; href: string };
export type DocSection = { title: string; items: DocLink[] };

const SECTIONS: { title: string; slugs: string[] }[] = [
  { title: "Getting started", slugs: ["", "install", "quickstart", "agents"] },
  { title: "Using it", slugs: ["kits", "models", "teams", "skills", "memory-and-board", "hooks-and-policy"] },
  { title: "Your own kits", slugs: ["custom-kits", "build-a-kit", "test-a-kit", "use-your-kit", "kit-cookbook"] },
  { title: "Building on it", slugs: ["from-code"] },
  { title: "Reference", slugs: ["configuration", "commands", "runs", "troubleshooting"] },
];

const titleOf = (slug: string) => {
  const page = GUIDE.find((p) => p.slug === slug);
  if (!page) throw new Error(`docs-nav: no guide page "${slug}" (run pnpm sync-data?)`);
  return slug === "" ? "Introduction" : page.title;
};

export const DOCS_NAV: DocSection[] = SECTIONS.map((s) => ({
  title: s.title,
  items: s.slugs.map((slug) => ({ title: titleOf(slug), href: docHref(slug) })),
}));

const listed = new Set(SECTIONS.flatMap((s) => s.slugs));
const missing = GUIDE.filter((p) => !listed.has(p.slug)).map((p) => p.file);
if (missing.length) throw new Error(`docs-nav: guide pages not in the sidebar: ${missing.join(", ")}`);

export const DOCS_FLAT: (DocLink & { section: string })[] = DOCS_NAV.flatMap((s) =>
  s.items.map((i) => ({ ...i, section: s.title })),
);

export function docNeighbours(href: string) {
  const i = DOCS_FLAT.findIndex((d) => d.href === href);
  if (i < 0) throw new Error(`${href} is not in DOCS_NAV`);
  return { current: DOCS_FLAT[i], prev: DOCS_FLAT[i - 1] ?? null, next: DOCS_FLAT[i + 1] ?? null };
}
