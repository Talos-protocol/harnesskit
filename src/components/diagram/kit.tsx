"use client";

import { createContext, useContext, useId, useRef } from "react";
import { motion, useInView, useReducedMotion } from "motion/react";
import { cn } from "@/lib/utils";

/* ------------------------------------------------------------------ */
/* Animation gating: pulses only run while visible and motion allowed. */
/* ------------------------------------------------------------------ */

type DiagramCtx = { animate: boolean; arrowId: string };
const Ctx = createContext<DiagramCtx>({ animate: false, arrowId: "" });

export function Diagram({
  viewBox,
  title,
  className,
  children,
}: {
  viewBox: string;
  title: string;
  className?: string;
  children: React.ReactNode;
}) {
  const ref = useRef<SVGSVGElement>(null);
  const inView = useInView(ref, { margin: "0px 0px -15% 0px" });
  const reduce = useReducedMotion();
  const arrowId = `arrow-${useId().replace(/:/g, "")}`;

  return (
    <svg
      ref={ref}
      viewBox={viewBox}
      role="img"
      aria-label={title}
      className={cn("block h-auto w-full select-none", className)}
      fill="none"
    >
      <defs>
        <marker
          id={arrowId}
          viewBox="0 0 8 8"
          refX="7"
          refY="4"
          markerWidth="7"
          markerHeight="7"
          orient="auto-start-reverse"
        >
          <path d="M0 0.5L7 4L0 7.5" className="fill-none stroke-subtle-foreground" strokeWidth="1" />
        </marker>
      </defs>
      <Ctx.Provider value={{ animate: inView && !reduce, arrowId }}>{children}</Ctx.Provider>
    </svg>
  );
}

/* ------------------------------------------------------------------ */
/* Primitives                                                          */
/* ------------------------------------------------------------------ */

export function Edge({
  d,
  dashed,
  arrow = true,
}: {
  d: string;
  dashed?: boolean;
  arrow?: boolean;
}) {
  const { arrowId } = useContext(Ctx);
  return (
    <path
      d={d}
      className="stroke-border-strong"
      strokeWidth="1"
      strokeDasharray={dashed ? "3 3" : undefined}
      markerEnd={arrow ? `url(#${arrowId})` : undefined}
      vectorEffect="non-scaling-stroke"
    />
  );
}

/**
 * Execution pulse: a short green segment travelling along `d`.
 * Every pulse shares a `cycle`, so delays choreograph a repeating sequence.
 */
export function Pulse({
  d,
  delay = 0,
  duration = 1.1,
  cycle = 4.8,
}: {
  d: string;
  delay?: number;
  duration?: number;
  cycle?: number;
}) {
  const { animate } = useContext(Ctx);
  if (!animate) return null;
  return (
    <motion.path
      d={d}
      pathLength={100}
      className="stroke-terminal"
      strokeWidth="2"
      strokeLinecap="square"
      strokeDasharray="14 200"
      initial={{ strokeDashoffset: 14 }}
      animate={{ strokeDashoffset: [14, -100] }}
      transition={{
        duration,
        delay,
        ease: [0.45, 0, 0.55, 1],
        repeat: Infinity,
        repeatDelay: cycle - duration,
      }}
    />
  );
}

/** Small status LED: steady when static, blinks in sequence when animated. */
export function Led({
  x,
  y,
  delay = 0,
  cycle = 4.8,
  on = false,
}: {
  x: number;
  y: number;
  delay?: number;
  cycle?: number;
  on?: boolean;
}) {
  const { animate } = useContext(Ctx);
  if (!animate) {
    return (
      <rect
        x={x}
        y={y}
        width="5"
        height="5"
        className={on ? "fill-terminal" : "fill-border-strong"}
      />
    );
  }
  return (
    <motion.rect
      x={x}
      y={y}
      width="5"
      height="5"
      className="fill-terminal"
      initial={{ opacity: 0.2 }}
      animate={{ opacity: [0.2, 1, 1, 0.2] }}
      transition={{
        duration: 1,
        times: [0, 0.15, 0.6, 1],
        delay,
        repeat: Infinity,
        repeatDelay: cycle - 1,
      }}
    />
  );
}

export type NodeTone = "default" | "accent" | "ghost";

/** Rectangular module node with a mono label and optional sub-label. */
export function Node({
  x,
  y,
  w,
  h,
  label,
  sub,
  tone = "default",
  fontSize = 11,
  align = "start",
}: {
  x: number;
  y: number;
  w: number;
  h: number;
  label: string;
  sub?: string;
  tone?: NodeTone;
  fontSize?: number;
  align?: "start" | "middle";
}) {
  const tx = align === "middle" ? x + w / 2 : x + 10;
  const hasSub = Boolean(sub);
  const labelY = hasSub ? y + h / 2 - 1 : y + h / 2 + fontSize * 0.36;
  return (
    <g>
      <rect
        x={x + 0.5}
        y={y + 0.5}
        width={w - 1}
        height={h - 1}
        className={cn(
          tone === "ghost" ? "fill-background" : "fill-card",
          tone === "accent" ? "stroke-foreground/50" : "stroke-border-strong",
        )}
        strokeWidth="1"
        strokeDasharray={tone === "ghost" ? "3 3" : undefined}
        vectorEffect="non-scaling-stroke"
      />
      {tone === "accent" && <Corners x={x} y={y} w={w} h={h} />}
      <text
        x={tx}
        y={labelY}
        textAnchor={align}
        fontSize={fontSize}
        className={cn(
          "font-mono",
          tone === "ghost" ? "fill-muted-foreground" : "fill-foreground",
        )}
      >
        {label}
      </text>
      {hasSub && (
        <text
          x={tx}
          y={y + h / 2 + fontSize - 1}
          textAnchor={align}
          fontSize={fontSize - 2}
          className="fill-subtle-foreground font-mono"
        >
          {sub}
        </text>
      )}
    </g>
  );
}

/** Green registration corners marking the active / core node. */
export function Corners({ x, y, w, h, s = 6 }: { x: number; y: number; w: number; h: number; s?: number }) {
  const d = [
    `M${x} ${y + s}V${y}H${x + s}`,
    `M${x + w - s} ${y}H${x + w}V${y + s}`,
    `M${x + w} ${y + h - s}V${y + h}H${x + w - s}`,
    `M${x + s} ${y + h}H${x}V${y + h - s}`,
  ].join("");
  return <path d={d} className="stroke-terminal" strokeWidth="1.5" />;
}

/** Inline mono annotation for edges. */
export function Label({
  x,
  y,
  children,
  anchor = "start",
  fontSize = 9,
}: {
  x: number;
  y: number;
  children: string;
  anchor?: "start" | "middle" | "end";
  fontSize?: number;
}) {
  return (
    <text
      x={x}
      y={y}
      textAnchor={anchor}
      fontSize={fontSize}
      className="fill-subtle-foreground font-mono"
    >
      {children}
    </text>
  );
}
