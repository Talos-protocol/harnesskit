import { cn } from "@/lib/utils";

/** Viewfinder brackets (the harness) around a prompt and cursor (the agent). */
export function Logomark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden className={cn("size-5", className)}>
      <path
        d="M1 7V1h6M17 1h6v6M23 17v6h-6M7 23H1v-6"
        className="stroke-foreground"
        strokeWidth="1.5"
      />
      <path d="M6.5 8l4 4-4 4" className="stroke-foreground" strokeWidth="1.75" />
      <rect x="12" y="14.75" width="5.5" height="1.75" className="fill-terminal" />
    </svg>
  );
}

export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2.5", className)}>
      <Logomark />
      <span className="text-[15px] font-semibold tracking-[-0.02em]">HarnessKit</span>
    </span>
  );
}
