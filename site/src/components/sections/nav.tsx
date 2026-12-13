"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Menu, X } from "lucide-react";
import { site } from "@/lib/site";
import { cn } from "@/lib/utils";
import { buttonVariants } from "@/components/ui/button";
import { GitHubIcon } from "@/components/ui/github-icon";
import { Wordmark } from "@/components/ui/logo";

/** True when `href` is the current section (`/docs` matches every docs page). */
function isCurrent(href: string, current?: string) {
  if (!current) return false;
  return current === href || current.startsWith(`${href}/`);
}

export function Nav({ current }: { current?: string }) {
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        toggleRef.current?.focus();
      }
    };
    const onResize = () => window.innerWidth >= 768 && setOpen(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
    };
  }, [open]);

  return (
    <header className="sticky top-0 z-50 border-b border-border bg-background">
      <nav aria-label="Primary" className="frame flex h-14 items-center gap-4 px-4 sm:px-6 lg:gap-8">
        <Link href="/" className="-mx-1 px-1 py-1" aria-label="HarnessKit home">
          <Wordmark />
        </Link>

        <ul className="hidden items-center gap-1 md:flex">
          {site.nav.map((item) => (
            <li key={item.label}>
              <a
                href={item.href}
                aria-current={isCurrent(item.href, current) ? "page" : undefined}
                className="px-2 py-2 text-[13.5px] text-muted-foreground transition-colors hover:text-foreground aria-[current=page]:text-foreground lg:px-2.5"
              >
                {item.label}
              </a>
            </li>
          ))}
        </ul>

        <div className="ml-auto flex items-center gap-1.5">
          <a
            href={site.github}
            aria-label="HarnessKit on GitHub"
            className={cn(buttonVariants({ variant: "ghost", size: "icon" }), "size-9")}
          >
            <GitHubIcon className="size-[18px]" />
          </a>
          <Link href="/docs/quickstart" className={cn(buttonVariants({ size: "sm" }), "hidden sm:inline-flex")}>
            Get started
          </Link>
          <button
            ref={toggleRef}
            type="button"
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
            aria-controls="mobile-nav"
            aria-label={open ? "Close menu" : "Open menu"}
            className={cn(buttonVariants({ variant: "ghost", size: "icon" }), "md:hidden")}
          >
            {open ? <X aria-hidden /> : <Menu aria-hidden />}
          </button>
        </div>
      </nav>

      <div
        id="mobile-nav"
        hidden={!open}
        className="border-t border-border bg-background md:hidden"
      >
        <ul className="frame px-4 py-2 sm:px-6">
          {site.nav.map((item, i) => (
            <li key={item.label} className="border-b border-border last:border-b-0">
              <a
                href={item.href}
                onClick={() => setOpen(false)}
                aria-current={isCurrent(item.href, current) ? "page" : undefined}
                className="flex h-12 items-center justify-between text-[15px] text-muted-foreground hover:text-foreground aria-[current=page]:text-foreground"
              >
                {item.label}
                <span aria-hidden className="font-mono text-[11px] text-subtle-foreground">
                  0{i + 1}
                </span>
              </a>
            </li>
          ))}
          <li className="py-3 sm:hidden">
            <Link
              href="/docs/quickstart"
              onClick={() => setOpen(false)}
              className={cn(buttonVariants(), "w-full")}
            >
              Get started
            </Link>
          </li>
        </ul>
      </div>
    </header>
  );
}
