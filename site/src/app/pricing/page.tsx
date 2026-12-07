import caps from "@/data/anthropic-capabilities.json";
import { Claim } from "@/components/docs/prose";
import { PageHeader, PageMain, SiteShell } from "@/components/site/site-shell";
import { gutter } from "@/components/ui/section";
import { pageMetadata } from "@/lib/metadata";
import { cn } from "@/lib/utils";

export const metadata = pageMetadata({
  path: "/pricing",
  title: "Pricing",
  description:
    "HarnessKit has no paid plan and no hosted service. You pay your model provider directly; this page lists the Anthropic per-token prices HarnessKit uses for cost accounting.",
});

const FILE = "capabilities/anthropic.json";

type Pricing = {
  input_per_mtok: number | null;
  output_per_mtok: number | null;
  cache_read_per_mtok: number | null;
  as_of: string;
  tiered_above_tokens?: number;
  input_above_per_mtok?: number;
  output_above_per_mtok?: number;
};
const models = caps.models as unknown as Record<string, { pricing: Pricing }>;
const DEFAULTS: Record<string, string> = {
  "claude-opus-5-5": "default main",
  "claude-sonnet-5-5": "default reviewer",
  "claude-haiku-5-5": "default worker",
};

function Price({ model, field, value }: { model: string; field: keyof Pricing; value: number | null | undefined }) {
  if (value === null || value === undefined) return <span className="text-subtle-foreground">not stated</span>;
  return <Claim source={`${FILE}#/models/${model}/pricing/${field}`}>${value.toFixed(2)}</Claim>;
}

const POINTS = [
  { title: "No paid plan", body: "There is no subscription, seat price or usage fee. HarnessKit is meant to be open source; the licence is still to be chosen (see Contributing)." },
  { title: "No hosted service", body: "Nothing runs on HarnessKit servers. A hosted agent platform is an explicit non-goal in the design docs." },
  { title: "You pay your model provider", body: "Live runs call the Anthropic API with your key and bill your account directly. Cassette replays and scripted runs cost nothing." },
];

export default function Page() {
  return (
    <SiteShell current="/pricing">
      <PageMain>
        <PageHeader eyebrow="Pricing" title="Free. You pay your model provider.">
          <p>HarnessKit is source you copy into your repository. There is nothing to buy.</p>
        </PageHeader>

        <ul className="grid gap-px border-b border-border bg-border md:grid-cols-3">
          {POINTS.map((p) => (
            <li key={p.title} className="bg-background px-4 py-8 sm:px-6 lg:px-10">
              <h2 className="text-[17px] font-medium tracking-[-0.015em]">{p.title}</h2>
              <p className="mt-2.5 text-[14.5px] leading-relaxed text-pretty text-muted-foreground">{p.body}</p>
            </li>
          ))}
        </ul>

        <section aria-labelledby="model-prices" className={cn(gutter, "py-14")}>
          <h2 id="model-prices" className="text-[1.5rem] font-semibold tracking-[-0.025em]">
            Model prices used for cost accounting
          </h2>
          <p className="mt-3 max-w-3xl text-[15px] leading-relaxed text-pretty text-muted-foreground">
            The eval runner turns journaled token usage into cost with these Anthropic first-party standard rates, per million tokens, from{" "}
            <code className="font-mono text-[0.9em] text-foreground">{FILE}</code> (as of {caps.as_of}). They are not HarnessKit prices.{" "}
            <a href="https://platform.claude.com/docs/en/about-claude/pricing" rel="noreferrer" className="text-foreground underline decoration-border-strong underline-offset-[3px]">
              Check Anthropic&apos;s pricing page
            </a>{" "}
            before you rely on them. A price the source does not state is left unknown rather than guessed.
          </p>

          <div className="mt-8 overflow-x-auto border border-border">
            <table className="w-full min-w-[560px] border-collapse text-left text-[13.5px]">
              <caption className="sr-only">Anthropic per-million-token prices, USD, as of {caps.as_of}</caption>
              <thead>
                <tr className="border-b border-border bg-card font-mono text-[11px] tracking-wide text-subtle-foreground uppercase">
                  <th scope="col" className="px-4 py-3 font-normal">Model</th>
                  <th scope="col" className="px-4 py-3 text-right font-normal">Input</th>
                  <th scope="col" className="px-4 py-3 text-right font-normal">Output</th>
                  <th scope="col" className="px-4 py-3 text-right font-normal">Cache read</th>
                  <th scope="col" className="px-4 py-3 font-normal">As of</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(models).map(([id, m]) => (
                  <tr key={id} className="border-b border-border align-top last:border-b-0">
                    <th scope="row" className="px-4 py-3 font-normal">
                      <code className="font-mono text-[12.5px] text-foreground">{id}</code>
                      {DEFAULTS[id] && <span className="ml-2 font-mono text-[10.5px] tracking-wide text-subtle-foreground uppercase">{DEFAULTS[id]}</span>}
                      {m.pricing.tiered_above_tokens !== undefined && (
                        <span className="mt-1 block text-[12.5px] text-muted-foreground">
                          Above {m.pricing.tiered_above_tokens.toLocaleString("en-US")} prompt tokens:{" "}
                          <Price model={id} field="input_above_per_mtok" value={m.pricing.input_above_per_mtok} /> input,{" "}
                          <Price model={id} field="output_above_per_mtok" value={m.pricing.output_above_per_mtok} /> output.
                        </span>
                      )}
                    </th>
                    <td className="px-4 py-3 text-right tabular-nums text-foreground">
                      <Price model={id} field="input_per_mtok" value={m.pricing.input_per_mtok} />
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums text-foreground">
                      <Price model={id} field="output_per_mtok" value={m.pricing.output_per_mtok} />
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums text-muted-foreground">
                      <Price model={id} field="cache_read_per_mtok" value={m.pricing.cache_read_per_mtok} />
                    </td>
                    <td className="px-4 py-3 font-mono text-[12px] text-subtle-foreground">{m.pricing.as_of}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <p className="mt-6 max-w-3xl text-[14.5px] leading-relaxed text-muted-foreground">
            What a run costs depends on the task, the profile and the models. No live run has been made, so HarnessKit publishes no cost per run
            yet; when it does, each figure will come from journaled usage with the command that reproduces it. Other providers are planned, not
            built.
          </p>
        </section>
      </PageMain>
    </SiteShell>
  );
}
