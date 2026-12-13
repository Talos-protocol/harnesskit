import { Layers, ScanSearch, Sparkles, Workflow } from "lucide-react";
import { Reveal } from "@/components/ui/reveal";
import { Section } from "@/components/ui/section";

const PRINCIPLES = [
  {
    icon: Layers,
    title: "A suite of models, not one.",
    body: "Haiku does the work first. A task moves to Sonnet or Opus only when the evidence says the result is not good enough, and the stronger model continues from what was tried.",
    tag: "model ladder",
  },
  {
    icon: ScanSearch,
    title: "Evidence decides.",
    body: "Tests that failed before and pass after, a schema, a query that reconciles. Hard checks block only on objective evidence, and every result carries a support label.",
    tag: "verified · partial · unverified",
  },
  {
    icon: Sparkles,
    title: "It learns from your project.",
    body: "Every attempt is recorded with what happened after it. The conductor uses that record to decide where to start, how to check and when to move up.",
    tag: "conductor",
  },
  {
    icon: Workflow,
    title: "One engine everywhere.",
    body: "The same policy, skills, hooks and shared memory in Claude Code, Codex, a Python script and CI: the command and both packages wrap one Rust binary.",
    tag: "rust engine",
  },
];

export function Principles() {
  return (
    <Section labelledBy="principles-title">
      <h2 id="principles-title" className="sr-only">
        Why HarnessKit
      </h2>
      <ul className="grid divide-y divide-border md:grid-cols-2 md:divide-x xl:grid-cols-4 xl:divide-y-0">
        {PRINCIPLES.map((p, i) => (
          <Reveal as="li" key={p.title} delay={i * 0.06} className="flex flex-col px-4 py-10 sm:px-6 md:py-12 lg:px-8">
            <div className="flex items-center justify-between">
              <span className="inline-flex size-9 items-center justify-center border border-border-strong text-foreground">
                <p.icon aria-hidden className="size-4" strokeWidth={1.5} />
              </span>
              <span className="font-mono text-[11px] text-subtle-foreground">0{i + 1}</span>
            </div>
            <h3 className="mt-8 text-[17px] font-medium tracking-[-0.015em]">{p.title}</h3>
            <p className="mt-2.5 text-[14.5px] leading-relaxed text-pretty text-muted-foreground">{p.body}</p>
            <p className="mt-auto pt-8 font-mono text-[11px] tracking-wide text-subtle-foreground">
              <span aria-hidden className="text-terminal">→ </span>
              {p.tag}
            </p>
          </Reveal>
        ))}
      </ul>
    </Section>
  );
}
