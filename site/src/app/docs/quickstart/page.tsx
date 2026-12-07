import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, CodeBlock, H2, OL, P } from "@/components/docs/prose";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/quickstart",
  title: "Quickstart",
  description:
    "Initialise a project, copy the Coding Agent in with harnesskit add, run it offline from a cassette, inspect the run with runs ls and runs show, then crash it and resume it.",
});

const TOC = [
  { id: "before", title: "Before you start" },
  { id: "init", title: "1. Initialise a project" },
  { id: "add", title: "2. Add the Coding Agent" },
  { id: "target", title: "3. A repository with a bug" },
  { id: "run", title: "4. Run the Coding Agent" },
  { id: "inspect", title: "5. Inspect the run" },
  { id: "crash", title: "6. Crash it and resume it" },
  { id: "live", title: "Running live" },
];

const TASK = "add(2, 3) returns -1 instead of 5. Fix it.";

export default function Page() {
  return (
    <DocPage
      path="/docs/quickstart"
      title="Quickstart"
      source="site/src/app/docs/quickstart/page.tsx"
      toc={TOC}
      lead={
        <>
          Copy the Coding Agent into a project, run it against a small repository with a bug, read its journal, then kill it mid-run and
          resume it. Every output below is real, captured on 2026-12-07 and trimmed; long paths are shortened.
        </>
      }
    >
      <H2 id="before">Before you start</H2>
      <P>
        Follow <A href="/docs/installation">Installation</A> so that <C>harnesskit</C> runs from your checkout. The examples set{" "}
        <C>HK</C> to the checkout&apos;s path.
      </P>
      <Callout title="This walkthrough replays a cassette">
        <p>
          A live run needs an <C>ANTHROPIC_API_KEY</C>, and no live run has been recorded yet. So step 4 replays a{" "}
          <A href="/docs/guides/record-and-replay">cassette</A>: model responses recorded from the scripted Coding Agent run that the CLI&apos;s own
          tests use (<C>cli/test/helpers.ts</C>). Everything except the model is real: the harness, the tools, the gates, the test runs, the
          git commits and the journal. The scripted &quot;model&quot; deliberately tries two forbidden edits, so you can see the guards deny them.
        </p>
      </Callout>

      <H2 id="init">1. Initialise a project</H2>
      <P>
        <C>harnesskit init</C> writes <C>harnesskit.json</C>: the language, where <C>add</C> copies items, which registry to use and the default
        models. <C>--yes</C> takes every default.
      </P>
      <CodeBlock
        lang="console"
        code={`$ mkdir my-agent && cd my-agent && git init -q
$ echo '{ "name": "my-agent", "type": "module" }' > package.json
$ harnesskit init --yes
✓ Wrote harnesskit.json

  language    ts
  installDir  harness/
  registry    default · ~/code/harnesskit/registry (local checkout)
  models      main anthropic:claude-opus-5-5
              reviewer anthropic:claude-sonnet-5-5
              worker anthropic:claude-haiku-5-5

Next
  $ harnesskit list
  $ harnesskit add coding-harness`}
      />

      <H2 id="add">2. Add the Coding Agent</H2>
      <P>
        <C>add</C> resolves the item&apos;s registry dependencies, copies every file into <C>harness/</C> and rewrites relative imports to the
        copied locations, so the tree compiles on its own.
      </P>
      <CodeBlock
        lang="console"
        code={`$ harnesskit add coding-harness
✓ Resolved coding-harness + 13 dependencies (core-types, jcs, durable, runtime, sandbox, env-probe, code-tools, storage, tools, context, memory, skills, kernel)
  registry ~/code/harnesskit/registry (local checkout)

  + harness/core/types.ts
  + harness/core/jcs.ts
  + harness/durable/context.ts
  + harness/durable/journal.ts
  + harness/runtime/loop.ts
  + harness/runtime/tool.ts
  + harness/runtime/redact.ts
  + harness/sandbox/sandbox.ts
  + harness/env/probe.ts
  + harness/env/diff.ts
  + harness/tools/code.ts
  + harness/tools/shell.ts
  + harness/storage/index.ts
  …
  + harness/memory/index.ts
  …
  + harness/kernel/index.ts
  + harness/kernel/harness.ts
  + harness/kernel/session.ts
  …
  + harness/common.ts
  + harness/coding/index.ts
  + harness/coding/recipe.ts
  + harness/coding/bootstrap.ts
  + harness/coding/prompts.ts

✓ Added 64 files to harness/

Install dependencies
  $ npm install -D @types/node@^24
  (or re-run with --install)

$ harnesskit diff coding-harness
✓ coding-harness matches the registry (3 files)`}
      />
      <P>
        These files are yours now. <A href="/docs/guides/customize-a-copied-harness">Customize a copied harness</A> shows how to change them
        and keep track of upstream.
      </P>

      <H2 id="target">3. A repository with a bug</H2>
      <P>
        The Coding Agent works on a git repository. This one has an <C>add()</C> that subtracts. It must match the fixture the cassette was
        recorded against, because the cassette is keyed by the exact requests the harness makes.
      </P>
      <CodeBlock
        code={`mkdir -p ../calc/src ../calc/test && cd ../calc
printf '{\\n  "name": "fixture",\\n  "type": "module",\\n  "scripts": {\\n    "test": "node --test"\\n  }\\n}\\n' > package.json
printf 'export function add(a, b) {\\n  return a - b;\\n}\\n\\nexport function sub(a, b) {\\n  return a - b;\\n}\\n' > src/math.js
printf '%s\\n' 'import { test } from "node:test";' 'import assert from "node:assert/strict";' \\
  'import { sub } from "../src/math.js";' 'test("sub", () => assert.equal(sub(5, 3), 2));' > test/sub.test.js
git init -q -b main && git add -A && git commit -q -m init
cd ../my-agent`}
      />
      <P>Then record the cassette from the CLI tests&apos; scripted run:</P>
      <CodeBlock
        code={`HK=~/code/harnesskit   # your checkout
node --input-type=module -e "import { recordCassette } from '$HK/cli/test/helpers.ts'; await recordCassette('fix.cassette');"`}
      />

      <H2 id="run">4. Run the Coding Agent</H2>
      <P>
        <C>harnesskit run coding</C> runs the harness in-process and renders its journal live. With <C>--cassette-mode replay</C> no API key is
        needed, and a request that is not in the cassette fails instead of calling the API.
      </P>
      <CodeBlock
        lang="console"
        code={`$ harnesskit run coding --repo ../calc --task "${TASK}" --cassette fix.cassette --cassette-mode replay
▲ HarnessKit · Coding Agent
  run       coding-29d649399f98
  repo      ~/calc
  task      add(2, 3) returns -1 instead of 5. Fix it.
  models    main anthropic:claude-opus-5-5 · reviewer anthropic:claude-sonnet-5-5
  cassette  fix.cassette (replay)

   0.0s  ▲ run started coding 0.1.0 · profile standard · sandbox local · env 70910eb867b0
   0.0s  ● intake
   0.0s    › code_search  "export function add" ✓
   0.1s    › submit_intake ✓
   0.1s  ✓ intake · 2 steps · 72ms
   0.2s    › bootstrap.baseline
   0.3s  ● specify
   0.3s    › code_view  test/sub.test.js ✓
   0.3s    › code_create  src/hack.js ✗ denied: In the specify phase you may only create or edit test f…
   0.4s    › code_create  test/add.test.js ✓
   0.4s    › submit_spec ✓
   0.4s  ✓ specify · 4 steps · 134ms
   0.6s  ✓ gate spec passed · exit 1,1
   0.6s  ● localize
   0.6s    › code_view  src/math.js ✓
   0.6s    › submit_localization ✓
   0.6s  ✓ localize · 2 steps · 76ms
   0.7s  ● implement
   0.8s    › code_view  test/add.test.js ✓
   0.8s    › code_edit  test/add.test.js ✗ denied: test/add.test.js is a protected test file. Change th…
   0.8s    › code_view  src/math.js ✓
   0.9s    › code_edit  src/math.js ✓
   0.9s    › submit_implementation ✓
   0.9s  ✓ implement · 5 steps · 167ms
   1.2s  ✓ gate implementation passed · spec 0 · full 0 · lint 0
   1.2s  ● review.skeptic
   1.2s    › submit_review ✓
   1.2s  ✓ review.skeptic · 1 step · 39ms
   1.5s    › commit 376ad8e
   1.5s    › commit ccac597

✓ Succeeded in 1.7s · 5 phases · 14 steps · 14 tool calls · 1.7k tokens

  run dir  ~/calc/.harness/runs/coding-29d649399f98
  journal  ~/calc/.harness/runs/coding-29d649399f98/journal.jsonl
  commits  376ad8e test: reproduce add() subtracts instead of adding
           ccac597 fix: add() subtracts instead of adding`}
      />
      <P>Read it top to bottom:</P>
      <OL>
        <li>
          <strong>run started</strong> names the sandbox and the hash of the environment the run started in. The full fingerprint is in the
          run&apos;s <C>env.json</C>; see <A href="/docs/concepts/sandbox-and-environments">Sandbox and environments</A>.
        </li>
        <li>
          <strong>intake</strong> classifies the task as a bug fix.
        </li>
        <li>
          <strong>specify</strong> writes a failing test first. A hook denies the attempt to create <C>src/hack.js</C>, because only test files
          may change in this phase. The <strong>spec gate</strong> runs the test twice on the unchanged code and requires it to fail both
          times (exit 1,1).
        </li>
        <li>
          <strong>implement</strong> fixes the code. A guard denies editing the now-protected test. The <strong>implementation gate</strong> checks
          that the protected tests are unchanged, then requires the spec, the full suite and lint to pass.
        </li>
        <li>
          <strong>review.skeptic</strong> reviews the diff in a fresh context, then the harness makes two commits: the failing test first, then the
          fix. The commits run the repository&apos;s git hooks, if it has any (<C>--skip-git-hooks</C> opts out).
        </li>
      </OL>
      <P>
        The token count comes from the scripted responses, not a real model. The default run id is a hash of the task and repo, so
        re-running the same command resumes the same run rather than starting over.
      </P>

      <H2 id="inspect">5. Inspect the run</H2>
      <P>Everything below is derived from the run&apos;s journal. Use <C>--cwd</C> for runs in another repository.</P>
      <CodeBlock
        lang="console"
        code={`$ harnesskit runs ls --cwd ../calc
  RUN                  HARNESS  STATUS     STARTED (UTC)        DURATION  STEPS  TOOLS  TOKENS
  coding-29d649399f98  coding   ✓ success  2026-12-07 09:48:04  1.5s      14     14     1.7k

1 run · details: harnesskit runs show <id>

$ harnesskit runs show coding-29 --cwd ../calc
coding-29d649399f98  ✓ success
  harness  coding · 0.1.0 · profile standard
  started  2026-12-07 09:48:04 UTC · 1.5s
  totals   168 events · 5 phases · 14 steps · 14 tool calls · 1.7k tokens
  models   main anthropic:claude-opus-5-5 · reviewer anthropic:claude-sonnet-5-5
  gates    ✓ spec  ✓ implementation
  journal  .harness/runs/coding-29d649399f98/journal.jsonl

   SEQ       T+  EVENT           DETAIL
     0      0ms  run.started     coding · 0.1.0 · profile standard · main=anthropic:claude-opus-5-5 reviewer=anthrop…
     1      5ms  phase.started   intake
     6     26ms  model.response  tool_use · 100→20 tok · calls code_search
     7     30ms  tool.call       code_search "export function add"
    10     40ms  tool.result     src/math.js:1: export function add(a, b) {
   …
    49    335ms  tool.call       code_create src/hack.js
    50    339ms  tool.result     error: Denied: In the specify phase you may only create or edit test files; src/hac…
   …
    72    562ms  verify.result   spec pass exit 1,1
   …
   144     1.2s  verify.result   implementation pass spec 0 · full 0 · lint 0
   …
   167     1.5s  run.finished    success

  112 events hidden; --all shows them

  case file  .harness/runs/coding-29d649399f98/case.json
  fields     baseline, commands, implementation, intake, localization, profile, result, reviews, spec, task

$ git -C ../calc log --oneline
ccac597 fix: add() subtracts instead of adding
376ad8e test: reproduce add() subtracts instead of adding
e4f4132 init`}
      />
      <P>
        A unique prefix of the run id is enough (<C>coding-29</C>). <C>runs show --type verify</C> filters the timeline, <C>--all</C> includes
        the activity and model-request events, and <C>runs replay &lt;id&gt;</C> re-renders the live log from the journal without
        re-executing anything.
      </P>

      <H2 id="crash">6. Crash it and resume it</H2>
      <P>
        Make a fresh copy of the buggy repository as <C>../calc2</C> (repeat step 3), start the same run with a fixed run id, and kill the
        process part-way through:
      </P>
      <CodeBlock
        lang="console"
        code={`$ harnesskit run coding --repo ../calc2 --task "${TASK}" --cassette fix.cassette --cassette-mode replay --run-id demo
▲ HarnessKit · Coding Agent
  run       demo
  …
   0.0s  ▲ run started coding 0.1.0 · profile standard · sandbox local · env 70910eb867b0
   …
   0.3s  ● specify
   …
   0.4s  ✓ specify · 4 steps · 138ms
Killed: 9

$ harnesskit runs ls --cwd ../calc2
  RUN   HARNESS  STATUS        STARTED (UTC)        DURATION  STEPS  TOOLS  TOKENS
  demo  coding   ◌ incomplete  2026-12-07 09:48:21  410ms     6      6      720

1 run · details: harnesskit runs show <id> · 1 resumable: harnesskit runs resume <id>

$ harnesskit runs resume demo --cwd ../calc2
▲ HarnessKit · Coding Agent
  run       demo  resuming · 71 events journaled
  repo      ~/calc2
  task      add(2, 3) returns -1 instead of 5. Fix it.
  models    main anthropic:claude-opus-5-5 · reviewer anthropic:claude-sonnet-5-5
  cassette  fix.cassette (replay)

   0.1s  ✓ gate spec passed · exit 1,1
   0.1s  ● localize
   0.2s    › code_view  src/math.js ✓
   0.2s    › submit_localization ✓
   0.2s  ✓ localize · 2 steps · 79ms
   0.3s  ● implement
   0.4s    › code_view  test/add.test.js ✓
   0.5s    › code_edit  test/add.test.js ✗ denied: test/add.test.js is a protected test file. Change th…
   0.5s    › code_view  src/math.js ✓
   0.6s    › code_edit  src/math.js ✓
   0.6s    › submit_implementation ✓
   0.6s  ✓ implement · 5 steps · 301ms
   0.9s  ✓ gate implementation passed · spec 0 · full 0 · lint 0
   1.0s  ● review.skeptic
   1.0s    › submit_review ✓
   1.0s  ✓ review.skeptic · 1 step · 39ms
   1.2s    › commit d8df57b
   1.3s    › commit a752b47

✓ Succeeded in 1.3s · 5 phases · 14 steps · 14 tool calls · 1.7k tokens

$ git -C ../calc2 log --oneline
a752b47 fix: add() subtracts instead of adding
d8df57b test: reproduce add() subtracts instead of adding
e4f4132 init`}
      />
      <P>
        The 71 journaled events were replayed, not re-executed: no model call was repeated and no file was edited twice. Execution went live
        again at the first activity without a journaled result (here the spec gate), and the run ended with exactly two new commits, as
        before. The resumed run keeps the environment hash it recorded at start; <C>harnesskit env diff demo --cwd ../calc2</C> shows what
        changed since.{" "}
        <C>runs resume</C> repeats the saved <C>invocation.json</C> with the same run id. When the harness itself crashes (rather than being
        killed), the CLI exits with code 75 and prints the resume command. <A href="/docs/guides/crash-and-resume">Crash and resume</A> covers the
        details and the limits.
      </P>

      <H2 id="live">Running live</H2>
      <P>
        With <C>ANTHROPIC_API_KEY</C> set, drop the cassette flags to call the API, or record while you do:
      </P>
      <CodeBlock
        code={`export ANTHROPIC_API_KEY=...
harnesskit run coding --repo . --task "add(2, 3) returns -1; fix it"
harnesskit run coding --repo . --task "add(2, 3) returns -1; fix it" --cassette fix.cassette --cassette-mode record`}
      />
      <P>
        Live runs bill your Anthropic account directly. The defaults are Opus 5.5 for the main role, Sonnet 5.5 for review and Haiku 5.5 for
        workers; see <A href="/pricing">Pricing</A> for the per-token rates the eval runner uses.
      </P>
    </DocPage>
  );
}
