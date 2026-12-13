/**
 * Central site config: name, URLs and navigation.
 */

/**
 * Canonical origin. Set NEXT_PUBLIC_SITE_URL once a domain is chosen; on
 * Vercel the production URL is used automatically. Local builds fall back to
 * localhost so canonical links still resolve to the page being built.
 */
function siteUrl(): string {
  const explicit = process.env.NEXT_PUBLIC_SITE_URL;
  if (explicit) return explicit.replace(/\/$/, "");
  const vercel = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  if (vercel) return `https://${vercel}`;
  return "http://localhost:3000";
}

export const site = {
  name: "HarnessKit",
  url: siteUrl(),
  description:
    "The agent harness that gets Opus-level results from a suite of cheaper models: one engine for Claude Code, Codex, scripts and CI that briefs every agent, checks each result against real evidence and learns when a cheap model is enough. Apache-2.0, early development.",
  // NOTE: the repository is private today. It must be made public before
  // launch, or every GitHub and "Edit this page" link on the site will 404.
  github: "https://github.com/Talos-protocol/harnesskit",
  branch: "main",
  nav: [
    { label: "Docs", href: "/docs" },
    { label: "Kits", href: "/docs/kits" },
    { label: "Benchmarks", href: "/benchmarks" },
    { label: "Pricing", href: "/pricing" },
  ],
} as const;

/** Link to a file in the repository on GitHub. */
export function repoFile(path: string): string {
  return `${site.github}/blob/${site.branch}/${path}`;
}

/** Link to a directory in the repository on GitHub. */
export function repoDir(path: string): string {
  return `${site.github}/tree/${site.branch}/${path}`;
}
