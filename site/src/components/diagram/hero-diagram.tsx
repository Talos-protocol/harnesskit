"use client";

import { Corners, Diagram, Edge, Label, Led, Pulse } from "./kit";

const CYCLE = 5.2;

type Box = { x: number; y: number; w: number; h: number };
type ModuleId = "route" | "context" | "loop" | "memory" | "tool" | "verify";

const MODULES: Record<ModuleId, { idx: string; label: string; file: string; led: number }> = {
  route: { idx: "01", label: "Model ladder", file: "haiku → opus", led: 0.4 },
  context: { idx: "02", label: "Brief", file: "hk_start", led: 0.4 },
  loop: { idx: "03", label: "Agent loop", file: "any agent", led: 1.6 },
  memory: { idx: "04", label: "Journal + record", file: "replay", led: 2.6 },
  tool: { idx: "05", label: "Tools + policy", file: "hooks", led: 3.1 },
  verify: { idx: "06", label: "Evidence checks", file: "proof", led: 4.1 },
};

type Layout = {
  viewBox: string;
  header: number; // header row height inside a node
  fs: number; // label font size
  boxes: Record<ModuleId, Box>;
  edges: { d: string; dashed?: boolean; pulse?: number; label?: [number, number, string] }[];
  loopInner: { tokensY: number; d: string };
  result: { d: string; label: [number, number] };
};

const WIDE: Layout = {
  viewBox: "0 0 1040 404",
  header: 28,
  fs: 13,
  boxes: {
    route: { x: 40, y: 64, w: 200, h: 64 },
    context: { x: 40, y: 272, w: 200, h: 64 },
    loop: { x: 410, y: 132, w: 220, h: 136 },
    memory: { x: 420, y: 320, w: 200, h: 64 },
    tool: { x: 800, y: 64, w: 200, h: 64 },
    verify: { x: 800, y: 272, w: 200, h: 64 },
  },
  edges: [
    { d: "M520 14V132", pulse: 0, label: [530, 26, "task.input"] },
    { d: "M240 96H325V176H410", pulse: 0.7, label: [250, 88, "model.call"] },
    { d: "M240 304H325V224H410", pulse: 0.7, label: [250, 296, "brief"] },
    { d: "M520 268V320", pulse: 1.6, label: [530, 298, "append / replay"] },
    { d: "M630 176H715V96H800", pulse: 2.1, label: [724, 88, "tool_call"] },
    { d: "M900 128V272", pulse: 3.0, label: [910, 204, "observation"] },
    { d: "M630 224H715V304H800", pulse: 3.0, label: [724, 296, "submission"] },
    { d: "M420 352H140V336", dashed: true, label: [338, 346, "learn"] },
  ],
  loopInner: { tokensY: 214, d: "M590 228V248H450V228" },
  result: { d: "M900 336V392", label: [910, 384] },
};

const TALL: Layout = {
  viewBox: "0 0 360 640",
  header: 24,
  fs: 11.5,
  boxes: {
    route: { x: 12, y: 36, w: 162, h: 60 },
    context: { x: 186, y: 36, w: 162, h: 60 },
    loop: { x: 60, y: 172, w: 240, h: 124 },
    memory: { x: 12, y: 372, w: 162, h: 60 },
    tool: { x: 186, y: 372, w: 162, h: 60 },
    verify: { x: 109, y: 508, w: 142, h: 60 },
  },
  edges: [
    { d: "M93 96V134H150V172", pulse: 0.7 },
    { d: "M267 96V134H210V172", pulse: 0.7 },
    { d: "M150 296V334H93V372", pulse: 1.6 },
    { d: "M210 296V334H267V372", pulse: 2.1 },
    { d: "M267 432V538H251", pulse: 3.0 },
    { d: "M180 296V508", pulse: 3.0 },
  ],
  loopInner: { tokensY: 248, d: "M260 258V276H100V258" },
  result: { d: "M180 568V626", label: [188, 616] },
};

