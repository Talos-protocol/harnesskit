import { posix } from "node:path";

/**
 * Module-specifier scanning for registry sources. Covers static imports and
 * re-exports (including multi-line and `import type`), side-effect imports
 * and dynamic `import("...")` with a string literal.
 */
export type ImportRef = { specifier: string; start: number; end: number };

const PATTERNS = [
  // import x from "y" · import { a, b } from "y" · import type { T } from "y" · export { a } from "y" · export * from "y"
  /^[ \t]*(?:import|export)\b[^'"`;]*?\bfrom[ \t]*(['"])([^'"\n]+)\1/gm,
  // import "y"
  /^[ \t]*import[ \t]*(['"])([^'"\n]+)\1/gm,
  // import("y") / await import("y")
  /\bimport\(\s*(['"])([^'"\n]+)\1\s*\)/g,
];

export function findImports(source: string): ImportRef[] {
  const out: ImportRef[] = [];
  const seen = new Set<number>();
  for (const re of PATTERNS) {
    re.lastIndex = 0;
    for (let m = re.exec(source); m; m = re.exec(source)) {
      const spec = m[2]!;
      const start = m.index + m[0].lastIndexOf(spec);
      if (seen.has(start)) continue;
      seen.add(start);
      out.push({ specifier: spec, start, end: start + spec.length });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

export const isRelative = (spec: string): boolean => spec.startsWith("./") || spec.startsWith("../");

/** npm package name of a bare specifier ("@scope/pkg/sub" → "@scope/pkg"). Null for relative and node: specifiers. */
export function packageName(spec: string): string | null {
  if (isRelative(spec) || spec.startsWith("/") || spec.startsWith("node:")) return null;
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

/** Resolve a relative specifier against the posix path of the importing file. */
export function resolveRelative(fromFile: string, spec: string): string {
  return posix.normalize(posix.join(posix.dirname(fromFile), spec));
}

/** A relative specifier from one posix path to another, always starting with ./ or ../ */
export function relativeSpecifier(fromFile: string, toFile: string): string {
  const rel = posix.relative(posix.dirname(fromFile), toFile);
  return rel.startsWith(".") ? rel : `./${rel}`;
}

/**
 * Rewrite every relative import in `content` (a file at source path `fromSource`)
 * so it points at the target location of the file it imports.
 * `targets` maps source paths to target paths; both are posix and share no root.
 * Returns the rewritten text, plus any specifiers that could not be mapped.
 */
export function rewriteImports(content: string, fromSource: string, fromTarget: string, targets: Map<string, string>): { content: string; unresolved: string[] } {
  const unresolved: string[] = [];
  let out = "";
  let last = 0;
  for (const ref of findImports(content)) {
    if (!isRelative(ref.specifier)) continue;
    const src = resolveRelative(fromSource, ref.specifier);
    const tgt = targets.get(src);
    if (tgt === undefined) {
      unresolved.push(ref.specifier);
      continue;
    }
    out += content.slice(last, ref.start) + relativeSpecifier(fromTarget, tgt);
    last = ref.end;
  }
  return { content: out + content.slice(last), unresolved };
}
