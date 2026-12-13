import { DocPage } from "@/components/docs/doc-page";
import { docHref, guideHref, type GuidePage } from "@/lib/guide";
import { renderMarkdown } from "@/lib/markdown";

/** A user-guide page in the docs layout. */
export function GuideDoc({ page }: { page: GuidePage }) {
  const { toc, body } = renderMarkdown(page.markdown, guideHref);
  return (
    <DocPage path={docHref(page.slug)} title={page.slug === "" ? "Documentation" : page.title} toc={toc} source={`docs/guide/${page.file}`}>
      {body}
    </DocPage>
  );
}

/** The page's description for search results: its first paragraph, without Markdown. */
export function guideDescription(page: GuidePage): string {
  const para = page.markdown
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .find((b) => b && !/^(#|\||>|```|-|\d+\.)/.test(b));
  const text = (para ?? page.title)
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*]/g, "")
    .replace(/\s+/g, " ");
  return text.length > 200 ? `${text.slice(0, 197).replace(/\s+\S*$/, "")}…` : text;
}
