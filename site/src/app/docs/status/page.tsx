import status from "@/data/status.json";
import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, H2, P, Planned } from "@/components/docs/prose";
import { pageMetadata } from "@/lib/metadata";
import { repoFile } from "@/lib/site";

export const metadata = pageMetadata({
  path: "/docs/status",
  title: "Status and roadmap",
  description:
    "What is built in HarnessKit, what is planned and what was dropped, mirrored from the repository README's Status table, Not built yet list and Dropped by design note, with the design doc for each planned item.",
});

const TOC = [
  { id: "built", title: "Built" },
  { id: "planned", title: "Planned" },
  { id: "dropped", title: "Dropped" },
  { id: "reading", title: "How to read this" },
];

/** Where each not-built item is designed. Keys are prefixes of the README phrases. */
const DESIGN: [string, string][] = [
  ["harness ports", "docs/design/07-repo-and-distribution.md"],
  ["OpenAI", "docs/design/14-agent-agnostic.md"],
  ["elite-profile", "docs/design/08-elite-patterns.md"],
  ["queue executor", "docs/design/12-durable-execution.md"],
  ["checkpoints", "docs/design/12-durable-execution.md"],
  ["memory layer", "docs/design/13-memory.md"],
  ["the memory blackboard", "docs/design/13-memory.md"],
  ["smoke tests of host mode", "docs/design/14-agent-agnostic.md"],
  ["GitHub Issues", "docs/design/05-harnesses/bug-triage.md"],
  ["skill evals", "docs/design/16-platform-packages.md"],
  ["Azure", "docs/design/03-model-adapters.md"],
  ["HTTP recording proxy", "docs/design/11-environments.md"],
  ["live-model eval", "docs/design/06-evals.md"],
  ["npm publishing", "docs/design/07-repo-and-distribution.md"],
  ["live web search", "docs/design/05-harnesses/deep-research.md"],
];

function code(text: string): React.ReactNode[] {
  return text.split(/(`[^`]+`)/).map((p, i) => (p.startsWith("`") ? <C key={i}>{p.slice(1, -1)}</C> : p));
}

export default function Page() {
  return (
    <DocPage
      path="/docs/status"
      title="Status and roadmap"
      source="site/src/app/docs/status/page.tsx"
      toc={TOC}
      lead={
        <>
          <strong className="font-medium text-foreground">Early development. Not ready for production use.</strong> This page is the single
          roadmap: it mirrors the Status section of the repository README, synced by <C>pnpm sync-data</C> and checked by the site build.
        </>
      }
    >
      <H2 id="built">Built</H2>
      <div className="my-5 overflow-x-auto border border-border">
        <table className="w-full border-collapse text-left text-[13.5px]">
          <caption className="sr-only">Built areas and their state</caption>
          <thead>
            <tr className="border-b border-border bg-card">
              <th scope="col" className="px-3 py-2.5 font-mono text-[11px] font-normal tracking-wide text-subtle-foreground uppercase">
                Area
              </th>
              <th scope="col" className="px-3 py-2.5 font-mono text-[11px] font-normal tracking-wide text-subtle-foreground uppercase">
                State
              </th>
            </tr>
          </thead>
          <tbody>
            {status.areas.map((a) => (
              <tr key={a.area} className="border-b border-border align-top last:border-b-0">
                <th scope="row" className="w-[38%] px-3 py-2.5 font-normal text-foreground">
                  {code(a.area)}
                </th>
                <td className="px-3 py-2.5 leading-relaxed text-muted-foreground">{code(a.state)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <H2 id="planned">Planned</H2>
      <P>Designed in the architecture docs, not built:</P>
      <ul data-feature-status="planned" className="my-5 divide-y divide-border border border-dashed border-border-strong">
        {status.notBuilt.map((item) => {
          const doc = DESIGN.find(([k]) => item.startsWith(k))?.[1];
          return (
            <li key={item} className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-baseline sm:justify-between sm:gap-6">
              <span className="text-[14.5px] text-foreground">
                <span className="mr-2 font-mono text-[10.5px] tracking-wide text-subtle-foreground uppercase">Planned</span>
                {item}
              </span>
              {doc && (
                <a href={repoFile(doc)} rel="noreferrer" className="shrink-0 font-mono text-[12px] text-muted-foreground underline decoration-border-strong underline-offset-2 hover:text-foreground">
                  {doc.replace("docs/design/", "")}
                </a>
              )}
            </li>
          );
        })}
      </ul>

      <Planned title="Also designed: any host agent (ADR-014)">
        <p>
          A host-driven mode, in which your own agent (Claude Code, Codex, Cursor, Copilot, Antigravity and others) drives a harness through an
          MCP server plus skills, is designed in{" "}
          <A href={repoFile("docs/design/14-agent-agnostic.md")}>14-agent-agnostic.md</A>. None of it is built, and the README does not list it
          yet.
        </p>
      </Planned>

      <H2 id="dropped">Dropped</H2>
      {status.dropped ? (
        <div data-feature-status="dropped" className="my-5 border border-border px-4 py-3.5 text-[14.5px] leading-relaxed text-muted-foreground">
          <p className="mb-1.5 font-mono text-[11px] tracking-[0.12em] text-foreground uppercase">
            Dropped by design{status.dropped.label ? ` (${status.dropped.label})` : ""}
          </p>
          <p>{code(status.dropped.text)}</p>
        </div>
      ) : (
        <P>Nothing has been dropped.</P>
      )}
      <P>
        Dropped items are not deferred: they will not be built. <A href="/docs/concepts/sandbox-and-environments">Sandbox and environments</A>{" "}
        explains what HarnessKit does instead.
      </P>

      <H2 id="reading">How to read this</H2>
      <P>
        &quot;Done&quot; means implemented and covered by tests or conformance, not production-hardened. Anything not on these lists does not exist.
        Docs pages mark planned features with a dashed <strong>Planned</strong> box, and the site&apos;s own build fails if a page presents one of
        the items above as available.
      </P>
      <Callout>
        <p>
          Source: <A href={repoFile("README.md")}>README.md</A>, section Status. The design docs start at{" "}
          <A href={repoFile("docs/design/00-overview.md")}>docs/design/00-overview.md</A>.
        </p>
      </Callout>
    </DocPage>
  );
}
