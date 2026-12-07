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
    "Source-owned agent-harness components you copy into your repository: a durable runtime, four reference harnesses and the evals that check them. Early development.",
  // NOTE: the repository is private today. It must be made public before
  // launch, or every GitHub and "Edit this page" link on the site will 404.
  github: "https://github.com/Talos-protocol/harnesskit",
  branch: "main",
  nav: [
    { label: "Registry", href: "/registry" },
    { label: "Harnesses", href: "/harnesses" },
    { label: "Benchmarks", href: "/benchmarks" },
    { label: "Docs", href: "/docs" },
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
