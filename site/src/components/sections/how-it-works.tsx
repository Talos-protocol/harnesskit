import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { Reveal } from "@/components/ui/reveal";
import { Section, SectionHeader, gutter } from "@/components/ui/section";

const STEPS = [
  {
    title: "The brief",
    body: "Before the first model call, the engine gathers what the task needs: the relevant code or documents, the tests that fail now, the project skills that fit, and what shared memory recalls.",
    tag: "hk_start",
  },
  {
    title: "The ladder",
    body: "The cheapest model works first, through the harness's tools only: a sandboxed shell and checked edits. A rejected result goes up with what was tried, why it failed and the diff.",
    tag: "haiku → sonnet → opus",
  },
  {
    title: "The evidence",
    body: "Tests that failed before and pass after prove a result, and so does any check a spec marks as proof. An unproven result is accepted, checked by a second run or a review, or sent up.",
    tag: "verified · partial · unverified",
  },
  {
    title: "The conductor",
    body: "For each kind of task it estimates, from the project's record, how often each model is right and how far each check can be trusted, then picks the option worth the most.",
    tag: "value × P(right) − cost",
  },
  {
    title: "The record",
    body: "Every attempt is labeled by what happened next: tests passed, the checks rejected it, the next model kept it or rewrote it, or your own verdict. Stronger models leave lessons for later tasks.",
    tag: "harnesskit models",
  },
];

export function HowItWorks() {
  return (
    <Section id="how-it-works" labelledBy="how-title">
      <div className={cn(gutter, "py-20 md:py-28")}>
        <Reveal>
          <SectionHeader
            id="how-title"
            index="01"
            label="How it works"
            title="Spend on the strong model only when the evidence says so."
            description="The same five steps run whether the agent is Claude Code, Codex, a script or HarnessKit's own loop."
            aside={
              <Link href="/docs/models" className="group inline-flex w-fit items-center gap-2 font-mono text-[12px] text-muted-foreground transition-colors hover:text-foreground">
                Models and the ladder
                <ArrowRight aria-hidden className="size-3.5 transition-transform duration-200 group-hover:translate-x-0.5" />
              </Link>
            }
          />
        </Reveal>
      </div>
      <ol className="grid gap-px border-t border-border bg-border md:grid-cols-2 xl:grid-cols-5">
        {STEPS.map((s, i) => (
          <Reveal as="li" key={s.title} delay={i * 0.05} className="flex flex-col bg-background px-4 py-8 sm:px-6 lg:px-7">
            <span className="font-mono text-[11px] text-subtle-foreground">0{i + 1}</span>
            <h3 className="mt-4 text-[17px] font-medium tracking-[-0.015em]">{s.title}</h3>
            <p className="mt-2.5 text-[14px] leading-relaxed text-pretty text-muted-foreground">{s.body}</p>
            <p className="mt-auto pt-6 font-mono text-[11px] text-subtle-foreground">
              <span aria-hidden className="text-terminal">→ </span>
              {s.tag}
            </p>
          </Reveal>
        ))}
      </ol>
    </Section>
  );
}
