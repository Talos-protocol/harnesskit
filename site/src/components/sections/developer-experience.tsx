import { ArrowRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { Reveal } from "@/components/ui/reveal";
import { Section, SectionHeader, gutter } from "@/components/ui/section";
import { InstallTerminal } from "./install-terminal";

const STEPS = [
  { n: "01", title: "Discover", body: "Browse the registry's harnesses, primitives, adapters and tools.", cmd: "harnesskit list" },
  { n: "02", title: "Install", body: "Copy an item and everything it depends on into your project, with imports rewritten.", cmd: "harnesskit add coding-harness" },
  { n: "03", title: "Run", body: "Run a harness with live progress. Every step is journaled to disk.", cmd: 'harnesskit run coding --task "..."' },
  { n: "04", title: "Inspect and resume", body: "Read a run's timeline, replay it, or resume it after a crash.", cmd: "harnesskit runs resume <id>" },
];

export function DeveloperExperience() {
  return (
    <Section id="get-started" labelledBy="dx-title">
      <div className="grid grid-cols-1 lg:grid-cols-2 lg:divide-x lg:divide-border">
        <div className={cn(gutter, "py-20 md:py-28")}>
          <Reveal>
            <SectionHeader id="dx-title" index="03" label="Developer experience" title="From zero to a working harness." stacked />
          </Reveal>

          <ol className="mt-12 border-t border-border">
            {STEPS.map((s, i) => (
              <Reveal as="li" key={s.n} delay={i * 0.06} className="grid grid-cols-[3rem_1fr] gap-x-4 border-b border-border py-6">
                <span className="font-mono text-[12px] text-subtle-foreground">[{s.n}]</span>
                <div className="min-w-0">
                  <h3 className="text-[16px] font-medium tracking-[-0.01em]">{s.title}</h3>
                  <p className="mt-1 text-[14.5px] leading-relaxed text-muted-foreground">{s.body}</p>
                  <p className="mt-3 font-mono text-[12px] [overflow-wrap:anywhere] text-subtle-foreground">
                    <span aria-hidden className="text-terminal">$ </span>
                    <code>{s.cmd}</code>
                  </p>
                </div>
              </Reveal>
            ))}
          </ol>

          <p className="mt-8 text-[14px] leading-relaxed text-muted-foreground">
            The CLI is not on npm yet: it runs from a clone of the repository with Node 22.18+.{" "}
            <a href="/docs/installation" className="group inline-flex items-center gap-1 text-foreground underline decoration-border-strong underline-offset-[3px]">
              Install from a checkout
              <ArrowRight aria-hidden className="size-3.5 transition-transform group-hover:translate-x-0.5" />
            </a>
          </p>
        </div>

        <div className="flex items-center border-t border-border bg-dots px-4 py-12 sm:px-6 md:py-16 lg:border-t-0 lg:px-12">
          <Reveal className="w-full min-w-0">
            <InstallTerminal />
            <p className="mt-3 font-mono text-[11px] text-subtle-foreground">
              Real output from <a href="/docs/quickstart" className="underline decoration-border-strong underline-offset-2 hover:text-foreground">the quickstart</a>, trimmed.
            </p>
          </Reveal>
        </div>
      </div>
    </Section>
  );
}
