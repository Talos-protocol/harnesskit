import { cn } from "@/lib/utils";

/** Blueprint-style registration mark placed on grid intersections. */
export function Crosshair({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 11 11"
      className={cn(
        "pointer-events-none absolute z-10 hidden size-[11px] stroke-subtle-foreground md:block",
        className,
      )}
    >
      <path d="M5.5 0v11M0 5.5h11" strokeWidth="1" />
    </svg>
  );
}
