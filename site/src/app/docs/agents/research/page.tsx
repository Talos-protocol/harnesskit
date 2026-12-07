import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, CodeBlock, H2, H3, P, Planned, Table, UL } from "@/components/docs/prose";
import { RegistryItemSummary } from "@/components/docs/registry-item";
import { PublicBenchmarksTable } from "@/components/evals/public-benchmarks";
import { L2Table, SuiteTable } from "@/components/evals/tables";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/agents/research",
  title: "Deep Research",
  description:
    "The Deep Research harness: effort tiers, a research plan, waves with gap analysis, a claim graph built only from verbatim quotes, and a citation gate. It reads a recorded source corpus.",
});

const TOC = [
  { id: "overview", title: "Overview" },
  { id: "sources", title: "Sources" },
  { id: "phases", title: "Phases" },
  { id: "tiers", title: "Effort tiers and profiles" },
  { id: "gates", title: "Gates" },
  { id: "guarantees", title: "What it guarantees" },
  { id: "usage", title: "CLI usage" },
  { id: "registry-item", title: "Registry item" },
  { id: "evals", title: "Evals and results" },
  { id: "limitations", title: "Known limitations" },
];

export default function Page() {
  return (
    <DocPage
      path="/docs/agents/research"
      title="Deep Research"
      source="site/src/app/docs/agents/research/page.tsx"
      toc={TOC}
      lead={
        <>
          Answers a question with a cited report. Grounding is enforced in code: a claim enters the report&apos;s claim graph only if its quotes
          appear verbatim in sources the researcher actually fetched and share enough terms with the claim, and the report may cite nothing
          else.
        </>
      }
    >
      <H2 id="overview">Overview</H2>
      <P>
        <C>ts/src/harnesses/research/</C> (registry item <C>research-harness</C>): scope → plan → research waves (researchers → verified claims →
        gap analysis) → write → citation gate → render. The run writes <C>report.md</C> into its run directory.
      </P>

      <H2 id="sources">Sources</H2>
      <P>
        Researchers use two tools, <C>web_search</C> and <C>web_fetch</C>, but both go through a <C>SourceProvider</C> interface.{" "}
        <C>FixtureSources</C> serves a recorded corpus from a JSON file of documents (url, title, text, source type, publisher), so runs are
        deterministic and replayable. <C>WebSourceProvider</C> searches the live web through the first provider in <C>search.order</C> whose key
        is set (Brave, Tavily, Exa or SearXNG) and fetches pages itself over http(s) only, refusing private, loopback and link-local addresses,
        redirects included. In host mode with no search key, the host searches and hands results in with <C>sources_add</C>. Fetched text is
        treated as untrusted data either way.
      </P>
      <Planned title="Not yet live-verified">
        <p>
          The web providers are tested offline against mocked search APIs and pages. They have not been run against the live services yet.
        </p>
      </Planned>

      <H2 id="phases">Phases</H2>
      <Table
        head={["Phase", "Model", "What happens"]}
        rows={[
          ["scope", "main", "Interprets the question, records assumptions and boundaries, and picks an effort tier."],
          ["plan", "main", "Breaks the question into sub-questions, each with boundaries and an angle."],
          [<>research.w<em>n</em>.<em>q</em></>, "worker", "One researcher per sub-question per wave. Each finding must carry one to three verbatim quotes with their URLs; findings without exact quotes are discarded."],
          ["claims.verify", "code", "Re-fetches every quoted source, checks each quote verbatim (up to case, whitespace and typography) and checks that the quotes are relevant to the claim. Verified findings become claims c1, c2, …; the rest are logged as rejected."],
          [<>gaps.w<em>n</em></>, "main", "Between waves: looks for unanswered sub-questions, single-source claims and contradictions, and proposes the next wave or declares saturation."],
          ["write", "main", "Writes the Markdown report from the verified claims only, with claim markers on factual sentences, contradictions surfaced and open questions listed."],
          ["render", "code", "Adds the claims index and a bibliography of the cited sources."],
        ]}
      />

      <H2 id="tiers">Effort tiers and profiles</H2>
      <Table
        head={["Tier", "Researchers", "Waves", "Tool calls per researcher"]}
        rows={[
          ["lookup", "1", "1", "8"],
          ["comparison", "3", "1", "14"],
          ["survey", "5", "2", "14"],
          ["investigation", "8", "3", "16"],
        ]}
      />
      <P>
        The scope phase picks the tier. The <C>fast</C> profile forces <C>lookup</C>; <C>standard</C> caps <C>investigation</C> at{" "}
        <C>survey</C>; <C>elite</C> allows all four. Researchers in a wave run one after another, not in parallel.
      </P>

      <H2 id="gates">Gates</H2>
      <H3 id="claim-verification">Claim verification</H3>
      <P>
        <C>verifyEvidence</C> (<C>ts/src/harnesses/research/index.ts</C>) accepts a finding only if both checks pass:
      </P>
      <UL>
        <li>
          <strong>Verbatim.</strong> Every quote appears in the source it names, and the source exists in the corpus. Before comparing, case,
          runs of whitespace and typography are normalised: curly quotes, en and em dashes and the spacing around them, non-breaking and
          zero-width characters, the ellipsis character, wrapping quote marks and trailing punctuation. Letters and digits are never changed, so a
          changed, added or removed word still fails, and so does a <C>...</C> splice the source does not contain. Empty quotes are rejected.
        </li>
        <li>
          <strong>Relevant.</strong> A lexical floor against the claim text: if the claim names numbers or named entities, at least one must
          appear in the quotes, and at least two of the claim&apos;s distinct content terms must appear. It rejects a real quote attached to an
          unrelated claim. It is a floor, not entailment.
        </li>
      </UL>
      <H3 id="citation-gate">Citation gate</H3>
      <P>
        Every claim marker in the report must name a verified claim, and every paragraph that contains a number must carry at least one marker.
        On failure the problems go back to the writer, up to three attempts.
      </P>

      <H2 id="guarantees">What it guarantees</H2>
      <UL>
        <li>Every cited claim has quotes that appear verbatim in a fetched source and share the claim&apos;s key terms.</li>
        <li>The report cites no claim outside the verified graph.</li>
        <li>Each run is replayable offline: the sources are recorded and the model calls are journaled.</li>
      </UL>
      <P>
        It does not guarantee that a quote supports its claim. The verifier checks that the words exist in the source and overlap with the
        claim, not that they mean what the claim says.
      </P>

      <H2 id="usage">CLI usage</H2>
      <CodeBlock
        code={`harnesskit run research --question "..." --sources corpus.json
harnesskit run research --repo ./notes --question "..." --sources corpus.json --profile elite`}
      />
      <P>
        <C>--repo</C> is the working directory for the run (default <C>.</C>); the report is written to the run directory. The{" "}
        <C>research-qa</C> suite&apos;s corpus, <C>evals/suites/research-qa/corpus/northwind.json</C>, is a working example of the corpus format.
      </P>

      <H2 id="registry-item">Registry item</H2>
      <RegistryItemSummary name="research-harness" />
      <CodeBlock code="harnesskit add research-harness" />

      <H2 id="evals">Evals and results</H2>
      <P>
        Headline numbers for this harness will come from public benchmarks. None has been run, so there are no results; the suite and component
        evals below are internal engineering and regression tests, not scores to compare by. See <A href="/docs/evals#tiers">two tiers</A>.
      </P>
      <PublicBenchmarksTable agents={["research"]} caption="Deep Research: public benchmarks (planned)" />
      <P>
        The <C>research-qa</C> suite has 7 questions over a recorded corpus (3 dev, 4 test). The <C>research-facts</C> grader requires each
        required fact to appear in a paragraph that cites a claim whose quote re-verifies against the corpus, requires the citation gate to pass,
        and fails the run if a forbidden assertion appears.
      </P>
      <SuiteTable id="research-qa" />
      <L2Table ids={["research.quote_fidelity", "research.claim_support"]} caption="Deep Research component evals" />
      <P>
        The quote-label row scores the verbatim check alone against its contract (is the quote in the source?). The claim-support row scores the
        full verifier, verbatim plus relevance floor, as a support check, which it only approximates.
      </P>

      <H2 id="limitations">Known limitations</H2>
      <UL>
        <li>
          <strong>Relevant is not the same as supporting.</strong> The lexical floor passes a quote that shares the claim&apos;s terms but does
          not support it: a quote about a different version, a fragment that leaves out a qualifier, or a claim that overgeneralises its quote.
          Catching those needs an entailment judge, which is not built.
        </li>
        <li>
          <strong>Verbatim means verbatim.</strong> Only typography is normalised. A quote that reformats a date or a number is rejected, by
          design.
        </li>
        <li>
          <strong>The citation gate is shallow.</strong> Only paragraphs containing digits must carry a marker; a factual paragraph without numbers
          can go uncited.
        </li>
        <li>
          <strong>No live sources</strong>, and researchers run sequentially.
        </li>
      </UL>
      <Planned title="Planned: an entailment judge and an answer-quality judge">
        <p>
          A model-judge entailment check for claim support is not built. Neither is an LLM judge for answer quality with a human-labelled
          calibration set: the research suite is graded only by required facts and citation re-verification.
        </p>
      </Planned>
      <Callout>
        <p>
          Limitations come from the <C>research.quote_fidelity</C> and <C>research.claim_support</C> component evals and <C>evals/README.md</C>; see{" "}
          <A href="/docs/evals">Evals</A>.
        </p>
      </Callout>
    </DocPage>
  );
}
