import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, CodeBlock, H2, P, Planned, Status, Table, UL } from "@/components/docs/prose";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/concepts/memory",
  title: "Memory",
  description:
    "What HarnessKit remembers today (the run journal and the journaled case file, within one run) and what is only designed: the M2–M5 tiers for project knowledge and cross-run recall.",
});

const TOC = [
  { id: "short-answer", title: "The short answer" },
  { id: "tiers", title: "The tiers" },
  { id: "case-file", title: "The case file" },
  { id: "across-runs", title: "What carries across runs today" },
  { id: "planned", title: "What is planned" },
];

export default function Page() {
  return (
    <DocPage
      path="/docs/concepts/memory"
      title="Memory"
      source="site/src/app/docs/concepts/memory/page.tsx"
      toc={TOC}
      lead={
        <>
          In HarnessKit, memory means one precise thing: knowledge that must outlive a context window, a run or a project, stored with
          provenance and versioned so runs stay reproducible. Most of that is designed, not built. This page says exactly which part exists.
        </>
      }
    >
      <H2 id="short-answer">The short answer</H2>
      <Callout tone="warn">
        <p>
          A harness remembers everything <strong>within one run</strong>: the journal records every step and the case file holds the run&apos;s
          structured state, both on disk and both survive crashes. Nothing is remembered <strong>across runs</strong> by HarnessKit itself, apart
          from what the harnesses leave in your repository and tracker (commits, repro capsules, labels and comments).
        </p>
      </Callout>

      <H2 id="tiers">The tiers</H2>
      <P>Design doc 13 splits memory into six tiers by lifetime. Only the first two exist:</P>
      <Table
        head={["Tier", "What", "Lifetime", "State"]}
        rows={[
          ["M0", "Working context: the request sent to the model", "One model call", <Status key="s" kind="done">Exists</Status>],
          ["M1", "Run state: the case file, derived from the journal", "One run", <Status key="s" kind="done">Exists</Status>],
          ["M2", "Task and project progress files in the repo", "Across sessions of one task", <Status key="s" kind="planned" />],
          ["M3", "Reviewed project knowledge (playbooks, glossaries, rubrics)", "Long-lived", <Status key="s" kind="planned" />],
          ["M4", "Organisational recall in an indexed store", "Long-lived, with expiry", <Status key="s" kind="planned" />],
          ["M5", "Procedural memory turned into code: checks, lint rules, tests", "Until removed", <Status key="s" kind="planned" />],
        ]}
      />
      <P>
        M0 is the context window, not memory in this sense. M1 is persisted by <A href="/docs/concepts/durable-execution">durable execution</A>,
        not by a separate memory component.
      </P>

      <H2 id="case-file">The case file</H2>
      <P>
        Every harness keeps a <strong>case file</strong>: the run&apos;s structured state, written to <C>.harness/runs/&lt;id&gt;/case.json</C>.
        Each update is also a <C>case.updated</C> journal event, so the case file can always be rebuilt from the journal, including after a crash.
        Phases do not pass long transcripts to each other; they pass the case file&apos;s fields (the intake, the spec, the localisation, the
        claim graph, the triage decision).
      </P>
      <CodeBlock
        lang="console"
        title="The quickstart run's case file"
        code={`$ harnesskit runs show coding-29 --cwd ../calc
…
  case file  .harness/runs/coding-29d649399f98/case.json
  fields     baseline, commands, implementation, intake, localization, profile, result, reviews, spec, task`}
      />
      <Table
        head={["Harness", "Case file holds"]}
        rows={[
          ["Coding", "Intake, detected commands, test baseline, spec, localisation, implementation attempts, reviews, result and commits"],
          ["Bug Triage", "Fingerprint, enrichment, duplicate candidates, repro status and capsule, observability findings, root cause, the decision and actions"],
          ["Deep Research", "Scope and tier, plan, waves, the verified claim graph and the report"],
          ["Multi-Agent", "The task DAG, each attempt's result, merged and dropped tasks, the supervisor log and final acceptance"],
        ]}
      />
      <P>
        <C>harnesskit runs show &lt;id&gt; --json</C> returns the case file next to the events.
      </P>

      <H2 id="across-runs">What carries across runs today</H2>
      <UL>
        <li>
          <strong>Your repository.</strong> The Coding Agent commits a failing test before the fix, with a <C>Harness-Run</C> marker in each commit
          body. The next run sees them as ordinary history.
        </li>
        <li>
          <strong>Repro capsules.</strong> Bug Triage leaves <C>.harness/capsules/&lt;issue&gt;/</C>, which <C>harnesskit repro run</C> can re-run
          later. See <A href="/docs/concepts/sandbox-and-environments#capsules">Repro capsules</A>.
        </li>
        <li>
          <strong>The tracker.</strong> Bug Triage reads existing issues to find duplicates and writes labels and a comment. That is your tracker,
          not a HarnessKit store.
        </li>
        <li>
          <strong>Old journals.</strong> They stay in <C>.harness/runs/</C> and can be replayed, but no harness reads another run&apos;s journal.
        </li>
      </UL>

      <H2 id="planned">What is planned</H2>
      <Planned title="Planned: the memory layer (M2–M5)">
        <p>
          Design doc 13 describes a memory layer with a gated <strong>write path</strong> (a distiller proposes lessons from verified runs only;
          mechanical lessons become checks, judgement calls become reviewed notes, recall items become index entries; secrets are rejected;
          nothing is written silently), a <strong>read path</strong> that opens a pinned, read-only memory snapshot at the start of each run and
          retrieves under a token budget, a blackboard for multi-agent runs, poisoning and privacy controls, and memory evals. None of it is built,
          and the <code>memory.read</code> and <code>memory.write</code> event types are reserved but never emitted.
        </p>
        <p>
          The design keeps most durable knowledge as reviewable files in the repository (M2, M3, M5); only the M4 recall tier needs a database.
        </p>
      </Planned>
    </DocPage>
  );
}
