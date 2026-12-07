/** The four reference harnesses, shared by the landing page and /harnesses. */
export type HarnessInfo = {
  slug: "coding" | "triage" | "research" | "multi";
  name: string;
  item: string;
  href: string;
  topology: string;
  body: string;
  phases: string[];
  gates: string[];
  run: string;
  suite: string;
};

export const HARNESSES: HarnessInfo[] = [
  {
    slug: "coding",
    name: "Coding Agent",
    item: "coding-harness",
    href: "/docs/agents/coding",
    topology: "pipeline · gated retry",
    body: "Takes a task and a git repository to a verified, committed change. Writes a failing test first, implements behind ground-truth gates and tamper guards, then commits the test before the fix.",
    phases: ["intake", "bootstrap", "specify", "localize", "implement", "review", "finalize"],
    gates: ["spec fails before the fix", "spec, suite and lint pass after"],
    run: 'harnesskit run coding --repo . --task "..."',
    suite: "coding-tasks",
  },
  {
    slug: "triage",
    name: "Bug Triage",
    item: "triage-harness",
    href: "/docs/agents/triage",
    topology: "workflow · branching",
    body: "Takes a new issue to a labelled, evidence-backed decision. Deduplicates against the tracker, reproduces in the sandbox, checks production signals on demand, and leaves severe escalations for a human.",
    phases: ["intake", "enrich", "dedupe", "reproduce", "observe", "root cause", "classify", "act"],
    gates: ["repro fails 3 of 3 runs", "impact numbers match recorded queries"],
    run: "harnesskit run triage --repo . --issue issue.json --tracker tracker.json",
    suite: "triage-labelled",
  },
  {
    slug: "research",
    name: "Deep Research",
    item: "research-harness",
    href: "/docs/agents/research",
    topology: "fan-out · fan-in",
    body: "Answers a question with a cited report from a recorded source corpus. A claim enters the report only if its quotes appear verbatim in sources the researcher fetched.",
    phases: ["scope", "plan", "research waves", "verify claims", "gap analysis", "write", "render"],
    gates: ["quotes verbatim in the source", "report cites only verified claims"],
    run: 'harnesskit run research --question "..." --sources corpus.json',
    suite: "research-qa",
  },
  {
    slug: "multi",
    name: "Multi-Agent Orchestration",
    item: "multi-agent-harness",
    href: "/docs/agents/multi-agent",
    topology: "task DAG · merge queue",
    body: "Splits a goal into a task DAG, runs a Coding Agent per task in its own git worktree, derives each result from git, and merges only what passes its acceptance checks on the integration branch.",
    phases: ["decompose", "validate DAG", "task agents", "derive from git", "merge queue", "supervise", "accept"],
    gates: ["task acceptance in its worktree", "task and global acceptance after merge"],
    run: 'harnesskit run multi --repo . --goal "..."',
    suite: "orchestration-projects",
  },
];
