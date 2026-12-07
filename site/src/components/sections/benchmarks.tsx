import { ArrowRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { CopyCommand } from "@/components/ui/copy-command";
import { Reveal } from "@/components/ui/reveal";
import { Section, SectionHeader, gutter } from "@/components/ui/section";
import { component, day, evals, shortSha, src } from "@/lib/evals";

function Pending() {
  return (
    <span className="inline-flex items-center gap-2 border border-dashed border-border-strong px-2 py-1 font-mono text-[10.5px] tracking-wide text-muted-foreground uppercase">
      <span aria-hidden className="size-1.5 border border-muted-foreground" />
      Pending
    </span>
  );
}

export function Benchmarks() {
  const crash = component("durable.crash_resume");
  const all = crash.result.metrics.all as { positions: number; recovered: number };
  const l2 = evals.components.results.filter((r) => r.id !== "durable.crash_resume").length;
  return (
    <Section id="benchmarks" labelledBy="benchmarks-title">
      <div className={cn(gutter, "py-20 md:py-28")}>
        <Reveal>
          <SectionHeader
            id="benchmarks-title"
            index="04"
            label="Engineering lab"
            title="Measured, or marked pending."
            description="Headline numbers will come from public benchmarks such as SWE-bench Pro and Terminal-Bench 2.0; none has been run yet. Until then this is the engineering lab: internal component evals that publish their misses, graders proven with oracle and null runs, and live-model scores that stay pending until a real run exists."
          />
        </Reveal>

        <Reveal delay={0.05} className="mt-14 border border-border-strong bg-card">
          <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-border px-4 py-3 font-mono text-[11px] tracking-wide sm:px-5">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-subtle-foreground">
              <span className="text-foreground">evals/results/latest.json</span>
              <span>commit {shortSha(evals.provenance.git_sha)}</span>
              <span>{day(evals.generated_at)}</span>
            </div>
            <span className="inline-flex items-center gap-2 text-muted-foreground uppercase">
              <span aria-hidden className="size-2 border border-muted-foreground" />
              No live-model run yet
            </span>
          </div>

          {/* L3 suites: sanity runs and live status */}
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] border-collapse text-left">
              <caption className="sr-only">
                L3 task suites. Oracle and null runs validate the graders and are not model scores. Every live-model result is pending.
              </caption>
              <thead>
                <tr className="border-b border-border font-mono text-[11px] tracking-wide text-subtle-foreground uppercase">
                  <th scope="col" className="px-4 py-3 font-normal sm:px-5">Suite</th>
                  <th scope="col" className="px-4 py-3 font-normal">Tasks</th>
                  <th scope="col" className="px-4 py-3 font-normal">Oracle run</th>
                  <th scope="col" className="px-4 py-3 font-normal">Null run</th>
                  <th scope="col" className="px-4 py-3 text-right font-normal sm:px-5">Live models</th>
                </tr>
              </thead>
              <tbody>
                {evals.suites.map((s, i) => (
                  <tr key={s.id} className="border-b border-border transition-colors last:border-b-0 hover:bg-foreground/[0.02]">
                    <th scope="row" className="px-4 py-4 font-normal sm:px-5">
                      <p className="font-mono text-[13px] text-foreground">{s.id}</p>
                      <p className="mt-1 font-mono text-[11px] text-subtle-foreground">
                        {s.harness} · {s.grader}
                      </p>
                    </th>
                    <td className="px-4 py-4 font-mono text-[13px] text-muted-foreground tabular-nums">{s.tasks}</td>
                    <td className="px-4 py-4 font-mono text-[13px] text-foreground tabular-nums">
                      <span data-claim-source={src(`/suites/${i}/sanity/oracle/summary`)}>
                        {s.sanity.oracle.summary.passed} / {s.sanity.oracle.summary.runs}
                      </span>
                    </td>
                    <td className="px-4 py-4 font-mono text-[13px] text-foreground tabular-nums">
                      <span data-claim-source={src(`/suites/${i}/sanity/null/summary`)}>
                        {s.sanity.null.summary.passed} / {s.sanity.null.summary.runs}
                      </span>
                    </td>
                    <td className="px-4 py-4 text-right sm:px-5">
                      <Pending />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <dl className="grid gap-px border-t border-border bg-border sm:grid-cols-3">
            <div className="bg-card px-4 py-5 sm:px-5">
              <dt className="font-mono text-[11px] tracking-wide text-subtle-foreground uppercase">Crash and resume</dt>
              <dd className="mt-2">
                <span className="block text-[22px] font-medium tracking-[-0.02em] text-foreground tabular-nums" data-claim-source={src(`${crash.base}/metrics/all`)}>
                  {all.recovered} / {all.positions}
                </span>
                <span className="mt-1 block text-[13.5px] leading-relaxed text-muted-foreground">
                  crash points recovered, at every journal position and side effect.
                </span>
              </dd>
            </div>
            <div className="bg-card px-4 py-5 sm:px-5">
              <dt className="font-mono text-[11px] tracking-wide text-subtle-foreground uppercase">Component evals</dt>
              <dd className="mt-2">
                <span className="block text-[22px] font-medium tracking-[-0.02em] text-foreground tabular-nums">{l2}</span>
                <span className="mt-1 block text-[13.5px] leading-relaxed text-muted-foreground">
                  on hand-labelled fixtures, with every miss listed next to the numbers.
                </span>
              </dd>
            </div>
            <div className="bg-card px-4 py-5 sm:px-5">
              <dt className="font-mono text-[11px] tracking-wide text-subtle-foreground uppercase">Live-model scores</dt>
              <dd className="mt-2">
                <span className="block text-[22px] font-medium tracking-[-0.02em] text-muted-foreground">Pending</span>
                <span className="mt-1 block text-[13.5px] leading-relaxed text-muted-foreground">
                  Oracle and null runs validate graders; they are not model scores.
                </span>
              </dd>
            </div>
          </dl>

          <div className="flex flex-col gap-4 border-t border-border px-4 py-4 sm:px-5 md:flex-row md:items-center md:justify-between">
            <a
              href="/benchmarks"
              className="group inline-flex w-fit items-center gap-2 font-mono text-[12px] text-muted-foreground transition-colors hover:text-foreground"
            >
              Every result, with provenance and the command to reproduce it
              <ArrowRight aria-hidden className="size-3.5 transition-transform duration-200 group-hover:translate-x-0.5" />
            </a>
            <CopyCommand size="sm" command="harnesskit eval run coding-tasks --sanity oracle" className="md:w-[24rem]" />
          </div>
        </Reveal>
      </div>
    </Section>
  );
}
