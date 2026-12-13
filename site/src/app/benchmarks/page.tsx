import { SiteShell } from "@/components/site/site-shell";
import { ResultsChart } from "@/components/results-chart";
import { gutter } from "@/components/ui/section";
import results from "@/data/results.json";
import { readmeHref } from "@/lib/guide";
import { renderMarkdown } from "@/lib/markdown";
import { repoDir } from "@/lib/site";
import { pageMetadata } from "@/lib/metadata";
import { cn } from "@/lib/utils";

const DESCRIPTION =
  "HarnessKit on 74 tasks from MuSiQue, Aider Polyglot and SWE-bench Lite, in pre-registered rounds: how close a suite of cheaper models gets to Opus 5.5, at what cost, and where it falls short.";

export const metadata = pageMetadata({ path: "/benchmarks", title: "Benchmarks", description: DESCRIPTION });

export default function BenchmarksPage() {
  const { body } = renderMarkdown(results.markdown, readmeHref);
  return (
    <SiteShell current="/benchmarks">
      {/* Every number on this page is checked against the README it is generated from. */}
      <main id="main" data-claim-source="README.md" className="frame md:border-x md:border-border">
        <header className={cn(gutter, "pt-16 pb-10 md:pt-24")}>
          <p className="font-mono text-[11px] tracking-[0.16em] text-subtle-foreground uppercase">Benchmarks</p>
          <h1 className="mt-4 max-w-3xl text-[2.4rem] leading-[1.05] font-semibold tracking-[-0.04em] text-balance sm:text-5xl">
            Opus&apos;s accuracy from a suite of cheaper models.
          </h1>
          <p className="mt-5 max-w-2xl text-[17px] leading-relaxed text-pretty text-muted-foreground">{DESCRIPTION}</p>
        </header>
        <figure className="border-y border-border bg-dots px-4 py-10 sm:px-6 lg:px-10">
          <ResultsChart />
          <figcaption className="mt-4 text-center font-mono text-[11px] text-subtle-foreground">Tasks resolved (of 74) against cost per task</figcaption>
        </figure>
        <article className={cn(gutter, "py-12 md:py-16")}>
          <div className="max-w-[46rem]">{body}</div>
          <p className="mt-10 max-w-[46rem] font-mono text-[12px] text-subtle-foreground">
            Every registration, plan and result is in{" "}
            <a href={repoDir("evals/experiments")} className="text-muted-foreground underline decoration-border-strong underline-offset-2 hover:text-foreground">
              evals/experiments
            </a>
            . This page is generated from the README&apos;s Results section.
          </p>
        </article>
      </main>
    </SiteShell>
  );
}
