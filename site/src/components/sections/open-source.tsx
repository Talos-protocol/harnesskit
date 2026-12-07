import { ArrowUpRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { site } from "@/lib/site";
import { buttonVariants } from "@/components/ui/button";
import { GitHubIcon } from "@/components/ui/github-icon";
import { Reveal } from "@/components/ui/reveal";
import { Section, SectionLabel, gutter } from "@/components/ui/section";

const TREE: { branch: string; name: string; note: string; dir?: boolean }[] = [
  { branch: "", name: "my-agent/", note: "", dir: true },
  { branch: "├── ", name: "harness/", note: "source-owned components", dir: true },
  { branch: "│   ├── ", name: "context/", note: "compaction, budgets", dir: true },
  { branch: "│   ├── ", name: "memory/", note: "session, episodic, semantic", dir: true },
  { branch: "│   ├── ", name: "execution/", note: "loop, planning, reflection", dir: true },
  { branch: "│   ├── ", name: "tools/", note: "mcp, permissions", dir: true },
  { branch: "│   └── ", name: "verification/", note: "checks, evaluators", dir: true },
  { branch: "├── ", name: "evals/", note: "reproducible benchmarks", dir: true },
  { branch: "└── ", name: "harness.config.ts", note: "one file, no runtime" },
];

const FACTS = [
  ["runtime", "none required"],
  ["execution", "your infrastructure"],
  ["abstractions", "readable source"],
];

export function OpenSource() {
  return (
    <Section labelledBy="oss-title">
      <div className="grid lg:grid-cols-2 lg:divide-x lg:divide-border">
        <div className={cn(gutter, "flex flex-col py-20 md:py-28")}>
          <Reveal>
            <SectionLabel index="05">Open source</SectionLabel>
            <h2
              id="oss-title"
              className="mt-5 text-[2rem] leading-[1.08] font-semibold tracking-[-0.035em] text-balance sm:text-4xl md:text-[2.75rem]"
            >
              Infrastructure you actually own.
            </h2>
            <p className="mt-5 max-w-md text-[15px] leading-relaxed text-pretty text-muted-foreground">
              No mandatory runtime. No proprietary execution layer. No black-box abstractions. Just
              composable engineering patterns that live inside your codebase.
            </p>
          </Reveal>

          <Reveal delay={0.06}>
            <dl className="mt-10 max-w-md border-t border-border font-mono text-[12.5px]">
              {FACTS.map(([k, v]) => (
                <div key={k} className="flex justify-between gap-4 border-b border-border py-3">
                  <dt className="text-subtle-foreground">{k}</dt>
                  <dd className="text-foreground">{v}</dd>
                </div>
              ))}
            </dl>
            <a
              href={site.github}
              className={cn(buttonVariants({ variant: "outline", size: "lg" }), "group mt-10")}
            >
              <GitHubIcon className="size-4" />
              View source on GitHub
              <ArrowUpRight
                aria-hidden
                className="transition-transform duration-200 group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
              />
            </a>
          </Reveal>
        </div>

        <div className="flex items-center border-t border-border bg-dots px-4 py-12 sm:px-6 md:py-16 lg:border-t-0 lg:px-12">
          <Reveal delay={0.08} className="w-full border border-border-strong bg-card">
            <div className="flex h-10 items-center justify-between border-b border-border px-4 font-mono text-[11px] text-subtle-foreground">
              <span>
                <span aria-hidden className="text-terminal">$ </span>tree my-agent
              </span>
              <span>9 entries</span>
            </div>
            <ul className="py-3 font-mono text-[12.5px] leading-none sm:text-[13px]" aria-label="Example project file tree">
              {TREE.map((row) => (
                <li
                  key={row.branch + row.name}
                  className="flex items-center justify-between gap-6 px-4 py-[7px] transition-colors hover:bg-foreground/[0.03]"
                >
                  <span className="whitespace-pre">
                    <span aria-hidden className="text-border-strong">{row.branch}</span>
                    <span className={row.dir ? "text-foreground" : "text-terminal"}>{row.name}</span>
                  </span>
                  {row.note && (
                    <span className="hidden truncate text-[11.5px] text-subtle-foreground sm:block">
                      <span aria-hidden># </span>
                      {row.note}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </Reveal>
        </div>
      </div>
    </Section>
  );
}
