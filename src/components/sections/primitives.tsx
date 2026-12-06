import {
  ArrowUpRight,
  Database,
  FlaskConical,
  History,
  Plug,
  Repeat2,
  Route,
  ShieldCheck,
  Shrink,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Reveal } from "@/components/ui/reveal";
import { Section, SectionHeader, gutter } from "@/components/ui/section";

const PRIMITIVES = [
  { icon: Shrink, name: "Context engineering", body: "Compaction, pruning and token budgets.", path: "context" },
  { icon: Database, name: "Memory", body: "Session, episodic and semantic memory.", path: "memory" },
  { icon: Repeat2, name: "Execution loops", body: "ReAct, planning and reflection.", path: "execution" },
  { icon: Route, name: "Model routing", body: "Capability-based routing and fallbacks.", path: "routing" },
  { icon: Plug, name: "Tools and protocols", body: "MCP, A2A and tool execution.", path: "tools" },
  { icon: ShieldCheck, name: "Security", body: "Permissions, identity and approval gates.", path: "security" },
  { icon: History, name: "Reliability", body: "Checkpointing, retries and recovery.", path: "reliability" },
  { icon: FlaskConical, name: "Evaluation", body: "Benchmarks, verification and trajectory analysis.", path: "evals" },
];

export function Primitives() {
  return (
    <Section id="registry" labelledBy="registry-title">
      <div className={cn(gutter, "py-20 md:py-28")}>
        <Reveal>
          <SectionHeader
            id="registry-title"
            index="01"
            label="The primitives"
            title="Everything your agent needs. Nothing it doesn't."
            description="Reusable engineering components designed to solve the difficult problems behind production AI agents."
          />
        </Reveal>
      </div>

      <ul className="grid gap-px border-t border-border bg-border sm:grid-cols-2 lg:grid-cols-4">
        {PRIMITIVES.map((p, i) => (
          <li key={p.name} className="bg-background">
            <a
              href="#registry"
              className="group relative flex h-full min-h-[208px] flex-col p-6 transition-colors duration-200 hover:bg-card focus-visible:-outline-offset-2 lg:p-7"
            >
              <div className="flex items-start justify-between">
                <span className="inline-flex size-9 items-center justify-center border border-border-strong text-muted-foreground transition-colors duration-200 group-hover:border-foreground/40 group-hover:text-foreground">
                  <p.icon aria-hidden className="size-4" strokeWidth={1.5} />
                </span>
                <span className="font-mono text-[11px] text-subtle-foreground">P.{String(i + 1).padStart(2, "0")}</span>
              </div>
              <h3 className="mt-8 text-[15px] font-medium tracking-[-0.01em]">{p.name}</h3>
              <p className="mt-1.5 text-[14px] leading-relaxed text-muted-foreground">{p.body}</p>
              <div className="mt-auto flex items-center justify-between pt-6 font-mono text-[11px] text-subtle-foreground">
                <span>
                  registry/<span className="text-muted-foreground transition-colors group-hover:text-foreground">{p.path}</span>
                </span>
                <ArrowUpRight
                  aria-hidden
                  className="size-3.5 transition-transform duration-200 ease-out group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-foreground"
                />
              </div>
            </a>
          </li>
        ))}
      </ul>
    </Section>
  );
}
