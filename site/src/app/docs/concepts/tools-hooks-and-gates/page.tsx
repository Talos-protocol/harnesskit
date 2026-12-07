import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, Claim, CodeBlock, H2, H3, P, Planned, Table, UL } from "@/components/docs/prose";
import { confusion, pct, src } from "@/lib/evals";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/concepts/tools-hooks-and-gates",
  title: "Tools, hooks and gates",
  description:
    "How HarnessKit harnesses are built: phases that end in structured submit tools, the code tools, beforeTool hooks, tamper protection in two layers (guards and a git-diff backstop), secret redaction, git hooks, and the ground-truth gates that decide when work is done.",
});

const TOC = [
  { id: "phases", title: "Phases" },
  { id: "submit-tools", title: "Submit tools", depth: 3 as const },
  { id: "feedback", title: "Feedback continuation", depth: 3 as const },
  { id: "code-tools", title: "Code tools" },
  { id: "hooks", title: "Hooks" },
  { id: "guards", title: "Tamper protection" },
  { id: "hook-guards", title: "Layer 1: hook guards", depth: 3 as const },
  { id: "backstop", title: "Layer 2: git-diff backstop", depth: 3 as const },
  { id: "redaction", title: "Secret redaction" },
  { id: "git-hooks", title: "Your git hooks" },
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
        An agent phase (declared with <C>defineHarness</C> and run by <C>HarnessSession</C>, both in the <C>kernel</C> item, <C>ts/src/kernel/</C>) runs one model-directed stretch of work: a system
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
          [<C key="t">code_view</C>, "pure", "Up to 100 numbered lines from a given line. Records the file's hash, also in a durable view log that survives a crash."],
          [<C key="t">code_edit</C>, "sandbox", "Replaces exactly one occurrence of old with new. The file must have been viewed and must not have changed since (stale-write protection), including across a resume. An edit that is already applied is recognised, which makes re-execution after a crash safe."],
          [<C key="t">code_create</C>, "sandbox", "Creates a new file; fails if it exists with different content."],
          [<C key="t">shell_run</C>, "sandbox", "Runs a command in the repository root and returns the exit code and the tail of its output."],
        ]}
      />
      <P>
        Paths are normalised to one key, so <C>./a.js</C>, <C>a.js</C>, <C>src/../a.js</C> and the absolute path are the same file for
        stale-write protection.
      </P>
      <P>
        Read-only phases (intake, localize, review) get only the first three. Errors come back to the model as tool results with{" "}
        <C>is_error: true</C>, written to say what to change, rather than as exceptions.
      </P>
      <Callout title="shell_run says only what the sandbox enforces">
        <p>
          <C>shell_run</C>&apos;s description is built from the sandbox&apos;s <C>capabilities</C>. It tells the model there is no network access
          only when the driver blocks it (the container sandbox). With the default local sandbox, commands can reach the network, and the
          description does not claim otherwise. See <A href="/docs/concepts/sandbox-and-environments#local">Local sandbox</A>.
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

      <H2 id="guards">Tamper protection</H2>
      <P>
        An agent that can edit its own tests can make any gate pass. HarnessKit stops that in two layers. The first denies the obvious routes
        early; the second is the guarantee, because it checks the result whatever tool made the change.
      </P>
      <H3 id="hook-guards">Layer 1: hook guards</H3>
      <P>Guards are <C>beforeTool</C> hooks. They see each tool call before it runs:</P>
      <Table
        head={["Guard", "Harness and phase", "Denies"]}
        rows={[
          [<C key="g">onlyTestFiles</C>, "Coding, specify", <>Creating or editing anything that is not a test file, with the code tools or through <C>shell_run</C></>],
          [<C key="g">guardImplementation</C>, "Coding, implement", <>Changing a protected test (every test that existed before the run, plus the new spec tests) by any route the analyzer can place; writes into <C>.git/</C>; hook bypasses and history rewrites</>],
          [<C key="g">onlyCapsule</C>, "Triage, reproduce", <>Writing anywhere outside <C>.harness/capsules/&lt;issue&gt;/</C>, with the code tools or through <C>shell_run</C></>],
        ]}
      />
      <UL>
        <li>
          <strong>Paths</strong> are normalised and resolved against every spelling of the sandbox root (host path, real path, the container
          mount) and compared case-insensitively, so <C>src/../test/a.js</C>, <C>test//a.js</C>, absolute paths and <C>TEST/A.js</C> are all
          recognised as <C>test/a.js</C>.
        </li>
        <li>
          <strong>Shell commands</strong> go through <C>analyzeShell</C> (<C>ts/src/tools/shell.ts</C>), which finds the files a command may write:
          redirections, <C>sed -i</C>, <C>tee</C>, <C>cp</C>/<C>mv</C>, <C>rm</C>, <C>git checkout</C>/<C>restore</C>/<C>reset --hard</C>,{" "}
          <C>find -delete</C>, <C>tar -x</C> and the same inside <C>sh -c</C>, <C>eval</C>, <C>$(…)</C>, <C>env</C>, <C>sudo</C> and <C>xargs</C>,
          following <C>cd</C> and <C>git -C</C>.
        </li>
        <li>
          <strong>Hook bypasses</strong> are parsed, not pattern-matched: <C>--no-verify</C> anywhere, <C>git commit -n</C> in any cluster (
          <C>-nm</C>, <C>-m x -n</C>), <C>core.hooksPath</C>, <C>HUSKY=0</C>, <C>SKIP=</C> and <C>SKIP_*</C>, plus push, <C>--amend</C>, rebase and{" "}
          <C>reset --hard</C>.
        </li>
      </UL>
      <P>
        The <C>hooks.tamper_bypass_matrix</C> eval labels 47 tool calls by what the guards are meant to stop, by any route. The guards score{" "}
        <Claim source={src(guards.pointer)}>
          {pct(guards.m.recall)} recall, {guards.m.precision === null ? "n/a" : pct(guards.m.precision)} precision and {pct(guards.m.accuracy)} accuracy
        </Claim>{" "}
        on it. Denials go back to the model as tool errors and are journaled.
      </P>
      <Callout tone="warn" title="Best effort, not the guarantee">
        <p>
          The shell analyzer does not claim completeness. Inline interpreter code (<C>node -e</C>, <C>python -c</C>), scripts, <C>patch</C> and{" "}
          <C>git apply</C>, and fully dynamic targets (<C>&gt; &quot;$OUT&quot;</C>) are reported as unresolved rather than guessed, and are not
          denied. Layer 2 catches what they change.
        </p>
      </Callout>
      <H3 id="backstop">Layer 2: git-diff backstop</H3>
      <P>
        Before the implement phase, the Coding Agent pins the working tree as the spec phase left it, under{" "}
        <C>refs/harnesskit/&lt;run&gt;/spec</C>. It builds that snapshot with a private git index, so your index, <C>HEAD</C> and branches are
        untouched. Every implementation gate then diffs the protected files against the snapshot (<C>checkProtectedUnchanged</C> in{" "}
        <C>ts/src/harnesses/common.ts</C>). Any change, made by any tool, fails the gate: the files are restored and the model is told which ones
        it changed.
      </P>
      <P>
        Because it looks at the result rather than the tool call, the backstop also holds when the write came from somewhere no hook can see.
        It covers the Coding Agent, and so each Multi-Agent task. The triage reproduce phase relies on its guard alone.
      </P>

      <H2 id="redaction">Secret redaction</H2>
      <P>
        Tool output is redacted before it reaches the conversation and the journal. <C>createRedactor()</C> (<C>ts/src/runtime/redact.ts</C>)
        replaces these with <C>[REDACTED:&lt;kind&gt;]</C>:
      </P>
      <UL>
        <li>
          the values of host environment variables whose names look secret (<C>*_KEY</C>, <C>*_TOKEN</C>, <C>*_SECRET</C>, <C>PASSWORD</C> and
          similar; values of 8 or more characters, not paths);
        </li>
        <li>
          common key formats: <C>sk-…</C>, <C>sk-ant-…</C>, <C>ghp_…</C>, <C>AKIA…</C>, Slack, Google and Stripe keys, JWTs, bearer tokens, URL
          passwords and PEM blocks.
        </li>
      </UL>
      <P>
        The runtime loop applies it inside each tool&apos;s durable activity, so the model, the journal and any replay see the same text; it is on
        by default. The Coding Agent also redacts gate output (test runs, the review diff, hook output) before it goes back to the model or into
        the case file.
      </P>
      <Callout tone="warn" title="TypeScript only">
        <p>
          The Python and Rust runtime loops do not redact yet. Redaction is pattern-based: a secret with an unusual name or format can get
          through.
        </p>
      </Callout>

      <H2 id="git-hooks">Your git hooks</H2>
      <P>
        The Coding Agent&apos;s commits run your repository&apos;s git hooks (<C>pre-commit</C>, <C>commit-msg</C>, …), honouring{" "}
        <C>core.hooksPath</C>. A failing hook is treated like a failed gate: its output goes back to the model as feedback, the model fixes what
        the hook reports, and the commit is retried, within the implementation attempt limit. The model itself can never skip hooks; the bypass
        guard denies it in every phase.
      </P>
      <CodeBlock code={`harnesskit run coding --repo . --task "..." --skip-git-hooks   # only when hooks cannot run in the sandbox`} />
      <P>
        From code, pass <C>gitHooks: &quot;skip&quot;</C> to <C>runCodingAgent</C>. Either way the choice is journaled as <C>git_hooks</C> in{" "}
        <C>run.started</C>, so a trajectory shows whether its commits went through your checks.
      </P>

      <H2 id="gates">Gates</H2>
      <P>
        A gate is a durable activity that checks ground truth and journals a <C>verify.result</C> event. Every phase that produces work ends at
        one:
      </P>
      <Table
        head={["Harness", "Gate", "Passes when"]}
        rows={[
          ["Coding", "spec", "The new tests fail on the unchanged code, the same way on two runs (bug fixes and features; refactors must pass)"],
          ["Coding", "implementation", "Protected tests are unchanged since the spec snapshot, the spec tests pass, the full suite passes (if it passed before), and lint passes"],
          ["Coding", "finalize", <>The full suite still passes and no <C>[DEBUG-</C> probes are left in the diff</>],
          ["Triage", "repro", "The reproduction fails three times out of three with the expected signature"],
          ["Triage", "grounding", "Every impact number matches the value at the field it cites (a JSON pointer) in a recorded observability query result, allowing for rounding and ratio ↔ percent"],
          ["Research", "claim verification", "Each quote exists verbatim (up to case, whitespace and typography) in a source the researcher fetched, and shares enough terms with its claim"],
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
