/** The README's results chart (docs/assets/results-dark.svg, copied by `pnpm sync-data`). */
export function ResultsChart({ className }: { className?: string }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element -- a static SVG chart; next/image adds nothing here
    <img
      src="/results.svg"
      width={780}
      height={430}
      alt="Tasks resolved against cost per task. Haiku 5.5 alone: 44.0 of 74 at $0.007. Opus 5.5 alone: 60 at $0.149. HarnessKit fixed ladder: 61 at $0.145. HarnessKit conductor round 4: 61 at $0.114. Round 5: 59.3 at $0.103, averaged over 3 runs."
      className={className ?? "mx-auto h-auto w-full max-w-[780px]"}
    />
  );
}
