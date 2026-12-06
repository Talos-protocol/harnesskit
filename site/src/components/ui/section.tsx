import { cn } from "@/lib/utils";
import { Crosshair } from "./crosshair";

/** A framed page section: top rule + optional registration marks on the rails. */
export function Section({
  id,
  children,
  className,
  marks = true,
  labelledBy,
}: {
  id?: string;
  children: React.ReactNode;
  className?: string;
  marks?: boolean;
  labelledBy?: string;
}) {
  return (
    <section
      id={id}
      aria-labelledby={labelledBy}
      className={cn("relative border-t border-border", className)}
    >
      {marks && (
        <>
          <Crosshair className="-top-[6px] -left-[6px]" />
          <Crosshair className="-top-[6px] -right-[6px]" />
        </>
      )}
      {children}
    </section>
  );
}

export const gutter = "px-4 sm:px-6 lg:px-12";

export function SectionLabel({ index, children }: { index: string; children: string }) {
  return (
    <p className="flex items-center gap-2.5 font-mono text-[11px] tracking-[0.16em] text-muted-foreground uppercase">
      <span className="text-foreground">{index}</span>
      <span aria-hidden className="text-subtle-foreground">
        /
      </span>
      <span>{children}</span>
    </p>
  );
}

export function SectionHeader({
  id,
  index,
  label,
  title,
  description,
  aside,
  stacked = false,
}: {
  id: string;
  index: string;
  label: string;
  title: React.ReactNode;
  description?: React.ReactNode;
  aside?: React.ReactNode;
  stacked?: boolean;
}) {
  return (
    <div className={cn("grid gap-6", !stacked && "lg:grid-cols-12 lg:gap-10")}>
      <div className={cn(!stacked && "lg:col-span-7")}>
        <SectionLabel index={index}>{label}</SectionLabel>
        <h2
          id={id}
          className="mt-5 text-[2rem] leading-[1.08] font-semibold tracking-[-0.035em] text-balance sm:text-4xl md:text-[2.75rem]"
        >
          {title}
        </h2>
      </div>
      {(description || aside) && (
        <div className={cn("flex flex-col justify-end gap-5", !stacked && "lg:col-span-4 lg:col-start-9")}>
          {description && (
            <p className="text-[15px] leading-relaxed text-pretty text-muted-foreground">
              {description}
            </p>
          )}
          {aside}
        </div>
      )}
    </div>
  );
}
