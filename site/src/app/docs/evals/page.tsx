import { DocPage, type TocItem } from "@/components/docs/doc-page";
import { A, C, Callout, Claim, CodeBlock, H2, H3, P, Planned, Status, Table, UL } from "@/components/docs/prose";
import { PublicBenchmarksTable } from "@/components/evals/public-benchmarks";
import { DurableTable, L2Table, SuiteTable } from "@/components/evals/tables";
import { day, evals, shortSha } from "@/lib/evals";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/evals",
  title: "Evals",
  description:
    "How HarnessKit measures its harnesses in two tiers: public benchmarks for headline numbers (planned, none run yet), and internal component and regression evals with graders, sanity runs, Wilson intervals, provenance and what is pending.",
});

const TOC: TocItem[] = [
  { id: "tiers", title: "Two tiers" },
  { id: "public", title: "Public benchmarks", depth: 3 },
  { id: "layers", title: "Internal evals: four layers" },
  { id: "l2", title: "L2 component evals" },
  { id: "l3", title: "L3 task suites" },
  { id: "graders", title: "Graders", depth: 3 },
  { id: "splits", title: "Split discipline", depth: 3 },
  { id: "sanity", title: "Sanity runs" },
  { id: "statistics", title: "Statistics" },
  { id: "provenance", title: "Provenance" },
  { id: "reproduce", title: "Reproduce" },
  { id: "pending", title: "What is pending" },
  { id: "honesty", title: "Honesty rules" },
];

