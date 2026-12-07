import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, CodeBlock, H2, H3, P, Planned, Table, UL } from "@/components/docs/prose";
import { RegistryItemSummary } from "@/components/docs/registry-item";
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
          appear verbatim in sources the researcher actually fetched, and the report may cite nothing else.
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
        Researchers use two tools, <C>web_search</C> and <C>web_fetch</C>, but both go through a <C>SourceProvider</C> interface. The provider that
        exists, <C>FixtureSources</C>, serves a recorded corpus from a JSON file of documents (url, title, text, source type, publisher), so runs
        are deterministic and replayable. Fetched text is treated as untrusted data.
      </P>
      <Planned title="Planned: live sources">
        <p>
          Live web search for research is not built. Until a live provider exists, the harness can only research the corpus you give it with{" "}
          <code>--sources</code>.
        </p>
      </Planned>

      <H2 id="phases">Phases</H2>
      <Table
        head={["Phase", "Model", "What happens"]}
        rows={[
          ["scope", "main", "Interprets the question, records assumptions and boundaries, and picks an effort tier."],
          ["plan", "main", "Breaks the question into sub-questions, each with boundaries and an angle."],
          [<>research.w<em>n</em>.<em>q</em></>, "worker", "One researcher per sub-question per wave. Each finding must carry one to three verbatim quotes with their URLs; findings without exact quotes are discarded."],
          ["claims.verify", "code", "Re-fetches every quoted source and checks each quote verbatim (whitespace-normalised). Verified findings become claims c1, c2, …; the rest are logged as rejected."],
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
      <P>A quote must exist, verbatim, in the source it names, and the source must exist in the corpus. Empty quotes are rejected.</P>
      <H3 id="citation-gate">Citation gate</H3>
      <P>
        Every claim marker in the report must name a verified claim, and every paragraph that contains a number must carry at least one marker.
        On failure the problems go back to the writer, up to three attempts.
      </P>

      <H2 id="guarantees">What it guarantees</H2>
      <UL>
        <li>Every cited claim has at least one quote that appears verbatim in a fetched source.</li>
        <li>The report cites no claim outside the verified graph.</li>
        <li>Each run is replayable offline: the sources are recorded and the model calls are journaled.</li>
      </UL>
      <P>
        It does not guarantee that a quote supports its claim. The verifier checks that the words exist in the source, not that they mean what
        the claim says.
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
        The <C>research-qa</C> suite has 7 questions over a recorded corpus (3 dev, 4 test). The <C>research-facts</C> grader requires each
        required fact to appear in a paragraph that cites a claim whose quote re-verifies against the corpus, requires the citation gate to pass,
        and fails the run if a forbidden assertion appears.
      </P>
      <SuiteTable id="research-qa" />
      <L2Table ids={["research.quote_verifier"]} caption="Deep Research component evals" />
      <P>
        The quote-label row scores the verifier against its own contract (is the quote in the source?). The claim-support row scores it as a
        support check, which it does not claim to be.
      </P>

      <H2 id="limitations">Known limitations</H2>
      <UL>
        <li>
          <strong>Verbatim but irrelevant quotes pass.</strong> The verifier never reads the claim, so a real quote attached to the wrong claim is
          accepted. Entailment is left to the model.
        </li>
        <li>
          <strong>Too strict on typography.</strong> Differences in case, curly quotes or dashes make a faithful quote fail.
        </li>
        <li>
          <strong>The citation gate is shallow.</strong> Only paragraphs containing digits must carry a marker; a factual paragraph without numbers
          can go uncited.
        </li>
        <li>
          <strong>No live sources</strong>, and researchers run sequentially.
        </li>
      </UL>
      <Planned title="Planned: an answer-quality judge">
        <p>
          The research suite is graded only by required facts and citation re-verification. An LLM judge for answer quality and claim support,
          with a human-labelled calibration set, is not built.
        </p>
      </Planned>
      <Callout>
        <p>
          Limitations come from the <C>research.quote_verifier</C> component eval and <C>evals/README.md</C>; see{" "}
          <A href="/docs/evals">Evals</A>.
        </p>
      </Callout>
    </DocPage>
  );
}
