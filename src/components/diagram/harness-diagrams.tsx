"use client";

import { Diagram, Edge, Label, Node, Pulse } from "./kit";

const VB = "0 0 480 224";

/** Coding Agent — linear pipeline with a test-driven retry loop. */
export function CodingDiagram() {
  const C = 4.4;
  return (
    <Diagram
      viewBox={VB}
      title="Coding agent flow: plan, edit, run tests, verify. Failed verification loops back to edit; plans are checkpointed."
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
        retry on failure
      </Label>

      <Node x={16} y={76} w={96} h={36} label="plan" sub="planner" />
      <Node x={136} y={76} w={96} h={36} label="edit" sub="fs.patch" />
      <Node x={256} y={76} w={96} h={36} label="test" sub="sandbox" />
      <Node x={376} y={76} w={96} h={36} label="verify" sub="verifier" tone="accent" />
      <Node x={16} y={162} w={96} h={32} label="checkpoint" tone="ghost" />

      <Pulse d="M112 94H136" delay={0.2} duration={0.5} cycle={C} />
      <Pulse d="M232 94H256" delay={0.9} duration={0.5} cycle={C} />
      <Pulse d="M352 94H376" delay={1.6} duration={0.5} cycle={C} />
      <Pulse d="M424 112V150H184V112" delay={2.3} duration={1.3} cycle={C} />
      <Pulse d="M64 112V162" delay={0} duration={0.7} cycle={C} />
    </Diagram>
  );
}

/** Bug Triage — reproduce, classify, then branch through an approval gate. */
export function TriageDiagram() {
  const C = 4.6;
  return (
    <Diagram
      viewBox={VB}
      title="Bug triage flow: an issue is reproduced and classified, using dedupe memory, then routed to duplicate, an approval-gated escalation, or needs-info."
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
        gate
      </Label>

      <Node x={16} y={76} w={88} h={36} label="issue" sub="intake" />
      <Node x={124} y={76} w={96} h={36} label="reproduce" sub="sandbox" />
      <Node x={240} y={76} w={96} h={36} label="classify" sub="classifier" tone="accent" />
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

/** Deep Research — plan, fan out to parallel searchers, fan in to synthesis. */
export function ResearchDiagram() {
  const C = 4.8;
  return (
    <Diagram
      viewBox={VB}
      title="Deep research flow: a query is planned, fanned out to parallel web, docs and code searchers, then fanned in to synthesis with citation verification."
    >
      <Edge d="M88 94H104" />
      <Edge d="M192 94H202V34H216" />
      <Edge d="M192 94H216" />
      <Edge d="M192 94H202V154H216" />
      <Edge d="M312 34H326V94H344" />
      <Edge d="M312 94H344" />
      <Edge d="M312 154H326V94" arrow={false} />
      <Edge d="M406 112V162" dashed />

      <Node x={16} y={76} w={72} h={36} label="query" />
      <Node x={104} y={76} w={88} h={36} label="planner" sub="decompose" />
      <Node x={216} y={18} w={96} h={32} label="search.web" />
      <Node x={216} y={78} w={96} h={32} label="search.docs" />
      <Node x={216} y={138} w={96} h={32} label="search.code" />
      <Node x={344} y={76} w={124} h={36} label="synthesize" sub="rank + prune" tone="accent" />
      <Node x={344} y={162} w={124} h={32} label="cite-verify" tone="ghost" />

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

/** Multi-Agent Orchestration — hub and spoke over a shared memory bus. */
export function OrchestrationDiagram() {
  const C = 5;
  return (
    <Diagram
      viewBox={VB}
      title="Multi-agent orchestration: an orchestrator, guided by a model router, delegates to coder, reviewer, researcher and tester agents that share memory over an agent-to-agent bus."
    >
      <Edge d="M240 50V80" />
      <Edge d="M180 98H160V34H144" />
      <Edge d="M300 98H320V34H336" />
      <Edge d="M180 108H160V150H144" />
      <Edge d="M300 108H320V150H336" />
      {/* shared memory bus */}
      <path d="M40 206H440" className="stroke-border-strong" strokeWidth="1" strokeDasharray="1 3" vectorEffect="non-scaling-stroke" />
      <Edge d="M84 166V206" arrow={false} />
      <Edge d="M396 166V206" arrow={false} />
      <Edge d="M240 124V206" arrow={false} />
      <Label x={248} y={200}>
        shared-memory · a2a
      </Label>

      <Node x={180} y={18} w={120} h={32} label="model-router" tone="ghost" align="middle" />
      <Node x={180} y={80} w={120} h={44} label="orchestrator" sub="delegate · merge" tone="accent" align="middle" />
      <Node x={24} y={18} w={120} h={32} label="coder" />
      <Node x={336} y={18} w={120} h={32} label="reviewer" />
      <Node x={24} y={134} w={120} h={32} label="researcher" />
      <Node x={336} y={134} w={120} h={32} label="tester" />

      <Pulse d="M240 50V80" delay={0} duration={0.5} cycle={C} />
      <Pulse d="M180 98H160V34H144" delay={0.7} duration={0.7} cycle={C} />
      <Pulse d="M300 108H320V150H336" delay={1.3} duration={0.7} cycle={C} />
      <Pulse d="M180 108H160V150H144" delay={1.9} duration={0.7} cycle={C} />
      <Pulse d="M300 98H320V34H336" delay={2.5} duration={0.7} cycle={C} />
      <Pulse d="M84 206H396" delay={3.2} duration={1.2} cycle={C} />
    </Diagram>
  );
}
