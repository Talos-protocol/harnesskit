import { DocPage } from "@/components/docs/doc-page";
import { A, C, CodeBlock, H2, H3, P, Planned, Table, UL } from "@/components/docs/prose";
import { RegistryItemSummary } from "@/components/docs/registry-item";
import { PublicBenchmarksTable } from "@/components/evals/public-benchmarks";
import { L2Table, SuiteTable } from "@/components/evals/tables";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/agents/multi-agent",
  title: "Multi-Agent Orchestration",
  description:
    "The Multi-Agent harness: a supervisor decomposes a goal into a task DAG, a Coding Agent runs each task in its own git worktree, results are derived from git, and a gated merge queue integrates them.",
});

const TOC = [
  { id: "overview", title: "Overview" },
  { id: "phases", title: "Phases" },
  { id: "gates", title: "Gates" },
  { id: "durability", title: "Durability" },
  { id: "guarantees", title: "What it guarantees" },
  { id: "usage", title: "CLI usage" },
  { id: "registry-item", title: "Registry item" },
  { id: "evals", title: "Evals and results" },
  { id: "limitations", title: "Known limitations" },
];

export default function Page() {
  return (
    <DocPage
      path="/docs/agents/multi-agent"
      title="Multi-Agent Orchestration"
      source="site/src/app/docs/agents/multi-agent/page.tsx"
      toc={TOC}
      lead={
        <>
          Takes a goal that spans several changes, splits it into tasks, gives each task to a Coding Agent in its own git worktree, and integrates
          only the results that pass their checks. The supervisor can retry or drop a task, but it can never mark one done.
        </>
      }
    >
      <H2 id="overview">Overview</H2>
      <P>
        <C>ts/src/harnesses/multi/index.ts</C> (registry item <C>multi-agent-harness</C>, which depends on <C>coding-harness</C>): decompose →
        validate the DAG → for each task in dependency order, a Coding Agent in a worktree → re-derive the result from git → merge queue →
        supervisor on failure → global acceptance.
      </P>

      <H2 id="phases">Phases</H2>
      <Table
        head={["Phase", "Kind", "What happens"]}
        rows={[
          ["decompose", "model (main)", <>Splits the goal into a small DAG of vertical slices. Each task has an objective, dependencies, an <C>acceptance_command</C>, the path globs it may change (<C>area</C>), paths it must not touch and a <C>mechanical</C> flag. Submitted with <C>submit_dag</C>, which validates the DAG.</>],
          ["task", "Coding Agent", <>For each task, a fresh worktree branched from the integration branch (<C>hk/&lt;run&gt;/integration</C>) and a full Coding Agent run in it. A <C>mechanical</C> task runs on the worker model.</>],
          ["derive", "code", "Lists the files the task changed from git, checks them against the task's area and do-not-modify globs, and runs the acceptance command itself. The agent's own report is not evidence."],
          ["merge", "code", "Merges the task branch into the integration branch with --no-ff, then runs the task's acceptance command and the global acceptance there. A failure reverts the merge."],
          [<>supervise.<em>task</em>.<em>n</em></>, "model (main)", "On any failure: retry with a sharper objective, or drop with a reason. Two attempts per task by default. Dropping a task drops the tasks that depend on it."],
          ["accept", "code", "Runs the global acceptance on the integration branch. The run succeeds only if it passes and nothing was dropped."],
        ]}
      />

      <H2 id="gates">Gates</H2>
      <H3 id="dag-validation">DAG validation</H3>
      <P>
        <C>validateDag</C> never throws on model input. It collects every problem, one line each, and returns them together as{" "}
        <C>Not accepted: …</C> feedback for the planner. It rejects:
      </P>
      <UL>
        <li>an empty plan, and tasks that are not objects or have missing or mistyped fields;</li>
        <li>empty, duplicate or unsafe ids (ids end up in branch names and shell commands);</li>
        <li>
          blank, absolute or <C>..</C> entries in <C>area</C>;
        </li>
        <li>dependencies on unknown tasks (with a hint when only the case differs), and cycles, printed as a path;</li>
        <li>
          <strong>ownership conflicts</strong>: two tasks with no dependency path between them whose <C>area</C> globs can match a common path.
          Running them in either order is a merge conflict waiting to happen.
        </li>
      </UL>
      <P>
        Overlap is decided by <C>globsOverlap</C>, which is exact for literals, <C>*</C>, <C>?</C>, <C>**</C> and <C>[...]</C> classes, and
        conservative (it reports overlap) for negated classes.
      </P>
      <H3 id="scope-and-acceptance">Scope and acceptance</H3>
      <P>
        A task attempt counts only if its Coding Agent succeeded, it changed no file outside its area or on its do-not-modify list, and its
        acceptance command passes in the worktree, then again after merging, together with the global acceptance.
      </P>

      <H3 id="routing">Model routing</H3>
      <P>
        A task the planner marks <C>mechanical</C> runs its child Coding Agent with <C>models.worker</C> as the author model; its reviewer stays on
        the main tier (<C>models.reviewer</C>, or <C>models.main</C>). Every other task uses the main model. Each attempt&apos;s tier and model id
        are journaled in <C>agent.delegated</C> and <C>agent.returned</C> and kept in the case file. The CLI defaults the worker to <C>anthropic:claude-haiku-5-5</C>; code that calls the harness
        without a worker model runs every task on the main model.
      </P>

      <H2 id="durability">Durability</H2>
      <P>
        Each task attempt is one activity in the supervisor&apos;s journal, and each child Coding Agent keeps its own journal (run id{" "}
        <C>&lt;run&gt;.&lt;task&gt;.a&lt;n&gt;</C>) in its worktree. After a crash, the supervisor replays its journal and a child that was mid-run
        resumes from its own. Worktrees live under <C>.harness/worktrees/&lt;run&gt;/</C>.
      </P>

      <H2 id="guarantees">What it guarantees</H2>
      <UL>
        <li>Nothing reaches the integration branch without passing its task&apos;s acceptance command and the global acceptance there.</li>
        <li>What a task changed is read from git, never taken from the agent.</li>
        <li>No two independent tasks are allowed to own overlapping files.</li>
        <li>Your main branch is not touched; the result is the integration branch.</li>
      </UL>

      <H2 id="usage">CLI usage</H2>
      <CodeBlock
        code={`harnesskit run multi --repo . --goal "add CSV and JSON exporters"
harnesskit run multi --repo . --goal "..." --worker anthropic:claude-haiku-5-5
harnesskit runs show <run-id> --type verify
git log --oneline --first-parent hk/<run-id>/integration`}
      />
      <P>
        <C>--repo</C> must be a git repository. <C>--profile</C> sets the profile of the task agents. The run summary names the integration branch;
        merge it yourself when you are satisfied.
      </P>

      <H2 id="registry-item">Registry item</H2>
      <RegistryItemSummary name="multi-agent-harness" />
      <CodeBlock code="harnesskit add multi-agent-harness" />

      <H2 id="evals">Evals and results</H2>
      <P>
        Headline numbers for this harness will come from public benchmarks. None has been run, so there are no results; the suite and component
        evals below are internal engineering and regression tests, not scores to compare by. See <A href="/docs/evals#tiers">two tiers</A>.
      </P>
      <PublicBenchmarksTable agents={["multi"]} caption="Multi-Agent: public benchmarks (planned)" />
      <P>
        The <C>orchestration-projects</C> suite has 6 small multi-file goals (2 dev, 4 test) that decompose into two or three tasks. The{" "}
        <C>exec</C> grader runs hidden <C>node:test</C> files against the integration branch.
      </P>
      <SuiteTable id="orchestration-projects" />
      <L2Table ids={["multi.validate_dag", "multi.ownership_globs"]} caption="Multi-Agent component evals" />

      <H2 id="limitations">Known limitations</H2>
      <UL>
        <li>
          <strong>Plan quality is not checked.</strong> <C>validateDag</C> checks structure and ownership. It does not check that tasks are
          vertical slices rather than horizontal layers, or that each is a sensible size.
        </li>
        <li>
          <strong>Conservative overlap.</strong> Do-not-modify exclusions are not subtracted from an <C>area</C> when checking ownership, and
          negated <C>[!...]</C> classes count as overlapping, so some safe plans are rejected.
        </li>
        <li>
          <strong>Sequential.</strong> Tasks run one at a time in dependency order, even when they are independent.
        </li>
        <li>
          <strong>Inherited limits.</strong> Every Coding Agent limitation applies to each task, including best-effort shell-write detection
          behind the git-diff backstop. See <A href="/docs/agents/coding#limitations">Coding Agent</A>.
        </li>
        <li>
          <strong>No cost baseline.</strong> The suite does not yet compare cost against solving the same goals with a single Coding Agent.
        </li>
      </UL>
      <Planned title="Planned: parallel tasks">
        <p>
          Running independent tasks in parallel, with area leases so two agents never own the same files, is designed for the elite profile and
          not built.
        </p>
      </Planned>
    </DocPage>
  );
}
