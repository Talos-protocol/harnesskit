"use client";

import { Diagram, Edge, Label, Node, Pulse } from "./kit";

const VB = "0 0 480 224";

/** Coding Agent — spec-first pipeline with gated retry. */
export function CodingDiagram() {
  const C = 4.4;
  return (
    <Diagram
      viewBox={VB}
      title="Coding agent flow: write a failing spec, implement, pass the gate (spec, suite and lint), review, commit. A failed gate or a blocking review loops back to implement; every step is journaled."
    >
      <Edge d="M0 94H16" />
      <Edge d="M112 94H136" />
      <Edge d="M232 94H256" />
      <Edge d="M352 94H376" />
      <Edge d="M424 76V36" />
      <Edge d="M424 112V150H184V112" dashed />
      <Edge d="M64 112V162" dashed />
      <Label x={432} y={44}>
        commit
      </Label>
      <Label x={304} y={166} anchor="middle">
        retry with feedback
      </Label>

      <Node x={16} y={76} w={96} h={36} label="spec" sub="tests first" />
      <Node x={136} y={76} w={96} h={36} label="implement" sub="code_edit" />
      <Node x={256} y={76} w={96} h={36} label="gate" sub="suite + lint" tone="accent" />
      <Node x={376} y={76} w={96} h={36} label="review" sub="lens" />
      <Node x={16} y={162} w={96} h={32} label="journal" tone="ghost" />

      <Pulse d="M112 94H136" delay={0.2} duration={0.5} cycle={C} />
      <Pulse d="M232 94H256" delay={0.9} duration={0.5} cycle={C} />
      <Pulse d="M352 94H376" delay={1.6} duration={0.5} cycle={C} />
      <Pulse d="M424 112V150H184V112" delay={2.3} duration={1.3} cycle={C} />
      <Pulse d="M64 112V162" delay={0} duration={0.7} cycle={C} />
    </Diagram>
  );
}

/** Bug Triage — reproduce, classify behind a grounding gate, then branch. */
export function TriageDiagram() {
  const C = 4.6;
  return (
    <Diagram
      viewBox={VB}
      title="Bug triage flow: an issue is reproduced in the sandbox and classified behind a grounding gate, with duplicate candidates from the tracker; it ends as a duplicate, an escalation that waits for a human, or needs-info."
    >
      <Edge d="M104 94H124" />
      <Edge d="M220 94H240" />
      <Edge d="M336 94H350V34H372" />
      <Edge d="M336 94H372" />
      <Edge d="M336 94H350V154H372" />
      <Edge d="M288 112V162" dashed arrow={false} />
      {/* approval gate on the escalation branch */}
      <path d="M356 88l6 6-6 6-6-6z" className="fill-background stroke-terminal" strokeWidth="1" />
      <Label x={362} y={124} anchor="middle">
        human
      </Label>

      <Node x={16} y={76} w={88} h={36} label="issue" sub="intake" />
      <Node x={124} y={76} w={96} h={36} label="reproduce" sub="sandbox" />
      <Node x={240} y={76} w={96} h={36} label="classify" sub="grounded" tone="accent" />
      <Node x={240} y={162} w={96} h={32} label="dedupe" tone="ghost" />
      <Node x={372} y={18} w={96} h={32} label="duplicate" />
      <Node x={372} y={78} w={96} h={32} label="escalate" />
      <Node x={372} y={138} w={96} h={32} label="needs-info" />

      <Pulse d="M104 94H124" delay={0} duration={0.5} cycle={C} />
      <Pulse d="M220 94H240" delay={0.8} duration={0.5} cycle={C} />
      <Pulse d="M288 162V112" delay={1.3} duration={0.6} cycle={C} />
      <Pulse d="M336 94H372" delay={2.1} duration={0.7} cycle={C} />
      <Pulse d="M336 94H350V154H372" delay={2.9} duration={0.9} cycle={C} />
    </Diagram>
  );
}

