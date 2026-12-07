import { Claim, Status } from "@/components/docs/prose";
import { L2_ROWS, benchmarkId, component, confusion, pct, src, suite, type Confusion } from "@/lib/evals";
import { cn } from "@/lib/utils";

/**
 * Eval result tables rendered from evals/results/latest.json (synced copy).
 * Every number is wrapped in data-claim-source; every row that represents an
 * entry of latest.json carries data-benchmark-id (see site/harness/README.md).
 */

const th = "px-3 py-2.5 font-mono text-[11px] font-normal tracking-wide whitespace-nowrap text-subtle-foreground uppercase";
const td = "px-3 py-2.5 align-top text-[13.5px] leading-relaxed text-muted-foreground";

function Frame({ children, caption }: { children: React.ReactNode; caption: string }) {
  return (
    <div tabIndex={0} role="region" aria-label={`${caption} (table)`} className="my-5 overflow-x-auto border border-border focus-visible:-outline-offset-2">
      <table className="w-full border-collapse text-left">
        <caption className="sr-only">{caption}</caption>
        {children}
      </table>
    </div>
  );
}

/** A metric with its source. Null means undefined (precision when nothing was flagged), shown as "n/a", never as 0%. */
function Pct({ pointer, value }: { pointer: string; value: number | null }) {
  if (value === null) return <span title="undefined: the component flagged nothing on this split">n/a</span>;
  return <Claim source={src(pointer)}>{pct(value)}</Claim>;
}

/** L2 component evals: n, accuracy with its Wilson 95% CI, precision, recall. */
export function L2Table({ ids, caption = "L2 component evals" }: { ids?: string[]; caption?: string }) {
  const rows = L2_ROWS.filter((r) => !ids || ids.includes(r.id));
  return (
    <Frame caption={caption}>
      <thead>
        <tr className="border-b border-border bg-card">
          <th scope="col" className={th}>Eval</th>
          <th scope="col" className={cn(th, "text-right")}>n</th>
          <th scope="col" className={cn(th, "text-right")}>Accuracy</th>
          <th scope="col" className={cn(th, "text-right")}>Wilson 95% CI</th>
          <th scope="col" className={cn(th, "text-right")}>Precision</th>
          <th scope="col" className={cn(th, "text-right")}>Recall</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const { m, pointer } = confusion(r.id, r.key);
          return (
            <tr key={`${r.id}-${r.key}`} data-benchmark-id={benchmarkId.component(r.id)} className="border-b border-border last:border-b-0">
              <th scope="row" className={cn(td, "font-normal text-foreground")}>
                <code className="font-mono text-[12.5px]">{r.label}</code>
                {r.note && <span className="block font-mono text-[11.5px] text-subtle-foreground">{r.note}</span>}
              </th>
              <td className={cn(td, "text-right tabular-nums")}>
                <Claim source={src(`${pointer}/n`)}>{m.n}</Claim>
              </td>
              <td className={cn(td, "text-right text-foreground tabular-nums")}>
                <Pct pointer={`${pointer}/accuracy`} value={m.accuracy} />
              </td>
              <td className={cn(td, "text-right whitespace-nowrap tabular-nums")}>
                <Claim source={src(`${pointer}/accuracy_ci95`)}>
                  {pct(m.accuracy_ci95[0])} – {pct(m.accuracy_ci95[1])}
                </Claim>
              </td>
              <td className={cn(td, "text-right tabular-nums")}>
                <Pct pointer={`${pointer}/precision`} value={m.precision} />
              </td>
              <td className={cn(td, "text-right tabular-nums")}>
                <Pct pointer={`${pointer}/recall`} value={m.recall} />
              </td>
            </tr>
          );
        })}
      </tbody>
    </Frame>
  );
}

type CrashSide = { positions: number; recovered: number; trajectory_identical: number };
type CrashHarness = { journal_events: number; after_append: CrashSide; after_effect: CrashSide | string };

