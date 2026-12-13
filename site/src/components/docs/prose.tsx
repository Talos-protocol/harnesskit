import { Link2 } from "lucide-react";
import { CopyButton } from "@/components/ui/copy-command";
import { highlight, type Lang, type TokenKind } from "@/lib/highlight";
import { cn } from "@/lib/utils";

/* ------------------------------------------------------------------ */
/* Headings                                                            */
/* ------------------------------------------------------------------ */

export function H2({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <h2
      id={id}
      className="group mt-14 mb-4 flex items-baseline gap-2 border-t border-border pt-8 text-[1.45rem] leading-tight font-semibold tracking-[-0.025em] first:mt-0"
    >
      <span>{children}</span>
      <a
        href={`#${id}`}
        aria-label="Link to this section"
        className="text-subtle-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
      >
        <Link2 aria-hidden className="size-3.5" />
      </a>
    </h2>
  );
}

export function H3({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <h3 id={id} className="mt-9 mb-3 text-[1.05rem] font-semibold tracking-[-0.015em]">
      {children}
    </h3>
  );
}

/* ------------------------------------------------------------------ */
/* Text                                                                */
/* ------------------------------------------------------------------ */

export function P({ children, className }: { children: React.ReactNode; className?: string }) {
  return <p className={cn("my-4 text-[15px] leading-[1.75] text-pretty text-muted-foreground [&_strong]:font-medium [&_strong]:text-foreground", className)}>{children}</p>;
}

export function Lead({ children }: { children: React.ReactNode }) {
  return <p className="mt-4 text-[17px] leading-relaxed text-pretty text-muted-foreground">{children}</p>;
}

export function UL({ children }: { children: React.ReactNode }) {
  return (
    <ul className="my-4 space-y-2 text-[15px] leading-[1.7] text-muted-foreground [&_strong]:font-medium [&_strong]:text-foreground [&>li]:relative [&>li]:pl-5 [&>li]:before:absolute [&>li]:before:top-[0.8em] [&>li]:before:left-0 [&>li]:before:h-px [&>li]:before:w-2.5 [&>li]:before:bg-subtle-foreground">
      {children}
    </ul>
  );
}

export function OL({ children }: { children: React.ReactNode }) {
  return (
    <ol className="my-4 list-decimal space-y-2 pl-5 text-[15px] leading-[1.7] text-muted-foreground marker:font-mono marker:text-[12px] marker:text-subtle-foreground [&_strong]:font-medium [&_strong]:text-foreground">
      {children}
    </ol>
  );
}

/** Inline code. */
export function C({ children }: { children: React.ReactNode }) {
  return (
    <code className="border border-border bg-muted px-1 py-px font-mono text-[0.86em] text-foreground [overflow-wrap:anywhere]">
      {children}
    </code>
  );
}

export function A({ href, children }: { href: string; children: React.ReactNode }) {
  const external = /^https?:/.test(href);
  return (
    <a
      href={href}
      {...(external ? { rel: "noreferrer" } : {})}
      className="text-foreground underline decoration-border-strong underline-offset-[3px] transition-colors hover:decoration-foreground"
    >
      {children}
    </a>
  );
}

/* ------------------------------------------------------------------ */
/* Code blocks                                                         */
/* ------------------------------------------------------------------ */

/**
 * A code block with a copy button. For `console` blocks (a transcript with
 * `$ ` prompts and output), the button copies only the commands.
 */
export function CodeBlock({
  code,
  title,
  lang = "bash",
  copy,
}: {
  code: string;
  title?: string;
  lang?: Lang;
  copy?: string;
}) {
  const text = code.replace(/^\n+|\s+$/g, "");
  const toCopy =
    copy ??
    (lang === "console"
      ? text
          .split("\n")
          .filter((l) => l.startsWith("$ "))
          .map((l) => l.slice(2))
          .join("\n")
      : text);
  return (
    <figure className="my-5 min-w-0 border border-border-strong bg-card">
      <figcaption className="flex h-9 items-center justify-between border-b border-border pl-3.5 font-mono text-[11px] text-subtle-foreground">
        <span className="truncate">{title ?? labelFor(lang)}</span>
        <CopyButton value={toCopy} label="Copy code" describe={false} className="size-9" />
      </figcaption>
      <pre tabIndex={0} className="overflow-x-auto px-4 py-3.5 font-mono text-[12.5px] leading-[1.7] text-foreground focus-visible:-outline-offset-2">
        <code>
          {highlight(text, lang).map((t, i) =>
            t.kind ? (
              <span key={i} className={TOKEN[t.kind]}>
                {t.text}
              </span>
            ) : (
              t.text
            ),
          )}
        </code>
      </pre>
    </figure>
  );
}

