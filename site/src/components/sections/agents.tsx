import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { CopyCommand } from "@/components/ui/copy-command";
import { Reveal } from "@/components/ui/reveal";
import { Section, SectionHeader, gutter } from "@/components/ui/section";

const AGENTS = [
  { name: "Claude Code", how: "MCP server, native hooks, compiled skills, model tiers as sessions", status: "Live: every benchmark result" },
  { name: "Codex", how: "MCP server, native hooks, skills", status: "Live: host-mode rounds" },
  { name: "Antigravity", how: "Config files written by init, removed by uninstall", status: "Partial pilots" },
  { name: "Cursor · Copilot · Devin", how: "Config files written by init, removed by uninstall (tested)", status: "Not run live yet" },
];

const PY = `from harnesskit import Harness

h = Harness("analyze", root="data/", model="anthropic:claude-haiku-5-5")

@h.check(hard=True)
def reconciles(sub):
    return totals_match(sub["sql"]) or "Totals do not reconcile."

print(h.run("Total of paid orders?")["support"])`;

export function Agents() {
  return (
    <Section id="agents" labelledBy="agents-title">
      <div className={cn(gutter, "py-20 md:py-28")}>
        <Reveal>
          <SectionHeader
            id="agents-title"
            index="03"
            label="Your agents, your code"
            title="Keep the agent you use. Add the harness."
            description="One command connects your agents. Each keeps its own model and loop, and gets the brief, the checks, shared memory, the live board, and the project's policy inside its own edit and shell tools."
            aside={
              <Link href="/docs/agents" className="group inline-flex w-fit items-center gap-2 font-mono text-[12px] text-muted-foreground transition-colors hover:text-foreground">
                What each agent gets
                <ArrowRight aria-hidden className="size-3.5 transition-transform duration-200 group-hover:translate-x-0.5" />
              </Link>
            }
          />
        </Reveal>
      </div>
      <div className="grid gap-px border-t border-border bg-border lg:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-6 bg-background p-4 sm:p-6 lg:p-10">
          <CopyCommand command="npx harnesskit init --agent claude-code --agent codex" />
          <div tabIndex={0} className="overflow-x-auto border border-border focus-visible:-outline-offset-2">
            <table className="w-full border-collapse text-left text-[13.5px]">
              <caption className="sr-only">Supported agents</caption>
              <thead>
                <tr className="border-b border-border bg-card font-mono text-[11px] tracking-wide text-subtle-foreground uppercase">
                  <th scope="col" className="px-3 py-2.5 font-normal">Agent</th>
                  <th scope="col" className="px-3 py-2.5 font-normal">Integration</th>
                  <th scope="col" className="px-3 py-2.5 font-normal">Runs</th>
                </tr>
              </thead>
              <tbody>
                {AGENTS.map((a) => (
                  <tr key={a.name} className="border-b border-border align-top last:border-b-0">
                    <td className="px-3 py-2.5 whitespace-nowrap text-foreground">{a.name}</td>
                    <td className="px-3 py-2.5 leading-relaxed text-muted-foreground">{a.how}</td>
                    <td className="px-3 py-2.5 leading-relaxed text-muted-foreground">{a.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        <div className="flex min-w-0 flex-col gap-4 bg-background p-4 sm:p-6 lg:p-10">
          <p className="text-[14.5px] leading-relaxed text-pretty text-muted-foreground">
            Or drive the same engine from Python or TypeScript: your own tools, checks, hooks, landing step, even the model call.
            It runs in your process, and reads the same <code className="font-mono text-[0.9em] text-foreground">harnesskit.toml</code>.
          </p>
          <figure className="min-w-0 border border-border-strong bg-card">
            <figcaption className="flex h-9 items-center border-b border-border px-3.5 font-mono text-[11px] text-subtle-foreground">Python</figcaption>
            <pre tabIndex={0} className="overflow-x-auto px-4 py-3.5 font-mono text-[12.5px] leading-[1.7] text-foreground focus-visible:-outline-offset-2">
              <code>{PY}</code>
            </pre>
          </figure>
          <Link href="/docs/from-code" className="group inline-flex w-fit items-center gap-2 font-mono text-[12px] text-muted-foreground transition-colors hover:text-foreground">
            Python and TypeScript
            <ArrowRight aria-hidden className="size-3.5 transition-transform duration-200 group-hover:translate-x-0.5" />
          </Link>
        </div>
      </div>
    </Section>
  );
}