/** durable.crash_resume per harness. */
export function DurableTable() {
  const { result, base } = component("durable.crash_resume");
  const metrics = result.metrics as Record<string, CrashHarness | (CrashSide & { after_append: CrashSide; after_effect: CrashSide })>;
  const harnesses = ["coding", "triage", "research", "multi"];
  const all = metrics.all as CrashSide & { after_append: CrashSide; after_effect: CrashSide };
  return (
    <Frame caption="Crash and resume at every journal position and side effect">
      <thead>
        <tr className="border-b border-border bg-card">
          <th scope="col" className={th}>Harness</th>
          <th scope="col" className={cn(th, "text-right")}>Journal positions recovered</th>
          <th scope="col" className={cn(th, "text-right")}>Side effects recovered</th>
          <th scope="col" className={cn(th, "text-right")}>Identical journal</th>
        </tr>
      </thead>
      <tbody data-benchmark-id={benchmarkId.component("durable.crash_resume")}>
        {harnesses.map((h) => {
          const m = metrics[h] as CrashHarness;
          const effect = typeof m.after_effect === "string" ? null : m.after_effect;
          const p = `${base}/metrics/${h}`;
          return (
            <tr key={h} className="border-b border-border">
              <th scope="row" className={cn(td, "font-normal text-foreground")}>
                {h}
              </th>
              <td className={cn(td, "text-right tabular-nums")}>
                <Claim source={src(`${p}/after_append`)}>
                  {m.after_append.recovered} / {m.after_append.positions}
                </Claim>
              </td>
              <td className={cn(td, "text-right tabular-nums")}>
                {effect ? (
                  <Claim source={src(`${p}/after_effect`)}>
                    {effect.recovered} / {effect.positions}
                  </Claim>
                ) : (
                  <span className="text-subtle-foreground">not injected</span>
                )}
              </td>
              <td className={cn(td, "text-right tabular-nums")}>
                <Claim source={src(p)}>
                  {m.after_append.trajectory_identical + (effect?.trajectory_identical ?? 0)} / {m.after_append.positions + (effect?.positions ?? 0)}
                </Claim>
              </td>
            </tr>
          );
        })}
        <tr className="bg-card">
          <th scope="row" className={cn(td, "font-medium text-foreground")}>
            all
          </th>
          <td className={cn(td, "text-right text-foreground tabular-nums")}>
            <Claim source={src(`${base}/metrics/all/after_append`)}>
              {all.after_append.recovered} / {all.after_append.positions}
            </Claim>
          </td>
          <td className={cn(td, "text-right text-foreground tabular-nums")}>
            <Claim source={src(`${base}/metrics/all/after_effect`)}>
              {all.after_effect.recovered} / {all.after_effect.positions}
            </Claim>
          </td>
          <td className={cn(td, "text-right text-foreground tabular-nums")}>
            <Claim source={src(`${base}/metrics/all`)}>
              {all.trajectory_identical} / {all.positions}
            </Claim>
          </td>
        </tr>
      </tbody>
    </Frame>
  );
}

/** One L3 suite: sanity runs (grader validation) and live-model entries (pending). */
export function SuiteTable({ id }: { id: string }) {
  const { suite: s, base } = suite(id);
  return (
    <Frame caption={`${id}: sanity runs and live-model results`}>
      <thead>
        <tr className="border-b border-border bg-card">
          <th scope="col" className={th}>Run</th>
          <th scope="col" className={th}>What it is</th>
          <th scope="col" className={cn(th, "text-right")}>Passed</th>
          <th scope="col" className={th}>Status</th>
        </tr>
      </thead>
      <tbody>
        {(["oracle", "null"] as const).map((mode) => {
          const run = s.sanity[mode];
          const p = `${base}/sanity/${mode}/summary`;
          return (
            <tr key={mode} data-benchmark-id={benchmarkId.sanity(id, mode)} className="border-b border-border">
              <th scope="row" className={cn(td, "font-normal text-foreground")}>
                <code className="font-mono text-[12.5px]">--sanity {mode}</code>
              </th>
              <td className={td}>
                Grader validation, not a model score.{" "}
                <Claim source="evals/README.md">Expected: {run.expected}.</Claim>
              </td>
              <td className={cn(td, "text-right whitespace-nowrap text-foreground tabular-nums")}>
                <Claim source={src(p)}>
                  {run.summary.passed} / {run.summary.runs}
                </Claim>
              </td>
              <td className={td}>
                <Status kind={run.ok ? "done" : "partial"}>{run.ok ? "As expected" : "Unexpected"}</Status>
              </td>
            </tr>
          );
        })}
        {s.models.map((m) => (
          <tr key={m.model} data-benchmark-id={benchmarkId.model(id, m.model)} className="border-b border-border last:border-b-0">
            <th scope="row" className={cn(td, "font-normal text-foreground")}>
              <code className="font-mono text-[12.5px] [overflow-wrap:anywhere]">{m.model}</code>
            </th>
            <td className={td}>
              Live model, test split, 5 trials. Reproduce with:
              <code className="mt-1.5 block border border-border bg-card px-2 py-1.5 font-mono text-[11.5px] [overflow-wrap:anywhere] text-foreground">
                {m.command}
              </code>
            </td>
            <td className={cn(td, "text-right text-subtle-foreground")}>—</td>
            <td className={td}>
              <Status kind="pending">{m.status === "pending" ? "Pending" : m.status}</Status>
            </td>
          </tr>
        ))}
      </tbody>
    </Frame>
  );
}

export type { Confusion };
