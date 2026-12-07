import { ArrowRight } from "lucide-react";
import { HarnessDiagram } from "@/components/diagram/harness-diagrams";
import { PageHeader, PageMain, SiteShell } from "@/components/site/site-shell";
import { buttonVariants } from "@/components/ui/button";
import { CopyCommand } from "@/components/ui/copy-command";
import { HARNESSES } from "@/lib/harnesses";
import { pageMetadata } from "@/lib/metadata";
import { registryItem } from "@/lib/registry";
import { cn } from "@/lib/utils";

export const metadata = pageMetadata({
  path: "/harnesses",
  title: "Harnesses",
  description:
    "The four HarnessKit reference harnesses: Coding Agent, Bug Triage, Deep Research and Multi-Agent Orchestration. Their phases, ground-truth gates, CLI commands and docs.",
});

export default function Page() {
  return (
    <SiteShell current="/harnesses">
      <PageMain>
        <PageHeader eyebrow="Harnesses" title="Four architectures, end to end.">
          <p>
            Each harness is a workflow of phases in TypeScript. The model works inside phases; code decides, with tests, quotes or recorded data,
            whether the work counts. All four are experimental and have been exercised with scripted and replayed runs; live-model results are
            pending.
          </p>
        </PageHeader>

        <ul className="divide-y divide-border">
          {HARNESSES.map((h, i) => {
            const item = registryItem(h.item);
            return (
              <li key={h.slug} className="grid gap-8 px-4 py-12 sm:px-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] lg:gap-12 lg:px-12 lg:py-16">
                <div className="flex min-w-0 flex-col">
                  <div className="flex items-baseline justify-between gap-4 font-mono text-[11px] tracking-wide text-subtle-foreground">
                    <span>H.{String(i + 1).padStart(2, "0")}</span>
                    <span className="uppercase">{h.topology}</span>
                  </div>
                  <h2 className="mt-3 text-[1.75rem] leading-tight font-semibold tracking-[-0.03em]">{h.name}</h2>
                  <p className="mt-3 text-[15px] leading-relaxed text-pretty text-muted-foreground">{h.body}</p>

                  <h3 className="mt-6 font-mono text-[11px] tracking-[0.14em] text-subtle-foreground uppercase">Phases</h3>
                  <ol className="mt-2 flex flex-wrap gap-1.5">
                    {h.phases.map((p) => (
                      <li key={p} className="border border-border px-2 py-1 font-mono text-[11px] leading-none text-muted-foreground">
                        {p}
                      </li>
                    ))}
                  </ol>

                  <h3 className="mt-6 font-mono text-[11px] tracking-[0.14em] text-subtle-foreground uppercase">Gates</h3>
                  <ul className="mt-2 space-y-1 text-[14px] text-muted-foreground">
                    {h.gates.map((g) => (
                      <li key={g} className="flex gap-2">
                        <span aria-hidden className="text-terminal">
                          ✓
                        </span>
                        {g}
                      </li>
                    ))}
                  </ul>

                  <div className="mt-8 space-y-2.5" data-registry-item={item.name}>
                    <CopyCommand size="sm" command={`harnesskit add ${item.name}`} />
                    <p className="font-mono text-[11.5px] [overflow-wrap:anywhere] text-subtle-foreground">
                      <span aria-hidden className="text-terminal">$ </span>
                      <code>{h.run}</code>
                    </p>
                  </div>

                  <div className="mt-6 flex flex-wrap gap-3">
                    <a href={h.href} className={cn(buttonVariants({ variant: "outline" }), "group")}>
                      Read the {h.name} docs
                      <ArrowRight aria-hidden className="transition-transform group-hover:translate-x-0.5" />
                    </a>
                  </div>
                  <p className="mt-4 font-mono text-[11px] text-subtle-foreground">
                    {item.status} · suite {h.suite} · live results pending
                  </p>
                </div>

                <div className="min-w-0 self-start border border-border bg-dots px-2 py-6 sm:px-6 sm:py-10">
                  <HarnessDiagram slug={h.slug} />
                </div>
              </li>
            );
          })}
        </ul>
      </PageMain>
    </SiteShell>
  );
}
