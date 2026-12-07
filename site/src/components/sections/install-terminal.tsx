"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useInView } from "motion/react";
import { RotateCcw } from "lucide-react";
import { cn } from "@/lib/utils";

type Line =
  | { kind: "cmd"; text: string }
  | { kind: "ok"; text: string }
  | { kind: "file"; text: string }
  | { kind: "note"; text: string }
  | { kind: "gap" };

/** Real CLI output from the quickstart (docs/quickstart), trimmed. */
const SCRIPT: Line[] = [
  { kind: "cmd", text: "harnesskit init --yes" },
  { kind: "ok", text: "Wrote harnesskit.json" },
  { kind: "gap" },
  { kind: "cmd", text: "harnesskit add coding-harness" },
  { kind: "ok", text: "Resolved coding-harness + 7 dependencies" },
  { kind: "file", text: "harness/durable/context.ts" },
  { kind: "file", text: "harness/runtime/loop.ts" },
  { kind: "file", text: "harness/sandbox/sandbox.ts" },
  { kind: "file", text: "harness/coding/index.ts" },
  { kind: "note", text: "…" },
  { kind: "ok", text: "Added 12 files to harness/" },
  { kind: "gap" },
  { kind: "cmd", text: "harnesskit diff coding-harness" },
  { kind: "ok", text: "coding-harness matches the registry (3 files)" },
  { kind: "gap" },
];

const TRANSCRIPT = [
  ...SCRIPT.map((l) =>
    l.kind === "cmd" ? `$ ${l.text}` : l.kind === "ok" ? `✓ ${l.text}` : l.kind === "file" ? `  + ${l.text}` : l.kind === "note" ? `  ${l.text}` : "",
  ),
  "$ _",
].join("\n");

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

function subscribeReducedMotion(onChange: () => void) {
  const mql = window.matchMedia(REDUCED_MOTION);
  mql.addEventListener("change", onChange);
  return () => mql.removeEventListener("change", onChange);
}

/**
 * Reduced-motion preference that renders `false` on the server and during
 * hydration, then updates. Reading it directly on the first client render
 * made the transcript differ from the server HTML (React error #418).
 */
function usePrefersReducedMotion() {
  return useSyncExternalStore(
    subscribeReducedMotion,
    () => window.matchMedia(REDUCED_MOTION).matches,
    () => false,
  );
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function Spinner() {
  const [i, setI] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setI((n) => (n + 1) % SPINNER.length), 80);
    return () => window.clearInterval(id);
  }, []);
  return <span className="text-muted-foreground">{SPINNER[i]}</span>;
}

function Prompt() {
  return (
    <span aria-hidden className="text-terminal">
      ${" "}
    </span>
  );
}

function Caret({ blink }: { blink?: boolean }) {
  return (
    <span
      aria-hidden
      className={cn("ml-px inline-block h-[1.05em] w-[0.6em] translate-y-[0.18em] bg-foreground/85", blink && "animate-blink")}
    />
  );
}

export function InstallTerminal() {
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref, { once: true, margin: "0px 0px -20% 0px" });
  const reduce = usePrefersReducedMotion();

  const [line, setLine] = useState(0);
  const [chars, setChars] = useState(0);

  // Reduced motion (or no JS animation): show the full, final transcript.
  const current = reduce ? SCRIPT.length : line;
  const finished = current >= SCRIPT.length;

  useEffect(() => {
    if (!inView || reduce || finished) return;
    const cur = SCRIPT[current];
    let delay: number;
    let next: () => void;

    if (cur.kind === "cmd") {
      if (chars < cur.text.length) {
        delay = chars === 0 ? 500 : 32 + ((chars * 37) % 40);
        next = () => setChars((c) => c + 1);
      } else {
        delay = 380;
        next = () => {
          setLine((l) => l + 1);
          setChars(0);
        };
      }
    } else {
      delay = cur.kind === "ok" ? 340 : cur.kind === "file" || cur.kind === "note" ? 140 : 160;
      next = () => setLine((l) => l + 1);
    }

    const t = window.setTimeout(next, delay);
    return () => window.clearTimeout(t);
  }, [inView, reduce, finished, current, chars]);

  function replay() {
    setLine(0);
    setChars(0);
  }

  return (
    <div ref={ref} className="border border-border-strong bg-card">
      {/* Title bar */}
      <div className="flex h-10 items-center justify-between border-b border-border pr-1 pl-4">
        <div className="flex items-center gap-1.5" aria-hidden>
          <span className="size-2.5 border border-border-strong" />
          <span className="size-2.5 border border-border-strong" />
          <span className="size-2.5 border border-border-strong" />
        </div>
        <p className="font-mono text-[11px] tracking-wide text-subtle-foreground">
          ~/my-agent — zsh
        </p>
        <button
          type="button"
          onClick={replay}
          disabled={reduce || !finished}
          aria-label="Replay installation sequence"
          className="inline-flex size-8 items-center justify-center text-subtle-foreground transition-colors hover:text-foreground disabled:opacity-0"
        >
          <RotateCcw aria-hidden className="size-3.5" />
        </button>
      </div>

      {/* Screen reader / no-animation transcript */}
      <pre className="sr-only">{TRANSCRIPT}</pre>

      <div
        aria-hidden
        className="overflow-x-auto px-4 py-5 font-mono text-[12.5px] leading-[1.75] sm:px-5 sm:text-[13px]"
      >
        {SCRIPT.map((l, i) => {
          const hidden = i > current;
          const active = i === current && !finished;
          return (
            <div key={i} className={cn("min-h-[1.75em] whitespace-pre", hidden && "invisible")}>
              {l.kind === "cmd" && (
                <>
                  <Prompt />
                  <span className="text-foreground">{active ? l.text.slice(0, chars) : l.text}</span>
                  {active && <Caret />}
                </>
              )}
              {l.kind === "ok" && (
                <>
                  {active ? <Spinner /> : <span className="text-terminal">✓</span>}
                  <span className="text-muted-foreground"> {l.text}</span>
                </>
              )}
              {l.kind === "file" && (
                <>
                  <span className="text-terminal">  +</span>
                  <span className="text-muted-foreground"> {l.text}</span>
                </>
              )}
              {l.kind === "note" && <span className="text-subtle-foreground">  {l.text}</span>}
            </div>
          );
        })}
        <div className={cn("whitespace-pre", !finished && "invisible")}>
          <Prompt />
          <Caret blink />
        </div>
      </div>
    </div>
  );
}
