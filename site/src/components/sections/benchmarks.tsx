import { cn } from "@/lib/utils";
import { CopyCommand } from "@/components/ui/copy-command";
import { Reveal } from "@/components/ui/reveal";
import { Section, SectionHeader, gutter } from "@/components/ui/section";

const STRATEGIES = [
  { id: "S1", name: "ReAct", flow: "think → act → observe ↺" },
  { id: "S2", name: "Plan & Execute", flow: "plan ▸ step ▸ step ▸ …" },
  { id: "S3", name: "Reflection", flow: "act → critique → revise ↺" },
  { id: "S4", name: "Adaptive Execution", flow: "route ▸ { react | plan }" },
];

const METRICS = ["Task completion", "Tokens / run", "Latency p50", "Cost / exec"];

const AXES = [
  { name: "Cost", body: "Spend per execution at provider list pricing." },
  { name: "Latency", body: "Wall-clock time per task, p50 and p95." },
  { name: "Reliability", body: "Completion rate across seeded reruns." },
  { name: "Context retention", body: "Recall of early facts as the window fills." },
];

function Pending() {
  return (
    <div className="flex flex-col gap-2">
      <span className="font-mono text-[13px] text-subtle-foreground">
        <span aria-hidden>—</span>
        <span className="sr-only">Pending</span>
      </span>
      <span aria-hidden className="block h-1 w-full max-w-24 bg-hatch" />
    </div>
  );
}

export function Benchmarks() {
  return (
    <Section id="benchmarks" labelledBy="benchmarks-title">
      <div className={cn(gutter, "py-20 md:py-28")}>
        <Reveal>
          <SectionHeader
            id="benchmarks-title"
            index="04"
            label="Engineering lab"
            title="Stop guessing. Start benchmarking."
            description="Every agent architecture trades cost, latency, reliability and context retention against each other. The lab runs strategies against identical tasks so those trade-offs are measured, not assumed."
          />
        </Reveal>

        <Reveal delay={0.05} className="mt-14 border border-border-strong bg-card">
          {/* Experiment header */}
          <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-border px-4 py-3 font-mono text-[11px] tracking-wide sm:px-5">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-subtle-foreground">
              <span className="text-foreground">exp / strategy-comparison</span>
              <span>suite: coding-tasks</span>
              <span>runs: —</span>
              <span>seeds: —</span>
            </div>
            <span className="inline-flex items-center gap-2 text-muted-foreground uppercase">
              <span aria-hidden className="size-2 border border-muted-foreground" />
              Awaiting first run
            </span>
          </div>

          {/* Comparison: stacked rows on phones */}
          <ul className="divide-y divide-border md:hidden" aria-label="Execution strategies, results pending">
            {STRATEGIES.map((s) => (
              <li key={s.id} className="px-4 py-5">
                <div className="flex items-start justify-between gap-4">
                  <div className="flex items-baseline gap-3">
                    <span className="font-mono text-[11px] text-subtle-foreground">{s.id}</span>
                    <div>
                      <p className="text-[15px] font-medium text-foreground">{s.name}</p>
                      <p className="mt-1 font-mono text-[11.5px] text-muted-foreground">{s.flow}</p>
                    </div>
                  </div>
                  <span className="border border-dashed border-border-strong px-2 py-1 font-mono text-[10.5px] tracking-wide text-muted-foreground uppercase">
                    Pending
                  </span>
                </div>
                <dl className="mt-5 grid grid-cols-2 gap-x-6 gap-y-4">
                  {METRICS.map((m) => (
                    <div key={m}>
                      <dt className="font-mono text-[10.5px] tracking-wide text-subtle-foreground uppercase">{m}</dt>
                      <dd className="mt-1.5">
                        <Pending />
                      </dd>
                    </div>
                  ))}
                </dl>
              </li>
            ))}
          </ul>

          {/* Comparison table */}
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full min-w-[720px] border-collapse text-left">
              <caption className="sr-only">
                Execution strategy comparison. No results have been published yet; every value is pending.
              </caption>
              <thead>
                <tr className="border-b border-border font-mono text-[11px] tracking-wide text-subtle-foreground uppercase">
                  <th scope="col" className="w-[34%] px-4 py-3 font-normal sm:px-5">
                    Strategy
                  </th>
                  {METRICS.map((m) => (
                    <th key={m} scope="col" className="px-4 py-3 font-normal">
                      {m}
                    </th>
                  ))}
                  <th scope="col" className="px-4 py-3 text-right font-normal sm:px-5">
                    Status
                  </th>
                </tr>
              </thead>
              <tbody>
                {STRATEGIES.map((s) => (
                  <tr key={s.id} className="border-b border-border transition-colors last:border-b-0 hover:bg-foreground/[0.02]">
                    <th scope="row" className="px-4 py-5 font-normal sm:px-5">
                      <div className="flex items-baseline gap-3">
                        <span className="font-mono text-[11px] text-subtle-foreground">{s.id}</span>
                        <div>
                          <p className="text-[15px] font-medium text-foreground">{s.name}</p>
                          <p className="mt-1 font-mono text-[11.5px] text-muted-foreground">{s.flow}</p>
                        </div>
                      </div>
                    </th>
                    {METRICS.map((m) => (
                      <td key={m} className="px-4 py-5 align-top">
                        <Pending />
                      </td>
                    ))}
                    <td className="px-4 py-5 text-right align-top sm:px-5">
                      <span className="inline-flex items-center border border-dashed border-border-strong px-2 py-1 font-mono text-[10.5px] tracking-wide text-muted-foreground uppercase">
                        Pending
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Trade-off axes */}
          <dl className="grid gap-px border-t border-border bg-border sm:grid-cols-2 lg:grid-cols-4">
            {AXES.map((a, i) => (
              <div key={a.name} className="bg-card px-4 py-5 sm:px-5">
                <dt className="flex items-center gap-2 font-mono text-[11px] tracking-wide text-subtle-foreground uppercase">
                  <span>Axis {String(i + 1).padStart(2, "0")}</span>
                </dt>
                <dd className="mt-2">
                  <span className="block text-[14px] font-medium text-foreground">{a.name}</span>
                  <span className="mt-1 block text-[13.5px] leading-relaxed text-muted-foreground">{a.body}</span>
                </dd>
              </div>
            ))}
          </dl>

          {/* Footer */}
          <div className="flex flex-col gap-4 border-t border-border px-4 py-4 sm:px-5 md:flex-row md:items-center md:justify-between">
            <p className="max-w-lg font-mono text-[11.5px] leading-relaxed text-subtle-foreground">
              No result is published without its methodology, raw traces and the command to reproduce it.
            </p>
            <CopyCommand size="sm" command="npx harnesskit benchmark --all" className="md:w-[19rem]" />
          </div>
        </Reveal>
      </div>
    </Section>
  );
}
