import { cn } from "@/lib/utils";
import { site } from "@/lib/site";
import { Reveal } from "@/components/ui/reveal";
import { Section, SectionHeader, gutter } from "@/components/ui/section";

const TREE = `harnesskit.toml            one config: kit, models, skills, policy, hooks, memory
.harness/skills/           the project's skills (in git)
.harness/hooks/            hook scripts (in git)
.harness/memory/           shared memory and the live board (ignored by git)
.harness/runs/<id>/        each run's journal, result and launch record (ignored by git)
.mcp.json, .claude/        Claude Code: the MCP server, native hooks, compiled skills
.codex/, .agents/skills/   Codex (and Cursor, Copilot, Antigravity, Devin)`;

export function OpenSource() {
  return (
    <Section id="open-source" labelledBy="oss-title">
      <div className={cn(gutter, "grid gap-10 py-20 md:py-28 lg:grid-cols-12")}>
        <Reveal className="lg:col-span-5">
          <SectionHeader
            stacked
            id="oss-title"
            index="05"
            label="Open source"
            title="Apache-2.0. Nothing leaves your project."
            description={
              <>
                No hosted service and no account. Everything HarnessKit keeps lives in your repository, and{" "}
                <code className="font-mono text-[0.9em] text-foreground">harnesskit uninstall</code> removes what it wrote for your agents. The
                engine is Rust; the packages are thin clients of it.{" "}
                <a href={site.github} className="text-foreground underline decoration-border-strong underline-offset-[3px] hover:decoration-foreground">
                  Source on GitHub
                </a>
                .
              </>
            }
          />
        </Reveal>
        <Reveal delay={0.06} className="min-w-0 lg:col-span-7">
          <figure className="min-w-0 border border-border-strong bg-card">
            <figcaption className="flex h-9 items-center border-b border-border px-3.5 font-mono text-[11px] text-subtle-foreground">What init writes</figcaption>
            <pre tabIndex={0} className="overflow-x-auto px-4 py-3.5 font-mono text-[12px] leading-[1.8] text-muted-foreground focus-visible:-outline-offset-2">
              <code>{TREE}</code>
            </pre>
          </figure>
        </Reveal>
      </div>
    </Section>
  );
}
