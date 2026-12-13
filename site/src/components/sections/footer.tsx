import Link from "next/link";
import { Wordmark } from "@/components/ui/logo";
import { site } from "@/lib/site";

const GROUPS = [
  {
    title: "Product",
    links: [
      ["The kits", "/docs/kits"],
      ["Agents", "/docs/agents"],
      ["Benchmarks", "/benchmarks"],
      ["Pricing", "/pricing"],
    ],
  },
  {
    title: "Resources",
    links: [
      ["Documentation", "/docs"],
      ["Quickstart", "/docs/quickstart"],
      ["Command reference", "/docs/commands"],
      ["Troubleshooting", "/docs/troubleshooting"],
    ],
  },
  {
    title: "Community",
    links: [
      ["GitHub", site.github],
      ["Issues", `${site.github}/issues`],
      ["License (Apache-2.0)", `${site.github}/blob/${site.branch}/LICENSE`],
    ],
  },
];

export function Footer() {
  return (
    <footer className="frame border-t border-border md:border-x">
      <div className="grid gap-px bg-border sm:grid-cols-2 lg:grid-cols-4">
        <div className="flex flex-col justify-between gap-10 bg-background px-4 py-10 sm:px-6 lg:px-12">
          <Link href="/" aria-label="HarnessKit home" className="w-fit">
            <Wordmark />
          </Link>
          <p className="font-mono text-[11px] leading-relaxed text-subtle-foreground">
            Early development.
            <br />
            Not ready for production use.
          </p>
        </div>
        {GROUPS.map((g) => (
          <nav key={g.title} aria-label={g.title} className="bg-background px-4 py-10 sm:px-6 lg:px-8">
            <h2 className="font-mono text-[11px] tracking-[0.14em] text-subtle-foreground uppercase">{g.title}</h2>
            <ul className="mt-5 space-y-1">
              {g.links.map(([label, href]) => (
                <li key={label}>
                  <a
                    href={href}
                    className="inline-flex py-1 text-[14px] text-muted-foreground transition-colors hover:text-foreground"
                  >
                    {label}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        ))}
      </div>
      <div className="flex flex-col gap-2 border-t border-border px-4 py-5 font-mono text-[11px] text-subtle-foreground sm:flex-row sm:items-center sm:justify-between sm:px-6 lg:px-12">
        <span>© 2026 HarnessKit</span>
        <span className="flex items-center gap-2">
          <span aria-hidden className="size-1.5 bg-terminal" />
          One harness for every agent and model
        </span>
      </div>
    </footer>
  );
}
