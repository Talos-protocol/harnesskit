import { ArrowUpRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { site } from "@/lib/site";
import { buttonVariants } from "@/components/ui/button";
import { GitHubIcon } from "@/components/ui/github-icon";
import { Reveal } from "@/components/ui/reveal";
import { Section, SectionLabel, gutter } from "@/components/ui/section";

/** The quickstart project after `harnesskit add coding-harness`. */
const TREE: { branch: string; name: string; note: string; dir?: boolean }[] = [
  { branch: "", name: "my-agent/", note: "", dir: true },
  { branch: "├── ", name: "harness/", note: "copied source, yours to edit", dir: true },
  { branch: "│   ├── ", name: "core/", note: "spec types, canonical JSON", dir: true },
  { branch: "│   ├── ", name: "durable/", note: "journal, positional replay", dir: true },
  { branch: "│   ├── ", name: "runtime/", note: "loop, tools, hooks", dir: true },
  { branch: "│   ├── ", name: "sandbox/", note: "local and container", dir: true },
  { branch: "│   ├── ", name: "tools/", note: "code tools", dir: true },
  { branch: "│   ├── ", name: "common.ts", note: "phases, case file" },
  { branch: "│   └── ", name: "coding/", note: "the Coding Agent", dir: true },
  { branch: "├── ", name: "harnesskit.json", note: "install dir, registry, models" },
  { branch: "└── ", name: "package.json", note: "" },
];

const FACTS = [
  ["hosted service", "none"],
  ["runs on", "your machine, your API key"],
  ["source", "TypeScript in your repo"],
];

export function OpenSource() {
  return (
    <Section labelledBy="oss-title">
      <div className="grid grid-cols-1 lg:grid-cols-2 lg:divide-x lg:divide-border">
        <div className={cn(gutter, "flex flex-col py-20 md:py-28")}>
          <Reveal>
            <SectionLabel index="05">Source-owned</SectionLabel>
            <h2
              id="oss-title"
              className="mt-5 text-[2rem] leading-[1.08] font-semibold tracking-[-0.035em] text-balance sm:text-4xl md:text-[2.75rem]"
            >
              Infrastructure you actually own.
            </h2>
            <p className="mt-5 max-w-md text-[15px] leading-relaxed text-pretty text-muted-foreground">
              No hosted service. No proprietary execution layer. The harness is TypeScript in your
              repository, and every run is a journal on your disk that you can read, replay and resume.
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
              <span>{TREE.length} entries</span>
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
