import { Footer } from "@/components/sections/footer";
import { Nav } from "@/components/sections/nav";

/**
 * Header + page + footer. `current` marks the active nav item. Each page
 * renders its own <main id="main"> (the skip link's target).
 */
export function SiteShell({ current, children }: { current?: string; children: React.ReactNode }) {
  return (
    <div id="top">
      <Nav current={current} />
      {children}
      <Footer />
    </div>
  );
}

/** Framed main column for top-level pages, with a page header. */
export function PageMain({ children }: { children: React.ReactNode }) {
  return (
    <main id="main" className="frame md:border-x md:border-border">
      {children}
    </main>
  );
}

export function PageHeader({
  eyebrow,
  title,
  children,
}: {
  eyebrow: string;
  title: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <header className="relative border-b border-border px-4 pt-16 pb-12 sm:px-6 md:pt-20 lg:px-12">
      <div aria-hidden className="pointer-events-none absolute inset-0 bg-grid mask-radial-fade opacity-60" />
      <div className="relative max-w-3xl">
        <p className="font-mono text-[11px] tracking-[0.16em] text-muted-foreground uppercase">{eyebrow}</p>
        <h1 className="mt-5 text-[2.25rem] leading-[1.05] font-semibold tracking-[-0.04em] text-balance sm:text-5xl">
          {title}
        </h1>
        {children && <div className="mt-5 max-w-2xl text-[16px] leading-relaxed text-pretty text-muted-foreground">{children}</div>}
      </div>
    </header>
  );
}
