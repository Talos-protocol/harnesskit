"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { cn } from "@/lib/utils";

async function writeClipboard(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fallback for insecure contexts / older browsers.
    const el = document.createElement("textarea");
    el.value = text;
    el.setAttribute("readonly", "");
    el.style.position = "fixed";
    el.style.opacity = "0";
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(el);
    return ok;
  }
}

export function CopyButton({
  value,
  label = "Copy command",
  describe = true,
  className,
}: {
  value: string;
  label?: string;
  /** Include the copied value in the accessible name (off for long code blocks). */
  describe?: boolean;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function onCopy() {
    const ok = await writeClipboard(value);
    if (!ok) return;
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1600);
  }

  return (
    <button
      type="button"
      onClick={onCopy}
      aria-label={copied ? "Copied" : describe ? `${label}: ${value}` : label}
      className={cn(
        "relative inline-flex size-10 shrink-0 items-center justify-center text-subtle-foreground transition-colors hover:text-foreground focus-visible:-outline-offset-2",
        className,
      )}
    >
      <Copy
        aria-hidden
        className={cn(
          "size-3.5 transition-[opacity,scale] duration-150",
          copied ? "scale-75 opacity-0" : "scale-100 opacity-100",
        )}
      />
      <Check
        aria-hidden
        className={cn(
          "absolute size-3.5 text-terminal transition-[opacity,scale] duration-150",
          copied ? "scale-100 opacity-100" : "scale-75 opacity-0",
        )}
      />
      <span className="sr-only" aria-live="polite">
        {copied ? "Copied to clipboard" : ""}
      </span>
    </button>
  );
}

export function CopyCommand({
  command,
  className,
  size = "default",
}: {
  command: string;
  className?: string;
  size?: "default" | "sm";
}) {
  return (
    <div
      className={cn(
        "group flex items-center border border-border bg-card font-mono transition-colors hover:border-border-strong",
        size === "sm" ? "h-10 text-[12.5px]" : "h-11 text-[13.5px]",
        className,
      )}
    >
      <span aria-hidden className="pl-3.5 pr-2.5 text-terminal select-none">
        $
      </span>
      <code className="min-w-0 flex-1 truncate text-left text-foreground">{command}</code>
      <span aria-hidden className="h-full w-px bg-border" />
      <CopyButton value={command} />
    </div>
  );
}