export default function Page() {
  return (
    <DocPage
      path="/docs/evals"
      title="Evals"
      source="site/src/app/docs/evals/page.tsx"
      toc={TOC}
      lead={
        <>
          Every published number comes with the command that reproduces it, and no number is shown before a real run exists. Headline results
          will come from public benchmarks, none of which has been run yet. What exists today is internal engineering: measured component
          evals, validated graders, and live-model task scores that are still pending.
        </>
      }
    >
      <Callout title="Status">
        <p>
          No live-model run has been made and no public benchmark has been run. Every model entry in <C>evals/results/latest.json</C> is{" "}
          <strong>pending</strong>. The numbers on this page are internal component evals on hand-labelled fixtures and sanity runs that
          validate the graders. Results were exported on {day(evals.generated_at)} from commit <C>{shortSha(evals.provenance.git_sha)}</C>.
        </p>
      </Callout>

      <H2 id="tiers">Two tiers</H2>
      <Table
        head={["Tier", "What it is for", "State"]}
        rows={[
          [
            <span key="t" data-feature-status="planned">1. Public benchmarks</span>,
            "The headline numbers: how each harness does on trusted benchmarks other people also report on.",
            <Status key="s" kind="planned">Planned · no results</Status>,
          ],
          [
            "2. Internal evals (L1–L3)",
            "Engineering and regression tests: does each component do its job, do the graders work, does a crash ever lose work? Not marketed scores.",
            <Status key="s" kind="partial">Measured · live pending</Status>,
          ],
        ]}
      />
      <H3 id="public">Public benchmarks</H3>
      <P>
        Each harness will be measured on established public benchmarks, run through the same eval runner with full provenance. None has been
        run, so there are no numbers here, and none will be shown before a real run exists.
      </P>
      <PublicBenchmarksTable />
      <P>
        Our own suites are small and written by us, so they cannot stand in for these. They stay what they are: the tests that tell us a change
        broke something.
      </P>

      <H2 id="layers">Internal evals: four layers</H2>
      <Table
        head={["Layer", "Question", "State"]}
        rows={[
          ["L1 conformance", "Do TypeScript, Python and Rust behave identically, including across a crash and resume?", <Status key="s" kind="done">Built</Status>],
          ["L2 components", "Does each component do its job on labelled inputs?", <Status key="s" kind="done">Measured</Status>],
          ["L3 task suites", "Does each harness solve realistic tasks?", <Status key="s" kind="partial">Sanity only</Status>],
          [<span key="l" data-feature-status="planned">L4 model matrix (planned)</span>, "How do harness × model × strategy compare at scale?", <Status key="s" kind="planned" />],
        ]}
      />
      <P>
        The runner is TypeScript (<C>ts/src/evals/</C>) and drives the harnesses in-process, which lets it reuse scripted adapters, durable
        journals and crash injection. Suites, fixtures and results live in <C>evals/</C>.
      </P>

      <H2 id="l2">L2 component evals</H2>
      <P>
        Each component eval has a fixture file in <C>evals/components/</C> with a written <strong>label policy</strong>; the labels were written
        from that policy before the component ran, and fixtures were not adjusted afterwards to raise scores. &quot;Positive&quot; means the
        component flags something (rejects, denies, calls a pair a duplicate). The scorer reports precision, recall and accuracy with the raw
        confusion counts and a Wilson 95% CI on accuracy, and lists every miss with its reason.
      </P>
      <L2Table />
      <H3 id="crash-resume">durable.crash_resume</H3>
      <P>
        A scripted run of each harness is killed after every journal append and, for coding and triage, after every side effect (a file write,
        a shell command, a label, a comment), then resumed and compared with the uncrashed run. Research and multi-agent construct their own side
        effects internally, so only journal-position crashes are injected there.
      </P>
      <DurableTable />
      <P>
        This eval earns its keep as a regression test. Refreshed after the Phase 0 fixes, it caught a regression introduced while merging
        them: repro capsules stored probe timestamps and the environment probe swallowed simulated crashes, so triage recovered{" "}
        <Claim source="evals/README.md">0/138</Claim> crash points. It was fixed before these numbers were exported.
      </P>

      <H2 id="l3">L3 task suites</H2>
      <CodeBlock
        lang="text"
        title="evals/suites/<suite>/"
        code={`suite.json        id, version, harness, grader, defaults, expected models, not_built
CHANGELOG.md      any task, label or corpus change bumps the version and invalidates comparisons
tasks/<task>/
  task.json       id, split (dev | test), tags, harness input
  workspace/      the fixture repository (or a shared fixture directory)
  hidden/         hidden tests, labels or answer keys, and oracle.json; never shown to the harness`}
      />
      <Table
        head={["Suite", "Harness", "Tasks", "Grader"]}
        rows={evals.suites.map((s) => [
          <A key="s" href={`#suite-${s.id}`}>{s.id}</A>,
          s.harness,
          `${s.tasks} (dev ${s.splits.dev}, test ${s.splits.test})`,
          <C key="g">{s.grader}</C>,
        ])}
      />
      <H3 id="graders">Graders</H3>
      <P>In order of preference: execution, then structured match, then a judge.</P>
      <UL>
        <li>
          <C>exec</C> copies the final tree into a fresh directory without <C>.git</C> or <C>.harness</C>, adds the hidden tests and runs them. A
          run passes only if the command exits 0 and at least one hidden test ran with none failing.
        </li>
        <li>
          <C>match</C> compares labelled fields one by one, case-insensitively and with weights, and passes only if every labelled field matches.
        </li>
        <li>
          <C>research-facts</C> requires each required fact (a substring or a number) to appear in a paragraph that cites a claim whose quote
          re-verifies verbatim against the corpus, requires the citation gate to pass, and fails on forbidden assertions.
        </li>
      </UL>
      <P>
        All graders have unit tests in <C>ts/test/evals.test.ts</C>. One of them caught a grader bug: a hidden test file with no tests used to count
        as passing.
      </P>
      <H3 id="splits">Split discipline</H3>
      <P>
        Tune prompts and policies on <C>dev</C> only. <C>test</C> is for reporting. Tuning against <C>test</C> invalidates the suite version.
      </P>

      <H2 id="sanity">Sanity runs</H2>
      <P>
        Sanity runs validate the graders, not models. <C>--sanity oracle</C> drives every task with a scripted known-good trajectory from{" "}
        <C>hidden/oracle.json</C> and <Claim source="evals/README.md">must score 100%</Claim>. <C>--sanity null</C> uses a &quot;model&quot; that submits
        the emptiest schema-valid output straight away and <Claim source="evals/README.md">must score about 0%</Claim>. Both are marked{" "}
        <C>is_sanity</C> in the results and are never reported as model scores. Each suite below also lists the live-model runs it expects, all
        pending.
      </P>
      {evals.suites.map((s) => (
        <section key={s.id} aria-labelledby={`suite-${s.id}`}>
          <h3 id={`suite-${s.id}`} className="mt-8 font-mono text-[14px] font-medium">
            {s.id} <span className="text-subtle-foreground">v{s.version}</span>
          </h3>
          <SuiteTable id={s.id} />
        </section>
      ))}

      <H2 id="statistics">Statistics</H2>
      <UL>
        <li>
          <strong>Pass rate</strong> is passes divided by tasks × trials, reported with a Wilson 95% CI.
        </li>
        <li>
          With <C>--trials N</C> above 1, <strong>pass@k</strong> uses the unbiased estimator 1 − C(n−c, k) / C(n, k), and <strong>pass^k</strong>{" "}
          (reliability: all k trials pass) uses C(c, k) / C(n, k). Both are averaged over tasks for k in 1, 2, 3, 5, 10 with k ≤ N. A k larger than
          the number of trials gives <C>null</C>, never a guess.
        </li>
        <li>
          <strong>Trajectory metrics</strong> (steps, tool calls and errors, denials, failed gates) come from the durable journals, never from the
          harness&apos;s own report. Token counts come from journaled model usage; scripted runs report none, so sanity results carry{" "}
          <C>tokens: null</C>.
        </li>
        <li>
          <strong>Cost</strong> uses the dated prices in <C>capabilities/anthropic.json</C>. A price the source does not state stays{" "}
          <C>null</C>, and so does any cost that needs it.
        </li>
      </UL>
      <Planned title="Planned: more statistics">
        <p>A task-level bootstrap and paired bootstrap comparisons between models are designed (doc 06) and not built.</p>
      </Planned>

      <H2 id="provenance">Provenance</H2>
      <P>
        Every result records the git sha and dirty flag, the spec version, the suite version, the harness and its version, the model and adapter,
        the date, the Node version and platform, one seed per trial and the command that reproduces it. Model APIs cannot be seeded, so the seeds
        only label independent trials. Run directories with full workspaces and journals are written to <C>evals/results/runs/</C>, which is not
        committed; re-run the recorded command to regenerate them.
      </P>

      <H2 id="reproduce">Reproduce</H2>
      <P>From the root of a checkout (after <C>cd ts &amp;&amp; pnpm install</C>). <C>harnesskit eval …</C> is the same CLI.</P>
      <CodeBlock
        code={`node ts/src/evals/cli.ts list
node ts/src/evals/cli.ts components                         # L2
node ts/src/evals/cli.ts run coding-tasks --sanity oracle    # must pass every task
node ts/src/evals/cli.ts run coding-tasks --sanity null      # must pass none
node ts/src/evals/cli.ts report                             # render evals/results/latest.json
node ts/src/evals/cli.ts export                             # rewrite evals/results/latest.json

# live (needs ANTHROPIC_API_KEY; bills your account)
node ts/src/evals/cli.ts run coding-tasks --model anthropic:claude-sonnet-5-5 --trials 5 --split test --json \\
  --cassette cassettes --cassette-mode record --max-cost-usd 20`}
      />
      <P>
        Exit codes: <C>0</C> when everything ran (even if tasks failed), <C>2</C> for a usage error (an unknown suite, <C>--model</C> without a key,
        a provider other than Anthropic), <C>1</C> for an internal error. <C>--max-cost-usd</C> only stops between runs.
      </P>

      <H2 id="pending">What is pending</H2>
      <P>
        Every live-model entry: two models for each of the four suites, each with its exact command in the tables above and on{" "}
        <A href="/benchmarks">Benchmarks</A>.
      </P>
      <Planned title={`Not built (from ${"evals/results/latest.json"})`}>
        <ul className="list-disc space-y-1.5 pl-5">
          {evals.not_built.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      </Planned>
      <P>
        <A href="/docs/guides/write-an-eval-task">Write an eval task</A> shows how to add a task with its oracle.
      </P>

      <H2 id="honesty">Honesty rules</H2>
      <UL>
        {evals.honesty.map((h) => (
          <li key={h}>{h}</li>
        ))}
      </UL>
    </DocPage>
  );
}
