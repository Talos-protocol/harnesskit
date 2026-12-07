import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, CodeBlock, H2, P, Table, UL } from "@/components/docs/prose";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/guides/run-conformance",
  title: "Run conformance",
  description:
    "For contributors: run the cross-language conformance suite that checks the TypeScript, Python and Rust runtimes produce identical journals, including crashing in one language and resuming in another.",
});

const TOC = [
  { id: "what", title: "What it checks" },
  { id: "setup", title: "Setup" },
  { id: "run", title: "Run it" },
  { id: "cases", title: "The cases" },
  { id: "golden", title: "Changing golden files" },
];

export default function Page() {
  return (
    <DocPage
      path="/docs/guides/run-conformance"
      title="Run conformance"
      source="site/src/app/docs/guides/run-conformance/page.tsx"
      toc={TOC}
      lead={
        <>
          For contributors to the runtime. Conformance proves that the TypeScript, Python and Rust implementations behave identically, byte for
          byte, and that a run crashed in one language can be resumed by another.
        </>
      }
    >
      <H2 id="what">What it checks</H2>
      <P>For each case in <C>conformance/cases/</C>:</P>
      <UL>
        <li>
          <strong>Golden trajectory.</strong> Each language runs the case uninterrupted and its normalised journal must equal{" "}
          <C>conformance/golden/&lt;case&gt;.jsonl</C>.
        </li>
        <li>
          <strong>Crash at every position.</strong> For every journal position, one language runs the case with a simulated crash after that many
          appends (it must exit 75), and the next language resumes the same journal. The result must equal the golden file.
        </li>
      </UL>
      <P>
        Normalisation drops <C>ts</C> and <C>run_id</C> and the <C>reconciled</C> flag, then compares canonical JSON. Each language exposes a
        small CLI for this (<C>run --case &lt;case.json&gt; --journal &lt;path&gt; [--crash-after N]</C>); the fake tools and the scripted model
        are described in <C>conformance/README.md</C>.
      </P>

      <H2 id="setup">Setup</H2>
      <CodeBlock
        code={`(cd ts && pnpm install)
cargo build -q --manifest-path rust/Cargo.toml
(cd python && uv sync -q)`}
      />
      <P>You need Node 22.18+, python3 with uv, and a Rust toolchain. <C>harnesskit doctor</C> reports all three.</P>

      <H2 id="run">Run it</H2>
      <CodeBlock
        lang="console"
        code={`$ make conformance        # or: python3 conformance/run.py
  basic-tools: ok
  budget-steps: ok
  errors: ok
  external-reconcile: ok
  opaque-passthrough: ok
  submit: ok
  truncation-unicode: ok
  unknown-outcome: ok
165 checks, 0 failures`}
      />
      <P>
        That is a real run on 2026-12-07 with all three languages. Pass language names to run a subset; TypeScript alone is 149 checks:
      </P>
      <CodeBlock
        code={`python3 conformance/run.py ts
harnesskit conformance ts py   # the CLI wraps the same script inside a checkout`}
      />
      <P>CI runs the full suite on every push (<C>.github/workflows/ci.yml</C>).</P>

      <H2 id="cases">The cases</H2>
      <Table
        head={["Case", "Exercises"]}
        rows={[
          [<C key="c">basic-tools</C>, "Tool calls and results in order"],
          [<C key="c">budget-steps</C>, "Running out of steps"],
          [<C key="c">errors</C>, "Tool errors returned to the model, unknown tools"],
          [<C key="c">external-reconcile</C>, "An external effect with a reconcile probe: never performed twice across a crash"],
          [<C key="c">opaque-passthrough</C>, "Opaque parts echoed back unchanged"],
          [<C key="c">submit</C>, "A terminal submit tool ending the loop"],
          [<C key="c">truncation-unicode</C>, "Result truncation by Unicode code points"],
          [<C key="c">unknown-outcome</C>, <>An external effect without reconcile: resume suspends with exit 76</>],
        ]}
      />

      <H2 id="golden">Changing golden files</H2>
      <P>
        If you change the runtime on purpose and the journals change, regenerate the golden files from the TypeScript reference and review the
        diff in your pull request:
      </P>
      <CodeBlock code="make golden   # cd ts && node src/conformance/cli.ts golden" />
      <Callout tone="warn">
        <p>
          A golden change is a spec change: every language must then match it, and journals written before the change may no longer resume.
          Explain it in the commit message. See <A href="/docs/contributing">Contributing</A>.
        </p>
      </Callout>
    </DocPage>
  );
}
