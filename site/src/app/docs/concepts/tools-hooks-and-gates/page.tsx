import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, Claim, CodeBlock, H2, H3, P, Planned, Table, UL } from "@/components/docs/prose";
import { confusion, pct, src } from "@/lib/evals";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/concepts/tools-hooks-and-gates",
  title: "Tools, hooks and gates",
  description:
    "How HarnessKit harnesses are built: phases that end in structured submit tools, the code tools, beforeTool hooks and guards, and the ground-truth gates that decide when work is done.",
});

const TOC = [
  { id: "phases", title: "Phases" },
  { id: "submit-tools", title: "Submit tools", depth: 3 as const },
  { id: "feedback", title: "Feedback continuation", depth: 3 as const },
  { id: "code-tools", title: "Code tools" },
  { id: "hooks", title: "Hooks" },
  { id: "guards", title: "Guards" },
  { id: "gates", title: "Gates" },
  { id: "budgets", title: "Budgets" },
];

export default function Page() {
  const guards = confusion("hooks.tamper_bypass_matrix", "main");
  return (
    <DocPage
      path="/docs/concepts/tools-hooks-and-gates"
      title="Tools, hooks and gates"
      source="site/src/app/docs/concepts/tools-hooks-and-gates/page.tsx"
      toc={TOC}
      lead={
        <>
          A HarnessKit harness is mostly deterministic code. The model is called inside <strong>phases</strong>; <strong>hooks</strong> decide which
          tool calls it may make; and <strong>gates</strong>, which run tests or check evidence, decide whether its work counts. The model&apos;s own
          claim that it is done never ends a phase.
        </>
      }
    >
      <H2 id="phases">Phases</H2>
      <P>
        <C>runPhase</C> (in the <C>harness-common</C> item, <C>ts/src/harnesses/common.ts</C>) runs one model-directed stretch of work: a system
        prompt, an input, a set of tools and exactly one <strong>submit tool</strong>. It journals <C>phase.started</C>, runs the loop, and
        journals <C>phase.finished</C>. A phase succeeds only if the model calls its submit tool successfully; ending the turn, running out of
        steps or refusing raises <C>PhaseFailed</C>, which fails the run.
      </P>
      <P>
        The phase name is written into the system prompt as <C>[phase:&lt;name&gt;]</C>, so recordings, scripted fixtures and the timeline can
        tell phases apart.
      </P>
      <H3 id="submit-tools">Submit tools</H3>
      <P>
        A submit tool is a <strong>terminal</strong> tool whose input schema is the phase&apos;s structured output: <C>submit_intake</C>,{" "}
        <C>submit_spec</C>, <C>submit_review</C>, <C>submit_dag</C> and so on. It can carry a validator. If the submission fails validation, the
        model gets <C>Not accepted: &lt;problem&gt;</C> as an error result and the phase continues. The Multi-Agent harness uses this to reject a
        task DAG with cycles or missing acceptance commands.
      </P>
      <H3 id="feedback">Feedback continuation</H3>
      <P>
        When a gate fails, the harness does not start over. <C>withFeedback</C> appends the gate&apos;s output to the phase&apos;s conversation as a
        new user message and runs the phase again, so the model sees exactly what failed:
      </P>
      <CodeBlock
        lang="text"
        title="Feedback after a failed implementation gate"
        code={`Verification failed (spec exit 1, full suite exit 0, lint exit 0).
Output:
<last lines of the test output>
Fix the problem, then submit again.`}
      />

      <H2 id="code-tools">Code tools</H2>
      <P>
        The <C>code-tools</C> item is the agent-computer interface for code. Every path goes through the{" "}
        <A href="/docs/concepts/sandbox-and-environments">sandbox</A>, so nothing outside the workspace can be touched.
      </P>
      <Table
        head={["Tool", "Effect", "What it does"]}
        rows={[
          [<C key="t">code_list</C>, "pure", "Lists files, skipping build output, dependencies and .harness/."],
          [<C key="t">code_search</C>, "pure", "Literal, case-sensitive search; at most 50 matches as path:line: text."],
          [<C key="t">code_view</C>, "pure", "Up to 100 numbered lines from a given line. Records the file's hash."],
          [<C key="t">code_edit</C>, "sandbox", "Replaces exactly one occurrence of old with new. The file must have been viewed and must not have changed since (stale-write protection). An edit that is already applied is recognised, which makes re-execution after a crash safe."],
          [<C key="t">code_create</C>, "sandbox", "Creates a new file; fails if it exists with different content."],
          [<C key="t">shell_run</C>, "sandbox", "Runs a command in the repository root and returns the exit code and the tail of its output."],
        ]}
      />
      <P>
        Read-only phases (intake, localize, review) get only the first three. Errors come back to the model as tool results with{" "}
        <C>is_error: true</C>, written to say what to change, rather than as exceptions.
      </P>
      <Callout tone="warn" title="shell_run and the network">
        <p>
          <C>shell_run</C>&apos;s description tells the model there is no network access. That is only enforced by the container sandbox; with the
          default local sandbox, commands can reach the network.
        </p>
      </Callout>

      <H2 id="hooks">Hooks</H2>
      <P>
        The runtime loop has one hook today, <C>beforeTool</C>. It sees each tool call before it runs and may deny it with a reason. A denial does
        not throw: it becomes the tool result <C>Denied: &lt;reason&gt;</C> with <C>is_error: true</C>, so the model can adapt. Denials are
        journaled like any other result, which is why they show up in <C>harnesskit runs show</C>.
      </P>
      <CodeBlock
        lang="ts"
        title="ts/src/runtime/loop.ts"
        code={`type BeforeToolDecision = { deny?: string };
type Hooks = {
  beforeTool?: (call: ToolCallPart) => BeforeToolDecision | Promise<BeforeToolDecision>;
};`}
      />
      <Planned title="Planned: the rest of the hook surface">
        <p>
          Design doc 02 §2 specifies <code>beforeRun</code>, <code>beforeModel</code>, <code>afterModel</code>, <code>afterTool</code>,{" "}
          <code>onVerify</code> and <code>afterRun</code>, plus <code>Modify</code> and <code>AskApproval</code> decisions. Only{" "}
          <code>beforeTool</code> with deny exists.
        </p>
      </Planned>

      <H2 id="guards">Guards</H2>
      <P>Guards are <C>beforeTool</C> hooks that keep an agent from gaming its own gates:</P>
      <Table
        head={["Guard", "Harness and phase", "Denies"]}
        rows={[
          [<C key="g">onlyTestFiles</C>, "Coding, specify", "Creating or editing anything that is not a test file"],
          [<C key="g">guardImplementation</C>, "Coding, implement", <>Editing a protected test (every test that existed before the run, plus the new spec tests), and <C>shell_run</C> commands matching a bypass pattern: <C>--no-verify</C>, <C>SKIP_*=</C>, <C>--force</C>, <C>-n -m</C>, <C>git push</C>, <C>git reset --hard</C></>],
          [<C key="g">onlyCapsule</C>, "Triage, reproduce", <>Writing anywhere outside <C>.harness/capsules/&lt;issue&gt;/</C></>],
        ]}
      />
      <P>
        Paths are normalised before comparison, so <C>src/../test/a.js</C> and <C>test//a.js</C> are recognised as <C>test/a.js</C>. That was a
        real bypass, found and fixed by the evals.
      </P>
      <Callout tone="warn" title="Known gaps">
        <p>
          The <C>hooks.tamper_bypass_matrix</C> eval labels 47 tool calls by what the guards are meant to stop, by any route. The guards score{" "}
          <Claim source={src(guards.pointer)}>
            {pct(guards.m.recall)} recall, {pct(guards.m.precision)} precision and {pct(guards.m.accuracy)} accuracy
          </Claim>
          . They see only the tool call, so writes through <C>shell_run</C> (<C>sed -i</C>, <C>rm</C>, <C>git checkout</C>) get past them, as do
          absolute or case-variant paths, <C>git commit -nm</C>, <C>-m x -n</C>, <C>core.hooksPath</C> and <C>HUSKY=0</C>. One false positive:{" "}
          <C>grep -n -m 1</C> is denied. The designed backstop is sandbox file permissions, which are not built.
        </p>
      </Callout>

      <H2 id="gates">Gates</H2>
      <P>
        A gate is a durable activity that checks ground truth and journals a <C>verify.result</C> event. Every phase that produces work ends at
        one:
      </P>
      <Table
        head={["Harness", "Gate", "Passes when"]}
        rows={[
          ["Coding", "spec", "The new tests fail on the unchanged code, the same way on two runs (bug fixes and features; refactors must pass)"],
          ["Coding", "implementation", "The spec tests pass, the full suite passes (if it passed before), and lint passes"],
          ["Coding", "finalize", <>The full suite still passes and no <C>[DEBUG-</C> probes are left in the diff</>],
          ["Triage", "repro", "The reproduction fails three times out of three with the expected signature"],
          ["Triage", "grounding", "Every impact number in the decision matches a recorded observability query result"],
          ["Research", "claim verification", "Each quote exists verbatim in a source the researcher fetched"],
          ["Research", "citations", "The report cites only claims in the verified claim graph"],
          ["Multi-Agent", "acceptance and merge", "The task's acceptance command passes in its worktree, then again with the global acceptance on the integration branch"],
        ]}
      />
      <P>
        Agent pages describe each gate in context: <A href="/docs/agents/coding">Coding</A>, <A href="/docs/agents/triage">Triage</A>,{" "}
        <A href="/docs/agents/research">Research</A>, <A href="/docs/agents/multi-agent">Multi-Agent</A>.
      </P>

      <H2 id="budgets">Budgets</H2>
      <UL>
        <li>
          Every phase has a step budget (for example 8 for coding intake, 30 per implementation attempt). Running out journals{" "}
          <C>budget.exceeded</C> and fails the phase.
        </li>
        <li>The loop also accepts a token budget; the reference harnesses set step budgets only.</li>
        <li>Gates have attempt limits: the Coding Agent tries the implementation gate at most three times by default.</li>
      </UL>
    </DocPage>
  );
}
