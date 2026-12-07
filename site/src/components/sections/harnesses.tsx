import { ArrowRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { HARNESSES } from "@/lib/harnesses";
import { CopyCommand } from "@/components/ui/copy-command";
import { Reveal } from "@/components/ui/reveal";
import { Section, SectionHeader, gutter } from "@/components/ui/section";
import { HarnessDiagram } from "@/components/diagram/harness-diagrams";

export function Harnesses() {
  return (
    <Section id="harnesses" labelledBy="harnesses-title">
      <div className={cn(gutter, "py-20 md:py-28")}>
        <Reveal>
          <SectionHeader
            id="harnesses-title"
            index="02"
            label="The harnesses"
            title="Start with an architecture, not a blank file."
            description="Four complete, working harnesses built from the registry's parts. Each phase ends at a ground-truth gate, never at the model's own claim of success. Add one, read every line, then make it yours."
            aside={
              <a
                href="/harnesses"
                className="group inline-flex w-fit items-center gap-2 font-mono text-[12px] text-muted-foreground transition-colors hover:text-foreground"
              >
                Explore all harnesses
                <ArrowRight aria-hidden className="size-3.5 transition-transform duration-200 group-hover:translate-x-0.5" />
              </a>
            }
          />
        </Reveal>
      </div>

      <ul className="grid grid-cols-1 gap-px border-t border-border bg-border lg:grid-cols-2">
        {HARNESSES.map((h, i) => (
          <li key={h.slug} className="flex flex-col bg-background p-4 sm:p-6 lg:p-8">
            <div className="flex items-baseline justify-between gap-4 font-mono text-[11px] tracking-wide text-subtle-foreground">
              <span>H.{String(i + 1).padStart(2, "0")}</span>
              <span className="uppercase">{h.topology}</span>
            </div>
            <h3 className="mt-3 text-xl font-medium tracking-[-0.02em]">
              <a href={h.href} className="transition-colors hover:text-muted-foreground">
                {h.name}
              </a>
            </h3>

            <Reveal delay={0.05} className="mt-5 border border-border bg-dots px-2 py-5 sm:px-8 sm:py-10 lg:px-5 lg:py-8">
              <HarnessDiagram slug={h.slug} />
            </Reveal>

            <p className="mt-5 text-[14.5px] leading-relaxed text-pretty text-muted-foreground">{h.body}</p>

            <div className="mt-5">
              <p className="sr-only">Phases</p>
              <ul className="flex flex-wrap gap-1.5" aria-label={`${h.name} phases`}>
                {h.phases.map((c) => (
                  <li key={c} className="border border-border px-2 py-1 font-mono text-[11px] leading-none text-muted-foreground">
                    {c}
                  </li>
                ))}
              </ul>
            </div>

            <div className="mt-auto pt-6" data-registry-item={h.item}>
              <CopyCommand size="sm" command={`harnesskit add ${h.item}`} />
            </div>
          </li>
        ))}
      </ul>
    </Section>
  );
}
