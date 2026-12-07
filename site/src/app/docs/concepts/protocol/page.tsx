import { DocPage } from "@/components/docs/doc-page";
import { A, C, CodeBlock, H2, H3, P, Planned, Table, UL } from "@/components/docs/prose";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/concepts/protocol",
  title: "Protocol",
  description:
    "The harnesskit/0.1 spec: JSON Schemas for messages, tools and journal events, opaque parts, canonical JSON (RFC 8785) and request hashing, shared by TypeScript, Python and Rust.",
});

const TOC = [
  { id: "spec", title: "The spec" },
  { id: "messages", title: "Messages and parts" },
  { id: "steps", title: "Step requests and results" },
  { id: "tools", title: "Tools" },
  { id: "canonical-json", title: "Canonical JSON and hashing" },
  { id: "events", title: "Journal events" },
  { id: "process-protocol", title: "Harness process protocol" },
];

const EMITTED = [
  ["run.started / run.finished", "A run begins and ends; run.finished carries the outcome"],
  ["run.suspended", "An external side effect has an unknown outcome; a human must confirm"],
  ["phase.started / phase.finished", "A harness phase (intake, specify, research.w1.q2, …) begins and ends"],
  ["step.started", "One model step within a phase"],
  ["model.request / model.response", "The canonical request hash, then the result: stop reason, usage, parts, the model that answered"],
  ["tool.call / tool.result", "A tool call and its (possibly truncated) result"],
  ["activity.started / activity.completed / activity.failed", "The durable lifecycle of every model call, tool call and side effect"],
  ["case.updated", "A field of the run's case file changed"],
  ["verify.result", "A ground-truth gate ran: pass or fail, exit codes, failures"],
  ["budget.exceeded", "A phase ran out of steps or tokens"],
  ["approval.requested", "A decision needs a human (Bug Triage s0/s1 escalations)"],
  ["agent.returned", "A Multi-Agent task agent finished"],
];

