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
          <strong>The container sandbox</strong> (via <C>harnesskit repro run --image</C> or code) runs with no network and a read-only root.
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
          Guards see tool calls only. Writes through <C>shell_run</C> and several path and flag variants get past them; see the{" "}
          <A href="/docs/agents/coding#limitations">Coding Agent limitations</A>.
        </li>
        <li>The Coding Agent&apos;s own commits skip git hooks.</li>
        <li>Journals and case files contain tool output verbatim; there is no secret redaction yet.</li>
      </UL>
    </DocPage>
  );
}
