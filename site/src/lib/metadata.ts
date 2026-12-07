import type { Metadata } from "next";
import { site } from "./site";

/**
 * Per-page metadata: a unique title and description, a canonical URL and a
 * matching Open Graph set. Next replaces `openGraph` wholesale in child
 * segments, so every field is set here.
 */
export function pageMetadata({
  path,
  title,
  description,
}: {
  path: string;
  title: string;
  description: string;
}): Metadata {
  return {
    title,
    description,
    alternates: { canonical: path },
    openGraph: {
      title: `${title} · ${site.name}`,
      description,
      url: path,
      siteName: site.name,
      type: path.startsWith("/docs") ? "article" : "website",
    },
  };
}