/** Token colours (globals.css), for both colour schemes. */
const TOKEN: Record<TokenKind, string> = {
  comment: "text-[var(--syn-comment)]",
  string: "text-[var(--syn-string)]",
  number: "text-[var(--syn-number)]",
  keyword: "text-[var(--syn-keyword)]",
  key: "text-[var(--syn-key)]",
  fn: "text-[var(--syn-fn)]",
  var: "text-[var(--syn-var)]",
  flag: "text-[var(--syn-flag)]",
  punct: "text-[var(--syn-punct)]",
  prompt: "text-[var(--syn-comment)] select-none",
  quiet: "text-[var(--syn-flag)]",
};

const LABELS: Record<Lang, string> = {
  console: "Terminal",
  bash: "Shell",
  ts: "TypeScript",
  json: "JSON",
  toml: "TOML",
  yaml: "YAML",
  python: "Python",
  text: "Text",
};

function labelFor(lang: Lang) {
  return LABELS[lang];
}

/* ------------------------------------------------------------------ */
/* Callouts and roadmap markers                                        */
/* ------------------------------------------------------------------ */

export function Callout({
  title,
  tone = "note",
  children,
}: {
  title?: string;
  tone?: "note" | "warn";
  children: React.ReactNode;
}) {
  return (
    <aside
      className={cn(
        "my-6 border-l-2 bg-card px-4 py-3.5 text-[14.5px] leading-relaxed text-muted-foreground [&_strong]:font-medium [&_strong]:text-foreground",
        tone === "warn" ? "border-foreground" : "border-terminal",
      )}
    >
      {title && <p className="mb-1.5 font-mono text-[11px] tracking-[0.12em] text-foreground uppercase">{title}</p>}
      <div className="[&>p:first-child]:mt-0 [&>p:last-child]:mb-0">{children}</div>
    </aside>
  );
}

/**
 * Roadmap copy. Everything inside is marked data-feature-status="planned"
 * (the site harness exempts it from the not-built check) and carries a
 * visible "Planned" label, because the attribute alone is invisible.
 */
export function Planned({ title = "Planned", children }: { title?: string; children: React.ReactNode }) {
  return (
    <div data-feature-status="planned" className="my-6 border border-dashed border-border-strong px-4 py-3.5 text-[14.5px] leading-relaxed text-muted-foreground">
      <p className="mb-1.5 flex items-center gap-2 font-mono text-[11px] tracking-[0.12em] text-foreground uppercase">
        <span aria-hidden className="size-1.5 border border-muted-foreground" />
        {title}
      </p>
      <div className="[&>p:first-child]:mt-0 [&>p:last-child]:mb-0 [&_strong]:font-medium [&_strong]:text-foreground">{children}</div>
    </div>
  );
}

/** Inline roadmap term: "<children> (planned)". */
export function PlannedTerm({ children }: { children: React.ReactNode }) {
  return (
    <span data-feature-status="planned">
      {children} <span className="font-mono text-[0.78em] tracking-wide text-subtle-foreground uppercase">(planned)</span>
    </span>
  );
}

/** Status pill used in tables. */
export function Status({ kind, children }: { kind: "done" | "partial" | "planned" | "pending"; children?: React.ReactNode }) {
  const label = children ?? { done: "Built", partial: "Partial", planned: "Planned", pending: "Pending" }[kind];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 border px-1.5 py-0.5 font-mono text-[10.5px] tracking-wide whitespace-nowrap uppercase",
        kind === "done" && "border-border-strong text-foreground",
        kind === "partial" && "border-border-strong text-muted-foreground",
        (kind === "planned" || kind === "pending") && "border-dashed border-border-strong text-muted-foreground",
      )}
    >
      <span aria-hidden className={cn("size-1.5", kind === "done" ? "bg-terminal" : kind === "partial" ? "bg-muted-foreground" : "border border-muted-foreground")} />
      {label}
    </span>
  );
}

/* ------------------------------------------------------------------ */
/* Tables                                                              */
/* ------------------------------------------------------------------ */

export function Table({ head, rows, caption }: { head: React.ReactNode[]; rows: React.ReactNode[][]; caption?: string }) {
  return (
    <div tabIndex={0} className="my-5 overflow-x-auto border border-border focus-visible:-outline-offset-2">
      <table className="w-full border-collapse text-left text-[13.5px]">
        {caption && <caption className="sr-only">{caption}</caption>}
        <thead>
          <tr className="border-b border-border bg-card">
            {head.map((h, i) => (
              <th key={i} scope="col" className="px-3 py-2.5 font-mono text-[11px] font-normal tracking-wide whitespace-nowrap text-subtle-foreground uppercase">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-b border-border align-top last:border-b-0">
              {r.map((c, j) => (
                <td key={j} className={cn("px-3 py-2.5 leading-relaxed text-muted-foreground", j === 0 && "text-foreground")}>
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A sourced number: wraps the display in data-claim-source (see site/harness/README.md). */
export function Claim({ source, value, children }: { source: string; value?: string | number; children: React.ReactNode }) {
  return (
    <span data-claim-source={source} {...(value !== undefined ? { "data-claim-value": String(value) } : {})} className="tabular-nums">
      {children}
    </span>
  );
}
