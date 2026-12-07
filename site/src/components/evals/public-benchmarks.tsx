import { Status } from "@/components/docs/prose";
import { cn } from "@/lib/utils";

/**
 * The public benchmarks HarnessKit's headline numbers will come from. None has
 * been run, so nothing here carries a number: every row is planned, and the
 * whole table is marked data-feature-status="planned".
 */

export type Agent = "coding" | "triage" | "research" | "multi";

export const PUBLIC_BENCHMARKS: { agent: Agent; label: string; href: string; benchmarks: { name: string; what: string }[] }[] = [
  {
    agent: "coding",
    label: "Coding Agent",
    href: "/docs/agents/coding",
    benchmarks: [
      { name: "SWE-bench Pro", what: "Long-horizon issue resolution in real repositories" },
      { name: "SWE-bench-Live", what: "Continuously refreshed GitHub issues, to limit contamination" },
      { name: "Terminal-Bench 2.0", what: "Tasks completed in a terminal environment" },
    ],
  },
  {
    agent: "triage",
    label: "Bug Triage",
    href: "/docs/agents/triage",
    benchmarks: [
      { name: "SWT-bench", what: "Writing tests that reproduce reported issues" },
      { name: "RCAEval", what: "Root-cause analysis on microservice failures" },
      { name: "OpenRCA", what: "Root-cause analysis from telemetry" },
    ],
  },
  {
    agent: "research",
    label: "Deep Research",
    href: "/docs/agents/research",
    benchmarks: [{ name: "BrowseComp-Plus", what: "Hard-to-find answers over a fixed document corpus" }],
  },
  {
    agent: "multi",
    label: "Multi-Agent",
    href: "/docs/agents/multi-agent",
    benchmarks: [
      { name: "RoadmapBench", what: "Multi-agent software development" },
      { name: "AsynCodeBench", what: "Multi-agent software development" },
      { name: "Multi vs single", what: "The same goals solved by one Coding Agent, for quality and cost" },
    ],
  },
];

const th = "px-3 py-2.5 font-mono text-[11px] font-normal tracking-wide whitespace-nowrap text-subtle-foreground uppercase";
const td = "px-3 py-2.5 align-top text-[13.5px] leading-relaxed text-muted-foreground";

/** Public benchmarks per agent, all planned. `agents` narrows it to some harnesses. */
export function PublicBenchmarksTable({ agents, caption = "Public benchmarks (planned)" }: { agents?: Agent[]; caption?: string }) {
  const groups = PUBLIC_BENCHMARKS.filter((g) => !agents || agents.includes(g.agent));
  const one = groups.length === 1;
  return (
    <div
      data-feature-status="planned"
      tabIndex={0}
      role="region"
      aria-label={`${caption} (table)`}
      className="my-5 overflow-x-auto border border-dashed border-border-strong focus-visible:-outline-offset-2"
    >
      <table className="w-full border-collapse text-left">
        <caption className="sr-only">{caption}. No public-benchmark run has been made; there are no results yet.</caption>
        <thead>
          <tr className="border-b border-border bg-card">
            {!one && (
              <th scope="col" className={th}>
                Harness
              </th>
            )}
            <th scope="col" className={th}>
              Benchmark
            </th>
            <th scope="col" className={th}>
              What it measures
            </th>
            <th scope="col" className={cn(th, "text-right")}>
              Result
            </th>
          </tr>
        </thead>
        <tbody>
          {groups.flatMap((g) =>
            g.benchmarks.map((b, i) => (
              <tr key={`${g.agent}-${b.name}`} className="border-b border-border last:border-b-0">
                {!one && (
                  <td className={cn(td, "text-foreground")}>
                    {i === 0 ? (
                      <a href={g.href} className="underline decoration-border-strong underline-offset-[3px] hover:decoration-foreground">
                        {g.label}
                      </a>
                    ) : (
                      <span className="sr-only">{g.label}</span>
                    )}
                  </td>
                )}
                <th scope="row" className={cn(td, "font-normal whitespace-nowrap text-foreground")}>
                  {b.name}
                </th>
                <td className={td}>{b.what}</td>
                <td className={cn(td, "text-right")}>
                  <Status kind="planned">Planned · no run yet</Status>
                </td>
              </tr>
            )),
          )}
        </tbody>
      </table>
    </div>
  );
}
