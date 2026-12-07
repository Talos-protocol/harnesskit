import { mkdirSync } from "node:fs";
import path from "node:path";
import { attachConsoleSink, newContext, settle } from "../lib/browser.ts";
import type { Context, Finding } from "../lib/types.ts";
import { htmlPages } from "../lib/types.ts";
import { slug } from "../lib/util.ts";

/**
 * At each width: no horizontal page overflow on any page, plus a full-page
 * screenshot to out/screenshots/<page>-<width>.png.
 */
export async function responsiveCheck(ctx: Context): Promise<Finding[]> {
  const findings: Finding[] = [];
  const pages = htmlPages(ctx.crawl!);
  const shots = path.join(ctx.outDir, "screenshots");
  mkdirSync(shots, { recursive: true });

  for (const width of ctx.config.widths) {
    // The crawl and a11y passes run with reduced motion; this pass uses the
    // default preference so console errors are caught under both.
    const c = await newContext({ width, height: 900, reducedMotion: "no-preference" });
    const page = await c.newPage();
    let current = "";
    attachConsoleSink(page, () => current, ctx.extraConsole, ctx.config, width);
    for (const p of pages) {
      current = p.path;
      await page.goto(ctx.crawl!.base + p.path, { waitUntil: "networkidle" });
      await settle(page);
      const r = await page.evaluate(() => {
        const vw = window.innerWidth;
        const sw = document.documentElement.scrollWidth;
        const offenders: { selector: string; right: number; text: string }[] = [];
        if (sw > vw) {
          const cssPath = (el: Element): string => {
            const parts: string[] = [];
            let cur: Element | null = el;
            while (cur && parts.length < 12) {
              if (cur.id) {
                parts.unshift(`${cur.tagName.toLowerCase()}#${CSS.escape(cur.id)}`);
                break;
              }
              const tag = cur.tagName.toLowerCase();
              if (tag === "body") {
                parts.unshift(tag);
                break;
              }
              const parent: Element | null = cur.parentElement;
              let part = tag;
              if (parent) {
                const same = Array.from(parent.children).filter((x) => x.tagName === cur!.tagName);
                if (same.length > 1) part += `:nth-of-type(${same.indexOf(cur) + 1})`;
              }
              parts.unshift(part);
              cur = parent;
            }
            return parts.join(" > ");
          };
          const clipped = (el: Element) => {
            for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
              const ox = getComputedStyle(a).overflowX;
              if (ox !== "visible" && a.getBoundingClientRect().right <= vw + 1) return true;
            }
            return false;
          };
          const over = Array.from(document.body.querySelectorAll("*")).filter((el) => {
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.right > vw + 1 && !clipped(el);
          });
          // Report the outermost overflowing elements only.
          const set = new Set(over);
          for (const el of over) {
            if (el.parentElement && set.has(el.parentElement)) continue;
            offenders.push({
              selector: cssPath(el),
              right: Math.round(el.getBoundingClientRect().right),
              text: (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 80),
            });
            if (offenders.length >= 8) break;
          }
        }
        return { vw, sw, offenders };
      });
      const file = path.join(shots, `${slug(p.path)}-${width}.png`);
      await page.screenshot({ path: file, fullPage: true });
      if (r.sw > r.vw) {
        findings.push({
          level: "error",
          rule: "horizontal-overflow",
          message: `scrollWidth ${r.sw}px > innerWidth ${r.vw}px at ${width}px`,
          page: p.path,
          selector: r.offenders.map((o) => `${o.selector} (right ${o.right}px)`).join("; ") || undefined,
          text: r.offenders.map((o) => o.text).filter(Boolean).join(" | ") || undefined,
        });
      }
    }
    await c.close();
  }
  findings.push({ level: "info", rule: "screenshots", message: `screenshots in ${path.relative(ctx.siteDir, shots)}/`, text: `${pages.length} page(s) × ${ctx.config.widths.join("/")}px` });
  return findings;
}
