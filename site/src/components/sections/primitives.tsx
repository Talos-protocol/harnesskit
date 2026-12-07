import {
  ArrowRight,
  ArrowUpRight,
  Braces,
  Disc3,
  FileCode2,
  History,
  Plug,
  Repeat2,
  ShieldCheck,
  Workflow,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { registryItem, registryItems } from "@/lib/registry";
import { Reveal } from "@/components/ui/reveal";
import { Section, SectionHeader, gutter } from "@/components/ui/section";

/** Eight of the registry's building blocks (the harnesses get their own section). */
const PRIMITIVES = [
  { icon: History, item: "durable", body: "Append-only journal and positional replay. A crashed run resumes without repeating work." },
  { icon: Repeat2, item: "runtime", body: "The agent loop: model steps, tool calls, budgets and hooks, every one a durable activity." },
  { icon: Workflow, item: "kernel", body: "Phases that end in structured submissions, gates and guards, the case file, one durable session for any driver." },
  { icon: ShieldCheck, item: "sandbox", body: "Path confinement and a hermetic environment, locally or in a container from your own image." },
  { icon: FileCode2, item: "code-tools", body: "Windowed views, capped search, unique-match edits with stale-write protection." },
  { icon: Braces, item: "jcs", body: "Canonical JSON and SHA-256, byte-identical in TypeScript, Python and Rust." },
  { icon: Plug, item: "anthropic-adapter", body: "Opaque thinking passthrough, server-side refusal fallbacks and effort." },
  { icon: Disc3, item: "cassette-adapter", body: "Record model I/O once, replay it offline for free, deterministic CI." },
];

export function Primitives() {
  return (
    <Section id="primitives" labelledBy="primitives-title">
      <div className={cn(gutter, "py-20 md:py-28")}>
        <Reveal>
          <SectionHeader
            id="primitives-title"
            index="01"
            label="The registry"
            title="Everything your agent needs. Nothing it doesn't."
            description={`${registryItems.length} registry items, from canonical JSON to complete harnesses. Each one is plain TypeScript that you copy into your project, read and change.`}
            aside={
              <a
                href="/registry"
                className="group inline-flex w-fit items-center gap-2 font-mono text-[12px] text-muted-foreground transition-colors hover:text-foreground"
              >
                Browse the registry
                <ArrowRight aria-hidden className="size-3.5 transition-transform duration-200 group-hover:translate-x-0.5" />
              </a>
            }
          />
        </Reveal>
      </div>

      <ul className="grid grid-cols-1 gap-px border-t border-border bg-border sm:grid-cols-2 lg:grid-cols-4">
        {PRIMITIVES.map((p, i) => {
          const item = registryItem(p.item);
          return (
            <li key={item.name} className="bg-background" data-registry-item={item.name}>
              <a
                href={`/docs/registry#item-${item.name}`}
                className="group relative flex h-full min-h-[208px] flex-col p-6 transition-colors duration-200 hover:bg-card focus-visible:-outline-offset-2 lg:p-7"
              >
                <div className="flex items-start justify-between">
                  <span className="inline-flex size-9 items-center justify-center border border-border-strong text-muted-foreground transition-colors duration-200 group-hover:border-foreground/40 group-hover:text-foreground">
                    <p.icon aria-hidden className="size-4" strokeWidth={1.5} />
                  </span>
                  <span className="font-mono text-[11px] text-subtle-foreground">P.{String(i + 1).padStart(2, "0")}</span>
                </div>
                <h3 className="mt-8 text-[15px] font-medium tracking-[-0.01em]">{item.title}</h3>
                <p className="mt-1.5 text-[14px] leading-relaxed text-muted-foreground">{p.body}</p>
                <div className="mt-auto flex items-center justify-between pt-6 font-mono text-[11px] text-subtle-foreground">
                  <span>
                    <span className="text-muted-foreground transition-colors group-hover:text-foreground">{item.name}</span>
                    <span aria-hidden> · </span>
                    {item.status}
                  </span>
                  <ArrowUpRight
                    aria-hidden
                    className="size-3.5 transition-transform duration-200 ease-out group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-foreground"
                  />
                </div>
              </a>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}
