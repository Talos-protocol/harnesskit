import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, Claim, CodeBlock, H2, H3, OL, P, Planned, Table, UL } from "@/components/docs/prose";
import { component, src } from "@/lib/evals";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/concepts/durable-execution",
  title: "Durable execution",
  description:
    "How HarnessKit runs survive crashes: an append-only journal, positional replay, side-effect classes, reconcile probes, unknown-outcome suspension and exit codes 75 and 76.",
});

const TOC = [
  { id: "idea", title: "The idea" },
  { id: "journal", title: "The journal" },
  { id: "replay", title: "Positional replay" },
  { id: "effects", title: "Side-effect classes" },
  { id: "reconcile", title: "Reconcile and unknown outcomes", depth: 3 as const },
  { id: "rules", title: "Rules for orchestration code" },
  { id: "exit-codes", title: "Exit codes and run statuses" },
  { id: "evidence", title: "How it is tested" },
  { id: "limits", title: "Limits today" },
];

export default function Page() {
  const crash = component("durable.crash_resume");
  const all = crash.result.metrics.all as { positions: number; recovered: number; trajectory_identical: number; after_append: { positions: number }; after_effect: { positions: number } };
  return (
    <DocPage
      path="/docs/concepts/durable-execution"
      title="Durable execution"
      source="site/src/app/docs/concepts/durable-execution/page.tsx"
      toc={TOC}
      lead={
        <>
          Agent runs are long, expensive and full of side effects. When a process dies, a run must continue from where it was, without paying
          for model calls twice and without repeating side effects. HarnessKit does this by journaling: the same model durable workflow engines
          use, built on the run&apos;s own event log.
        </>
      }
    >
      <H2 id="idea">The idea</H2>
      <OL>
        <li>
          Every interaction with the outside world (a model call, a tool call, a shell command, a git commit, a tracker write) is an{" "}
          <strong>activity</strong>. Its result is written to the journal before the harness code continues.
        </li>
        <li>
          On resume, the harness code runs again from the top. Each activity is matched to its journal entry by position and{" "}
          <strong>returns the recorded result</strong> instead of running again.
        </li>
        <li>When replay reaches the first activity with no recorded result, execution becomes live again.</li>
      </OL>
      <P>
        Cassette replay and crash recovery are the same mechanism seen from two sides: both return recorded results instead of calling out.
      </P>

      <H2 id="journal">The journal</H2>
      <P>
        Each run has one append-only file, <C>.harness/runs/&lt;run-id&gt;/journal.jsonl</C>, in the repository the run works on. Every append
        is <C>fsync</C>&apos;d before the runtime continues. A torn final line means the process died mid-write, so that event never happened.
        Here is one model call from the quickstart run, as an activity:
      </P>
      <CodeBlock
        lang="json"
        title="journal.jsonl (two lines, long fields trimmed)"
        code={`{"seq":46,"type":"activity.started","data":{"name":"model.call","key":"coding-29d649399f98:11","input_hash":"62cad679…","effect":"pure"}}
{"seq":47,"type":"activity.completed","data":{"key":"coding-29d649399f98:11","result":{"message":{"parts":[{"id":"s2","input":{"content":"x","path":"src/hack.js"},"name":"code_create","type":"tool_call"}],"role":"assistant"},"model":"scripted:test","stop":"tool_use","usage":{"input_tokens":100,"output_tokens":20}}}}`}
      />
      <P>
        The <C>key</C> is the activity&apos;s idempotency key, <C>&lt;run_id&gt;:&lt;activity index&gt;</C>. Next to the journal the run keeps{" "}
        <C>case.json</C> (the <A href="/docs/concepts/memory#case-file">case file</A>, rebuilt from <C>case.updated</C> events) and, for runs the CLI
        started, <C>invocation.json</C>, which <C>harnesskit runs resume</C> repeats.
      </P>
      <Callout>
        <p>
          Design doc 12 describes a SQLite or Postgres journal behind an executor interface. What exists is the <strong>inline</strong> executor
          with a JSONL file per run (<C>ts/src/durable/journal.ts</C>).
        </p>
      </Callout>

      <H2 id="replay">Positional replay</H2>
      <P>
        <C>DurableContext</C> (<C>ts/src/durable/context.ts</C>) loads the journal when the run starts. While its cursor is inside recorded
        history, every event the code emits is compared with the journal at the same position, in canonical JSON. A mismatch throws a{" "}
        <C>NondeterminismError</C>: the code no longer does what it did when the journal was written, and replaying further would be
        unsafe. Activity results are read back rather than recomputed; a recorded <C>activity.failed</C> is re-thrown. Once the cursor passes
        the end of the journal, events are appended again.
      </P>
      <P>
        Because model calls are activities, a resumed run does not call the model for any step whose response was journaled. Only a call that
        was in flight when the process died is made again.
      </P>

      <H2 id="effects">Side-effect classes</H2>
      <P>
        Not every activity can be retried the same way. Each tool declares an <C>effect</C>, or gets one from its annotations:
      </P>
      <Table
        head={["Class", "Examples", "If the process dies mid-call"]}
        rows={[
          [<C key="c">pure</C>, <>Model calls, <C>code_view</C>, <C>code_search</C>, observability queries</>, "Re-run. A model call is re-billed only if its response was not journaled."],
          [<C key="c">sandbox</C>, <><C>code_edit</C>, <C>code_create</C>, <C>shell_run</C>, gates, commits</>, <>Re-run. The tools are written to tolerate it: <C>code_edit</C> recognises an edit that is already in the file, and commits first look for a commit carrying the run&apos;s marker.</>],
          [<C key="c">idempotent_external</C>, "Setting tracker labels", "Re-run with the same idempotency key; the target dedupes."],
          [<C key="c">external</C>, "Posting a tracker comment", <>Never blindly retried. Run the tool&apos;s <C>reconcile(key)</C> probe; if there is none, suspend.</>],
        ]}
      />

      <H3 id="reconcile">Reconcile and unknown outcomes</H3>
      <P>
        An <C>external</C> activity whose start is journaled but whose completion is not may or may not have happened. On resume the runtime
        calls the tool&apos;s <C>reconcile(key)</C>. Bug Triage, for example, embeds the key in the comment it posts, so reconcile can look for
        it: if the comment exists, its result is journaled as <C>activity.completed</C> with <C>reconciled: true</C> and nothing is posted twice.
      </P>
      <P>
        If the tool has no reconcile probe, the runtime cannot tell. It journals <C>run.suspended</C> with reason <C>unknown_outcome</C>, and the
        CLI exits with code <strong>76</strong>. A human must check whether the effect happened.
      </P>
      <Planned title="Planned: approval signals">
        <p>
          There is no way yet to tell a suspended run what the human found. Approval signals, durable timers and the queue executor with leases
          are designed (doc 12 §5–6) but not built, so resuming an unknown-outcome run suspends it again.
        </p>
      </Planned>

      <H2 id="rules">Rules for orchestration code</H2>
      <P>
        Replay only works if the harness code makes the same decisions given the same journal. Inside an activity anything goes, because it
        runs once and its result is recorded. Outside activities:
      </P>
      <UL>
        <li>
          do not read the clock; use <C>ctx.now()</C>, which is itself a journaled activity;
        </li>
        <li>do not call the network, the filesystem, subprocesses or a model SDK directly; wrap them in an activity;</li>
        <li>do not iterate in an unspecified order (sort keys);</li>
        <li>do not read environment variables or config mid-run.</li>
      </UL>
      <P>
        These rules are enforced by the determinism check at replay time, not by a linter. If you <A href="/docs/guides/customize-a-copied-harness">change a copied harness</A>, runs started with the old code may no longer resume.
      </P>

      <H2 id="exit-codes">Exit codes and run statuses</H2>
      <Table
        head={["Exit code", "Meaning"]}
        rows={[
          [<C key="c">0</C>, "The run succeeded."],
          [<C key="c">1</C>, "The run failed (a gate never passed) or errored."],
          [<C key="c">75</C>, <>The run crashed. Its journal is intact: <C>harnesskit runs resume &lt;id&gt;</C>.</>],
          [<C key="c">76</C>, "The run suspended on an external side effect with an unknown outcome."],
          [<C key="c">130</C>, "Interrupted with Ctrl-C. The run stays resumable."],
        ]}
      />
      <P>
        <C>harnesskit runs ls</C> derives each run&apos;s status from its journal: <C>success</C> or <C>failed</C> (a <C>run.finished</C> event),{" "}
        <C>suspended</C> (<C>run.suspended</C>), <C>errored</C> (the harness threw, for example on an API error, and the failure is journaled, so
        a resume would replay it: start a fresh run instead) and <C>incomplete</C> (the journal just stops: a crash, a kill, Ctrl-C, or a run still
        in progress). An incomplete run is resumable when its <C>invocation.json</C> exists.
      </P>

      <H2 id="evidence">How it is tested</H2>
      <UL>
        <li>
          <strong>Conformance</strong> (<C>conformance/</C>): golden trajectories, a crash at every journal position, and resuming in one
          language a run that another language started. See <A href="/docs/guides/run-conformance">Run conformance</A>.
        </li>
        <li>
          <strong>The <C>durable.crash_resume</C> eval</strong> kills a scripted run of each harness after every journal append, and the coding and
          triage runs after every side effect, then resumes and compares with an uncrashed run. In the published results,{" "}
          <Claim source={src(`${crash.base}/metrics/all`)}>
            {all.recovered} of {all.positions} crash points recovered ({all.after_append.positions} journal positions, {all.after_effect.positions}{" "}
            side effects), and {all.trajectory_identical} of {all.positions} produced a journal identical to the uncrashed run
          </Claim>
          . The two that differ are mid-effect crashes where a re-executed tool legitimately reports differently. Details on{" "}
          <A href="/benchmarks#durability">Benchmarks</A>.
        </li>
      </UL>

      <H2 id="limits">Limits today</H2>
      <UL>
        <li>
          <strong>One process per run.</strong> Nothing stops two processes from appending to the same journal, because leases are not built. Do
          not resume a run while its original process is still alive.
        </li>
        <li>
          <strong>Replay starts at the top.</strong> Long journals are replayed in full on every resume.
        </li>
        <li>
          <strong>Sandboxes are not restored.</strong> The sandbox has snapshot and restore, but resume does not use them; sandbox activities are
          re-run and rely on the tools being safe to repeat.
        </li>
        <li>
          <strong>Code changes break resume.</strong> <C>run.started</C> records the harness version, but nothing pins it, so editing the
          harness while a run is incomplete can raise a <C>NondeterminismError</C> on resume.
        </li>
      </UL>
      <Planned title="Planned: checkpoints and versioning">
        <p>
          Checkpoints (snapshots of orchestration state at step boundaries, so resume replays only the tail), version pinning for in-flight
          runs and an OpenTelemetry export are designed in doc 12 §7–10 and not built.
        </p>
      </Planned>
    </DocPage>
  );
}
