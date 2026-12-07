import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, CodeBlock, H2, H3, P, Planned, Table, UL } from "@/components/docs/prose";
import { RegistryItemSummary } from "@/components/docs/registry-item";
import { L2Table, SuiteTable } from "@/components/evals/tables";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/agents/triage",
  title: "Bug Triage",
  description:
    "The Bug Triage harness: fingerprinting, deduplication, a gated sandbox reproduction with a repro capsule, on-demand observability, root cause, a grounding gate for impact numbers, and tracker actions.",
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
          ["intake", "code", "Fingerprints the issue (normalised error message, stack frames) and extracts anchors such as trace ids."],
          ["enrich", "code", "Finds owners from CODEOWNERS and recent git history for the files in the stack trace."],
          ["dedupe", "code + model (worker)", "Scores existing and won't-fix issues by similarity, keeps the top three above 0.25, and asks the worker model whether each shares the root cause. A same-root-cause verdict needs evidence."],
          ["reproduce", "model", <>Writes a reproduction under <C>.harness/capsules/&lt;issue&gt;/</C> only, then the repro gate runs it.</>],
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

      <H2 id="gates">Gates</H2>
      <H3 id="repro-gate">Repro gate</H3>
      <P>
        The reproduction command runs three times in the sandbox and must fail every time with the expected signature in its output. Only then
        is a <A href="/docs/concepts/sandbox-and-environments#capsules">repro capsule</A> written, which <C>harnesskit repro run</C> can re-run
        later.
      </P>
      <H3 id="grounding-gate">Grounding gate</H3>
      <P>
        Every impact number in the decision must cite a <C>query_id</C> (the durable key of an observability query) and must equal a number in
        that query&apos;s recorded result. Otherwise the model gets the list of ungrounded numbers and tries again, up to three attempts; then the
        run fails. A triage comment cannot contain an error rate the harness never measured.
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
        <li>Impact numbers in the decision match recorded query results exactly.</li>
        <li>Each issue gets at most one comment per run, even across crashes.</li>
        <li>The reproduce phase cannot modify the code under investigation through the code tools.</li>
      </UL>

      <H2 id="usage">CLI usage</H2>
      <CodeBlock
        code={`harnesskit run triage --repo . --issue issue.json --tracker tracker.json
harnesskit run triage --repo . --issue issue.json --tracker tracker.json --observability obs.json
harnesskit repro run 42`}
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
          <strong>Dedup collisions.</strong> Two different issues can get an identical fingerprint: generic errors without stack frames, or the same
          frames with a different variable. At the 0.9 threshold these become false automatic duplicates. Paraphrased reports without traces are
          missed.
        </li>
        <li>
          <strong>Grounding gate rounding and attribution.</strong> The gate requires exact equality, so it rejects faithful rounding, percentage
          conversion and nested values. It checks that a number appears in the cited result, not that it is the right field, so a real number
          cited as the wrong metric passes.
        </li>
        <li>
          <strong>Comments and impact are not graded.</strong> The suite grades the decision fields; the posted comment text is not graded, and the
          labels come from a single labeller.
        </li>
        <li>
          <strong>Repro capsules</strong> pin only the command and signature, not the environment. See{" "}
          <A href="/docs/concepts/sandbox-and-environments#planned">Sandbox and environments</A>.
        </li>
      </UL>
    </DocPage>
  );
}
