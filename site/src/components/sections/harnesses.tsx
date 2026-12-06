import { ArrowRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { CopyCommand } from "@/components/ui/copy-command";
import { Reveal } from "@/components/ui/reveal";
import { Section, SectionHeader, gutter } from "@/components/ui/section";
import {
  CodingDiagram,
  OrchestrationDiagram,
  ResearchDiagram,
  TriageDiagram,
} from "@/components/diagram/harness-diagrams";

const HARNESSES = [
  {
    slug: "coding",
    name: "Coding Agent",
    topology: "pipeline · retry loop",
    Diagram: CodingDiagram,
    body: "Plans, edits and tests changes in a real repository. Failed verification loops back into the edit step instead of shipping.",
    components: ["agent-loop", "context-compaction", "tool-permissions", "checkpoint", "verification"],
  },
  {
    slug: "bug-triage",
    name: "Bug Triage",
    topology: "classifier · branching",
    Diagram: TriageDiagram,
    body: "Reproduces incoming issues in a sandbox, deduplicates against memory and routes escalations through an approval gate.",
    components: ["issue-intake", "sandbox-exec", "classifier", "semantic-memory", "approval-gate"],
  },
  {
    slug: "deep-research",
    name: "Deep Research",
    topology: "fan-out · fan-in",
    Diagram: ResearchDiagram,
    body: "Decomposes a question, searches sources in parallel and synthesizes a cited answer within a fixed token budget.",
    components: ["query-planner", "parallel-search", "context-pruning", "synthesis", "citation-verifier"],
  },
  {
    slug: "multi-agent",
    name: "Multi-Agent Orchestration",
    topology: "hub · shared bus",
    Diagram: OrchestrationDiagram,
    body: "An orchestrator delegates to specialist agents that coordinate over A2A and share state through a common memory layer.",
    components: ["orchestrator", "model-router", "a2a-protocol", "shared-memory", "trajectory-eval"],
  },
];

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
            description="Complete, working harnesses assembled from registry primitives. Install one, read every line, then make it yours."
            aside={
              <a
                href="#harnesses"
                className="group inline-flex w-fit items-center gap-2 font-mono text-[12px] text-muted-foreground transition-colors hover:text-foreground"
              >
                Explore all harnesses
                <ArrowRight aria-hidden className="size-3.5 transition-transform duration-200 group-hover:translate-x-0.5" />
              </a>
            }
          />
        </Reveal>
      </div>

      <ul className="grid gap-px border-t border-border bg-border lg:grid-cols-2">
        {HARNESSES.map(({ Diagram, ...h }, i) => (
          <li key={h.slug} className="flex flex-col bg-background p-4 sm:p-6 lg:p-8">
            <div className="flex items-baseline justify-between gap-4 font-mono text-[11px] tracking-wide text-subtle-foreground">
              <span>H.{String(i + 1).padStart(2, "0")}</span>
              <span className="uppercase">{h.topology}</span>
            </div>
            <h3 className="mt-3 text-xl font-medium tracking-[-0.02em]">{h.name}</h3>

            <Reveal delay={0.05} className="mt-5 border border-border bg-dots px-2 py-5 sm:px-8 sm:py-10 lg:px-5 lg:py-8">
              <Diagram />
            </Reveal>

            <p className="mt-5 text-[14.5px] leading-relaxed text-pretty text-muted-foreground">{h.body}</p>

            <div className="mt-5">
              <p className="sr-only">Components</p>
              <ul className="flex flex-wrap gap-1.5" aria-label={`${h.name} components`}>
                {h.components.map((c) => (
                  <li
                    key={c}
                    className="border border-border px-2 py-1 font-mono text-[11px] leading-none text-muted-foreground"
                  >
                    {c}
                  </li>
                ))}
              </ul>
            </div>

            <div className="mt-auto pt-6">
              <CopyCommand size="sm" command={`npx harnesskit add ${h.slug}`} />
            </div>
          </li>
        ))}
      </ul>
    </Section>
  );
}
