import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, CodeBlock, H2, H3, P, Planned, Table, UL } from "@/components/docs/prose";
import { pageMetadata } from "@/lib/metadata";
import { repoFile } from "@/lib/site";

export const metadata = pageMetadata({
  path: "/docs/concepts/models-and-adapters",
  title: "Models and adapters",
  description:
    "The ModelAdapter interface, the Anthropic adapter (opaque thinking passthrough, server-side refusal fallbacks, effort), cassettes for record and replay, and what is planned: more provider adapters and a host-driven mode for your own agent.",
});

const TOC = [
  { id: "adapter-interface", title: "The adapter interface" },
  { id: "anthropic", title: "The Anthropic adapter" },
  { id: "opaque-parts", title: "Opaque parts", depth: 3 as const },
  { id: "fallbacks", title: "Refusal fallbacks", depth: 3 as const },
  { id: "cassettes", title: "Cassettes" },
  { id: "scripted", title: "Scripted adapters" },
  { id: "roles", title: "Model roles and defaults" },
  { id: "other-providers", title: "Other providers" },
  { id: "host-driven", title: "Your own agent as the host" },
];

export default function Page() {
  return (
    <DocPage
      path="/docs/concepts/models-and-adapters"
      title="Models and adapters"
      source="site/src/app/docs/concepts/models-and-adapters/page.tsx"
      toc={TOC}
      lead={
        <>
          Harnesses talk to models through one small interface. The protocol is provider-neutral by design; today the only provider adapter is
          Anthropic&apos;s, alongside a cassette adapter for record and replay and scripted adapters for tests.
        </>
      }
    >
      <H2 id="adapter-interface">The adapter interface</H2>
      <CodeBlock
        lang="ts"
        title="ts/src/core/types.ts"
        code={`interface ModelAdapter {
  readonly provider: string;
  step(req: StepRequest): Promise<StepResult>;
}`}
      />
      <P>
        An adapter maps a normalised <A href="/docs/concepts/protocol#steps">StepRequest</A> to one provider&apos;s API and maps the response back. It
        reports what happened: routing between models and fallback chains are not its job, and it adds no hidden prompts. Every call goes through the runtime
        as a durable activity, so the response is journaled before the harness sees it.
      </P>
      <Table
        head={["Registry item", "Status", "Use"]}
        rows={[
          [<C key="i">anthropic-adapter</C>, "experimental", "Live runs against the Anthropic Messages API"],
          [<C key="i">cassette-adapter</C>, "stable", "Record and replay model I/O, keyed by request hash"],
          [<C key="i">scripted-adapter</C>, "stable", "Pre-written step results for tests and conformance fixtures"],
        ]}
      />

      <H2 id="anthropic">The Anthropic adapter</H2>
      <P>
        <C>ts/src/adapters/anthropic.ts</C> uses the official <C>@anthropic-ai/sdk</C> (loaded only when a live <C>anthropic:*</C> run starts) and
        reads the key from <C>ANTHROPIC_API_KEY</C>. What it does:
      </P>
      <UL>
        <li>
          <strong>Tools</strong> are sent with their names, descriptions and input schemas. <C>tool_choice: &quot;none&quot;</C> omits them. A
          forced tool choice is never sent, because current models reject it.
        </li>
        <li>
          <strong>Effort</strong> maps to <C>output_config.effort</C>; thinking is left adaptive.
        </li>
        <li>
          <strong>Tool results</strong> become user-role <C>tool_result</C> blocks, and consecutive same-role turns are merged, without
          reordering or editing any part.
        </li>
        <li>
          <strong>Stop reasons</strong> are normalised: <C>model_context_window_exceeded</C> becomes <C>max_tokens</C>, <C>pause_turn</C> becomes{" "}
          <C>pause</C>.
        </li>
        <li>
          <strong>Usage</strong> includes cache read and write tokens.
        </li>
      </UL>
      <Callout title="Tested offline only">
        <p>
          The request and response mapping is unit-tested. No live run has been recorded to a cassette yet, so the adapter has not been
          exercised end to end in CI.
        </p>
      </Callout>

      <H3 id="opaque-parts">Opaque parts</H3>
      <P>
        Thinking, redacted-thinking and compaction blocks come back as <C>opaque</C> parts that carry the provider, the exact model and the
        original block. On the next request the adapter passes each one back byte for byte, but only to the model that produced it; for any
        other model it drops the part. This matters because providers bind reasoning state to the conversation that produced it: editing or
        reordering those blocks silently degrades later turns.
      </P>

      <H3 id="fallbacks">Refusal fallbacks</H3>
      <P>
        Server-side refusal fallbacks are on by default: the adapter sends the fallback beta header with <C>fallbacks: &quot;default&quot;</C>, and
        the API may answer with a different model. <C>StepResult.model</C> always records the model that actually answered, and that is what the
        journal and <C>harnesskit runs show</C> display. Pass <C>fallbacks: null</C> to the adapter to turn this off. A refusal that is not
        rerouted ends the phase with stop reason <C>refusal</C>, and its category and explanation are journaled.
      </P>
      <Planned title="Planned: client-side routing">
        <p>
          Fallback chains across providers, capability-based routing and a retry policy with journaled <code>model.retry</code> and{" "}
          <code>model.fallback</code> events belong to a routing primitive (design docs 03 §5 and 04) that is not built.
        </p>
      </Planned>

      <H2 id="cassettes">Cassettes</H2>
      <P>
        <C>CassetteAdapter</C> wraps another adapter. It canonicalises each request (RFC 8785), hashes it with SHA-256 and uses the hash as the
        key:
      </P>
      <Table
        head={["Mode", "Behaviour"]}
        rows={[
          [<C key="m">live</C>, "Pass every call through."],
          [<C key="m">record</C>, "Return a recorded result if there is one; otherwise call the inner adapter and save the request and result."],
          [<C key="m">replay</C>, "Return recorded results only. A request that is not in the cassette fails, naming the fields that differ from the closest recorded request."],
        ]}
      />
      <P>
        A cassette is a JSONL file of normalised requests and results, with no credentials. In the CLI, every role in a run (main, reviewer,
        worker) shares one cassette file. Replay needs no API key and no network, which is how the quickstart and the CLI tests run the Coding
        Agent end to end. See <A href="/docs/guides/record-and-replay">Record and replay</A>.
      </P>

      <H2 id="scripted">Scripted adapters</H2>
      <P>
        <C>ScriptedAdapter</C> returns pre-written results in order. <C>PhaseScriptAdapter</C> (in the <C>kernel</C> item&apos;s library) picks a script by the
        phase named in the system prompt and indexes it by the number of assistant turns so far, which makes scripted runs safe to crash and
        resume. The evals&apos; sanity runs, the crash-resume eval and most tests use these instead of a model.
      </P>

      <H2 id="roles">Model roles and defaults</H2>
      <Table
        head={["Role", "Default", "Used for"]}
        rows={[
          ["main", <C key="m">anthropic:claude-opus-5-5</C>, "Every phase unless stated otherwise"],
          ["reviewer", <C key="m">anthropic:claude-sonnet-5-5</C>, "The Coding Agent's lens reviews"],
          ["worker", <C key="m">anthropic:claude-haiku-5-5</C>, "Cheaper sub-tasks: duplicate adjudication in triage, researchers in Deep Research, mechanical tasks in Multi-Agent"],
        ]}
      />
      <P>
        Set them per project in <A href="/docs/cli#config">harnesskit.json</A> or per run with <C>--model</C>, <C>--reviewer</C> and{" "}
        <C>--worker</C>. <C>capabilities/anthropic.json</C> holds each model&apos;s context window, tool and reasoning capabilities and dated
        per-token prices; the eval runner uses the prices for cost accounting and reports cost as unknown when a price is missing.
      </P>

      <H2 id="other-providers">Other providers</H2>
      <P>
        Anthropic is the only provider adapter today. <C>harnesskit run</C> and the eval runner reject any model ref whose provider is not{" "}
        <C>anthropic</C> before anything is journaled.
      </P>
      <Planned title="Planned: more provider adapters (ADR-014)">
        <p>
          HarnessKit&apos;s direction is agent-agnostic: its own loop should run on any model provider. The adapters are designed in{" "}
          <A href={repoFile("docs/design/14-agent-agnostic.md")}>design doc 14</A> §7, in this order:
        </p>
        <ol className="my-3 list-decimal space-y-1 pl-5">
          <li>OpenAI, through the Responses API;</li>
          <li>OpenAI-compatible Chat Completions endpoints, for open-weight models and their dialects;</li>
          <li>Google Gemini;</li>
          <li>later, Azure, Vertex and Bedrock.</li>
        </ol>
        <p>
          Some providers attach opaque reasoning data to a text or tool-call part rather than sending it as a separate part, so the spec gains
          opaque sidecars (<code>harnesskit/0.2</code>), and the runtime will switch models only at a turn boundary with no pending tool calls.
          None of this is built.
        </p>
      </Planned>

      <H2 id="host-driven">Your own agent as the host</H2>
      <P>
        Today a harness runs in <strong>embedded mode</strong>: HarnessKit&apos;s runtime drives the loop and calls the model through an
        adapter. That is the mode behind every run, eval and number on this site.
      </P>
      <Planned title="Planned: host-driven mode (ADR-014)">
        <p>
          In a host-driven mode, the agent you already use (Claude Code, Codex, Cursor or Grok Build, GitHub Copilot, Antigravity and others)
          drives a harness through an MCP server plus skills and rules files that an <code>init --agent</code> option would write. The host keeps
          its own model and tools; HarnessKit supplies the procedure and runs the gates server-side.
        </p>
        <p>
          The host&apos;s own edit and shell tools do not pass through HarnessKit, so the design promises less than embedded mode: no verified
          outcome without passing gates, no out-of-order phases, and tampering detected by the git-diff backstop on every submit, with
          host-native pre-tool hooks as an extra layer where the host has them. Host-mode runs would be recorded as such and never mixed with
          embedded benchmarks. Read the full design, with the per-host matrix and guarantee levels, in{" "}
          <A href={repoFile("docs/design/14-agent-agnostic.md")}>docs/design/14-agent-agnostic.md</A>. Nothing of it is built.
        </p>
      </Planned>
    </DocPage>
  );
}
