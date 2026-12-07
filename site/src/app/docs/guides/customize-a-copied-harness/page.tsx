import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, CodeBlock, H2, P, UL } from "@/components/docs/prose";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/guides/customize-a-copied-harness",
  title: "Customize a copied harness",
  description:
    "Change a harness you copied with harnesskit add: run it from your own code, edit prompts, gates and guards, track drift from the registry with harnesskit diff, and keep runs resumable.",
});

const TOC = [
  { id: "from-code", title: "Run it from your code" },
  { id: "what-to-change", title: "What to change where" },
  { id: "edit", title: "Edit, then diff" },
  { id: "upstream", title: "Taking upstream changes" },
  { id: "rules", title: "Rules that keep runs resumable" },
];

export default function Page() {
  return (
    <DocPage
      path="/docs/guides/customize-a-copied-harness"
      title="Customize a copied harness"
      source="site/src/app/docs/guides/customize-a-copied-harness/page.tsx"
      toc={TOC}
      lead={
        <>
          After <C>harnesskit add</C>, the harness is plain TypeScript in your repository. This guide runs it from your own code, changes a
          prompt, and uses <C>harnesskit diff</C> to keep track of what you changed. The outputs are real, from the quickstart project.
        </>
      }
    >
      <H2 id="from-code">Run it from your code</H2>
      <P>
        <C>harnesskit run</C> is a convenience. Each harness exports one function you can call directly. Here the Coding Agent replays the
        quickstart&apos;s cassette, so it needs the <C>cassette-adapter</C> item too:
      </P>
      <CodeBlock
        lang="console"
        code={`$ harnesskit add cassette-adapter
✓ Resolved cassette-adapter + 2 dependencies (core-types, jcs)

  = harness/core/types.ts  unchanged
  = harness/core/jcs.ts  unchanged
  + harness/adapters/cassette.ts

✓ Added 1 file to harness/ (2 unchanged or kept)`}
      />
      <CodeBlock
        lang="ts"
        title="run-fix.ts"
        code={`import { CassetteAdapter } from "./harness/adapters/cassette.ts";
import { runCodingAgent } from "./harness/coding/index.ts";

// Replay the quickstart cassette; swap in AnthropicAdapter for a live run.
const adapter = new CassetteAdapter(null, "fix.cassette", "replay");

const out = await runCodingAgent({
  repo: process.argv[2] ?? ".",
  task: "add(2, 3) returns -1 instead of 5. Fix it.",
  models: { main: "anthropic:claude-opus-5-5", reviewer: "anthropic:claude-sonnet-5-5" },
  adapter,
  reviewerAdapter: adapter,
});
console.log(out.outcome, out.runId, out.commits);`}
      />
      <CodeBlock
        lang="console"
        code={`$ node run-fix.ts ../calc4
success coding-f6356f91de1e [
  '21deb33eef8c48c80ff63a864a6360f22ed5335d',
  '4a1ac84d1ba4ace624e4484401f272151112d244'
]`}
      />
      <P>
        For a live run, <C>harnesskit add anthropic-adapter --install</C> and pass <C>new AnthropicAdapter()</C> from{" "}
        <C>./harness/adapters/anthropic.ts</C>. Code that calls a harness directly can also pass its own sandbox (for example a{" "}
        <C>ContainerSandbox</C>), commands, profile and run id.
      </P>

      <H2 id="what-to-change">What to change where</H2>
      <UL>
        <li>
          <strong>Prompts</strong>: <C>harness/coding/prompts.ts</C> (and <C>prompts.ts</C> in the triage harness). They are plain strings.
        </li>
        <li>
          <strong>Phases, gates and attempt limits</strong>: the harness&apos;s <C>index.ts</C>. Each gate is a <C>ctx.activity(&quot;gate.…&quot;)</C>{" "}
          followed by a <C>verify.result</C> event.
        </li>
        <li>
          <strong>Guards</strong>: the <C>beforeTool</C> functions at the bottom of <C>index.ts</C> (<C>onlyTestFiles</C>,{" "}
          <C>guardImplementation</C>, <C>onlyCapsule</C>). The <A href="/docs/agents/coding#limitations">known gaps</A> are a good first change.
        </li>
        <li>
          <strong>Test and lint commands</strong>: pass <C>commands: {"{ test, lint }"}</C> instead of relying on detection in{" "}
          <C>bootstrap.ts</C>.
        </li>
        <li>
          <strong>Tools</strong>: <C>harness/tools/code.ts</C>, shared by every harness that uses it.
        </li>
      </UL>

      <H2 id="edit">Edit, then diff</H2>
      <P>Add a line to the skeptic reviewer&apos;s lens, then compare with the registry:</P>
      <CodeBlock
        lang="console"
        title="harnesskit diff coding-harness (file header lines trimmed)"
        code={`$ harnesskit diff coding-harness
~ coding-harness 1 file modified

@@ -60,7 +60,7 @@
 Submit verdict "approve" if there are no blocking issues, otherwise "request_changes".\`;

 export const LENSES = {
-  skeptic: "Your lens: Skeptic. Look only for correctness. … Is the verification real or does it only look like it passes?",
+  skeptic: "Your lens: Skeptic. Look only for correctness. … Is the verification real or does it only look like it passes? Flag any change to error messages users rely on.",
   architect: "Your lens: Architect. …",
   minimalist: "Your lens: Minimalist. …",
 } as const;

$ harnesskit diff --exit-code > /dev/null; echo $?
1`}
      />
      <P>
        Registry lines are <C>-</C>, yours are <C>+</C>. <C>--exit-code</C> makes drift fail a CI job, if you want to be told; most projects
        will not, because drift is the point.
      </P>

      <H2 id="upstream">Taking upstream changes</H2>
      <P>
        Re-running <C>harnesskit add &lt;item&gt;</C> compares each file with the current registry version. A file that differs is kept, unless
        you pass <C>--overwrite</C> or confirm the prompt. There is no record of what was originally copied, so <C>add</C> cannot tell your edits
        from upstream changes: both show up as &quot;modified locally&quot;. To take an upstream fix into a file you changed, read{" "}
        <C>harnesskit diff &lt;item&gt;</C> against the newer registry and apply the part you want by hand, or overwrite and re-apply your edit. <C>harnesskit view &lt;item&gt; --files</C> prints the registry version as it
        would be copied.
      </P>

      <H2 id="rules">Rules that keep runs resumable</H2>
      <Callout tone="warn">
        <p>
          Replay compares what your code emits with the journal, event by event. Changing a harness while one of its runs is incomplete can make
          that run impossible to resume (<C>NondeterminismError</C>). Finish or abandon in-flight runs before you change phase order, prompts or
          gates.
        </p>
      </Callout>
      <UL>
        <li>
          Keep side effects inside <C>ctx.activity(…)</C>. Anything outside an activity runs again on every resume.
        </li>
        <li>
          Do not read the clock, random numbers or environment variables in orchestration code; use <C>ctx.now()</C> or pass values in.
        </li>
        <li>
          Give external effects a <C>reconcile</C> probe, or accept that a crash at the wrong moment suspends the run.
        </li>
        <li>
          Prompt changes change the requests, so existing cassettes stop matching. Re-record them.
        </li>
      </UL>
      <P>
        Background: <A href="/docs/concepts/durable-execution#rules">Rules for orchestration code</A>.
      </P>
    </DocPage>
  );
}
