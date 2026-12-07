import { AxeBuilder } from "@axe-core/playwright";
import { attachConsoleSink, newContext, settle } from "../lib/browser.ts";
import type { Context, Finding } from "../lib/types.ts";
import { htmlPages } from "../lib/types.ts";
import { truncate } from "../lib/util.ts";

/** Does the site render differently under prefers-color-scheme: light? */
async function supportsLight(base: string, pagePath: string): Promise<boolean> {
  const probe = async (scheme: "light" | "dark") => {
    const c = await newContext({ colorScheme: scheme });
    const p = await c.newPage();
    await p.goto(base + pagePath, { waitUntil: "networkidle" });
    const v = await p.evaluate(() => {
      const b = getComputedStyle(document.body);
      const h = getComputedStyle(document.documentElement);
      return [b.backgroundColor, b.color, h.backgroundColor, h.colorScheme].join("|");
    });
    await c.close();
    return v;
  };
  return (await probe("light")) !== (await probe("dark"));
}

export async function a11yCheck(ctx: Context): Promise<Finding[]> {
  const findings: Finding[] = [];
  const pages = htmlPages(ctx.crawl!);
  const { axe } = ctx.config;
  if (pages.length === 0) return [{ level: "info", rule: "skip", message: "no pages crawled" }];

  const light = await supportsLight(ctx.crawl!.base, pages[0].path);
  const schemes: ("dark" | "light")[] = light ? ["dark", "light"] : ["dark"];
  findings.push({
    level: "info",
    rule: "color-schemes",
    message: light
      ? "site renders differently in light and dark; axe runs in both"
      : "light scheme renders identically to dark (dark-only site); axe runs once",
  });

  for (const scheme of schemes) {
    const c = await newContext({ colorScheme: scheme });
    const page = await c.newPage();
    let current = "";
    attachConsoleSink(page, () => current, ctx.extraConsole, ctx.config);
    for (const p of pages) {
      current = p.path;
      await page.goto(ctx.crawl!.base + p.path, { waitUntil: "networkidle" });
      await settle(page);
      let builder = new AxeBuilder({ page }).withTags(axe.tags);
      if (axe.disableRules.length) builder = builder.disableRules(axe.disableRules);
      const result = await builder.analyze();
      for (const v of result.violations) {
        const fail = axe.failImpacts.includes(v.impact ?? "");
        for (const node of v.nodes) {
          findings.push({
            level: fail ? "error" : "warn",
            rule: `axe:${v.id}`,
            message: `[${v.impact}${schemes.length > 1 ? `, ${scheme}` : ""}] ${v.help}` + (node.failureSummary ? ` — ${truncate(node.failureSummary.replace(/^Fix (any|all) of the following:\s*/i, ""), 160)}` : ""),
            page: p.path,
            selector: node.target.map(String).join(" "),
            text: truncate(node.html, 160),
          });
        }
      }
      findings.push({ level: "info", rule: "axe-pass", message: `${p.path} (${scheme}): ${result.passes.length} rules passed, ${result.violations.length} violated, ${result.incomplete.length} need review` });
    }
    await c.close();
  }
  return findings;
}
