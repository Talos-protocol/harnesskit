import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, CodeBlock, H2, H3, P, Planned, Table, UL } from "@/components/docs/prose";
import { RegistryItemSummary } from "@/components/docs/registry-item";
import { L2Table, SuiteTable } from "@/components/evals/tables";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/agents/coding",
  title: "Coding Agent",
  description:
    "The Coding Agent harness: intake, bootstrap, spec-first tests, localization, implementation behind ground-truth gates and tamper guards, lens review and bug-first commits. Usage, evals and known limitations.",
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
          ["finalize", "code", <>Runs the full suite again, rejects leftover <C>[DEBUG-</C> probes, and commits: for a bug fix, the failing test first (<C>test: reproduce …</C>), then the fix.</>],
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
        The spec command must pass, the full test suite must pass (unless it already failed at baseline), and lint must pass when a lint command
        was detected.
      </P>
      <H3 id="guards">Guards</H3>
      <UL>
        <li>
          During <strong>specify</strong>, only test files may be created or edited.
        </li>
        <li>
          During <strong>implement</strong>, every test that existed before the run and every new spec test is protected, and <C>shell_run</C>{" "}
          commands that bypass checks, force-push or reset history are denied.
        </li>
      </UL>
      <P>
        Denials go back to the model as tool errors and are journaled. See <A href="/docs/concepts/tools-hooks-and-gates#guards">Guards</A> for the
        exact rules.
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
      </UL>
      <P>It does not guarantee that the tests the model wrote are the right tests. That is what review is for, and review is a model.</P>

      <H2 id="usage">CLI usage</H2>
      <CodeBlock
        code={`harnesskit run coding --repo . --task "add(2, 3) returns -1; fix it"
harnesskit run coding --task-file task.md --no-commit
harnesskit run coding --repo . --task "..." --profile fast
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
          <strong>Guards can be bypassed through the shell.</strong> They inspect tool calls only, so <C>sed -i</C>, <C>rm</C> or{" "}
          <C>git checkout</C> through <C>shell_run</C> can change protected tests, as can absolute or case-variant paths. The bypass pattern misses{" "}
          <C>git commit -nm</C>, <C>-m x -n</C>, <C>core.hooksPath</C> and <C>HUSKY=0</C>, and wrongly denies <C>grep -n -m 1</C>.
        </li>
        <li>
          <strong>Stale-write protection has holes.</strong> <C>./a.js</C> and <C>a.js</C> are tracked as different files, and a file that changes
          after a resume is not detected.
        </li>
        <li>
          <strong>The harness&apos;s own commits skip your git hooks</strong> (<C>core.hooksPath=/dev/null</C>), so pre-commit checks do not run on
          them.
        </li>
        <li>
          <strong>The local sandbox has network access</strong>, although <C>shell_run</C> tells the model it has none.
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
