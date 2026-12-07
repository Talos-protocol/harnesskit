import { ArrowLeft, ArrowRight, ChevronDown, FilePenLine } from "lucide-react";
import { SiteShell } from "@/components/site/site-shell";
import { DOCS_NAV, docNeighbours } from "@/lib/docs-nav";
import { repoFile } from "@/lib/site";
import { cn } from "@/lib/utils";

export type TocItem = { id: string; title: string; depth?: 2 | 3 };

/**
 * Docs layout: left sidebar (sections), article, right "On this page" TOC,
 * prev/next links and an edit link to the page's source file in the repo.
 * Below lg the sidebar and TOC collapse into disclosure menus above the
 * article, so nothing needs client JavaScript.
 */
export function DocPage({
  path,
  title,
  lead,
  toc,
  source,
  children,
}: {
  path: string;
  title: string;
  lead?: React.ReactNode;
  toc: TocItem[];
  /** Repo-relative file that renders this page (for the edit link). */
  source: string;
  children: React.ReactNode;
}) {
  const { current, prev, next } = docNeighbours(path);
  return (
    <SiteShell current="/docs">
      <div className="frame md:border-x md:border-border">
        <div className="grid lg:grid-cols-[15.5rem_minmax(0,1fr)] xl:grid-cols-[15.5rem_minmax(0,1fr)_13.5rem]">
          <aside aria-label="Documentation" className="hidden border-r border-border lg:block">
            <div className="sticky top-14 max-h-[calc(100dvh-3.5rem)] overflow-y-auto px-5 py-8">
              <Sidebar path={path} />
            </div>
          </aside>

          <main id="main" className="min-w-0">
            <div className="border-b border-border lg:hidden">
              <details className="group">
                <summary className="flex h-12 cursor-pointer list-none items-center justify-between px-4 font-mono text-[12px] text-muted-foreground sm:px-6 [&::-webkit-details-marker]:hidden">
                  <span>
                    Docs <span aria-hidden>/</span> {current.section}
                  </span>
                  <ChevronDown aria-hidden className="size-4 transition-transform group-open:rotate-180" />
                </summary>
                <div className="border-t border-border px-4 pb-6 sm:px-6">
                  <Sidebar path={path} />
                </div>
              </details>
            </div>

            <article className="px-4 pt-10 pb-16 sm:px-6 md:pt-14 lg:px-12">
              <header className="mb-10">
                <p className="font-mono text-[11px] tracking-[0.16em] text-subtle-foreground uppercase">{current.section}</p>
                <h1 className="mt-4 text-[2.1rem] leading-[1.08] font-semibold tracking-[-0.035em] text-balance sm:text-[2.6rem]">{title}</h1>
                {lead && <div className="mt-4 max-w-2xl text-[17px] leading-relaxed text-pretty text-muted-foreground">{lead}</div>}
              </header>

              {toc.length > 0 && (
                <details className="group mb-10 border border-border xl:hidden">
                  <summary className="flex h-10 cursor-pointer list-none items-center justify-between px-3.5 font-mono text-[11px] tracking-[0.12em] text-muted-foreground uppercase [&::-webkit-details-marker]:hidden">
                    On this page
                    <ChevronDown aria-hidden className="size-3.5 transition-transform group-open:rotate-180" />
                  </summary>
                  <div className="border-t border-border px-3.5 py-3">
                    <Toc toc={toc} />
                  </div>
                </details>
              )}

              <div className="max-w-[46rem]">{children}</div>

              <footer className="mt-16 max-w-[46rem] border-t border-border pt-6">
                <a
                  href={repoFile(source)}
                  rel="noreferrer"
                  className="inline-flex items-center gap-2 font-mono text-[12px] text-muted-foreground transition-colors hover:text-foreground"
                >
                  <FilePenLine aria-hidden className="size-3.5" />
                  Edit this page on GitHub
                </a>
                <nav aria-label="Previous and next" className="mt-6 grid gap-3 sm:grid-cols-2">
                  {prev ? (
                    <a href={prev.href} className="group flex flex-col gap-1 border border-border px-4 py-3 transition-colors hover:border-border-strong">
                      <span className="flex items-center gap-1.5 font-mono text-[11px] text-subtle-foreground uppercase">
                        <ArrowLeft aria-hidden className="size-3" /> Previous
                      </span>
                      <span className="text-[14.5px] text-foreground">{prev.title}</span>
                    </a>
                  ) : (
                    <span />
                  )}
                  {next && (
                    <a href={next.href} className="group flex flex-col items-end gap-1 border border-border px-4 py-3 text-right transition-colors hover:border-border-strong">
                      <span className="flex items-center gap-1.5 font-mono text-[11px] text-subtle-foreground uppercase">
                        Next <ArrowRight aria-hidden className="size-3" />
                      </span>
                      <span className="text-[14.5px] text-foreground">{next.title}</span>
                    </a>
                  )}
                </nav>
              </footer>
            </article>
          </main>

          {toc.length > 0 && (
            <aside aria-label="On this page" className="hidden border-l border-border xl:block">
              <div className="sticky top-14 max-h-[calc(100dvh-3.5rem)] overflow-y-auto px-5 py-10">
                <p className="mb-3 font-mono text-[11px] tracking-[0.14em] text-subtle-foreground uppercase">On this page</p>
                <Toc toc={toc} />
              </div>
            </aside>
          )}
        </div>
      </div>
    </SiteShell>
  );
}

function Sidebar({ path }: { path: string }) {
  return (
    <nav aria-label="Docs sections" className="space-y-7 pt-4 lg:pt-0">
      {DOCS_NAV.map((section) => (
        <div key={section.title}>
          <p className="mb-2 font-mono text-[11px] tracking-[0.14em] text-subtle-foreground uppercase">{section.title}</p>
          <ul className="space-y-px border-l border-border">
            {section.items.map((item) => {
              const active = item.href === path;
              return (
                <li key={item.href}>
                  <a
                    href={item.href}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "-ml-px block border-l py-1.5 pl-3 text-[13.5px] transition-colors",
                      active ? "border-foreground text-foreground" : "border-transparent text-muted-foreground hover:border-border-strong hover:text-foreground",
                    )}
                  >
                    {item.title}
                  </a>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}

function Toc({ toc }: { toc: TocItem[] }) {
  return (
    <ul className="space-y-0.5 text-[13px]">
      {toc.map((t) => (
        <li key={t.id} className={t.depth === 3 ? "pl-3" : undefined}>
          <a href={`#${t.id}`} className="block py-1 leading-snug text-muted-foreground transition-colors hover:text-foreground">
            {t.title}
          </a>
        </li>
      ))}
    </ul>
  );
}
