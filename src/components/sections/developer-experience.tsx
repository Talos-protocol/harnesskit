import { cn } from "@/lib/utils";
import { Reveal } from "@/components/ui/reveal";
import { Section, SectionHeader, gutter } from "@/components/ui/section";
import { InstallTerminal } from "./install-terminal";

const STEPS = [
  { n: "01", title: "Discover", body: "Find the right components for your agent.", cmd: "harnesskit list" },
  { n: "02", title: "Install", body: "Copy source-owned implementations into your project.", cmd: "harnesskit add <name>" },
  { n: "03", title: "Compose", body: "Customize, execute and evaluate your harness.", cmd: "harnesskit benchmark" },
];

export function DeveloperExperience() {
  return (
    <Section id="get-started" labelledBy="dx-title">
      <div className="grid lg:grid-cols-2 lg:divide-x lg:divide-border">
        <div className={cn(gutter, "py-20 md:py-28")}>
          <Reveal>
            <SectionHeader id="dx-title" index="03" label="Developer experience" title="From zero to a working harness." stacked />
          </Reveal>

          <ol className="mt-12 border-t border-border">
            {STEPS.map((s, i) => (
              <Reveal as="li" key={s.n} delay={i * 0.06} className="grid grid-cols-[3rem_1fr] gap-x-4 border-b border-border py-6">
                <span className="font-mono text-[12px] text-subtle-foreground">[{s.n}]</span>
                <div>
                  <h3 className="text-[16px] font-medium tracking-[-0.01em]">{s.title}</h3>
                  <p className="mt-1 text-[14.5px] leading-relaxed text-muted-foreground">{s.body}</p>
                  <p className="mt-3 font-mono text-[12px] text-subtle-foreground">
                    <span aria-hidden className="text-terminal">$ </span>
                    {s.cmd}
                  </p>
                </div>
              </Reveal>
            ))}
          </ol>
        </div>

        <div className="flex items-center border-t border-border bg-dots px-4 py-12 sm:px-6 md:py-16 lg:border-t-0 lg:px-12">
          <Reveal className="w-full">
            <InstallTerminal />
          </Reveal>
        </div>
      </div>
    </Section>
  );
}
