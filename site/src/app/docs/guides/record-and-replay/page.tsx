import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, CodeBlock, H2, P, UL } from "@/components/docs/prose";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/guides/record-and-replay",
  title: "Record and replay",
  description:
    "Record a harness run's model I/O to a cassette and replay it offline, with no API key: how cassettes are keyed, what a replay miss looks like, and using cassettes in CI and evals.",
});

const TOC = [
  { id: "why", title: "Why cassettes" },
  { id: "record", title: "Record" },
  { id: "replay", title: "Replay" },
  { id: "miss", title: "When replay misses" },
  { id: "ci", title: "In CI and evals" },
  { id: "what-is-not-recorded", title: "What is not recorded" },
];

export default function Page() {
  return (
    <DocPage
      path="/docs/guides/record-and-replay"
      title="Record and replay"
      source="site/src/app/docs/guides/record-and-replay/page.tsx"
      toc={TOC}
      lead={<>Record a run&apos;s model calls once, then re-run the harness against them as often as you like: offline, free and deterministic.</>}
    >
      <H2 id="why">Why cassettes</H2>
      <UL>
        <li>Tests and CI that exercise a whole harness without an API key or a bill.</li>
        <li>Reproducing a bug in a harness: the model says exactly what it said last time.</li>
        <li>Checking that a change to your copied harness did not change what it asks the model.</li>
      </UL>
      <P>
        A cassette is a JSONL file. Each line holds a request&apos;s canonical hash, the normalised request and the result. See{" "}
        <A href="/docs/concepts/models-and-adapters#cassettes">Models and adapters</A> for how hashing works.
      </P>

      <H2 id="record">Record</H2>
      <P>A recording is a live run, so it needs <C>ANTHROPIC_API_KEY</C> and bills your account:</P>
      <CodeBlock
        code={`export ANTHROPIC_API_KEY=...
harnesskit run coding --repo . --task "add(2, 3) returns -1; fix it" --cassette fix.cassette --cassette-mode record`}
      />
      <P>
        In <C>record</C> mode a request that is already in the cassette is answered from it; anything else goes to the API and is saved. Every
        role in the run (main, reviewer, worker) writes to the same file. Cassettes hold normalised data only, never credentials.
      </P>
      <Callout title="No live recordings exist yet">
        <p>
          The project has not recorded a live run. The <A href="/docs/quickstart">Quickstart</A> uses a cassette recorded from a scripted run
          (<C>recordCassette</C> in <C>cli/test/helpers.ts</C>), which goes through exactly the same code path.
        </p>
      </Callout>

      <H2 id="replay">Replay</H2>
      <CodeBlock code={`harnesskit run coding --repo . --task "add(2, 3) returns -1; fix it" --cassette fix.cassette --cassette-mode replay`} />
      <P>
        In <C>replay</C> mode no API key is needed and nothing leaves the machine. The tools, gates, tests and commits all run for real; only the
        model is replayed. The run must make the same requests in the same order, so the task, the repository contents, the models and your
        copy of the harness all have to match the recording.
      </P>

      <H2 id="miss">When replay misses</H2>
      <P>
        Change anything that reaches the model, here the task text, and the first request no longer matches. Replay fails instead of calling
        the API, and names the fields that differ from the closest recorded request:
      </P>
      <CodeBlock
        lang="console"
        code={`$ harnesskit run coding --repo ../calc3 --task "add(2, 3) returns -1. Fix it." --cassette fix.cassette --cassette-mode replay
▲ HarnessKit · Coding Agent
  run       coding-99bc8c54f79d
  …
   0.0s  ▲ run started coding 0.1.0 · profile standard · sandbox local
   0.0s  ● intake
✗ Error: The coding run stopped with an error: CassetteMissError: cassette miss for request 3796fa1f…; closest recorded request differs at: messages
  hint: The failure is journaled (…/.harness/runs/coding-99bc8c54f79d/journal.jsonl), so resuming would replay it. Fix the cause, then start a fresh run with a new --run-id.`}
      />
      <P>
        The miss is journaled as a failed activity, so the run&apos;s status becomes <C>errored</C>. Resuming it would replay the same failure;
        start a fresh run instead. Without a cassette and without a key, the CLI stops before anything is journaled:
      </P>
      <CodeBlock
        lang="console"
        code={`$ harnesskit run coding --repo ../calc3 --task "add(2, 3) returns -1. Fix it."
✗ Error: ANTHROPIC_API_KEY is not set.
  hint: Export it for a live run, or replay a recording offline with --cassette <file> --cassette-mode replay.`}
      />

      <H2 id="ci">In CI and evals</H2>
      <UL>
        <li>
          Commit the cassette next to the test that replays it. A replay miss in CI means the harness now asks the model something different:
          review the change, then re-record.
        </li>
        <li>
          The eval runner takes a cassette <em>directory</em>: <C>--cassette &lt;dir&gt; --cassette-mode record</C> writes one file per suite,
          task and trial, and <C>replay</C> re-runs a whole suite offline.
        </li>
        <li>
          In code, wrap any adapter: <C>new CassetteAdapter(inner, path, &quot;record&quot;)</C>, or <C>null</C> as the inner adapter for replay
          only.
        </li>
      </UL>

      <H2 id="what-is-not-recorded">What is not recorded</H2>
      <P>
        Only model I/O. Tool results and test output come from the real workspace at replay time (for Deep Research, from the corpus file),
        which is why the repository has to match. Recording external HTTP calls is planned with the environment work, not built; see{" "}
        <A href="/docs/concepts/sandbox-and-environments#planned">Sandbox and environments</A>.
      </P>
    </DocPage>
  );
}
