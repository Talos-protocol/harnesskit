import { SiteShell } from "@/components/site/site-shell";
import { gutter } from "@/components/ui/section";
import { pageMetadata } from "@/lib/metadata";
import { cn } from "@/lib/utils";

const DESCRIPTION = "HarnessKit is free and open source under Apache-2.0. There is no paid plan and no hosted service: you pay your model provider, or use your own Claude Code plan.";

export const metadata = pageMetadata({ path: "/pricing", title: "Pricing", description: DESCRIPTION });

const POINTS = [
  {
    title: "No paid plan",
    body: "No subscription, seat price or usage fee. HarnessKit is Apache-2.0: use it, change it, ship it.",
  },
  {
    title: "No hosted service",
    body: "Nothing runs on HarnessKit servers and there is no account. Everything it keeps (config, skills, memory, run records) stays in your repository.",
  },
  {
    title: "You pay for models, once",
    body: "The model ladder runs through your own Claude Code login, so it uses your Claude Code plan. Embedded runs call your provider with your key (Anthropic, OpenRouter, Groq…) or a local model through Ollama, vLLM or LM Studio for free.",
  },
  {
    title: "Costs it shows are honest",
    body: "Run records show each session's tokens and their list-price equivalent, including reviews and second runs, so you can see which setup is cheaper for your project.",
  },
];

export default function PricingPage() {
  return (
    <SiteShell current="/pricing">
      <main id="main" className="frame md:border-x md:border-border">
        <header className={cn(gutter, "pt-16 pb-12 md:pt-24")}>
          <p className="font-mono text-[11px] tracking-[0.16em] text-subtle-foreground uppercase">Pricing</p>
          <h1 className="mt-4 text-[2.4rem] leading-[1.05] font-semibold tracking-[-0.04em] text-balance sm:text-5xl">Free. You pay your model provider.</h1>
          <p className="mt-5 max-w-2xl text-[17px] leading-relaxed text-pretty text-muted-foreground">{DESCRIPTION}</p>
        </header>
        <ul className="grid gap-px border-t border-border bg-border md:grid-cols-2">
          {POINTS.map((p) => (
            <li key={p.title} className="bg-background px-4 py-10 sm:px-6 lg:px-12">
              <h2 className="text-[17px] font-medium tracking-[-0.015em]">{p.title}</h2>
              <p className="mt-2.5 text-[14.5px] leading-relaxed text-pretty text-muted-foreground">{p.body}</p>
            </li>
          ))}
        </ul>
      </main>
    </SiteShell>
  );
}
