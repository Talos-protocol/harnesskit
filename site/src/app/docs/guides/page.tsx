import { DocPage } from "@/components/docs/doc-page";
import { A, P } from "@/components/docs/prose";
import { DOCS_NAV } from "@/lib/docs-nav";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/guides",
  title: "Guides",
  description:
    "Task-focused HarnessKit guides: record and replay model I/O, crash and resume runs, triage with observability data, customize a copied harness, write an eval task and run conformance.",
});

const SUMMARIES: Record<string, string> = {
  "/docs/guides/record-and-replay": "Record a run's model calls to a cassette and replay it offline, without an API key.",
  "/docs/guides/crash-and-resume": "Find a run that died, resume it, and handle suspended and errored runs.",
  "/docs/guides/triage-with-observability": "Follow Bug Triage through recorded metrics, logs and deploys, and the grounding gate.",
  "/docs/guides/customize-a-copied-harness": "Run a copied harness from your own code, change it, and track drift with harnesskit diff.",
  "/docs/guides/write-an-eval-task": "Add a task with hidden tests and an oracle, and prove its grader with sanity runs.",
  "/docs/guides/run-conformance": "For contributors: check that TypeScript, Python and Rust produce identical journals.",
};

export default function Page() {
  const guides = DOCS_NAV.find((s) => s.title === "Guides")!.items.filter((i) => i.href !== "/docs/guides");
  return (
    <DocPage
      path="/docs/guides"
      title="Guides"
      source="site/src/app/docs/guides/page.tsx"
      toc={[]}
      lead={<>Short, task-focused walkthroughs. Each one uses real commands against a checkout; where an output is shown, it was captured, not written.</>}
    >
      <ul className="grid gap-px border border-border bg-border sm:grid-cols-2">
        {guides.map((g) => (
          <li key={g.href} className="bg-background">
            <a href={g.href} className="flex h-full flex-col gap-2 px-5 py-5 transition-colors hover:bg-card">
              <span className="text-[15.5px] font-medium tracking-[-0.01em] text-foreground">{g.title}</span>
              <span className="text-[14px] leading-relaxed text-muted-foreground">{SUMMARIES[g.href]}</span>
            </a>
          </li>
        ))}
      </ul>
      <P className="mt-8">
        New here? Start with the <A href="/docs/quickstart">Quickstart</A>, which goes from install to a resumed run in one pass.
      </P>
    </DocPage>
  );
}
