import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, CodeBlock, H2, H3, P, Planned, Table, UL } from "@/components/docs/prose";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/concepts/models-and-adapters",
  title: "Models and adapters",
  description:
    "The ModelAdapter interface, the Anthropic adapter (opaque thinking passthrough, server-side refusal fallbacks, effort), cassettes for record and replay, and which providers are planned.",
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
        <C>ScriptedAdapter</C> returns pre-written results in order. <C>PhaseScriptAdapter</C> (in <C>harness-common</C>) picks a script by the
        phase named in the system prompt and indexes it by the number of assistant turns so far, which makes scripted runs safe to crash and
        resume. The evals&apos; sanity runs, the crash-resume eval and most tests use these instead of a model.
      </P>

      <H2 id="roles">Model roles and defaults</H2>
      <Table
        head={["Role", "Default", "Used for"]}
        rows={[
          ["main", <C key="m">anthropic:claude-opus-5-5</C>, "Every phase unless stated otherwise"],
          ["reviewer", <C key="m">anthropic:claude-sonnet-5-5</C>, "The Coding Agent's lens reviews"],
          ["worker", <C key="m">anthropic:claude-haiku-5-5</C>, "Cheaper sub-tasks: duplicate adjudication in triage, researchers in Deep Research"],
        ]}
      />
      <P>
        Set them per project in <A href="/docs/cli#config">harnesskit.json</A> or per run with <C>--model</C>, <C>--reviewer</C> and{" "}
        <C>--worker</C>. <C>capabilities/anthropic.json</C> holds each model&apos;s context window, tool and reasoning capabilities and dated
        per-token prices; the eval runner uses the prices for cost accounting and reports cost as unknown when a price is missing.
      </P>

      <H2 id="other-providers">Other providers</H2>
      <Planned title="Planned: more provider adapters">
        <p>
          OpenAI (Responses API), an OpenAI-compatible adapter for open-weight models, and Google are designed (design doc 03 §4) and not built.
          Until they exist, <code>harnesskit run</code> rejects any model ref whose provider is not <code>anthropic</code> before anything is
          journaled.
        </p>
      </Planned>
    </DocPage>
  );
}
