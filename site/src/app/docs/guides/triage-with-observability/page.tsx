import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, CodeBlock, H2, P, Planned, UL } from "@/components/docs/prose";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/guides/triage-with-observability",
  title: "Triage with observability",
  description:
    "Run Bug Triage against recorded metrics, logs and deploys: the observability fixture format, when the observe phase triggers, how the grounding gate checks impact numbers, and the decision it posts.",
});

const TOC = [
  { id: "fixture", title: "The observability fixture" },
  { id: "offline", title: "Watch it offline" },
  { id: "gate", title: "The grounding gate" },
  { id: "result", title: "The decision and the comment" },
  { id: "your-issue", title: "Triage your own issue" },
];

export default function Page() {
  return (
    <DocPage
      path="/docs/guides/triage-with-observability"
      title="Triage with observability"
      source="site/src/app/docs/guides/triage-with-observability/page.tsx"
      toc={TOC}
      lead={
        <>
          When a bug does not reproduce in the sandbox, or the report is about latency, an outage or an alert, Bug Triage looks at production
          signals. This guide runs it against a recorded latency regression and follows every number from the query to the comment.
        </>
      }
    >
      <H2 id="fixture">The observability fixture</H2>
      <P>
        The harness reads observability through a provider interface. The one implementation, <C>FixtureObservability</C>, serves a recorded
        JSON file with three keys: metric series, log lines and changes (deploys, flags, config). The <C>triage-labelled</C> eval suite ships one
        for a search latency regression:
      </P>
      <CodeBlock
        lang="json"
        title="evals/suites/triage-labelled/tasks/search-latency-regression/observability.json (excerpt)"
        code={`{
  "metrics": {
    "api.search.latency_p95_ms": [{ "t": "2026-12-01T00:00:00Z", "v": 212 }, …],
    "api.search.requests": […]
  },
  "logs": [{ "t": "2026-12-01T09:12:00Z", "level": "warn", "message": "slow query: SELECT * FROM users WHERE id = ? (38 ms) x 31", "service": "api" }],
  "changes": [{ "t": "2026-12-01T08:55:00Z", "kind": "deploy", "ref": "v2.4.0", "service": "api", "description": "search: attach owners to results" }]
}`}
      />
      <P>
        The model never sees raw series. Three read-only tools summarise them in code: <C>obs_metrics_query</C> (baseline, current mean, a single
        change point), <C>obs_logs_search</C> (clusters of matching lines with exemplars) and <C>obs_changes</C>. Every result carries a{" "}
        <C>query_id</C>, the durable key of the query.
      </P>

      <H2 id="offline">Watch it offline</H2>
      <P>
        No live triage run has been recorded, so the fastest way to see the whole path is the eval suite&apos;s oracle: a scripted, known-good
        trajectory for this task, run through the real harness with the real fixture, tracker and gates. From a checkout:
      </P>
      <CodeBlock
        lang="console"
        code={`$ harnesskit eval run triage-labelled --sanity oracle --task search-latency-regression
triage-labelled/search-latency-regression trial 1/1 (sanity:oracle) …
  → PASS score 1 outcome success
triage-labelled v0.1.0 · SANITY RUN (sanity:oracle) · validates graders, not a model score
…
run dir: evals/results/runs/<timestamp>-triage-labelled-sanity-oracle`}
      />
      <P>The run&apos;s journal sits in the task workspace inside that directory. Its timeline:</P>
      <CodeBlock
        lang="console"
        code={`$ harnesskit runs show evals/results/runs/<timestamp>-triage-labelled-sanity-oracle/tasks/search-latency-regression/t1/repo/.harness/runs/eval-search-latency-regression-t1
eval-search-latency-regression-t1  ✓ success
  harness  triage · 0.2.0 · profile standard
  totals   94 events · 4 phases · 7 steps · 7 tool calls · 0 tokens
  models   main scripted:oracle · worker scripted:oracle
  gates    ✓ grounding

   SEQ       T+  EVENT               DETAIL
     9     39ms  phase.started       reproduce
    15     60ms  tool.call           submit_repro {"reproduced":false,"command":"","files":[],"expected_signature":"…
    21     84ms  phase.started       observe
    27    107ms  tool.call           obs_metrics_query api.search.latency_p95_ms
    30    120ms  tool.result         { "query_id": "eval-search-latency-regression-t1:5", "query": { "tool": "obs_me…
    36    145ms  tool.call           obs_changes {"from":"2026-12-01T08:00:00Z","to":"2026-12-01T10:00:00Z"}
    45    178ms  tool.call           obs_logs_search "slow query"
    54    214ms  tool.call           submit_observation {"summary":"p95 rose from 212 ms to 1187 ms at 09:00; deploy…
    60    238ms  phase.started       root_cause
    72    284ms  phase.started       classify
    78    345ms  tool.call           submit_decision {"category":"bug","state":"ready-for-human","severity":"s1","co…
    83    365ms  verify.result       grounding pass
    90    397ms  approval.requested  {"action":"escalate","issue":"131","severity":"s1","policy":"escalations always…
    93    411ms  run.finished        success`}
      />
      <P>
        Observation was triggered because the issue did not reproduce and its text mentions latency and an alert. The query result the model saw
        for the latency metric:
      </P>
      <CodeBlock
        lang="json"
        title="tool.result, seq 30"
        code={`{
  "query_id": "eval-search-latency-regression-t1:5",
  "query": { "tool": "obs_metrics_query", "metric": "api.search.latency_p95_ms" },
  "result": {
    "points": 15, "from": "2026-12-01T00:00:00Z", "to": "2026-12-01T14:00:00Z",
    "min": 212, "max": 1187, "baseline_mean": 212, "current_mean": 1187,
    "change_point_at": "2026-12-01T09:00:00Z"
  }
}`}
      />

      <H2 id="gate">The grounding gate</H2>
      <P>
        Each impact metric in the decision names a <C>query_id</C> and a <C>field</C>, a JSON pointer into that query&apos;s recorded result,
        and the value must match the number at that pointer. The decision&apos;s metric:
      </P>
      <CodeBlock
        lang="json"
        title="case.json, decision.impact.metrics[0]"
        code={`{
  "name": "api.search.latency_p95_ms.current_mean",
  "value": 1187,
  "unit": "ms",
  "query_id": "eval-search-latency-regression-t1:5",
  "field": "/current_mean"
}`}
      />
      <P>
        <C>/current_mean</C> in the result of query <C>…:5</C> is <C>1187</C>, and the name&apos;s last segment agrees with the pointer, so the
        gate passes on the first attempt. Citing <C>1187</C> as <C>/baseline_mean</C> would fail, even though the number is in the result.
        Rounding to the precision shown is accepted, and a ratio may be given as a percent; any other unit must be the field&apos;s own. On a failure
        the model gets the problems and the result&apos;s numeric pointers back and tries again, up to three times.
      </P>
      <Callout title="What the gate does not check">
        <p>
          It checks numbers against recorded results, not the words around them: the summary and the rationale are the model&apos;s. A metric
          without a <C>field</C> is rejected even when its number is right. See the{" "}
          <A href="/docs/agents/triage#limitations">Bug Triage limitations</A>.
        </p>
      </Callout>

      <H2 id="result">The decision and the comment</H2>
      <CodeBlock
        lang="text"
        title="The comment written to the tracker"
        code={`_This triage was generated by AI (HarnessKit Bug Triage). A human can override any label._

**Triage (triaged):** bug, ready-for-human, severity s1, component api, suggested owner @api-team.
Not reproduced in the sandbox.
Impact: api.search.latency_p95_ms.current_mean 1187 ms (query eval-search-latency-regression-t1:5 /current_mean).
Likely cause: N+1 query: search() fetches each result's owner in a loop (src/api/search.js:6-8).

Rationale: SLO breach on a core endpoint; likely N+1 from v2.4.0. Needs a human: revert or batch the owner query.`}
      />
      <UL>
        <li>
          Labels set: <C>bug</C>, <C>component:api</C>, <C>ready-for-human</C>, <C>severity:s1</C>.
        </li>
        <li>
          Because the severity is <C>s1</C>, the harness journals <C>approval.requested</C> and records <C>escalate #131 as s1</C> as pending
          for a human. It does not page anyone.
        </li>
        <li>
          The comment carries the run&apos;s activity key as a marker, so a crash between posting and journaling cannot post it twice.
        </li>
      </UL>

      <H2 id="your-issue">Triage your own issue</H2>
      <P>A live run needs <C>ANTHROPIC_API_KEY</C> and three files:</P>
      <CodeBlock
        lang="json"
        title="issue.json"
        code={`{ "id": "131", "title": "[alert] /search p95 latency above SLO", "body": "…", "labels": [], "state": "open" }`}
      />
      <CodeBlock
        lang="json"
        title="tracker.json (existing issues; the harness writes labels and comments here)"
        code={`{ "issues": [ { "id": "101", "title": "…", "body": "…", "labels": ["bug"], "state": "open" } ], "comments": [] }`}
      />
      <CodeBlock code={`harnesskit run triage --repo . --issue issue.json --tracker tracker.json --observability obs.json`} />
      <P>
        <C>--repo</C> is the code the issue is about; it must contain whatever the reproduction needs. Owners come from its <C>CODEOWNERS</C>.
      </P>
      <Planned title="Planned: real backends">
        <p>
          Only the fixture provider and the local JSON tracker exist. Providers for real metrics and log backends, and tracker adapters for
          GitHub, Linear or Jira, would implement the same interfaces and are not built.
        </p>
      </Planned>
    </DocPage>
  );
}
