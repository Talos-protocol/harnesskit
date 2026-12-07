import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Context, Finding } from "../lib/types.ts";
import { readJsonIfExists } from "../lib/util.ts";

/** Run `next build`, streaming nothing; the full log goes to out/build.log. */
export async function runBuild(ctx: Context): Promise<{ ok: boolean; routes: string[]; log: string }> {
  const nextBin = path.join(ctx.siteDir, "node_modules", ".bin", "next");
  const log = await new Promise<{ code: number; out: string }>((resolve) => {
    const child = spawn(nextBin, ["build"], {
      cwd: ctx.siteDir,
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", FORCE_COLOR: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code: code ?? 1, out }));
  });
  writeFileSync(path.join(ctx.outDir, "build.log"), log.out);
  return { ok: log.code === 0, routes: readRoutes(ctx.siteDir, log.out), log: log.out };
}

/** Routes from `.next` manifests, falling back to the build output's route table. */
export function readRoutes(siteDir: string, buildOutput = ""): string[] {
  const routes = new Set<string>();
  const appPaths = readJsonIfExists<Record<string, string>>(path.join(siteDir, ".next", "app-path-routes-manifest.json"));
  if (appPaths) Object.values(appPaths).forEach((r) => routes.add(r));
  const pagesManifest = readJsonIfExists<Record<string, string>>(path.join(siteDir, ".next", "server", "pages-manifest.json"));
  if (pagesManifest) Object.keys(pagesManifest).forEach((r) => routes.add(r));
  if (routes.size === 0) {
    for (const m of buildOutput.matchAll(/^[┌├└│ ]+[○●ƒλ◐]\s+(\S+)/gmu)) routes.add(m[1]);
  }
  return [...routes].filter((r) => !/^\/_(not-found|global-error|error|app|document)$/.test(r) && r !== "/404" && r !== "/500").sort();
}

export function buildFindings(ctx: Context): Finding[] {
  const b = ctx.build!;
  const findings: Finding[] = [];
  if (!b.ok) {
    const typeErrors = b.log.match(/^.*Type error:.*$/gm) ?? [];
    const lines = b.log.trim().split("\n");
    findings.push({
      level: "error",
      rule: typeErrors.length ? "type-error" : "build-failed",
      message: typeErrors.length
        ? `next build failed with ${typeErrors.length} type error(s)`
        : "next build failed (see harness/out/build.log)",
      text: (typeErrors.length ? typeErrors.join("\n") : lines.slice(-15).join("\n")).slice(0, 2000),
    });
  }
  if (/Failed to type check|Type error:/i.test(b.log) && b.ok) {
    findings.push({ level: "error", rule: "type-error", message: "build log mentions type errors", text: b.log.match(/^.*Type error:.*$/m)?.[0] });
  }
  for (const w of b.log.match(/^.*⚠.*$/gm) ?? []) {
    findings.push({ level: "warn", rule: "build-warning", message: "next build warning", text: w.trim() });
  }
  for (const r of b.routes) findings.push({ level: "info", rule: "route", message: "built route", text: r });
  for (const r of ctx.config.expectedRoutes) {
    if (!b.routes.some((built) => built === r)) {
      findings.push({
        level: "info",
        rule: "expected-route-missing",
        message: `expected route ${r} is not in the build (reported as an error by the links check)`,
        text: r,
      });
    }
  }
  return findings;
}

export function hasExistingBuild(siteDir: string): boolean {
  return existsSync(path.join(siteDir, ".next", "BUILD_ID"));
}
