import { PageHeader, PageMain, SiteShell } from "@/components/site/site-shell";
import { CodeBlock } from "@/components/docs/prose";
import { PublicBenchmarksTable } from "@/components/evals/public-benchmarks";
import { DurableTable, L2Table, SuiteTable } from "@/components/evals/tables";
import { gutter } from "@/components/ui/section";
import { day, evals, shortSha } from "@/lib/evals";
import { pageMetadata } from "@/lib/metadata";
import { cn } from "@/lib/utils";

export const metadata = pageMetadata({
  path: "/benchmarks",
  title: "Benchmarks",
  description:
    "HarnessKit benchmarks in two tiers: public benchmarks (planned, no results yet) and internal component and regression tests from evals/results/latest.json, with live-model results still pending.",
});

function Block({ id, title, children, lead, tag }: { id: string; title: string; lead?: React.ReactNode; children: React.ReactNode; tag?: string }) {
  return (
    <section aria-labelledby={id} className={cn(gutter, "border-b border-border py-14")}>
      {tag && <p className="mb-2 font-mono text-[11px] tracking-[0.12em] text-subtle-foreground uppercase">{tag}</p>}
      <h2 id={id} className="text-[1.5rem] font-semibold tracking-[-0.025em]">
        {title}
      </h2>
      {lead && <div className="mt-3 max-w-3xl text-[15px] leading-relaxed text-pretty text-muted-foreground">{lead}</div>}
      <div className="mt-2">{children}</div>
    </section>
  );
}

const code = "font-mono text-[0.9em] text-foreground";

/** A full-width band that says which tier the blocks below it belong to. */
function TierBand({ id, tier, title, children, planned }: { id: string; tier: string; title: string; children: React.ReactNode; planned?: boolean }) {
  return (
    <div
      role="note"
      aria-labelledby={id}
      className={cn(gutter, "border-b border-border bg-card py-6", planned ? "border-t border-dashed" : "")}
    >
      <p className="flex items-center gap-2 font-mono text-[11px] tracking-[0.12em] text-foreground uppercase">
        <span aria-hidden className={cn("size-2", planned ? "border border-muted-foreground" : "bg-muted-foreground")} />
        {tier}
      </p>
      <p id={id} className="mt-2 text-[17px] font-medium tracking-[-0.015em]">
        {title}
      </p>
      <div className="mt-1.5 max-w-3xl text-[14.5px] leading-relaxed text-pretty text-muted-foreground">{children}</div>
    </div>
  );
}

