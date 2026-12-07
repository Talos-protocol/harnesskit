import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, CodeBlock, H2, P, Table, UL } from "@/components/docs/prose";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/guides/crash-and-resume",
  title: "Crash and resume",
  description:
    "What to do when a harness run dies: find it with harnesskit runs ls, resume it with runs resume or by re-running with the same --run-id, handle suspended and errored runs, and the limits.",
});

const TOC = [
  { id: "find", title: "Find the run" },
  { id: "resume", title: "Resume it" },
  { id: "what-happens", title: "What happens on resume" },
  { id: "statuses", title: "By status" },
  { id: "replay", title: "Look without re-running" },
  { id: "dont", title: "Things not to do" },
];

export default function Page() {
  return (
    <DocPage
      path="/docs/guides/crash-and-resume"
      title="Crash and resume"
      source="site/src/app/docs/guides/crash-and-resume/page.tsx"
      toc={TOC}
      lead={
        <>
          A run that dies, whether from a crash, a kill, Ctrl-C or a laptop going to sleep, keeps its journal. Resume it and it continues from the
          last journaled step, without re-calling the model for work it already paid for. The background is in{" "}
          <A href="/docs/concepts/durable-execution">Durable execution</A>.
        </>
      }
    >
      <H2 id="find">Find the run</H2>
      <CodeBlock
        lang="console"
        code={`$ harnesskit runs ls --cwd ../calc2
  RUN   HARNESS  STATUS        STARTED (UTC)        DURATION  STEPS  TOOLS  TOKENS
  demo  coding   ◌ incomplete  2026-12-07 09:48:21  410ms     6      6      720

1 run · details: harnesskit runs show <id> · 1 resumable: harnesskit runs resume <id>`}
      />
      <P>
        <C>harnesskit runs ls --status incomplete</C> lists only the runs that stopped mid-way. Runs live in{" "}
        <C>.harness/runs/</C> of the repository the harness worked on, so pass <C>--cwd</C> if that is not the current directory.
      </P>

      <H2 id="resume">Resume it</H2>
      <P>Two equivalent ways:</P>
      <CodeBlock
        code={`harnesskit runs resume demo --cwd ../calc2     # repeats the saved invocation.json
harnesskit run coding --repo ../calc2 --task "..." --run-id demo   # or re-run the same command with the same id`}
      />
      <P>
        <C>runs resume</C> needs the <C>invocation.json</C> that <C>harnesskit run</C> writes before it starts. Runs started from code or by{" "}
        <C>ts/src/cli.ts</C> do not have one: re-run the original command with <C>--run-id &lt;id&gt;</C>. Without <C>--run-id</C>, the default
        id is a hash of the task and repository (or the issue, question or goal), so re-running the identical command also resumes.
      </P>

      <H2 id="what-happens">What happens on resume</H2>
      <UL>
        <li>The harness code runs from the top. Every step already in the journal returns its recorded result instantly.</li>
        <li>A model call whose response was journaled is not made again. Only a call that was in flight when the process died is re-issued.</li>
        <li>
          Sandbox steps that started but never finished run again; the code tools and commits are written to be safe to repeat. External steps
          are reconciled or suspend the run.
        </li>
        <li>Live output starts where the journal ends. The quickstart run resumed at the spec gate after 71 journaled events.</li>
        <li>
          The run keeps the environment hash it recorded at start, so it resumes even if the environment changed in between.{" "}
          <C>harnesskit env diff &lt;run-id&gt;</C> shows what changed (see{" "}
          <A href="/docs/concepts/sandbox-and-environments#drift">Drift</A>).
        </li>
      </UL>
      <P>
        When the harness itself crashes (rather than being killed from outside), <C>harnesskit run</C> exits <C>75</C> and prints the resume
        command. Ctrl-C prints a resume hint and exits <C>130</C>.
      </P>

      <H2 id="statuses">By status</H2>
      <Table
        head={["Status", "What to do"]}
        rows={[
          [<C key="s">incomplete</C>, <>Resume it. This is the crash case.</>],
          [<C key="s">suspended</C>, <>An external effect may or may not have happened (exit <C>76</C>). Check by hand. <span data-feature-status="planned">Resuming will suspend again, because approval signals are planned, not built.</span></>],
          [<C key="s">errored</C>, <>The harness threw, for example on an API error or a cassette miss, and the failure is journaled, so a resume would replay it. Fix the cause and start a fresh run with a new <C>--run-id</C>.</>],
          [<><C>success</C> / <C>failed</C></>, <>Finished. <C>runs resume</C> refuses; use <C>runs replay</C> to look at it.</>],
        ]}
      />
      <CodeBlock
        lang="console"
        code={`$ harnesskit runs resume coding-29 --cwd ../calc
✗ Error: Run coding-29d649399f98 already finished (success); there is nothing to resume.
  hint: Re-render it with \`harnesskit runs replay coding-29d649399f98\`.`}
      />

      <H2 id="replay">Look without re-running</H2>
      <P>
        <C>runs replay</C> feeds the journal through the same renderer as a live run. Nothing executes. <C>--speed 4</C> plays it back at four
        times the recorded pace; the default is instant.
      </P>
      <CodeBlock
        lang="console"
        code={`$ harnesskit runs replay coding-29 --cwd ../calc
▲ HarnessKit · replaying coding-29d649399f98 (168 events, nothing re-executed)

   0.0s  ▲ run started coding 0.1.0 · profile standard · sandbox local · env 70910eb867b0
   0.0s  ● intake
   …
   1.2s  ✓ gate implementation passed · spec 0 · full 0 · lint 0
   …
✓ Succeeded in 1.5s · 5 phases · 14 steps · 14 tool calls · 1.7k tokens`}
      />

      <H2 id="dont">Things not to do</H2>
      <Callout tone="warn" title="One process per run">
        <p>
          Do not resume a run while the process that started it is still alive. Leases are not built, so nothing stops two processes appending to
          one journal, and the result is a corrupted run. Make sure the original is dead first (when you kill a wrapper script, check that its{" "}
          <C>node</C> child died too).
        </p>
      </Callout>
      <UL>
        <li>
          Do not edit the copied harness between the crash and the resume: replay would diverge and raise a <C>NondeterminismError</C>.
        </li>
        <li>Do not edit or truncate <C>journal.jsonl</C> by hand; it is the run.</li>
        <li>
          Do not delete <C>.harness/</C> while a run is incomplete. The Coding Agent excludes it from git, so <C>git clean</C> with <C>-x</C> would
          remove it.
        </li>
      </UL>
    </DocPage>
  );
}
