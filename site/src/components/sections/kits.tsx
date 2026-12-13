import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { CopyCommand } from "@/components/ui/copy-command";
import { Reveal } from "@/components/ui/reveal";
import { Section, SectionHeader, gutter } from "@/components/ui/section";

const KITS = [
  {
    name: "solve",
    kind: "coding",
    body: "Fix bugs, build features, refactor. The brief has the related code and the tests that fail now; a test that failed before and passes after proves the change.",
    checks: ["change.exists", "change.parses", "tests.regression"],
    command: 'npx harnesskit run --agent claude-code --task "…"',
  },
  {
    name: "locate",
    kind: "triage",
    body: "Name the files an issue, a stack trace or a behaviour is about, without changing anything. Read-only, no shell.",
    checks: ["files.exist", "files.source"],
    command: "npx harnesskit run --agent claude-code --harness locate --issue acme/shop#12",
  },
  {
    name: "answer",
    kind: "research",
    body: "Answer questions that chain facts across a set of documents, citing the passage behind each step.",
    checks: ["answer.given", "answer.in_passages", "steps.chain"],
    command: 'npx harnesskit run --agent claude-code --harness answer --corpus docs.json --task "…"',
  },
  {
    name: "analyze",
    kind: "data",
    body: "Answer questions about CSV and SQLite files with SQL, on a query-only connection the database itself enforces.",
    checks: ["sql.runs", "answer.from_result"],
    command: 'npx harnesskit run --agent claude-code --harness analyze --workspace data/ --task "…"',
  },
  {
    name: "team",
    kind: "multi-agent",
    body: "Plan a big change into tasks with owned files, run them in git worktrees, and merge through a queue that runs your check after each merge.",
    checks: ["plan graph", "check after merge"],
    command: 'npx harnesskit team --agent claude-code --task "…"',
  },
  {
    name: "build",
    kind: "your own work",
    body: "Describe the work in your words. The builder reads the project, asks what it can't work out, shows you the design, then writes the kit and proves it: every check passes a right result and fails a wrong one.",
    checks: ["interview.settled", "kit.proven"],
    command: 'npx harnesskit build "Answer refund requests within our policy"',
  },
];

export function Kits() {
  return (
    <Section id="kits" labelledBy="kits-title">
      <div className={cn(gutter, "py-20 md:py-28")}>
        <Reveal>
          <SectionHeader
            id="kits-title"
            index="02"
            label="The kits"
            title="A ready harness for each kind of work."
            description="Each kit fixes what the agent sees first, the tools it gets, what its result must look like and how the result is checked. Hard checks block only on objective evidence."
            aside={
              <Link href="/docs/kits" className="group inline-flex w-fit items-center gap-2 font-mono text-[12px] text-muted-foreground transition-colors hover:text-foreground">
                Every kit in detail
                <ArrowRight aria-hidden className="size-3.5 transition-transform duration-200 group-hover:translate-x-0.5" />
              </Link>
            }
          />
        </Reveal>
      </div>
      <ul className="grid grid-cols-1 gap-px border-t border-border bg-border md:grid-cols-2 xl:grid-cols-3">
        {KITS.map((k, i) => (
          <li key={k.name} className="flex min-w-0 flex-col bg-background p-4 sm:p-6 lg:p-8">
            <div className="flex items-baseline justify-between gap-4 font-mono text-[11px] tracking-wide text-subtle-foreground">
              <span>K.{String(i + 1).padStart(2, "0")}</span>
              <span className="uppercase">{k.kind}</span>
            </div>
            <h3 className="mt-3 font-mono text-xl font-medium tracking-[-0.02em]">{k.name}</h3>
            <p className="mt-3 text-[14.5px] leading-relaxed text-pretty text-muted-foreground">{k.body}</p>
            <ul className="mt-5 flex flex-wrap gap-1.5" aria-label={`${k.name} checks`}>
              {k.checks.map((c) => (
                <li key={c} className="border border-border px-2 py-1 font-mono text-[11px] leading-none text-muted-foreground">
                  {c}
                </li>
              ))}
            </ul>
            <div className="mt-auto min-w-0 pt-6">
              <CopyCommand size="sm" command={k.command} />
            </div>
          </li>
        ))}
      </ul>
    </Section>
  );
}
