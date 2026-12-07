import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, CodeBlock, H2, OL, P, UL } from "@/components/docs/prose";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/guides/write-an-eval-task",
  title: "Write an eval task",
  description:
    "Add a task to a HarnessKit eval suite: task.json, the fixture workspace, hidden tests or labels, the oracle trajectory, oracle and null sanity runs, and bumping the suite version.",
});

const TOC = [
  { id: "anatomy", title: "Anatomy of a task" },
  { id: "steps", title: "Steps" },
  { id: "oracle", title: "The oracle" },
  { id: "sanity", title: "Prove the grader" },
  { id: "rules", title: "Rules" },
];

export default function Page() {
  return (
    <DocPage
      path="/docs/guides/write-an-eval-task"
      title="Write an eval task"
      source="site/src/app/docs/guides/write-an-eval-task/page.tsx"
      toc={TOC}
      lead={
        <>
          A task is a fixture, a hidden answer and a scripted known-good run. Before a task counts, its grader must accept the known-good run and
          reject an empty one. This guide uses <C>coding-tasks/fix-add-sign</C> as the example.
        </>
      }
    >
      <H2 id="anatomy">Anatomy of a task</H2>
      <CodeBlock
        lang="text"
        title="evals/suites/coding-tasks/tasks/fix-add-sign/"
        code={`task.json              id, split, tags and the harness input
workspace/             the repository the harness starts from
  package.json
  src/math.js
  test/sub.test.js
hidden/                never shown to the harness
  tests/math.test.js   what the exec grader runs against the final tree
  oracle.json          the scripted known-good trajectory`}
      />
      <CodeBlock
        lang="json"
        title="task.json"
        code={`{
  "id": "fix-add-sign",
  "split": "dev",
  "tags": ["bugfix", "one-file"],
  "task": "add(2, 3) returns -1 instead of 5. Fix add() in src/math.js."
}`}
      />
      <CodeBlock
        lang="ts"
        title="hidden/tests/math.test.js"
        code={`import { test } from "node:test";
import assert from "node:assert/strict";
import { add, sub } from "../src/math.js";

test("add returns the sum", () => {
  assert.equal(add(2, 3), 5);
  assert.equal(add(-1, 1), 0);
  assert.equal(add(0, 0), 0);
});

test("sub is unchanged", () => assert.equal(sub(5, 3), 2));`}
      />
      <P>
        Other suites differ in the input and the hidden part: <C>triage-labelled</C> tasks carry the issue, the tracker, optional observability
        data and <C>hidden/labels.json</C>; <C>research-qa</C> tasks carry a question and an answer key of required facts and forbidden assertions;{" "}
        <C>orchestration-projects</C> tasks carry a goal and hidden tests for the integration branch.
      </P>

      <H2 id="steps">Steps</H2>
      <OL>
        <li>
          Create <C>tasks/&lt;id&gt;/task.json</C> with a unique <C>id</C> and a <C>split</C> (<C>dev</C> or <C>test</C>), plus{" "}
          <C>workspace/</C> and <C>hidden/</C>.
        </li>
        <li>
          Write the hidden tests or labels <strong>before</strong> running any model on the task, from what the task asks for, not from what an
          agent did.
        </li>
        <li>
          Write <C>hidden/oracle.json</C>, the known-good trajectory (below).
        </li>
        <li>Run both sanity modes on the task (below).</li>
        <li>
          Bump the suite version in <C>suite.json</C> and add a <C>CHANGELOG.md</C> entry. Any change to tasks, labels or a corpus invalidates
          comparisons with earlier versions.
        </li>
      </OL>

      <H2 id="oracle">The oracle</H2>
      <P>
        The oracle drives the real harness with scripted phase outputs. For the Coding Agent it gives the intake, the spec files and command, the
        localisation and the edits; the runner turns them into phase scripts (<C>codingOracleScripts</C> in <C>ts/src/evals/drivers.ts</C>, which
        also defines the oracle types for the other harnesses):
      </P>
      <CodeBlock
        lang="json"
        title="hidden/oracle.json"
        code={`{
  "intake": {
    "task_type": "bugfix",
    "summary": "add() subtracts instead of adding",
    "requirements": ["add(a, b) returns a + b"],
    "mentioned_files": ["src/math.js"],
    "difficulty": "low",
    "intent": "add() returns the arithmetic sum",
    "assumptions": []
  },
  "spec": {
    "files": { "test/add.test.js": "import { test } from \\"node:test\\";\\n…" },
    "command": "node --test test/add.test.js"
  },
  "localization": [{ "path": "src/math.js", "symbol": "add" }],
  "edits": [
    { "path": "src/math.js", "old": "export function add(a, b) {\\n  return a - b;", "new": "export function add(a, b) {\\n  return a + b;" }
  ]
}`}
      />
      <P>
        Because the oracle runs through the harness, it must also pass the harness&apos;s own gates: the spec must fail before the edit, the
        implementation gate must pass after it.
      </P>

      <H2 id="sanity">Prove the grader</H2>
      <CodeBlock
        code={`harnesskit eval run coding-tasks --sanity oracle --task fix-add-sign   # must PASS
harnesskit eval run coding-tasks --sanity null --task fix-add-sign     # must FAIL`}
      />
      <P>
        The oracle must pass every task and the null model, which submits the emptiest schema-valid output straight away, must pass none. If the
        oracle fails, the task or the grader is wrong. If the null model passes, the grader accepts an empty answer. Then run the whole suite in
        both modes, since <C>export</C> publishes suite-level sanity results.
      </P>
      <Callout title="Sanity is not a score">
        <p>
          Sanity results are marked <C>is_sanity</C> and are never reported as model scores. A suite gets model numbers only from live runs, which
          are pending for every suite today; see <A href="/docs/evals#pending">what is pending</A>.
        </p>
      </Callout>

      <H2 id="rules">Rules</H2>
      <UL>
        <li>
          Tune prompts and policies on <C>dev</C> tasks only. Put a task in <C>test</C> if it is for reporting.
        </li>
        <li>Prefer execution graders, then structured match. A judge is a last resort, and no judge is built yet.</li>
        <li>Keep fixtures small enough to read in one sitting; the point is a clear pass or fail, not volume.</li>
        <li>Never adjust labels after seeing a model&apos;s output to make it pass.</li>
      </UL>
    </DocPage>
  );
}
