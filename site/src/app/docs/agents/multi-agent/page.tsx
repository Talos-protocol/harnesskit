import { DocPage } from "@/components/docs/doc-page";
import { A, C, CodeBlock, H2, H3, P, Planned, Table, UL } from "@/components/docs/prose";
import { RegistryItemSummary } from "@/components/docs/registry-item";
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
          ["task", "Coding Agent", <>For each task, a fresh worktree branched from the integration branch (<C>hk/&lt;run&gt;/integration</C>) and a full Coding Agent run in it.</>],
          ["derive", "code", "Lists the files the task changed from git, checks them against the task's area and do-not-modify globs, and runs the acceptance command itself. The agent's own report is not evidence."],
          ["merge", "code", "Merges the task branch into the integration branch with --no-ff, then runs the task's acceptance command and the global acceptance there. A failure reverts the merge."],
          [<>supervise.<em>task</em>.<em>n</em></>, "model (main)", "On any failure: retry with a sharper objective, or drop with a reason. Two attempts per task by default. Dropping a task drops the tasks that depend on it."],
          ["accept", "code", "Runs the global acceptance on the integration branch. The run succeeds only if it passes and nothing was dropped."],
        ]}
      />

      <H2 id="gates">Gates</H2>
      <H3 id="dag-validation">DAG validation</H3>
      <P>
        Rejects duplicate task ids, tasks without an acceptance command or area, dependencies on unknown tasks and cycles. A rejected DAG goes
        back to the supervisor as <C>Not accepted: &lt;problem&gt;</C>.
      </P>
      <H3 id="scope-and-acceptance">Scope and acceptance</H3>
      <P>
        A task attempt counts only if its Coding Agent succeeded, it changed no file outside its area or on its do-not-modify list, and its
        acceptance command passes in the worktree, then again after merging, together with the global acceptance.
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
        <li>Your main branch is not touched; the result is the integration branch.</li>
      </UL>

      <H2 id="usage">CLI usage</H2>
      <CodeBlock
        code={`harnesskit run multi --repo . --goal "add CSV and JSON exporters"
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
        The <C>orchestration-projects</C> suite has 6 small multi-file goals (2 dev, 4 test) that decompose into two or three tasks. The{" "}
        <C>exec</C> grader runs hidden <C>node:test</C> files against the integration branch.
      </P>
      <SuiteTable id="orchestration-projects" />
      <L2Table ids={["multi.validate_dag", "multi.ownership_globs"]} caption="Multi-Agent component evals" />

      <H2 id="limitations">Known limitations</H2>
      <UL>
        <li>
          <strong><C>validateDag</C> gaps.</strong> It accepts an empty plan, a blank or string <C>area</C>, an empty task id, and independent tasks
          that own the same files; some malformed fields make it throw instead of rejecting cleanly.
        </li>
        <li>
          <strong>Globs.</strong> <C>[...]</C> character classes in area and do-not-modify globs are not supported.
        </li>
        <li>
          <strong>Sequential.</strong> Tasks run one at a time in dependency order, even when they are independent.
        </li>
        <li>
          <strong>Inherited gaps.</strong> Every Coding Agent limitation applies to each task, including guard bypasses through{" "}
          <C>shell_run</C>. See <A href="/docs/agents/coding#limitations">Coding Agent</A>.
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