function ModuleNode({ id, box, layout }: { id: ModuleId; box: Box; layout: Layout }) {
  const m = MODULES[id];
  const { x, y, w, h } = box;
  const core = id === "loop";
  const hy = layout.header;
  const meta = layout.fs - 3;
  return (
    <g>
      <rect
        x={x + 0.5}
        y={y + 0.5}
        width={w - 1}
        height={h - 1}
        className={core ? "fill-card stroke-foreground/45" : "fill-card stroke-border-strong"}
        vectorEffect="non-scaling-stroke"
      />
      <path
        d={`M${x} ${y + hy}H${x + w}`}
        className="stroke-border"
        vectorEffect="non-scaling-stroke"
      />
      {core && <Corners x={x} y={y} w={w} h={h} s={8} />}
      <Led x={x + 11} y={y + hy / 2 - 2.5} delay={m.led} cycle={CYCLE} on={core} />
      <text x={x + 23} y={y + hy / 2 + meta * 0.36} fontSize={meta} className="fill-subtle-foreground font-mono">
        {m.idx}
      </text>
      <text
        x={x + w - 11}
        y={y + hy / 2 + meta * 0.36}
        fontSize={meta}
        textAnchor="end"
        className="fill-subtle-foreground font-mono"
      >
        {m.file}
      </text>
      <text
        x={x + 11}
        y={y + hy + (core ? 24 : (h - hy) / 2 + layout.fs * 0.36)}
        fontSize={layout.fs}
        className="fill-foreground font-mono"
      >
        {m.label}
      </text>
    </g>
  );
}

function Variant({ layout, className }: { layout: Layout; className: string }) {
  const loop = layout.boxes.loop;
  return (
    <Diagram
      viewBox={layout.viewBox}
      className={className}
      title="How HarnessKit works: a task enters the agent loop with a brief of the code, skills and memory it needs; the conductor picks the cheapest model on the ladder that the record says is enough; every tool call goes through the sandbox and the project's policy; every step is journaled; and each result is checked against real evidence before it is accepted, with the outcome recorded so the conductor learns."
    >
      {layout.edges.map((e) => (
        <Edge key={e.d} d={e.d} dashed={e.dashed} />
      ))}
      <Edge d={layout.result.d} />
      {layout.edges.map((e) =>
        e.label ? (
          <Label key={`l-${e.d}`} x={e.label[0]} y={e.label[1]} fontSize={9.5}>
            {e.label[2]}
          </Label>
        ) : null,
      )}
      <Label x={layout.result.label[0]} y={layout.result.label[1]} fontSize={9.5}>
        result
      </Label>

      {(Object.keys(layout.boxes) as ModuleId[]).map((id) => (
        <ModuleNode key={id} id={id} box={layout.boxes[id]} layout={layout} />
      ))}

      {/* Inner reasoning loop */}
      <text
        x={loop.x + loop.w / 2}
        y={layout.loopInner.tokensY}
        textAnchor="middle"
        fontSize={layout.fs - 3}
        className="fill-muted-foreground font-mono"
      >
        model → tools → results
      </text>
      <Edge d={layout.loopInner.d} dashed />

      {layout.edges.map((e) =>
        e.pulse !== undefined ? <Pulse key={`p-${e.d}`} d={e.d} delay={e.pulse} cycle={CYCLE} /> : null,
      )}
      <Pulse d={layout.loopInner.d} delay={1.9} duration={1.2} cycle={CYCLE} />
      <Pulse d={layout.result.d} delay={4.2} duration={0.8} cycle={CYCLE} />
    </Diagram>
  );
}

export function HeroDiagram() {
  return (
    <>
      <Variant layout={WIDE} className="hidden lg:block" />
      <Variant layout={TALL} className="mx-auto max-w-[400px] lg:hidden" />
    </>
  );
}