export default function Page() {
  const p = evals.provenance;
  return (
    <SiteShell current="/benchmarks">
      <PageMain>
        <PageHeader eyebrow="Benchmarks" title="Measured, or marked pending.">
          <p>
            Two tiers. Headline numbers will come from <strong className="font-medium text-foreground">public benchmarks</strong>; none has been
            run, so that tier is planned and shows no numbers. Everything below it is{" "}
            <strong className="font-medium text-foreground">internal component and regression testing</strong>, rendered from{" "}
            <code className={code}>evals/results/latest.json</code>: engineering checks, not benchmark scores. No live-model run has been made, so
            every model result is <strong className="font-medium text-foreground">pending</strong> and shows the command that will produce it.
          </p>
        </PageHeader>

        <TierBand id="tier-public" tier="Tier 1 · Planned" title="Public benchmarks" planned>
          The trusted benchmarks each harness will be reported on. No run exists yet, so there are no results.
        </TierBand>

        <section aria-labelledby="public" className={cn(gutter, "border-b border-border py-14")} data-feature-status="planned">
          <h2 id="public" className="text-[1.5rem] font-semibold tracking-[-0.025em]">
            Public benchmarks <span className="font-mono text-[0.6em] tracking-wide text-subtle-foreground uppercase">(planned)</span>
          </h2>
          <div className="mt-3 max-w-3xl text-[15px] leading-relaxed text-pretty text-muted-foreground">
            Each row will be filled only by a real run with full provenance. Until then every row says planned.{" "}
            <a href="/docs/evals#tiers" className="text-foreground underline decoration-border-strong underline-offset-[3px]">
              Why two tiers
            </a>
            .
          </div>
          <PublicBenchmarksTable />
        </section>

        <TierBand id="tier-internal" tier="Tier 2 · Internal" title="Component and regression tests">
          Small suites and fixtures we wrote ourselves. They tell us when a change breaks something; they are not scores to compare harnesses
          or models by.
        </TierBand>

        <section aria-label="Provenance" className={cn(gutter, "border-b border-border py-6")}>
          <dl className="grid gap-x-8 gap-y-3 font-mono text-[12px] sm:grid-cols-2 lg:grid-cols-4">
            {[
              ["commit", `${shortSha(p.git_sha)}${p.git_dirty ? " (dirty)" : ""}`],
              ["exported", day(evals.generated_at)],
              ["spec", p.spec_version],
              ["node · platform", `${p.node_version} · ${p.platform}`],
            ].map(([k, v]) => (
              <div key={k}>
                <dt className="text-subtle-foreground">{k}</dt>
                <dd className="mt-0.5 text-foreground">{v}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-4 font-mono text-[11.5px] text-subtle-foreground">
            regenerate: <code className="text-muted-foreground">{p.command}</code>
          </p>
        </section>

        <Block
          id="components"
          tag="Internal · component tests"
          title="L2 component evals"
          lead={
            <>
              Deterministic evals on hand-labelled fixtures in <code className={code}>evals/components/</code>; labels follow a written policy and were
              set before the component ran. &quot;Positive&quot; means the component flags something. Every miss is listed in the results, and the{" "}
              <a href="/docs/evals#l2" className="text-foreground underline decoration-border-strong underline-offset-[3px]">evals docs</a> explain
              each one.
            </>
          }
        >
          <L2Table />
        </Block>

        <Block
          id="durability"
          tag="Internal · regression test"
          title="Crash and resume"
          lead={
            <>
              <code className={code}>durable.crash_resume</code> kills a scripted run of each harness after every journal append, and the coding and
              triage runs after every side effect, then resumes and compares with an uncrashed run. &quot;Identical journal&quot; additionally requires
              the resumed journal to equal the uncrashed one event for event; it is reported, not required.
            </>
          }
        >
          <DurableTable />
        </Block>

        <Block
          id="suites"
          tag="Internal · task suites"
          title="L3 task suites"
          lead={
            <>
              Oracle and null runs are <strong className="font-medium text-foreground">grader validation, not model scores</strong>: the oracle replays
              a known-good trajectory and must pass everything; the null model submits an empty answer and must pass nothing. Live-model rows are
              pending until a real run exists.
            </>
          }
        >
          {evals.suites.map((s) => (
            <div key={s.id} className="mt-8">
              <h3 id={`suite-${s.id}`} className="font-mono text-[14px] font-medium">
                {s.id} <span className="text-subtle-foreground">v{s.version} · {s.harness} · {s.grader} · {s.tasks} tasks</span>
              </h3>
              <SuiteTable id={s.id} />
            </div>
          ))}
        </Block>

        <Block
          id="reproduce"
          title="Reproduce"
          lead={<>From the root of a checkout. Live runs need <code className={code}>ANTHROPIC_API_KEY</code> and bill your Anthropic account.</>}
        >
          <CodeBlock
            code={`(cd ts && pnpm install)
node ts/src/evals/cli.ts components
node ts/src/evals/cli.ts run coding-tasks --sanity oracle
node ts/src/evals/cli.ts run coding-tasks --model anthropic:claude-opus-5-5 --trials 5 --split test --json
node ts/src/evals/cli.ts export`}
          />
          <p className="mt-4 max-w-3xl text-[14.5px] leading-relaxed text-muted-foreground">
            Methodology, statistics and what is not built yet:{" "}
            <a href="/docs/evals" className="text-foreground underline decoration-border-strong underline-offset-[3px]">
              Evals
            </a>
            .
          </p>
        </Block>
      </PageMain>
    </SiteShell>
  );
}
