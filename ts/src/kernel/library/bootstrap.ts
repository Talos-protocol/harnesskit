import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { listFiles } from "../../tools/code.ts";

/** Bootstrap helpers (the Coding Agent P1): command discovery, a compact repository map, the test-path rule. */

export type Commands = { test: string | null; lint: string | null };

export function detectCommands(root: string, override?: { test?: string; lint?: string }): Commands {
  const has = (f: string) => existsSync(join(root, f));
  let test: string | null = null;
  let lint: string | null = null;
  if (has("package.json")) {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    const pm = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : "npm";
    if (pkg.scripts?.["test"]) test = `${pm} test`;
    if (pkg.scripts?.["typecheck"]) lint = `${pm} run typecheck`;
    else if (pkg.scripts?.["lint"]) lint = `${pm} run lint`;
  } else if (has("pyproject.toml") || has("pytest.ini") || has("setup.py")) {
    test = "python -m pytest -q";
  } else if (has("Cargo.toml")) {
    test = "cargo test -q";
    lint = "cargo check -q";
  } else if (has("go.mod")) {
    test = "go test ./...";
    lint = "go vet ./...";
  } else if (has("Makefile") && /^test:/m.test(readFileSync(join(root, "Makefile"), "utf8"))) {
    test = "make test";
  }
  return { test: override?.test ?? test, lint: override?.lint ?? lint };
}

const SYMBOL_PATTERNS: RegExp[] = [
  /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|interface|type)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
  /^\s*class\s+([A-Za-z_]\w*)/,
  /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/,
  /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/,
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/,
];
const CODE_EXT = /\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|rb|php|cs)$/;

/** Files with their top-level symbols, capped to a character budget. */
export function repoMap(root: string, budgetChars = 6000): string {
  const lines: string[] = [];
  let used = 0;
  for (const f of listFiles(root)) {
    let entry = f;
    if (CODE_EXT.test(f)) {
      const symbols = new Set<string>();
      for (const l of readFileSync(join(root, f), "utf8").split("\n")) {
        for (const re of SYMBOL_PATTERNS) {
          const m = re.exec(l);
          if (m?.[1]) {
            symbols.add(m[1]);
            break;
          }
        }
        if (symbols.size >= 12) break;
      }
      if (symbols.size) entry += `: ${[...symbols].join(", ")}`;
    }
    if (used + entry.length > budgetChars) {
      lines.push("[repo map truncated]");
      break;
    }
    lines.push(entry);
    used += entry.length + 1;
  }
  return lines.join("\n");
}

const TEST_PATH = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.(py|go|rs)$/;
export const isTestPath = (p: string) => TEST_PATH.test(p.replace(/^\.\//, ""));
