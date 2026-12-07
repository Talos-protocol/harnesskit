import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, CodeBlock, H2, P, Planned, Table, UL, Status } from "@/components/docs/prose";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs",
  title: "Introduction",
  description:
    "What HarnessKit is: source-owned agent-harness components copied into your repository, a durable journaled runtime, four reference harnesses and evals. What exists today.",
});

const TOC = [
  { id: "what-it-is", title: "What HarnessKit is" },
  { id: "source-owned", title: "The source-owned model" },
  { id: "what-exists", title: "What exists today" },
  { id: "what-does-not", title: "What does not exist yet" },
  { id: "where-next", title: "Where to go next" },
];

export default function Page() {
  return (
    <DocPage
      path="/docs"
      title="Introduction"
      source="site/src/app/docs/page.tsx"
      toc={TOC}
      lead={
        <>
          HarnessKit is open infrastructure for building reliable AI agent harnesses: components you copy into your own repository, a
          durable runtime that journals every step, four complete reference harnesses, and evals that measure them. Think shadcn/ui,
          but for agent engineering.
        </>
      }
    >
      <Callout title="Status" tone="warn">
        <p>
          <strong>Early development. Not ready for production use.</strong> The CLI runs from a git checkout and is not on npm. Only the
          Anthropic adapter exists, and no live-model eval scores have been published. <A href="/docs/status">Status and roadmap</A> lists
          what is built and what is planned.
        </p>
      </Callout>

      <H2 id="what-it-is">What HarnessKit is</H2>
      <P>
        A <strong>harness</strong> is everything around a model call that turns it into an agent that finishes a task: the loop, the tools,
        the prompts, the checks that decide whether the work is done, and the record of what happened. HarnessKit ships those parts as
        plain TypeScript source:
      </P>
      <UL>
        <li>
          <strong>A spec</strong> (<C>harnesskit/0.1</C>): JSON Schemas for messages, tools and journal events, plus canonical JSON (RFC
          8785) so hashes match byte for byte across languages. See <A href="/docs/concepts/protocol">Protocol</A>.
        </li>
        <li>
          <strong>A durable runtime</strong>: every model call and tool call is an activity written to an append-only journal before the
          code continues. A crashed run resumes from its journal without re-billing model calls or repeating side effects. See{" "}
          <A href="/docs/concepts/durable-execution">Durable execution</A>.
        </li>
        <li>
          <strong>Four reference harnesses</strong>: a <A href="/docs/agents/coding">Coding Agent</A>, <A href="/docs/agents/triage">Bug Triage</A>,{" "}
          <A href="/docs/agents/research">Deep Research</A> and <A href="/docs/agents/multi-agent">Multi-Agent orchestration</A>. Each is a
          workflow of phases that ends at ground-truth gates (tests, verbatim quotes, recorded query results), not at the model&apos;s claim
          of success.
        </li>
        <li>
          <strong>A registry and a CLI</strong>: <C>harnesskit add coding-harness</C> copies the harness and its dependencies into your
          project and rewrites imports, the way shadcn copies components. See <A href="/docs/registry">Registry</A> and{" "}
          <A href="/docs/cli">CLI reference</A>.
        </li>
        <li>
          <strong>Evals</strong>: component evals with measured numbers, four task suites whose graders have been validated with sanity
          runs, and a crash-at-every-position durability eval. See <A href="/docs/evals">Evals</A>.
        </li>
      </UL>

      <H2 id="source-owned">The source-owned model</H2>
      <P>
        Nothing runs on a HarnessKit server, because there is none. <C>harnesskit add</C> copies files into a directory of your project
        (default <C>harness/</C>). From then on the code is yours: edit prompts, change gates, delete phases. <C>harnesskit diff</C> shows how
        your copy has drifted from the registry, so you can still pull upstream fixes by hand.
      </P>
      <CodeBlock
        lang="console"
        title="harnesskit add coding-harness (output trimmed)"
        code={`$ harnesskit add coding-harness
✓ Resolved coding-harness + 13 dependencies (core-types, jcs, durable, runtime, sandbox, env-probe, code-tools, storage, tools, context, memory, skills, kernel)

  + harness/core/types.ts
  + harness/durable/context.ts
  + harness/runtime/loop.ts
  + harness/env/probe.ts
  …
  + harness/kernel/index.ts
  + harness/common.ts
  + harness/coding/index.ts
  + harness/coding/recipe.ts

✓ Added 64 files to harness/`}
      />
      <P>
        Runs write their state into <C>.harness/runs/&lt;run-id&gt;/</C> inside the repository they work on: the journal
        (<C>journal.jsonl</C>), the case file (<C>case.json</C>), the saved invocation and a fingerprint of the environment the run started
        in (<C>env.json</C>). You can read, replay and resume them with <C>harnesskit runs</C>.
      </P>

      <H2 id="what-exists">What exists today</H2>
      <Table
        head={["Area", "State"]}
        rows={[
          ["Spec, canonical JSON, test vectors", <Status key="s" kind="done" />],
          ["Durable journal, positional replay, side-effect classes, reconcile, unknown-outcome suspension", <Status key="s" kind="done">TS, Python, Rust</Status>],
          ["Four harnesses (coding, triage, research, multi-agent)", <Status key="s" kind="partial">TypeScript only</Status>],
          ["Model adapters", <Status key="s" kind="partial">Anthropic, cassette, scripted</Status>],
          ["CLI and registry", <Status key="s" kind="partial">From a checkout</Status>],
          ["Evals", <Status key="s" kind="partial">L2 measured · L3 sanity only</Status>],
        ]}
      />
      <P>
        The protocol is provider-neutral by design, but the only provider adapter that exists is Anthropic&apos;s. The Python and Rust
        implementations cover the runtime and conformance, not the harnesses.
      </P>
      <P>
        HarnessKit runs wherever you run it and does not manage that environment. It records what it finds (toolchains, lockfile hashes,
        commit, sandbox) in every run and repro capsule, and tells you when it changed. See{" "}
        <A href="/docs/concepts/sandbox-and-environments">Sandbox and environments</A>.
      </P>

      <H2 id="what-does-not">What does not exist yet</H2>
      <Planned title="Planned, not built">
        <p>
          npm publishing and a hosted registry (today: run from a checkout); harness ports to Python and Rust; checkpoints; the elite-profile
          machinery in the recipes; the memory blackboard and vector recall; smoke tests of host mode inside each real host; the HTTP
          recording proxy; live-model eval results, the LLM judge and the L4 model matrix; results on public benchmarks. The full list is on{" "}
          <A href="/docs/status">Status</A>.
        </p>
      </Planned>
      <P>
        The full list, mirrored from the repository README, is on <A href="/docs/status">Status and roadmap</A>.
      </P>

      <H2 id="where-next">Where to go next</H2>
      <UL>
        <li>
          <A href="/docs/installation">Installation</A>: clone the repository and put <C>harnesskit</C> on your PATH.
        </li>
        <li>
          <A href="/docs/quickstart">Quickstart</A>: copy the Coding Agent into a project, run it offline from a cassette, inspect the run, then
          crash it and resume it.
        </li>
        <li>
          <A href="/docs/concepts/durable-execution">Durable execution</A>: the idea the rest of the system is built on.
        </li>
      </UL>
    </DocPage>
  );
}
