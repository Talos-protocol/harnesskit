import { ArrowUpRight } from "lucide-react";
import { CopyCommand } from "@/components/ui/copy-command";
import { PageHeader, PageMain, SiteShell } from "@/components/site/site-shell";
import { gutter } from "@/components/ui/section";
import { pageMetadata } from "@/lib/metadata";
import { TYPE_ORDER, TYPE_TITLES, closure, itemDocsHref, registryItems } from "@/lib/registry";
import { cn } from "@/lib/utils";

export const metadata = pageMetadata({
  path: "/registry",
  title: "Registry",
  description:
    "Browse the HarnessKit registry: harnesses, primitives, adapters, tools and runtime items you copy into your project with harnesskit add, with their status and dependencies.",
});

export default function Page() {
  return (
    <SiteShell current="/registry">
      <PageMain>
        <PageHeader eyebrow="Registry" title="Copy the parts you need.">
          <p>
            {registryItems.length} TypeScript items, generated from <code className="font-mono text-[0.9em] text-foreground">registry/</code>.{" "}
            <code className="font-mono text-[0.9em] text-foreground">harnesskit add</code> copies an item and everything it depends on into your
            project; the CLI runs from a git checkout today. Read the <a href="/docs/registry" className="text-foreground underline decoration-border-strong underline-offset-[3px]">registry docs</a>{" "}
            for the format.
          </p>
        </PageHeader>

        {TYPE_ORDER.map((type) => {
          const items = registryItems.filter((i) => i.type === type);
          if (items.length === 0) return null;
          return (
            <section key={type} aria-labelledby={`type-${type}`} className="border-b border-border last:border-b-0">
              <div className={cn(gutter, "flex items-baseline justify-between gap-4 py-6")}>
                <h2 id={`type-${type}`} className="font-mono text-[12px] tracking-[0.16em] text-muted-foreground uppercase">
                  {TYPE_TITLES[type]}
                </h2>
                <span className="font-mono text-[11px] text-subtle-foreground">{items.length}</span>
              </div>
              <ul className="grid grid-cols-1 gap-px border-t border-border bg-border sm:grid-cols-2 lg:grid-cols-3">
                {items.map((item) => {
                  const deps = closure(item.name).filter((n) => n !== item.name);
                  return (
                    <li key={item.name} data-registry-item={item.name} className="flex flex-col bg-background p-5 sm:p-6">
                      <div className="flex items-start justify-between gap-3">
                        <h3 className="font-mono text-[14px] font-medium text-foreground">{item.name}</h3>
                        <span
                          className={cn(
                            "shrink-0 border px-1.5 py-0.5 font-mono text-[10.5px] tracking-wide uppercase",
                            item.status === "stable" ? "border-border-strong text-foreground" : "border-dashed border-border-strong text-muted-foreground",
                          )}
                        >
                          {item.status}
                        </span>
                      </div>
                      <p className="mt-1 text-[14px] text-muted-foreground">{item.title}</p>
                      <p className="mt-3 text-[14px] leading-relaxed text-pretty text-muted-foreground">{item.description}</p>
                      <dl className="mt-4 space-y-1.5 font-mono text-[11.5px] text-subtle-foreground">
                        <div className="flex gap-2">
                          <dt className="w-16 shrink-0">files</dt>
                          <dd className="text-muted-foreground">{item.files.length}</dd>
                        </div>
                        <div className="flex gap-2">
                          <dt className="w-16 shrink-0">needs</dt>
                          <dd className="[overflow-wrap:anywhere] text-muted-foreground">{deps.length ? deps.join(", ") : "nothing"}</dd>
                        </div>
                        {item.dependencies.length > 0 && (
                          <div className="flex gap-2">
                            <dt className="w-16 shrink-0">npm</dt>
                            <dd className="[overflow-wrap:anywhere] text-muted-foreground">{item.dependencies.join(", ")}</dd>
                          </div>
                        )}
                      </dl>
                      <div className="mt-auto space-y-3 pt-5">
                        <CopyCommand size="sm" command={`harnesskit add ${item.name}`} />
                        <a
                          href={itemDocsHref(item.name)}
                          className="group inline-flex items-center gap-1.5 font-mono text-[12px] text-muted-foreground transition-colors hover:text-foreground"
                        >
                          Docs
                          <ArrowUpRight aria-hidden className="size-3.5 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
                          <span className="sr-only">for {item.name}</span>
                        </a>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
      </PageMain>
    </SiteShell>
  );
}
