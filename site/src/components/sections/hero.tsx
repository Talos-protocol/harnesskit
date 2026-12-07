import { ArrowRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { buttonVariants } from "@/components/ui/button";
import { CopyCommand } from "@/components/ui/copy-command";
import { Crosshair } from "@/components/ui/crosshair";
import { Reveal } from "@/components/ui/reveal";
import { gutter } from "@/components/ui/section";
import { HeroDiagram } from "@/components/diagram/hero-diagram";

export function Hero() {
  return (
    <section aria-labelledby="hero-title" className="relative">
      {/* Technical grid, faded toward the edges. Lines sit at center ± 28 + 56n. */}
      <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-[640px] bg-grid mask-radial-fade" />
      <Crosshair className="top-[106px] left-[calc(50%-314px)]" />
      <Crosshair className="top-[106px] left-[calc(50%+302px)]" />
      <Crosshair className="top-[442px] left-[calc(50%-426px)] md:hidden lg:block" />
      <Crosshair className="top-[442px] left-[calc(50%+414px)] md:hidden lg:block" />

      <div className={cn(gutter, "relative mx-auto flex max-w-4xl flex-col items-center pt-20 pb-20 text-center md:pt-28 md:pb-24")}>
        <Reveal>
          <p className="font-mono text-[11px] tracking-[0.18em] text-muted-foreground uppercase">
            <span aria-hidden className="text-subtle-foreground">[ </span>
            Source-owned agent infrastructure
            <span aria-hidden className="text-subtle-foreground"> ]</span>
          </p>
        </Reveal>

        <Reveal delay={0.06}>
          <h1
            id="hero-title"
            className="mt-7 text-[2.75rem] leading-[1.02] font-semibold tracking-[-0.045em] text-balance sm:text-6xl md:text-[4.5rem]"
          >
            The building blocks of reliable agents.
          </h1>
        </Reveal>

        <Reveal delay={0.12}>
          <p className="mx-auto mt-6 max-w-[34rem] text-[17px] leading-relaxed text-pretty text-muted-foreground">
            Copy durable agent harnesses into your repository, run them, and measure them. A
            provider-neutral protocol with an Anthropic adapter today, and every line yours to change.
          </p>
        </Reveal>

        <Reveal delay={0.18} className="mt-9 flex w-full flex-col items-center gap-3 sm:w-auto sm:flex-row">
          <a href="/registry" className={cn(buttonVariants({ size: "lg" }), "group w-full sm:w-auto")}>
            Explore registry
            <ArrowRight aria-hidden className="transition-transform duration-200 group-hover:translate-x-0.5" />
          </a>
          <a href="/docs" className={cn(buttonVariants({ variant: "outline", size: "lg" }), "w-full sm:w-auto")}>
            Read documentation
          </a>
        </Reveal>

        <Reveal delay={0.24} className="mt-5 flex w-full max-w-[21rem] flex-col items-center gap-2.5">
          <CopyCommand command="harnesskit add coding-harness" className="w-full" />
          <p className="font-mono text-[11px] leading-relaxed text-subtle-foreground">
            Early development · not on npm yet
            <br />
            <a href="/docs/installation" className="text-muted-foreground underline decoration-border-strong underline-offset-2 hover:text-foreground">
              Install from a git checkout
            </a>
          </p>
        </Reveal>
      </div>

      {/* Figure: harness architecture */}
      <figure className="relative border-t border-border">
        <Crosshair className="-top-[6px] -left-[6px]" />
        <Crosshair className="-top-[6px] -right-[6px]" />
        <figcaption className="flex h-11 items-center justify-between gap-4 border-b border-border px-4 font-mono text-[11px] tracking-[0.12em] text-subtle-foreground uppercase sm:px-6">
          <span>
            <span className="text-foreground">Fig. 01</span>
            <span aria-hidden> — </span>
            <span className="max-sm:hidden">Anatomy of an </span>agent harness
          </span>
          <span className="flex items-center gap-4">
            <span className="flex items-center gap-2">
              <span aria-hidden className="h-px w-4 bg-terminal" />
              Execution
            </span>
            <span className="flex items-center gap-2 max-sm:hidden">
              <span aria-hidden className="w-4 border-t border-dashed border-subtle-foreground" />
              Feedback
            </span>
          </span>
        </figcaption>
        <div className="bg-dots px-4 py-10 sm:px-6 md:py-14 lg:px-10">
          <Reveal delay={0.1}>
            <HeroDiagram />
          </Reveal>
        </div>
      </figure>
    </section>
  );
}
