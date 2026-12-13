import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isMissing, loadCliSpec, loadDropped, loadNotBuilt, loadRegistryNames, type CliSpec } from "../lib/inputs.ts";
import type { Context, Finding } from "../lib/types.ts";
import { htmlPages } from "../lib/types.ts";
import { harnessDir, readJsonFile, truncate } from "../lib/util.ts";
import { check as checkSyncedData } from "../../scripts/sync-data.ts";

export interface Invocation {
  line: string;
  /** Positional tokens, placeholders removed. */
  positional: string[];
  flags: string[];
}

const PLACEHOLDER = /^(?:<.*>|\[.*\]|\{.*\}|…|\.\.\.|\$\w+|".*"|'.*')$/;

/** Find `harnesskit …` invocations in a code block (`npx`, `pnpm dlx`, `uvx`, `$ ` prompts allowed). */
/** Split a shell line on `&&`, `||`, `;` and `|`, but not inside quotes (`--task "a; b"`). */
export function splitShell(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ";" || ch === "|" || (ch === "&" && line[i + 1] === "&")) {
      if ((ch === "|" || ch === "&") && line[i + 1] === ch) i++;
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  return out.filter(Boolean);
}

export function parseInvocations(code: string): Invocation[] {
  const out: Invocation[] = [];
  for (const rawLine of code.split("\n")) {
    const line = rawLine.trim();
    for (const seg of splitShell(line)) {
      const m = seg.match(/(?:^|[\s($])(?:(?:npx|bunx|uvx|pnpm dlx|pnpm exec|yarn dlx|pipx run)(?:\s+-y)?\s+)?harnesskit(?=\s|$)(.*)$/);
      if (!m) continue;
      const tokens = (m[1].replace(/\s#.*$/, "").match(/"[^"]*"|'[^']*'|\S+/g) ?? []);
      const positional: string[] = [];
      const flags: string[] = [];
      // Docs convention: positional arguments come before flags, so a bare
      // token right after a flag is that flag's value (`--lang ts`).
      let afterFlag = false;
      for (const t of tokens) {
        if (t.startsWith("-")) {
          // Prose punctuation after a flag ("… --at-recorded, and …") is not part of it.
          flags.push(t.split("=")[0].replace(/[,.;:)]+$/, ""));
          afterFlag = !t.includes("=");
        } else if (afterFlag) {
          afterFlag = false;
        } else {
          positional.push(PLACEHOLDER.test(t) ? "\u0000" : t); // \u0000 marks a placeholder's position
        }
      }
      out.push({ line: seg.trim(), positional, flags });
    }
  }
  return out;
}

function resolveCommand(spec: CliSpec, inv: Invocation): { path: string | null; consumed: number } {
  let pathSoFar: string | null = null;
  let consumed = 0;
  for (const tok of inv.positional) {
    if (tok === "\u0000") break;
    const candidate: string = pathSoFar ? `${pathSoFar} ${tok}` : tok;
    if (spec.commands.has(candidate)) {
      pathSoFar = candidate;
      consumed++;
    } else break;
  }
  return { path: pathSoFar, consumed };
}

/** True if git ignores `rel` (as a file or, for `dir/` patterns, as a directory) in the repository at `root`. */
function gitIgnored(root: string, rel: string): boolean {
  return [rel, `${rel}/`].some((p) => {
    try {
      execFileSync("git", ["check-ignore", "-q", "--no-index", p], { cwd: root, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  });
}

interface FeatureMap {
  features: {
    id: string;
    /** Phrase from the README's "Not built yet" (or "Dropped by design") paragraph. */
    readme?: string;
    /** For items the README does not list: the rule applies while `harnesskit help --json` has no such command. */
    untilCommand?: string;
    site: string;
    flags?: string;
  }[];
}

export function docsCheck(ctx: Context): Finding[] {
  const findings: Finding[] = [];
  const pages = htmlPages(ctx.crawl!);

  // Gather every invocation once, with where it appears.
  const invocations: (Invocation & { page: string; selector: string; planned: boolean })[] = [];
  for (const p of pages)
    for (const cb of p.data.codeBlocks)
      for (const inv of parseInvocations(cb.text)) invocations.push({ ...inv, page: p.path, selector: cb.selector, planned: cb.planned });
  const uniqueInv = [...new Map(invocations.map((i) => [`${i.page}|${i.line}`, i])).values()];

  // 1. Commands and flags against `help --json`.
  const cli = loadCliSpec(ctx.repoRoot);
  if (isMissing(cli)) {
    findings.push({
      level: "info",
      rule: "skip:cli",
      message: `${cli.missing}; ${uniqueInv.length} harnesskit invocation(s) not verified`,
      text: [...new Set(uniqueInv.map((i) => i.line))].join(" | "),
    });
  } else {
    for (const inv of uniqueInv) {
      const base = { page: inv.page, selector: inv.selector, text: inv.line };
      if (inv.positional.length === 0 || inv.positional[0] === "\u0000") continue; // bare `harnesskit` / placeholder
      const { path: cmd } = resolveCommand(cli, inv);
      if (!cmd) {
        findings.push({ ...base, level: "error", rule: "cli-unknown-command", message: `"harnesskit ${inv.positional[0]}" is not a command in ${cli.source}` });
        continue;
      }
      // Passthrough commands (`eval`, `conformance`) forward every argument to
      // the wrapped CLI, so their flags are not in help --json.
      if (cli.commands.get(cmd)?.passthrough) continue;
      const allowed = new Set(cli.globalFlags);
      const parts = cmd.split(" ");
      for (let i = 1; i <= parts.length; i++) cli.commands.get(parts.slice(0, i).join(" "))?.flags.forEach((f) => allowed.add(f));
      for (const f of inv.flags) {
        if (!allowed.has(f)) findings.push({ ...base, level: "error", rule: "cli-unknown-flag", message: `flag ${f} is not accepted by "harnesskit ${cmd}"` });
      }
    }
    findings.push({ level: "info", rule: "cli", message: `checked ${uniqueInv.length} invocation(s) against ${cli.source}` });
  }

  // 2. Repo paths mentioned anywhere (text, code, GitHub links) must exist.
  const roots = ctx.config.repoPathRoots.map((r) => r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  // `*` and `<…>` are matched so a glob or a placeholder (`ts/hkkit-cli-*.tgz`) is recognised and skipped.
  const pathRe = new RegExp(`(?<![\\w./@:~-])((?:${roots})/[\\w.\\-/*<>]*[\\w*>-])`, "g");
  const seenPath = new Set<string>();
  const reportPath = (rel: string, page: string, selector: string, context: string) => {
    const clean = rel.replace(/\/+$/, "");
    if (/[<>*{}]/.test(clean)) return;
    const key = `${page}|${clean}|${selector}`;
    if (seenPath.has(key)) return;
    seenPath.add(key);
    if (!existsSync(path.join(ctx.repoRoot, clean))) {
      const generated = (ctx.config.generatedPaths ?? []).find((g) => clean === g.path || clean.startsWith(`${g.path}/`));
      if (generated && gitIgnored(ctx.repoRoot, clean)) {
        findings.push({ level: "info", rule: "repo-path-generated", message: `${clean} is a generated, gitignored path (${generated.reason})`, page, selector });
        return;
      }
      findings.push({ level: "error", rule: "repo-path-missing", message: `repo path ${clean} does not exist`, page, selector, text: truncate(context) });
    }
  };
  for (const p of pages) {
    for (const b of p.data.blocks) for (const m of b.text.matchAll(pathRe)) reportPath(m[1], p.path, b.selector, b.text);
    for (const l of p.data.links) {
      const m = l.abs.match(/^https:\/\/github\.com\/[^/]+\/[^/]+\/(?:blob|tree)\/[^/]+\/([^?#]+)/);
      if (m) reportPath(decodeURIComponent(m[1]), p.path, l.selector, l.href);
    }
  }

  // 3. Registry item names: `harnesskit add <name>` arguments and [data-registry-item].
  const mentions: { name: string; page: string; selector: string }[] = [];
  for (const inv of uniqueInv) {
    if (inv.positional[0] !== "add") continue;
    for (const n of inv.positional.slice(1)) if (n !== "\u0000") mentions.push({ name: n, page: inv.page, selector: inv.selector });
  }
  for (const p of pages) for (const r of p.data.registryItems) mentions.push({ name: r.name, page: p.path, selector: r.selector });
  const registry = loadRegistryNames(ctx.repoRoot);
  if (isMissing(registry)) {
    findings.push({
      level: "info",
      rule: "skip:registry",
      message: `${registry.missing}; ${mentions.length} registry item mention(s) not verified`,
      text: [...new Set(mentions.map((m) => m.name))].join(", "),
    });
  } else {
    for (const m of mentions) {
      if (!registry.names.has(m.name))
        findings.push({ level: "error", rule: "registry-item-missing", message: `registry item "${m.name}" is not in registry/registry.json`, page: m.page, selector: m.selector, text: m.name });
    }
  }

  // 4. Features presented as built must not be on the README's "Not built yet"
  //    list, and features the README lists as "Dropped by design" must not be
  //    presented as built or as planned.
  const notBuilt = loadNotBuilt(ctx.repoRoot);
  if (isMissing(notBuilt)) {
    findings.push({ level: "info", rule: "skip:features", message: notBuilt.missing });
  } else {
    const readme = readFileSync(path.join(ctx.repoRoot, "README.md"), "utf8").toLowerCase();
    const droppedList = loadDropped(ctx.repoRoot);
    const droppedText = isMissing(droppedList) ? "" : droppedList.text.toLowerCase();
    const map = readJsonFile<FeatureMap>(path.join(harnessDir, "features.json"));
    for (const f of map.features) {
      let mode: "not-built" | "dropped";
      let why: string;
      if (f.readme) {
        const needle = f.readme.toLowerCase();
        if (notBuilt.text.toLowerCase().includes(needle)) {
          mode = "not-built";
          why = `README lists "${f.readme}" as not built`;
        } else if (droppedText.includes(needle)) {
          mode = "dropped";
          why = `README lists "${f.readme}" as dropped by design`;
        } else {
          if (!readme.includes(needle))
            findings.push({ level: "warn", rule: "feature-map-stale", message: `features.json "${f.id}": "${f.readme}" no longer appears in README.md; update the mapping`, text: f.id });
          continue; // built (or renamed): nothing to enforce
        }
      } else if (f.untilCommand) {
        if (isMissing(cli)) {
          findings.push({ level: "info", rule: "skip:features", message: `features.json "${f.id}" needs the CLI help (${cli.missing})`, text: f.id });
          continue;
        }
        if (cli.commands.has(f.untilCommand)) continue; // the command exists: built
        mode = "not-built";
        why = `"harnesskit ${f.untilCommand}" is not a command yet`;
      } else {
        findings.push({ level: "warn", rule: "feature-map-stale", message: `features.json "${f.id}" has neither "readme" nor "untilCommand"`, text: f.id });
        continue;
      }
      const re = new RegExp(f.site, "g" + (f.flags ?? "i"));
      for (const p of pages) {
        for (const b of p.data.blocks) {
          // Roadmap copy may name a not-built feature; only copy that says it
          // was dropped may name a dropped one.
          if (mode === "not-built" ? b.planned || b.dropped : b.dropped) continue;
          const hits = [...b.text.matchAll(re)].map((m) => m[0]);
          if (hits.length === 0) continue;
          findings.push({
            level: "error",
            rule: `${mode}:${f.id}`,
            message:
              mode === "not-built"
                ? `presents "${hits[0]}" as available, but ${why} (mark the element data-feature-status="planned" if it is roadmap copy)`
                : `mentions "${hits[0]}", but ${why}: it is neither available nor planned (mark the element data-feature-status="dropped" if it says so)`,
            page: p.path,
            selector: b.selector,
            text: truncate(b.text),
          });
        }
      }
    }
  }

  // 5. The site renders from copies in src/data/ (it deploys without ../), so
  //    those copies must match their sources in this repository.
  try {
    const stale = checkSyncedData(ctx.repoRoot);
    for (const s of stale)
      findings.push({
        level: "error",
        rule: "data-stale",
        message: `src/data/${s.file} ${s.problem === "missing" ? "is missing" : "differs from"} ${s.source}; run \`pnpm sync-data\``,
        text: s.file,
      });
    if (stale.length === 0) findings.push({ level: "info", rule: "data-synced", message: "src/data/*.json matches its sources" });
  } catch (err) {
    findings.push({ level: "error", rule: "data-stale", message: `could not regenerate src/data: ${(err as Error).message}` });
  }

  return findings;
}
