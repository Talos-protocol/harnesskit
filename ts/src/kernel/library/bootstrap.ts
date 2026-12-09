import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { listFiles } from "../../tools/code.ts";
import { codeWorkspace } from "../../tools/code-context.ts";

/** Bootstrap helpers (the Coding Agent P1): command discovery, a compact repository map (from the context engine), the test-path rule. */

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

/**
 * A compact repository map: the context engine's outline (code files, non-test first, each with its
 * top-level definitions: `path: Name, other_name`), then the other files (configs, docs) while the
 * character budget lasts.
 */
export async function repoMap(root: string, budgetChars = 6000): Promise<string> {
  const ws = await codeWorkspace(root);
  const outline = await ws.code.outline({ budgetTokens: Math.max(1, Math.floor(budgetChars / 4)) });
  const lines = outline.text ? outline.text.replace(/\n$/, "").split("\n") : [];
  let used = outline.text.length;
  if (outline.truncated) return [...lines, "[repo map truncated]"].join("\n");
  const indexed = new Set(lines.map((l) => l.split(":")[0]));
  for (const f of listFiles(root)) {
    if (indexed.has(f)) continue;
    if (used + f.length + 1 > budgetChars) {
      lines.push("[repo map truncated]");
      break;
    }
    lines.push(f);
    used += f.length + 1;
  }
  return lines.join("\n");
}

const TEST_PATH = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.(py|go|rs)$/;
export const isTestPath = (p: string) => TEST_PATH.test(p.replace(/^\.\//, ""));
