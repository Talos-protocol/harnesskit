"use client";

import { useEffect, useRef, useState } from "react";
import { Menu, X } from "lucide-react";
import { site } from "@/lib/site";
import { cn } from "@/lib/utils";
import { buttonVariants } from "@/components/ui/button";
import { GitHubIcon } from "@/components/ui/github-icon";
import { Wordmark } from "@/components/ui/logo";

export function Nav() {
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
        <a href="#top" className="-mx-1 px-1 py-1" aria-label="HarnessKit home">
          <Wordmark />
        </a>

        <ul className="hidden items-center gap-1 md:flex">
          {site.nav.map((item) => (
            <li key={item.label}>
              <a
                href={item.href}
                className="px-2 py-2 text-[13.5px] lg:px-2.5 text-muted-foreground transition-colors hover:text-foreground"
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
          <a href="#get-started" className={cn(buttonVariants({ size: "sm" }), "hidden sm:inline-flex")}>
            Get started
          </a>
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
                className="flex h-12 items-center justify-between text-[15px] text-muted-foreground hover:text-foreground"
              >
                {item.label}
                <span aria-hidden className="font-mono text-[11px] text-subtle-foreground">
                  0{i + 1}
                </span>
              </a>
            </li>
          ))}
          <li className="py-3 sm:hidden">
            <a
              href="#get-started"
              onClick={() => setOpen(false)}
              className={cn(buttonVariants(), "w-full")}
            >
              Get started
            </a>
          </li>
        </ul>
      </div>
    </header>
  );
}
