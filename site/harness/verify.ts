#!/usr/bin/env node
/**
 * HarnessKit site verification harness.
 *
 *   pnpm verify                     all checks
 *   pnpm verify --only links,meta   a subset (repeatable, comma-separated)
 *   pnpm verify --json              also write harness/out/report.json
 *
 * See harness/README.md.
 */
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { a11yCheck } from "./checks/a11y.ts";
import { buildFindings, hasExistingBuild, readRoutes, runBuild } from "./checks/build.ts";
import { claimsCheck } from "./checks/claims.ts";
import { consoleCheck } from "./checks/console.ts";
import { docsCheck } from "./checks/docs.ts";
import { linksCheck } from "./checks/links.ts";
import { metaCheck } from "./checks/meta.ts";
import { responsiveCheck } from "./checks/responsive.ts";
import { closeBrowser } from "./lib/browser.ts";
import { crawlSite } from "./lib/crawl.ts";
import { printReport } from "./lib/report.ts";
import { startServer, type RunningServer } from "./lib/server.ts";
import { CHECK_IDS, type CheckId, type CheckResult, type Context, type Finding, type HarnessConfig, type Options } from "./lib/types.ts";
import { defaultRepoRoot, harnessDir, ms, readJsonFile, siteDir } from "./lib/util.ts";

const TITLES: Record<CheckId, string> = {
  build: "next build succeeds with no type errors; route list",
  links: "crawl from /: statuses, fragments, placeholder hrefs, external links",
  claims: "honesty: banned claims, sourced metrics, pending benchmarks",
  docs: "docs vs reality: CLI commands/flags, repo paths, registry items, built features",
  a11y: "axe: serious and critical violations fail",
  responsive: "no horizontal overflow at each width; screenshots",
  console: "no console errors, page errors or failed requests",
  meta: "unique title, description, one h1, canonical/og consistency",
};

const USAGE = `Usage: pnpm verify [options]

  --only <checks>   run only these checks (comma-separated or repeated):
                    ${CHECK_IDS.join(", ")}
  --skip <checks>   run everything except these
  --json            write harness/out/report.json
  --external        fetch external links (default: list only)
  --url <base>      verify a running site (e.g. a preview deploy); no build/server
  --rebuild         rebuild even when the build check is not selected
  --repo <dir>      repository root for evals/, cli/, registry/, README (default: ..)
  --verbose         print info findings and every warning
  -h, --help        this help`;

function parseArgs(argv: string[]): Options {
  const opts: Options = { only: new Set(CHECK_IDS), json: false, external: false, verbose: false, rebuild: false, repoRoot: defaultRepoRoot };
  const only: CheckId[] = [];
  const skip: CheckId[] = [];
  const list = (v: string | undefined, flag: string) => {
    if (!v) throw new Error(`${flag} needs a value`);
    return v.split(",").map((s) => {
      const id = s.trim() as CheckId;
      if (!CHECK_IDS.includes(id)) throw new Error(`unknown check "${s}" (expected one of ${CHECK_IDS.join(", ")})`);
      return id;
    });
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
    const value = () => inline ?? argv[++i];
    switch (flag) {
      case "--":
        break;
      case "--only":
        only.push(...list(value(), flag));
        break;
      case "--skip":
        skip.push(...list(value(), flag));
        break;
      case "--json":
        opts.json = true;
        break;
      case "--external":
        opts.external = true;
        break;
      case "--verbose":
      case "-v":
        opts.verbose = true;
        break;
      case "--rebuild":
        opts.rebuild = true;
        break;
      case "--url":
        opts.url = value()?.replace(/\/$/, "");
        break;
      case "--repo":
        opts.repoRoot = path.resolve(value() ?? ".");
        break;
      case "-h":
      case "--help":
        console.log(USAGE);
        process.exit(0);
        break;
      default:
        throw new Error(`unknown option ${a}\n\n${USAGE}`);
    }
  }
  opts.only = new Set((only.length ? only : CHECK_IDS).filter((c) => !skip.includes(c)));
  return opts;
}

function result(id: CheckId, start: number, findings: Finding[], skipReason?: string): CheckResult {
  const errors = findings.filter((f) => f.level === "error").length;
  const warns = findings.filter((f) => f.level === "warn").length;
  const skips = findings.filter((f) => f.rule.startsWith("skip")).length;
  const status = skipReason ? "skip" : errors ? "fail" : "pass";
  const summary = skipReason
    ? skipReason
    : [errors && `${errors} error(s)`, warns && `${warns} warning(s)`, skips && `${skips} sub-check(s) skipped`].filter(Boolean).join(", ") || "ok";
  return { id, title: TITLES[id], status, summary, durationMs: ms(start), findings: skipReason ? [{ level: "info", rule: "skip", message: skipReason }, ...findings] : findings };
}

