import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { site } from "@/lib/site";
import { buttonVariants } from "@/components/ui/button";
import { GitHubIcon } from "@/components/ui/github-icon";
import { Reveal } from "@/components/ui/reveal";
import { Section, gutter } from "@/components/ui/section";

export function FinalCta() {
  return (
    <Section labelledBy="cta-title" className="overflow-hidden">
      <div aria-hidden className="pointer-events-none absolute inset-0 bg-grid mask-radial-fade" />
      <div className={cn(gutter, "relative mx-auto flex max-w-3xl flex-col items-center py-28 text-center md:py-36")}>
        <Reveal>
          <p aria-hidden className="font-mono text-[12px] text-subtle-foreground">
            ~/my-project <span className="text-terminal">$</span>{" "}
            <span className="inline-block h-[1.1em] w-[0.6em] translate-y-[0.2em] bg-foreground/80 animate-blink" />
          </p>
          <h2
            id="cta-title"
            className="mt-6 text-[2.5rem] leading-[1.04] font-semibold tracking-[-0.045em] text-balance sm:text-5xl md:text-6xl"
          >
            Cheap models first. <span className="sm:block">Strong ones when it counts.</span>
          </h2>
          <p className="mx-auto mt-5 max-w-lg text-[16px] leading-relaxed text-pretty text-muted-foreground">
            One install, and every agent in your project gets the brief, the checks, shared memory and
            the policy. Apache-2.0, and everything it keeps stays in your repository.
          </p>
        </Reveal>
        <Reveal delay={0.08} className="mt-9 flex w-full flex-col items-center gap-3 sm:w-auto sm:flex-row">
          <Link href="/docs/quickstart" className={cn(buttonVariants({ size: "lg" }), "group w-full sm:w-auto")}>
            Start the quickstart
            <ArrowRight aria-hidden className="transition-transform duration-200 group-hover:translate-x-0.5" />
          </Link>
          <a href={site.github} className={cn(buttonVariants({ variant: "outline", size: "lg" }), "w-full sm:w-auto")}>
            <GitHubIcon className="size-4" />
            View on GitHub
          </a>
        </Reveal>
      </div>
    </Section>
  );
}