/** Deep Research — plan, fan out to researchers, fan in to a verified claim graph. */
export function ResearchDiagram() {
  const C = 4.8;
  return (
    <Diagram
      viewBox={VB}
      title="Deep research flow: a question is planned into sub-questions, each researched over a recorded source corpus; verbatim quotes are verified into a claim graph, and the report passes a citation gate."
    >
      <Edge d="M88 94H104" />
      <Edge d="M192 94H202V34H216" />
      <Edge d="M192 94H216" />
      <Edge d="M192 94H202V154H216" />
      <Edge d="M312 34H326V94H344" />
      <Edge d="M312 94H344" />
      <Edge d="M312 154H326V94" arrow={false} />
      <Edge d="M406 112V162" dashed />

      <Node x={16} y={76} w={72} h={36} label="question" />
      <Node x={104} y={76} w={88} h={36} label="plan" sub="sub-questions" />
      <Node x={216} y={18} w={96} h={32} label="researcher" />
      <Node x={216} y={78} w={96} h={32} label="researcher" />
      <Node x={216} y={138} w={96} h={32} label="researcher" />
      <Node x={344} y={76} w={124} h={36} label="claim graph" sub="verbatim quotes" tone="accent" />
      <Node x={344} y={162} w={124} h={32} label="citation gate" tone="ghost" />

      <Pulse d="M88 94H104" delay={0} duration={0.5} cycle={C} />
      <Pulse d="M192 94H202V34H216" delay={0.7} duration={0.7} cycle={C} />
      <Pulse d="M192 94H216" delay={0.7} duration={0.7} cycle={C} />
      <Pulse d="M192 94H202V154H216" delay={0.7} duration={0.7} cycle={C} />
      <Pulse d="M312 34H326V94H344" delay={1.9} duration={0.7} cycle={C} />
      <Pulse d="M312 94H344" delay={1.9} duration={0.7} cycle={C} />
      <Pulse d="M312 154H326V94H344" delay={1.9} duration={0.7} cycle={C} />
      <Pulse d="M406 112V162" delay={2.9} duration={0.6} cycle={C} />
    </Diagram>
  );
}

/** Multi-Agent Orchestration — a supervisor, task agents in worktrees, a merge queue. */
export function OrchestrationDiagram() {
  const C = 5;
  return (
    <Diagram
      viewBox={VB}
      title="Multi-agent orchestration: a supervisor decomposes the goal into a task DAG and gives each task to a Coding Agent in its own git worktree; results are derived from git and merged through a gated queue into the integration branch."
    >
      <Edge d="M240 50V80" />
      <Edge d="M180 98H160V34H144" />
      <Edge d="M300 98H320V34H336" />
      <Edge d="M180 108H160V150H144" />
      <Edge d="M300 108H320V150H336" />
      {/* merge queue into the integration branch */}
      <path d="M40 206H440" className="stroke-border-strong" strokeWidth="1" strokeDasharray="1 3" vectorEffect="non-scaling-stroke" />
      <Edge d="M84 166V206" arrow={false} />
      <Edge d="M396 166V206" arrow={false} />
      <Edge d="M240 124V206" arrow={false} />
      <Label x={248} y={200}>
        merge queue · integration
      </Label>

      <Node x={180} y={18} w={120} h={32} label="goal" tone="ghost" align="middle" />
      <Node x={180} y={80} w={120} h={44} label="supervisor" sub="DAG · retry/drop" tone="accent" align="middle" />
      <Node x={24} y={18} w={120} h={32} label="agent · task a" />
      <Node x={336} y={18} w={120} h={32} label="agent · task b" />
      <Node x={24} y={134} w={120} h={32} label="agent · task c" />
      <Node x={336} y={134} w={120} h={32} label="agent · task d" />

      <Pulse d="M240 50V80" delay={0} duration={0.5} cycle={C} />
      <Pulse d="M180 98H160V34H144" delay={0.7} duration={0.7} cycle={C} />
      <Pulse d="M300 108H320V150H336" delay={1.3} duration={0.7} cycle={C} />
      <Pulse d="M180 108H160V150H144" delay={1.9} duration={0.7} cycle={C} />
      <Pulse d="M300 98H320V34H336" delay={2.5} duration={0.7} cycle={C} />
      <Pulse d="M84 206H396" delay={3.2} duration={1.2} cycle={C} />
    </Diagram>
  );
}

/** The diagram for a harness slug (see src/lib/harnesses.ts). */
export function HarnessDiagram({ slug }: { slug: "coding" | "triage" | "research" | "multi" }) {
  if (slug === "coding") return <CodingDiagram />;
  if (slug === "triage") return <TriageDiagram />;
  if (slug === "research") return <ResearchDiagram />;
  return <OrchestrationDiagram />;
}
