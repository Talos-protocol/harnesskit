import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { Reveal } from "@/components/ui/reveal";
import { Section, SectionHeader, gutter } from "@/components/ui/section";
import { ResultsChart } from "@/components/results-chart";

const HEADLINES = [
  { value: "31% less", label: "cost than Opus 5.5 alone, at its accuracy: 59.3 of 74 tasks against 60 (mean of 3 runs)" },
  { value: "61%", label: "of trials where Haiku's own result was accepted in round 5" },
  { value: "20 / 30", label: "multi-hop research questions answered by every HarnessKit setup, where Opus alone answered 17" },
];

export function Results() {
  return (
    <Section id="results" labelledBy="results-title">
      {/* Every number here is checked against the README's results (pnpm verify). */}
      <div data-claim-source="README.md">
      <div className={cn(gutter, "py-20 md:py-28")}>
        <Reveal>
          <SectionHeader
            id="results-title"
            index="04"
            label="Results"
            title="Measured in pre-registered rounds, misses included."
            description="74 tasks from MuSiQue, Aider Polyglot and SWE-bench Lite, run through Claude Code in host mode. Each round's tasks, hypotheses and analysis were written down before its first trial."
            aside={
              <Link href="/benchmarks" className="group inline-flex w-fit items-center gap-2 font-mono text-[12px] text-muted-foreground transition-colors hover:text-foreground">
                Full results and methodology
                <ArrowRight aria-hidden className="size-3.5 transition-transform duration-200 group-hover:translate-x-0.5" />
              </Link>
            }
          />
        </Reveal>
      </div>
      <ul className="grid gap-px border-t border-border bg-border md:grid-cols-3">
        {HEADLINES.map((h) => (
          <li key={h.value} className="bg-background px-4 py-8 sm:px-6 lg:px-10">
            <p className="font-mono text-[2rem] leading-none font-medium tracking-[-0.03em]">{h.value}</p>
            <p className="mt-3 text-[14px] leading-relaxed text-pretty text-muted-foreground">{h.label}</p>
          </li>
        ))}
      </ul>
      <div className="border-t border-border bg-dots px-4 py-10 sm:px-6 lg:px-10">
        <ResultsChart />
        <p className="mx-auto mt-6 max-w-3xl text-center text-[13.5px] leading-relaxed text-pretty text-muted-foreground">
          Not there yet: on coding, the round 5 conductor solved 17.7 of 20 at Opus&apos;s own price, where Opus alone solved all 20.
        </p>
      </div>
      </div>
    </Section>
  );
}
