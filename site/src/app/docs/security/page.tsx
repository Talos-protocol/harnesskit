import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, H2, P, UL } from "@/components/docs/prose";
import { pageMetadata } from "@/lib/metadata";
import { site } from "@/lib/site";

export const metadata = pageMetadata({
  path: "/docs/security",
  title: "Security",
  description:
    "How to report a security issue in HarnessKit (GitHub private security advisories), what is in scope, and the security properties and known gaps of the harnesses today.",
});

const TOC = [
  { id: "report", title: "Report a vulnerability" },
  { id: "scope", title: "Scope" },
  { id: "model", title: "What protects you today" },
  { id: "gaps", title: "Known gaps" },
];

export default function Page() {
  return (
    <DocPage
      path="/docs/security"
      title="Security"
      source="site/src/app/docs/security/page.tsx"
      toc={TOC}
      lead={<>HarnessKit runs model-directed code against your repositories, so security reports are welcome and taken seriously.</>}
    >
      <H2 id="report">Report a vulnerability</H2>
      <P>
        Report it privately through <strong>GitHub private security advisories</strong> on the repository: open the repository&apos;s Security tab
        and choose &quot;Report a vulnerability&quot; (<A href={`${site.github}/security/advisories/new`}>direct link</A>). Please do not open a public
        issue for a vulnerability.
      </P>
      <P>
        Include what you ran (commit, command, harness and profile), what happened, and a journal or cassette if you have one; redact secrets
        first. The repository has no <C>SECURITY.md</C> yet; this page is the policy until it does.
      </P>
      <Callout>
        <p>HarnessKit is in early development and is not ready for production use. There is no bug bounty and no support SLA.</p>
      </Callout>

      <H2 id="scope">Scope</H2>
      <UL>
        <li>Escaping the sandbox&apos;s path confinement, or reaching host environment variables from a sandboxed command.</li>
        <li>Getting past a guard or gate in a way not already listed under known gaps below.</li>
        <li>Prompt injection through issue text, fetched sources or tool output that leads to an unintended side effect.</li>
        <li>Secrets written to journals, case files or cassettes.</li>
        <li>Anything in the CLI or registry that writes outside the project or install directory.</li>
      </UL>

      <H2 id="model">What protects you today</H2>
      <UL>
        <li>
          <strong>Path confinement</strong>: tools cannot read or write outside the workspace (<A href="/docs/concepts/sandbox-and-environments">Sandbox</A>).
        </li>
        <li>
          <strong>Hermetic environment</strong>: sandboxed commands see only <C>PATH</C>, <C>HOME</C>, <C>TMPDIR</C>, <C>USER</C> and <C>SHELL</C>,
          so API keys in your shell are not passed to them.
        </li>
        <li>
          <strong>Your own image</strong>: with <C>--image</C> or <C>&quot;environment&quot;</C> in <C>harnesskit.json</C>, the coding and
          triage harnesses and <C>repro run</C> run commands in a container with no network and a read-only root. The model is told about network
          isolation only when the sandbox enforces it.
        </li>
        <li>
          <strong>Two-layer tamper protection</strong>: guards deny edits to protected tests, including shell writes the analyzer can place, and a
          git-diff backstop at every implementation gate catches any change to them, whatever tool made it (
          <A href="/docs/concepts/tools-hooks-and-gates#guards">Tamper protection</A>).
        </li>
        <li>
          <strong>Secret redaction</strong>: tool and gate output is redacted before it reaches the model and the journal (
          <A href="/docs/concepts/tools-hooks-and-gates#redaction">Redaction</A>).
        </li>
        <li>
          <strong>Your git hooks run</strong> on the Coding Agent&apos;s commits by default, and the model cannot bypass them.
        </li>
        <li>
          <strong>Untrusted input is fenced</strong>: issue text is wrapped as untrusted in Bug Triage prompts, and fetched research text is treated
          as data.
        </li>
        <li>
          <strong>The API key is never printed</strong> by the CLI, and cassettes store normalised requests without credentials.
        </li>
        <li>
          <strong>Irreversible actions need a human</strong>: triage escalations are recorded as pending approvals, and external effects without a
          reconcile probe suspend instead of repeating.
        </li>
      </UL>

      <H2 id="gaps">Known gaps</H2>
      <UL>
        <li>
          The default local sandbox is not an isolation boundary: commands run as your user and can reach the network.
        </li>
        <li>
          Shell-write detection is best effort: interpreter code, scripts and dynamic targets are not denied by the guards. For the Coding Agent the
          git-diff backstop catches the result at the gate; the triage reproduce phase has no backstop. See the{" "}
          <A href="/docs/agents/coding#limitations">Coding Agent limitations</A>.
        </li>
        <li>
          Redaction is pattern-based and TypeScript only; a secret with an unusual name or format can still reach a journal, case file or
          cassette.
        </li>
      </UL>
    </DocPage>
  );
}