export default function Page() {
  return (
    <DocPage
      path="/docs/concepts/protocol"
      title="Protocol"
      source="site/src/app/docs/concepts/protocol/page.tsx"
      toc={TOC}
      lead={
        <>
          One language-neutral contract, <C>harnesskit/0.1</C>, defines what a model step, a tool and a journal event look like. The
          TypeScript, Python and Rust implementations follow it byte for byte, which is what lets one journal or cassette serve all three.
        </>
      }
    >
      <H2 id="spec">The spec</H2>
      <P>
        The spec lives in <C>spec/</C> as JSON Schema (draft 2020-12) plus prose. If an implementation and the spec disagree, the spec wins
        and the implementation fails conformance.
      </P>
      <Table
        head={["File", "Defines"]}
        rows={[
          [<C key="f">spec/VERSION</C>, <C key="v">harnesskit/0.1</C>],
          [<C key="f">spec/messages.schema.json</C>, "Message, Part, StepRequest, StepResult, Usage"],
          [<C key="f">spec/tools.schema.json</C>, "ToolSpec: annotations, permission and side-effect class"],
          [<C key="f">spec/events.schema.json</C>, "The journal event envelope and every event type"],
          [<C key="f">spec/capabilities.schema.json</C>, "Per-model capabilities (context window, tools, reasoning, pricing)"],
          [<C key="f">spec/canonical-json.md</C>, "Canonicalisation and hashing rules"],
          [<C key="f">spec/examples/jcs-vectors.json</C>, "Test vectors every implementation runs in CI"],
        ]}
      />
      <P>
        The TypeScript types in <C>ts/src/core/types.ts</C> mirror the schemas by hand; generating them from the schemas is planned (design
        doc 07).
      </P>

      <H2 id="messages">Messages and parts</H2>
      <P>
        A message has a role (<C>user</C>, <C>assistant</C> or <C>tool</C>) and a list of parts. There are four part types:
      </P>
      <CodeBlock
        lang="ts"
        title="ts/src/core/types.ts"
        code={`type TextPart       = { type: "text"; text: string };
type ToolCallPart   = { type: "tool_call"; id: string; name: string; input: unknown };
type ToolResultPart = { type: "tool_result"; call_id: string; content: TextPart[]; is_error: boolean };
type OpaquePart     = { type: "opaque"; provider: string; model: string; payload: unknown };`}
      />
      <UL>
        <li>
          Tool results live in <C>tool</C>-role messages in the normalised form. Each adapter maps them to its provider&apos;s shape (Anthropic
          wants them in user turns).
        </li>
        <li>
          <strong>Opaque parts</strong> carry provider-bound content such as thinking blocks. They are returned to the same provider and model
          byte for byte, and never edited, reordered or merged. An adapter that receives an opaque part from a different model drops it. See{" "}
          <A href="/docs/concepts/models-and-adapters#opaque-parts">Models and adapters</A>.
        </li>
        <li>History is append-only: the runtime never rewrites earlier turns.</li>
      </UL>

      <H2 id="steps">Step requests and results</H2>
      <P>
        A <strong>step</strong> is one model call. The runtime sends a <C>StepRequest</C> (model ref, system prompt, messages, tools sorted by
        name, <C>tool_choice</C> of <C>auto</C> or <C>none</C>, optional reasoning effort, max output tokens) and gets back a{" "}
        <C>StepResult</C>: the assistant message, a stop reason (<C>end_turn</C>, <C>tool_use</C>, <C>max_tokens</C>, <C>refusal</C>,{" "}
        <C>pause</C>, <C>stop_sequence</C>), token usage and the model that actually answered. Model refs are{" "}
        <C>&lt;provider&gt;:&lt;model-id&gt;</C>, for example <C>anthropic:claude-opus-5-5</C>. Forcing a specific tool is deliberately not
        part of the core.
      </P>

      <H2 id="tools">Tools</H2>
      <P>A tool spec describes the tool to the model and tells the runtime how to treat it:</P>
      <Table
        head={["Field", "Meaning"]}
        rows={[
          [<C key="f">name</C>, <>Matches <C>^[a-z][a-z0-9_]{"{0,63}"}$</C>, namespaced: <C>code_view</C>, <C>shell_run</C>.</>],
          [<C key="f">description</C>, "Written for the model, including when not to use the tool."],
          [<C key="f">input_schema</C>, "JSON Schema of the input. Missing required fields come back to the model as an error result."],
          [<C key="f">annotations</C>, <><C>read_only</C>, <C>destructive</C>, <C>idempotent</C>, <C>open_world</C>, <C>parallel_safe</C>; they mirror MCP tool annotations.</>],
          [<C key="f">permission</C>, <><C>read</C>, <C>write</C> or <C>dangerous</C>.</>],
          [<C key="f">effect</C>, <>The side-effect class durable execution uses: <C>pure</C>, <C>sandbox</C>, <C>idempotent_external</C> or <C>external</C>. Derived from the annotations when absent.</>],
          [<C key="f">max_result_chars</C>, "Results longer than this are truncated by Unicode code points, with a notice, identically in every language."],
        ]}
      />
      <P>
        More on effects in <A href="/docs/concepts/durable-execution#effects">Durable execution</A>, and on hooks and submit tools in{" "}
        <A href="/docs/concepts/tools-hooks-and-gates">Tools, hooks and gates</A>.
      </P>

      <H2 id="canonical-json">Canonical JSON and hashing</H2>
      <P>
        All three implementations must produce identical bytes for identical values, so canonicalisation follows RFC 8785 (JCS): keys sorted by
        UTF-16 code units, no whitespace, ECMAScript number formatting, <C>-0</C> written as <C>0</C>, lowercase <C>\u00XX</C> escapes for
        control characters and every other character written literally. <C>hash(value)</C> is the lowercase hex SHA-256 of the canonical
        form.
      </P>
      <P>
        The request hash is what keys a <A href="/docs/guides/record-and-replay">cassette</A>, and the canonical form is what the replay
        determinism check compares. That is why one recording can serve TypeScript, Python and Rust.
      </P>

      <H2 id="events">Journal events</H2>
      <P>Every run writes one JSONL file, one event per line:</P>
      <CodeBlock
        lang="json"
        title="An event from the quickstart run's journal"
        code={`{"v":"harnesskit/0.1","run_id":"coding-29d649399f98","seq":72,"ts":"2026-12-07T06:31:54.356Z","type":"verify.result","data":{"phase":"specify","gate":"spec","pass":true,"exit_codes":[1,1]}}`}
      />
      <P>
        <C>seq</C> is strictly increasing and gap-free. <C>ts</C> is excluded from conformance comparisons. The event types the TypeScript
        harnesses emit today:
      </P>
      <Table head={["Type", "Emitted when"]} rows={EMITTED.map(([t, w]) => [<C key="t">{t}</C>, w])} />
      <H3 id="reserved-events">Reserved event types</H3>
      <Planned title="Reserved in the schema, not emitted yet">
        <p>
          <code>run.resumed</code>, <code>segment.started</code>, <code>model.retry</code>, <code>model.fallback</code>,{" "}
          <code>approval.resolved</code>, <code>signal.received</code>, <code>timer.set</code>, <code>timer.fired</code>,{" "}
          <code>context.applied</code>, <code>memory.read</code>, <code>memory.write</code>, <code>checkpoint.saved</code>,{" "}
          <code>budget.warning</code>, <code>agent.delegated</code> and <code>error</code> are in <code>spec/events.schema.json</code> for features
          that are designed but not built (approval signals, timers, checkpoints, the memory layer, context policies).
        </p>
      </Planned>

      <H2 id="process-protocol">Harness process protocol</H2>
      <Planned title="Planned: harnesses as processes">
        <p>
          Design doc 01 §7 specifies a JSON-RPC protocol over stdio (<code>harnesskit/1</code>) so that one eval runner could drive a harness
          written in any language. It is not built: the eval runner and the CLI import the TypeScript harnesses in-process. The conformance suite
          drives each language through its own small CLI instead (<code>conformance/README.md</code>).
        </p>
      </Planned>
    </DocPage>
  );
}
