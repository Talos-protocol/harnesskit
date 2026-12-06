import { Blocks, FileCode2, FlaskConical } from "lucide-react";
import { Reveal } from "@/components/ui/reveal";
import { Section } from "@/components/ui/section";

const PRINCIPLES = [
  {
    icon: FileCode2,
    title: "Your code. Your infrastructure.",
    body: "Install editable source code directly into your repository. No mandatory hosted runtime.",
    tag: "source-owned",
  },
  {
    icon: Blocks,
    title: "Compose without constraints.",
    body: "Combine independent components and choose your preferred models, tools and execution environments.",
    tag: "model-agnostic",
  },
  {
    icon: FlaskConical,
    title: "Engineering over guesswork.",
    body: "Compare implementations using reproducible evaluations, documented trade-offs and real failure scenarios.",
    tag: "reproducible",
  },
];

export function Principles() {
  return (
    <Section labelledBy="principles-title">
      <h2 id="principles-title" className="sr-only">
        Principles
      </h2>
      <ul className="grid divide-y divide-border md:grid-cols-3 md:divide-x md:divide-y-0">
        {PRINCIPLES.map((p, i) => (
          <Reveal as="li" key={p.title} delay={i * 0.06} className="flex flex-col px-4 py-10 sm:px-6 md:py-12 lg:px-10">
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