async function main(): Promise<number> {
  const opts = parseArgs(process.argv.slice(2));
  const outDir = path.join(harnessDir, "out");
  mkdirSync(outDir, { recursive: true });
  const config = readJsonFile<HarnessConfig>(path.join(harnessDir, "config.json"));
  const ctx: Context = { opts, siteDir, repoRoot: opts.repoRoot, outDir, config, extraConsole: [] };
  const results: CheckResult[] = [];
  const want = (id: CheckId) => opts.only.has(id);
  const browserChecks: CheckId[] = ["links", "claims", "docs", "a11y", "responsive", "console", "meta"];
  const needsSite = browserChecks.some(want);

  // ---- build
  let buildOk = true;
  if (opts.url) {
    if (want("build")) results.push(result("build", performance.now(), [], `--url given: verifying ${opts.url} without building`));
  } else if (want("build") || opts.rebuild || (needsSite && !hasExistingBuild(siteDir))) {
    const t = performance.now();
    process.stderr.write("› next build …\n");
    ctx.build = await runBuild(ctx);
    buildOk = ctx.build.ok;
    if (want("build")) {
      const r = result("build", t, buildFindings(ctx));
      r.summary = buildOk ? `${ctx.build.routes.length} route(s): ${ctx.build.routes.join(" ")}` + (r.status === "pass" ? "" : `; ${r.summary}`) : r.summary;
      results.push(r);
    }
  } else if (needsSite) {
    const built = statSync(path.join(siteDir, ".next", "BUILD_ID")).mtime;
    process.stderr.write(`› reusing existing build from ${built.toISOString()} (pass --rebuild to rebuild)\n`);
    ctx.build = { ok: true, routes: readRoutes(siteDir), log: "" };
  }

  // ---- site checks
  let server: RunningServer | null = null;
  try {
    if (needsSite) {
      const selected = browserChecks.filter(want);
      if (!buildOk) {
        for (const id of selected) results.push(result(id, performance.now(), [], "skipped: next build failed"));
      } else {
        let base = opts.url;
        if (!base) {
          process.stderr.write("› next start …\n");
          server = await startServer(siteDir);
          base = server.base;
        }
        ctx.base = base;
        process.stderr.write(`› crawling ${base} …\n`);
        const crawlStart = performance.now();
        ctx.crawl = await crawlSite(base, config);
        const crawlMs = ms(crawlStart);

        const run = async (id: CheckId, fn: () => Finding[] | Promise<Finding[]>) => {
          if (!want(id)) return;
          process.stderr.write(`› ${id} …\n`);
          const t = performance.now();
          try {
            const r = result(id, t, await fn());
            if (id === "links") r.durationMs += crawlMs;
            results.push(r);
          } catch (err) {
            results.push(result(id, t, [{ level: "error", rule: "harness-error", message: `check crashed: ${(err as Error).message}`, text: (err as Error).stack }]));
          }
        };
        await run("links", () => linksCheck(ctx));
        await run("claims", () => claimsCheck(ctx));
        await run("docs", () => docsCheck(ctx));
        await run("meta", () => metaCheck(ctx));
        await run("a11y", () => a11yCheck(ctx));
        await run("responsive", () => responsiveCheck(ctx));
        await run("console", () => consoleCheck(ctx));
      }
    }
  } finally {
    await closeBrowser().catch(() => undefined);
    await server?.stop();
  }

  results.sort((a, b) => CHECK_IDS.indexOf(a.id) - CHECK_IDS.indexOf(b.id));
  printReport(results, opts.verbose);

  if (opts.json) {
    const file = path.join(outDir, "report.json");
    const report = {
      generatedAt: new Date().toISOString(),
      base: ctx.base ?? null,
      repoRoot: path.relative(siteDir, ctx.repoRoot) || ".",
      pages: ctx.crawl?.pages.map((p) => ({ path: p.path, status: p.status, from: p.from })) ?? [],
      ok: results.every((r) => r.status !== "fail"),
      checks: results,
    };
    writeFileSync(file, JSON.stringify(report, null, 2) + "\n");
    console.log(`report: ${path.relative(process.cwd(), file)}`);
  }
  return results.some((r) => r.status === "fail") ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(2);
  },
);
