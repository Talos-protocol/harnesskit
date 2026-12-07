import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, Claim, CodeBlock, H2, H3, P, Planned, Table, UL } from "@/components/docs/prose";
import { RegistryItemSummary } from "@/components/docs/registry-item";
import { PublicBenchmarksTable } from "@/components/evals/public-benchmarks";
import { L2Table, SuiteTable } from "@/components/evals/tables";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/agents/triage",
  title: "Bug Triage",
  description:
    "The Bug Triage harness: fingerprinting, text-aware deduplication, a gated sandbox reproduction with a repro capsule that records its environment, on-demand observability, root cause, a pointer-based grounding gate for impact numbers, and tracker actions.",
});

const TOC = [
  { id: "overview", title: "Overview" },
  { id: "phases", title: "Phases" },
  { id: "gates", title: "Gates" },
  { id: "policy", title: "Decision policy and actions" },
  { id: "guarantees", title: "What it guarantees" },
  { id: "usage", title: "CLI usage" },
  { id: "registry-item", title: "Registry item" },
  { id: "evals", title: "Evals and results" },
  { id: "limitations", title: "Known limitations" },
];

export default function Page() {
  return (
    <DocPage
      path="/docs/agents/triage"
      title="Bug Triage"
      source="site/src/app/docs/agents/triage/page.tsx"
      toc={TOC}
      lead={
        <>
          Takes a new issue to a labelled, commented, evidence-backed triage decision. It is mostly a workflow: code does the fingerprinting,
          searching, gating and acting, and the model is used only where judgement is needed.
        </>
      }
    >
      <H2 id="overview">Overview</H2>
      <P>
        <C>ts/src/harnesses/triage/</C> (registry item <C>triage-harness</C>): intake → enrich → dedupe → reproduce ‖ observe → root cause →
        classify → grounding gate → decide and act. The issue text is wrapped as untrusted input in every prompt.
      </P>

      <H2 id="phases">Phases</H2>
      <Table
        head={["Phase", "Kind", "What happens"]}
        rows={[
          ["intake", "code", "Fingerprints the issue (error type, a message template that keeps the quoted identifier naming what broke, in-app stack frames) and extracts anchors such as trace ids and release versions."],
          ["enrich", "code", "Finds owners from CODEOWNERS and recent git history for the files in the stack trace."],
          ["dedupe", "code + model (worker)", "Scores existing and won't-fix issues by similarity, keeps the top three above 0.25, and asks the worker model whether each shares the root cause. A same-root-cause verdict needs evidence."],
          ["reproduce", "model", <>Writes a reproduction under <C>.harness/capsules/&lt;issue&gt;/</C> only (with the code tools or the shell), then the repro gate runs it.</>],
          ["observe", "model, on demand", <>Runs only when triggered: the bug did not reproduce, the report has trace ids, it describes latency or an outage, or it came from an alert. Read-only tools <C>obs_metrics_query</C>, <C>obs_logs_search</C> and <C>obs_changes</C> return summaries (baselines, change points, clusters), never raw series.</>],
          ["root_cause", "model, read-only tools", "Up to three ranked hypotheses, each with a mechanism and a prediction."],
          ["classify", "model", <>Submits the decision (<C>submit_decision</C>): category, state, severity, component, owner, duplicate, confidences and impact metrics with the query each came from.</>],
          ["act", "code", "Applies the decision policy, sets labels, posts one comment and records escalations that need a human."],
        ]}
      />
      <P>
        The <C>fast</C> profile skips model deduplication, reproduction, observation and root cause. <C>elite</C> raises the observation query
        budget.
      </P>
      <H3 id="similarity">Duplicate scoring</H3>
      <P>
        Similarity is computed in code (<C>ts/src/harnesses/triage/fingerprint.ts</C>), without embeddings. Two issues with the same exact
        fingerprint <Claim source="docs/design/05-harnesses/bug-triage.md">score 1</Claim>; that hash exists only when the issue has at least one in-app stack frame, because a generic error without frames is
        not specific enough. Otherwise the score is a weighted mean over the signals both issues actually have:
      </P>
      <UL>
        <li>
          <strong>frames</strong> (0.45): top-weighted overlap of in-app frames, with partial credit for a renamed function;
        </li>
        <li>
          <strong>error</strong> (0.25): error type and message template. The same message shape about a different identifier (
          <C>reading &apos;total&apos;</C> vs <C>reading &apos;name&apos;</C>) counts against a match;
        </li>
        <li>
          <strong>text</strong> (0.3): TF-IDF cosine over the tracker&apos;s issues, so a report without a stack trace is scored on its text
          alone instead of being diluted by signals it cannot have.
        </li>
      </UL>
      <P>
        A shared trace id raises the score sharply and a shared release version a little. Without frame overlap or a shared trace id the{" "}
        <Claim source="docs/design/05-harnesses/bug-triage.md">score is capped at 0.8</Claim>, so text alone never reaches the 0.9 auto-duplicate threshold. The worker model adjudicates every candidate.
      </P>

      <H2 id="gates">Gates</H2>
      <H3 id="repro-gate">Repro gate</H3>
      <P>
        The reproduction command runs three times in the sandbox and must fail every time with the expected signature in its output. Only then
        is a <A href="/docs/concepts/sandbox-and-environments#capsules">repro capsule</A> written. It records the environment fingerprint it
        reproduced in, so <C>harnesskit repro run</C> can later tell a fix from environment drift.
      </P>
      <H3 id="grounding-gate">Grounding gate</H3>
      <P>
        Every impact number in the decision cites a <C>query_id</C> (the durable key of an observability query) and a <C>field</C>, a JSON
        pointer into that query&apos;s recorded result (<C>/current_mean</C>, <C>/templates/0/count</C>). The gate rejects the number when the
        query is unknown, the pointer does not resolve to a number, a name like <C>p95.current_mean</C> names a different key than the pointer, or
        the value does not match the number at the pointer.
      </P>
      <P>
        Matching allows float noise and rounding to the precision shown (within half a unit of the last decimal and at most <Claim source="docs/design/05-harnesses/bug-triage.md">5%</Claim> off, never to
        zero). The only unit conversion allowed is ratio to percent (<C>0.098</C> as <C>9.8</C> with unit <C>percent</C>). Because the number
        must sit at the field it names, a real number reported as the wrong metric (the baseline as the current value) fails. On failure the
        model gets the problems and the result&apos;s numeric pointers and tries again, up to three attempts; then the run fails.
      </P>

      <H2 id="policy">Decision policy and actions</H2>
      <UL>
        <li>
          Severity and component labels are applied only with confidence of at least 0.8; a duplicate is closed automatically only at a similarity
          of at least 0.9.
        </li>
        <li>
          <C>ready-for-agent</C> requires a reproduced bug and a root cause with confidence of at least 0.7; otherwise it becomes{" "}
          <C>ready-for-human</C>.
        </li>
        <li>Labels are set as a full set (idempotent). The comment is an external effect with a reconcile probe, so it is never posted twice.</li>
        <li>
          <C>s0</C> and <C>s1</C> escalations are never automatic: the harness journals <C>approval.requested</C> and lists them as pending for a
          human.
        </li>
      </UL>
      <Planned title="Planned: approvals">
        <p>
          Approval signals are not built, so a pending escalation is recorded in the case file and the comment, and acted on by a person outside
          HarnessKit.
        </p>
      </Planned>

      <H2 id="guarantees">What it guarantees</H2>
      <UL>
        <li>&quot;Reproduced&quot; means the repro gate passed three times out of three, and a capsule exists.</li>
        <li>Each impact number in the decision matches the recorded query result at the field it cites, up to the rounding it shows.</li>
        <li>Each issue gets at most one comment per run, even across crashes.</li>
        <li>
          The reproduce phase cannot modify the code under investigation through the code tools, or through shell writes the analyzer can
          place.
        </li>
        <li>Every capsule records the environment it reproduced in.</li>
      </UL>

      <H2 id="usage">CLI usage</H2>
      <CodeBlock
        code={`harnesskit run triage --repo . --issue issue.json --tracker tracker.json
harnesskit run triage --repo . --issue issue.json --tracker tracker.json --observability obs.json
harnesskit run triage --repo . --issue issue.json --tracker tracker.json --image node:24-alpine
harnesskit repro run 42
harnesskit repro run 42 --at-recorded`}
      />
      <P>
        <C>--issue</C> is a JSON object with at least <C>id</C> and <C>title</C>. <C>--tracker</C> is a local tracker file,{" "}
        <C>{"{issues: [...], comments: [...]}"}</C>; the harness writes labels and its comment into it. <C>--observability</C> is a fixture with
        recorded metrics, logs and changes. <A href="/docs/guides/triage-with-observability">Triage with observability</A> walks through one.
      </P>
      <Callout title="Trackers">
        <p>
          The harness talks to an <C>IssueTracker</C> interface. The only implementation is the local JSON tracker; GitHub, Linear or Jira
          adapters would implement the same interface and are not built.
        </p>
      </Callout>

      <H2 id="registry-item">Registry item</H2>
      <RegistryItemSummary name="triage-harness" />
      <CodeBlock code="harnesskit add triage-harness" />

      <H2 id="evals">Evals and results</H2>
      <P>
        Headline numbers for this harness will come from public benchmarks. None has been run, so there are no results; the suite and component
        evals below are internal engineering and regression tests, not scores to compare by. See <A href="/docs/evals#tiers">two tiers</A>.
      </P>
      <PublicBenchmarksTable agents={["triage"]} caption="Bug Triage: public benchmarks (planned)" />
      <P>
        The <C>triage-labelled</C> suite has 8 issues against a small reporting service (3 dev, 5 test), each with code, a tracker of existing
        issues and, where relevant, recorded observability data. The <C>match</C> grader compares category, severity, component, state, owner and
        duplicate with human labels; a run passes only if every labelled field matches.
      </P>
      <SuiteTable id="triage-labelled" />
      <L2Table ids={["triage.grounding_gate", "triage.dedup_fingerprint"]} caption="Bug Triage component evals" />
      <P>
        For deduplication, only the 0.9 operating point acts without a model, so its precision is the safety number; pairs above 0.25 go to the
        model adjudicator.
      </P>

      <H2 id="limitations">Known limitations</H2>
      <UL>
        <li>
          <strong>Some duplicates are left to the model.</strong> At the 0.9 auto-duplicate threshold there are no false duplicates on the
          fixtures, but a duplicate with an extra wrapper frame, a renamed function, or no stack trace on either side stays below 0.9 and goes to
          the adjudicator (the last on purpose). At 0.25, issues with the same frames and a different variable or error, or with shared
          vocabulary, become false candidates, which the adjudicator has to reject.
        </li>
        <li>
          <strong>Impact metrics need a <C>field</C>.</strong> A number with a free-text name and no JSON pointer is rejected even when it is
          right; the model has to name the field it read.
        </li>
        <li>
          <strong>The capsule guard is best effort.</strong> The reproduce phase is protected by its guard and the shell analyzer only; there is
          no git-diff backstop for it, so a write the analyzer cannot place (an interpreter or a script) is not stopped.
        </li>
        <li>
          <strong>Environments are detected, not rebuilt.</strong> A capsule records where it reproduced, and <C>repro run</C> reports drift,
          but HarnessKit does not recreate the reporter&apos;s environment. If a bug needs a toolchain or OS you do not have, re-run triage where it
          exists (your devcontainer, a CI job).
        </li>
        <li>
          <strong>Comments are not graded.</strong> The suite grades the decision fields; the posted comment text is not graded, and the labels
          come from a single labeller.
        </li>
      </UL>
      <Callout>
        <p>
          These come from the <C>triage.grounding_gate</C> and <C>triage.dedup_fingerprint</C> component evals and <C>evals/README.md</C>; see{" "}
          <A href="/docs/evals">Evals</A>.
        </p>
      </Callout>
    </DocPage>
  );
}
