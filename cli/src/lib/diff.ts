/**
 * Line diff (Myers O(ND)) and unified-diff rendering, as `diff -u` / git do.
 */
export type Op = { kind: "=" | "-" | "+"; line: string; a: number; b: number };

const MAX_EDIT_DISTANCE = 4000;

export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function diffLines(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: { lo: number; v: Int32Array }[] = [];
  for (let d = 0; d <= max; d++) {
    if (d > MAX_EDIT_DISTANCE) return replaceAll(a, b);
    const lo = Math.max(0, off - d - 1);
    trace.push({ lo, v: v.slice(lo, off + d + 2) });
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!) ? v[off + k + 1]! : v[off + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) return backtrack(trace, a, b, off);
    }
  }
  return replaceAll(a, b);
}

function replaceAll(a: string[], b: string[]): Op[] {
  return [...a.map((line, i) => ({ kind: "-" as const, line, a: i, b: -1 })), ...b.map((line, i) => ({ kind: "+" as const, line, a: -1, b: i }))];
}

function backtrack(trace: { lo: number; v: Int32Array }[], a: string[], b: string[], off: number): Op[] {
  const ops: Op[] = [];
  let x = a.length;
  let y = b.length;
  for (let d = trace.length - 1; d >= 0; d--) {
    const { lo, v } = trace[d]!;
    const at = (k: number) => v[off + k - lo]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : at(prevK);
    const prevY = d === 0 ? 0 : prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      ops.push({ kind: "=", line: a[x]!, a: x, b: y });
    }
    if (d > 0) {
      if (x === prevX) ops.push({ kind: "+", line: b[prevY]!, a: -1, b: prevY });
      else ops.push({ kind: "-", line: a[prevX]!, a: prevX, b: -1 });
    }
    x = prevX;
    y = prevY;
  }
  return ops.reverse();
}

export type Hunk = { aStart: number; aLen: number; bStart: number; bLen: number; ops: Op[] };

export function hunks(ops: Op[], context = 3): Hunk[] {
  const out: Hunk[] = [];
  const changes = ops.map((o, i) => (o.kind === "=" ? -1 : i)).filter((i) => i >= 0);
  if (!changes.length) return out;
  let start = Math.max(0, changes[0]! - context);
  let end = Math.min(ops.length, changes[0]! + context + 1);
  const flush = () => {
    const slice = ops.slice(start, end);
    let aLine = 0;
    let bLine = 0;
    for (let i = 0; i < start; i++) {
      if (ops[i]!.kind !== "+") aLine++;
      if (ops[i]!.kind !== "-") bLine++;
    }
    out.push({
      aStart: aLine + 1,
      aLen: slice.filter((o) => o.kind !== "+").length,
      bStart: bLine + 1,
      bLen: slice.filter((o) => o.kind !== "-").length,
      ops: slice,
    });
  };
  for (const c of changes.slice(1)) {
    if (c - context <= end) end = Math.min(ops.length, c + context + 1);
    else {
      flush();
      start = c - context;
      end = Math.min(ops.length, c + context + 1);
    }
  }
  flush();
  return out;
}

export type DiffStyle = { header: (s: string) => string; hunk: (s: string) => string; add: (s: string) => string; del: (s: string) => string; ctx: (s: string) => string };

/** A unified diff, or "" when the texts are equal. */
export function unifiedDiff(aText: string, bText: string, aName: string, bName: string, style?: DiffStyle): string {
  if (aText === bText) return "";
  const s: DiffStyle = style ?? { header: (x) => x, hunk: (x) => x, add: (x) => x, del: (x) => x, ctx: (x) => x };
  const a = splitLines(aText);
  const b = splitLines(bText);
  const hs = hunks(diffLines(a, b));
  const lines = [s.header(`--- ${aName}`), s.header(`+++ ${bName}`)];
  for (const h of hs) {
    lines.push(s.hunk(`@@ -${h.aLen === 0 ? h.aStart - 1 : h.aStart},${h.aLen} +${h.bLen === 0 ? h.bStart - 1 : h.bStart},${h.bLen} @@`));
    for (const o of h.ops) lines.push(o.kind === "=" ? s.ctx(` ${o.line}`) : o.kind === "-" ? s.del(`-${o.line}`) : s.add(`+${o.line}`));
  }
  if (!hs.length) lines.push(s.hunk("(only the trailing newline differs)"));
  return lines.join("\n") + "\n";
}

export function diffStat(aText: string, bText: string): { added: number; removed: number } {
  const ops = diffLines(splitLines(aText), splitLines(bText));
  return { added: ops.filter((o) => o.kind === "+").length, removed: ops.filter((o) => o.kind === "-").length };
}
