// Path globs for node ownership (`PlanNode.owns`).
//
// `*` and `?` stay within one path segment; `**` as a whole segment spans zero
// or more whole segments; `[abc]`, `[a-z]`, `[!x]` and `[^x]` are character
// classes; a leading `./` is ignored; matching is case-sensitive. Same dialect
// as the multi harness's task areas, so plans and task DAGs agree.

type CharSet = { neg: boolean; ranges: [string, string][] };
type Atom = { k: "lit"; c: string } | { k: "any" } | { k: "set"; set: CharSet } | { k: "star" };
type Segment = "**" | Atom[];

function parseSegment(seg: string): Segment {
  if (seg === "**") return "**";
  const atoms: Atom[] = [];
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]!;
    if (c === "*") {
      while (seg[i + 1] === "*") i++;
      atoms.push({ k: "star" });
    } else if (c === "?") atoms.push({ k: "any" });
    else if (c === "[") {
      const cls = parseClass(seg, i);
      if (cls) {
        atoms.push({ k: "set", set: cls.set });
        i = cls.end;
      } else atoms.push({ k: "lit", c });
    } else atoms.push({ k: "lit", c });
  }
  return atoms;
}

/** Parse `[...]` starting at `start`; null when unterminated (then `[` is literal). */
function parseClass(s: string, start: number): { set: CharSet; end: number } | null {
  let i = start + 1;
  const neg = s[i] === "!" || s[i] === "^";
  if (neg) i++;
  const ranges: [string, string][] = [];
  for (let first = true; i < s.length; i++, first = false) {
    const c = s[i]!;
    if (c === "]" && !first) return { set: { neg, ranges }, end: i };
    if (s[i + 1] === "-" && s[i + 2] !== undefined && s[i + 2] !== "]") {
      ranges.push([c, s[i + 2]!]);
      i += 2;
    } else ranges.push([c, c]);
  }
  return null;
}

function parseGlob(glob: string): Segment[] {
  return glob.replace(/^\.\//, "").split("/").map(parseSegment);
}

/** Why a glob is unusable as an ownership claim, or null when it is fine. */
export function globProblem(g: unknown): string | null {
  if (typeof g !== "string") return "is not a string";
  if (!g.trim()) return "is blank";
  if (g !== g.trim()) return "has leading or trailing whitespace";
  if (g.startsWith("/")) return "is absolute; use a path relative to the repository root";
  if (g.replace(/^\.\//, "").split("/").includes("..")) return "leaves the repository ('..')";
  return null;
}

const escapeRe = (c: string) => c.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");

function atomRe(a: Atom): string {
  if (a.k === "lit") return escapeRe(a.c);
  if (a.k === "any") return "[^/]";
  if (a.k === "star") return "[^/]*";
  const body = a.set.ranges.map(([lo, hi]) => (lo === hi ? escapeRe(lo) : `${escapeRe(lo)}-${escapeRe(hi)}`)).join("");
  return a.set.neg ? `(?!/)[^${body}]` : `[${body}]`;
}

export function globMatch(glob: string, path: string): boolean {
  const segs = parseGlob(glob);
  const re = segs
    .map((s, i) => {
      const last = i === segs.length - 1;
      if (s === "**") return last ? ".*" : "(?:[^/]*/)*";
      return s.map(atomRe).join("") + (last ? "" : "/");
    })
    .join("");
  return new RegExp(`^${re}$`).test(path.replace(/^\.\//, ""));
}

function charsMeet(a: Atom, b: Atom): boolean {
  if (a.k === "any" || b.k === "any") return true;
  const inSet = (c: string, s: CharSet) => s.ranges.some(([lo, hi]) => c >= lo && c <= hi) !== s.neg;
  if (a.k === "lit" && b.k === "lit") return a.c === b.c;
  if (a.k === "lit" && b.k === "set") return inSet(a.c, b.set);
  if (a.k === "set" && b.k === "lit") return inSet(b.c, a.set);
  if (a.k === "set" && b.k === "set") {
    if (a.set.neg || b.set.neg) return true; // conservative
    return a.set.ranges.some(([alo, ahi]) => b.set.ranges.some(([blo, bhi]) => alo <= bhi && blo <= ahi));
  }
  return true;
}

/** Can one path segment match both segment patterns? */
function segmentsMeet(a: Atom[], b: Atom[]): boolean {
  const seen = new Set<string>();
  const go = (i: number, j: number): boolean => {
    const key = `${i},${j}`;
    if (seen.has(key)) return false;
    seen.add(key);
    if (i === a.length && j === b.length) return true;
    const x = a[i];
    const y = b[j];
    if (x?.k === "star" && (go(i + 1, j) || (y !== undefined && y.k !== "star" && go(i, j + 1)))) return true;
    if (y?.k === "star" && (go(i, j + 1) || (x !== undefined && x.k !== "star" && go(i + 1, j)))) return true;
    return x !== undefined && y !== undefined && x.k !== "star" && y.k !== "star" && charsMeet(x, y) && go(i + 1, j + 1);
  };
  return go(0, 0);
}

/**
 * Could some path match both globs? Decided exactly for literals, `*`, `?`,
 * `**` and positive character classes; conservative (reports an overlap) for
 * negated classes. Equal concrete paths overlap; so do `src/**` and `src/api/*.js`.
 */
export function globsOverlap(g1: string, g2: string): boolean {
  const a = parseGlob(g1);
  const b = parseGlob(g2);
  const seen = new Set<string>();
  const go = (i: number, j: number): boolean => {
    const key = `${i},${j}`;
    if (seen.has(key)) return false;
    seen.add(key);
    if (i === a.length && j === b.length) return true;
    const x = a[i];
    const y = b[j];
    if (x === "**" && (go(i + 1, j) || (y !== undefined && go(i, j + 1)))) return true;
    if (y === "**" && (go(i, j + 1) || (x !== undefined && go(i + 1, j)))) return true;
    return x !== undefined && y !== undefined && x !== "**" && y !== "**" && segmentsMeet(x, y) && go(i + 1, j + 1);
  };
  return go(0, 0);
}

/** Every overlapping pair between two ownership lists, as `a` / `a vs b` strings. */
export function ownershipOverlaps(a: readonly string[], b: readonly string[]): string[] {
  return a.flatMap((ga) => b.filter((gb) => globsOverlap(ga, gb)).map((gb) => (ga === gb ? JSON.stringify(ga) : `${JSON.stringify(ga)} vs ${JSON.stringify(gb)}`)));
}
