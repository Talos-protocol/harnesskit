import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, CodeBlock, H2, H3, P, Planned, Table, UL } from "@/components/docs/prose";
import { RegistryItemSummary } from "@/components/docs/registry-item";
import { PublicBenchmarksTable } from "@/components/evals/public-benchmarks";
import { L2Table, SuiteTable } from "@/components/evals/tables";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/agents/coding",
  title: "Coding Agent",
  description:
    "The Coding Agent harness: intake, bootstrap, spec-first tests, localization, implementation behind ground-truth gates and two-layer tamper protection, lens review, and bug-first commits that run your git hooks. Usage, evals and known limitations.",
});

const TOC = [
  { id: "overview", title: "Overview" },
  { id: "phases", title: "Phases" },
  { id: "gates", title: "Gates and guards" },
  { id: "profiles", title: "Profiles" },
  { id: "guarantees", title: "What it guarantees" },
  { id: "usage", title: "CLI usage" },
  { id: "registry-item", title: "Registry item" },
  { id: "evals", title: "Evals and results" },
  { id: "limitations", title: "Known limitations" },
];

export default function Page() {
  return (
    <DocPage
      path="/docs/agents/coding"
      title="Coding Agent"
      source="site/src/app/docs/agents/coding/page.tsx"
      toc={TOC}
      lead={
        <>
          Takes a task and a git repository to a verified, committed change. It writes a failing test before it touches the code, and it
          finishes only when the tests say so.
        </>
      }
    >
      <H2 id="overview">Overview</H2>
      <P>
        <C>ts/src/harnesses/coding/index.ts</C> (registry item <C>coding-harness</C>). The standard path is intake → bootstrap → specify ⇄
        localize → implement → review → finalize. Four of those are model phases; bootstrap and finalize are plain code. Every step is a durable
        activity, so a crashed run resumes from its journal.
      </P>

      <H2 id="phases">Phases</H2>
      <Table
        head={["Phase", "Kind", "What happens"]}
        rows={[
          ["intake", "model, read-only tools", <>Classifies the task (bugfix, feature, refactor, other), restates requirements, intent and assumptions. Submits with <C>submit_intake</C>.</>],
          ["bootstrap", "code", "Detects the test and lint commands, runs the test suite for a baseline, builds a repository map, lists the tests that already exist, and keeps .harness/ out of git."],
          ["specify", "model", <>Writes executable spec tests and the command that runs only them (<C>submit_spec</C>). For bug fixes this comes before localization, so there is a feedback loop before any hypothesis.</>],
          ["localize", "model, read-only tools", <>Ranked hypotheses with file, symbol and line locations (<C>submit_localization</C>).</>],
          ["implement", "model", <>Changes the code (<C>submit_implementation</C>), then the implementation gate runs. On failure the gate output goes back into the same conversation; up to three attempts by default.</>],
          ["review", "model (reviewer)", <>Fresh-context review of the diff by single-lens reviewers: <C>skeptic</C> always, <C>architect</C> from 50 changed lines, <C>minimalist</C> from 200. A blocking issue only counts if it carries concrete evidence; blocking issues send the work back to implement.</>],
          ["finalize", "code", <>Runs the full suite again, rejects leftover <C>[DEBUG-</C> probes, and commits: for a bug fix, the failing test first (<C>test: reproduce …</C>), then the fix. Commits run your repository&apos;s git hooks.</>],
        ]}
      />

      <H2 id="gates">Gates and guards</H2>
      <H3 id="spec-gate">Spec gate</H3>
      <P>
        Runs the spec command twice on the unchanged code. For bug fixes and features it must fail both times; for refactors it must pass. Two
        runs with different outcomes fail the gate as non-deterministic. The model gets two attempts.
      </P>
      <H3 id="implementation-gate">Implementation gate</H3>
      <P>
        The protected tests must be unchanged since the spec snapshot, the spec command must pass, the full test suite must pass (unless it
        already failed at baseline), and lint must pass when a lint command was detected.
      </P>
      <H3 id="guards">Tamper protection</H3>
      <UL>
        <li>
          During <strong>specify</strong>, only test files may be created or edited, through the code tools or through <C>shell_run</C>.
        </li>
        <li>
          During <strong>implement</strong>, every test that existed before the run and every new spec test is protected. Guards deny edits to
          them, shell commands that would write them, writes into <C>.git/</C>, and commands that bypass hooks, push or rewrite history.
        </li>
        <li>
          The guards&apos; shell analysis is best effort. The guarantee is the <strong>git-diff backstop</strong>: before implement, the work tree
          is snapshotted under <C>refs/harnesskit/&lt;run&gt;/spec</C>, and every implementation gate diffs the protected files against it. A
          change made by any tool fails the gate, the files are restored, and the model is told what it changed.
        </li>
      </UL>
      <P>
        Denials go back to the model as tool errors and are journaled. See{" "}
        <A href="/docs/concepts/tools-hooks-and-gates#guards">Tamper protection</A> for the exact rules.
      </P>
      <H3 id="git-hooks">Your git hooks</H3>
      <P>
        Commits run your repository&apos;s hooks by default. A failing hook sends its output back to the model as gate feedback, and the commit
        is retried after the fix, within the attempt limit. <C>--skip-git-hooks</C> opts out; the choice is journaled as <C>git_hooks</C>. Tool
        and gate output is <A href="/docs/concepts/tools-hooks-and-gates#redaction">redacted</A> before the model sees it.
      </P>

      <H2 id="profiles">Profiles</H2>
      <Table
        head={["Profile", "Differences"]}
        rows={[
          [<C key="p">fast</C>, "No spec unless the task is a bug fix; no review."],
          [<C key="p">standard</C>, "The default: spec, one review round."],
          [<C key="p">elite</C>, "Two review rounds. Nothing else yet."],
        ]}
      />
      <Planned title="Planned: the elite machinery">
        <p>
          Design doc 08 pairs the elite profile with parallel candidates and verifier-led selection, fork/backtrack and model lead-judgment. None of
          that is built; today <code>--profile elite</code> only adds a review round.
        </p>
      </Planned>

      <H2 id="guarantees">What it guarantees</H2>
      <UL>
        <li>A run succeeds only if the gates passed; the model&apos;s own &quot;done&quot; is never enough.</li>
        <li>For bug fixes, the history shows a failing test before the fix.</li>
        <li>
          Commits are idempotent: each carries a <C>Harness-Run: &lt;run-id&gt; (&lt;tag&gt;)</C> marker, and a resumed run finds its own commit
          instead of committing twice.
        </li>
        <li>Every model call, tool call, gate and commit is journaled; a crash resumes without repeating them.</li>
        <li>
          A run cannot pass its implementation gate with a protected test changed, whatever tool changed it.
        </li>
        <li>
          Every run records the environment it started in (<C>env.json</C>, <C>env_hash</C> in <C>run.started</C>). See{" "}
          <A href="/docs/concepts/sandbox-and-environments#recording">Recording</A>.
        </li>
      </UL>
      <P>It does not guarantee that the tests the model wrote are the right tests. That is what review is for, and review is a model.</P>

      <H2 id="usage">CLI usage</H2>
      <CodeBlock
        code={`harnesskit run coding --repo . --task "add(2, 3) returns -1; fix it"
harnesskit run coding --task-file task.md --no-commit
harnesskit run coding --repo . --task "..." --profile fast
harnesskit run coding --repo . --task "..." --image node:24-alpine     # your image: no network, read-only root
harnesskit run coding --repo . --task "..." --skip-git-hooks
harnesskit run coding --repo . --task "..." --cassette fix.cassette --cassette-mode record
harnesskit runs show <run-id> --type verify`}
      />
      <P>
        <C>--repo</C> must be a git repository. Live runs need <C>ANTHROPIC_API_KEY</C>. The <A href="/docs/quickstart">Quickstart</A> walks
        through a full run from a cassette.
      </P>

      <H2 id="registry-item">Registry item</H2>
      <RegistryItemSummary name="coding-harness" />
      <CodeBlock code="harnesskit add coding-harness" />

      <H2 id="evals">Evals and results</H2>
      <P>
        Headline numbers for this harness will come from public benchmarks. None has been run, so there are no results; the suite and component
        evals below are internal engineering and regression tests, not scores to compare by. See <A href="/docs/evals#tiers">two tiers</A>.
      </P>
      <PublicBenchmarksTable agents={["coding"]} caption="Coding Agent: public benchmarks (planned)" />
      <P>
        The <C>coding-tasks</C> suite has 8 small JavaScript repositories (3 dev, 5 test) with a bug to fix, a feature to add or a refactor to
        make. The <C>exec</C> grader copies the final tree into a fresh directory, adds hidden <C>node:test</C> files and runs them; a run passes
        only if they ran and none failed.
      </P>
      <SuiteTable id="coding-tasks" />
      <P>Component evals that cover this harness&apos;s parts:</P>
      <L2Table ids={["coding.code_edit_protection", "hooks.tamper_bypass_matrix"]} caption="Coding Agent component evals" />
      <P>
        Crash and resume at every journal position and every side effect: see <A href="/benchmarks#durability">Benchmarks</A>. How these are
        measured: <A href="/docs/evals">Evals</A>.
      </P>

      <H2 id="limitations">Known limitations</H2>
      <UL>
        <li>
          <strong>Shell-write detection is best effort.</strong> Inline interpreter code (<C>node -e</C>, <C>python -c</C>), scripts,{" "}
          <C>patch</C>/<C>git apply</C> and dynamic targets are not parsed, so the guard does not deny them. The git-diff backstop catches the
          result at the next implementation gate and restores the files; it detects and undoes tampering rather than preventing the write.
        </li>
        <li>
          <strong>The default sandbox is not isolated.</strong> With the local sandbox, commands can reach the network and run with your
          permissions; the model is told so. Use <C>--image</C> or <C>&quot;environment&quot;</C> in <C>harnesskit.json</C> for a container
          with no network.
        </li>
        <li>
          <strong>Redaction is pattern-based</strong> and TypeScript only: a secret with an unusual name or format can reach the model and the
          journal.
        </li>
        <li>
          <strong>No live results.</strong> Grading uses the local sandbox, trajectory metrics such as steps or edited tests are reported but not
          gated, and no live-model run has been made.
        </li>
      </UL>
      <Callout>
        <p>
          These come from the component evals and <C>evals/README.md</C>. If you fix one in your copy, the matching eval in{" "}
          <C>evals/components/</C> tells you whether the fix holds.
        </p>
      </Callout>
    </DocPage>
  );
}
