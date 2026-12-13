# Site verification harness

`pnpm verify` decides when the site is done. It builds the site, starts it, crawls every page in Chromium and runs eight checks. Each check passes, fails or skips. Any failure makes the exit code non-zero.

A page counts as done when `pnpm verify` passes with it in place. [Status](#status-2026-12-07) below has the current results and what was fixed to get there from the original landing-page baseline.

## Running it

```bash
cd site
pnpm install
pnpm verify                          # all checks
pnpm verify --only links,meta        # a subset (comma-separated or repeated)
pnpm verify --skip responsive        # everything except these
pnpm verify --json                   # also write harness/out/report.json
pnpm verify --external               # also fetch external links
pnpm verify --url https://preview.example.com   # a running deploy: no build, no server
pnpm verify --repo ../other-checkout # read evals/, cli/, registry/, README from elsewhere
pnpm verify --verbose                # info findings and every warning
pnpm verify:typecheck                # type-check the harness itself
```

- The harness is TypeScript run by Node's type stripping (Node 22.18+), so it has no build step.
- When `--only` leaves out `build`, the existing `.next` build is reused, and the harness says so. Pass `--rebuild` to force a fresh build.
- The output goes to `harness/out/`, which is gitignored:
  - `report.json`;
  - `build.log`;
  - `screenshots/<page>-<width>.png`.
- Chromium comes from `playwright@1.62.1`, which uses browser build chromium-1234. If that build is not cached, run `pnpm exec playwright install chromium`.

### Output

The run prints the findings for each check, then a summary table:

```
  ✗ placeholder-href  known placeholder href ("Documentation")
      at /  div#top > header > nav > ul > li:nth-of-type(4) > a
      › #docs

check       status  errors  warn  time   summary
build       PASS    0       0     6.4s   2 route(s): / /favicon.ico
links       FAIL    22      9     2.1s   22 error(s), 9 warning(s)
...
```

- Every finding has a `rule`, a `message` and, where it applies, a `page`, a CSS `selector` and the offending `text`.
- Errors fail the check. Warnings and info findings do not.
- A finding whose rule starts with `skip:` is a sub-check that could not run because an input is missing. The finding says which input.

`report.json` has the shape `{ generatedAt, base, repoRoot, pages[], ok, checks[] }`. Each entry in `checks[]` has the shape `{ id, title, status, summary, durationMs, findings[] }`.

## Checks

| id | What it verifies | Fails on |
|---|---|---|
| `build` | `next build`. Reads the route list from `.next/app-path-routes-manifest.json`, or from the build output if that file is missing. | A build error or type error |
| `links` | Crawls from `/` and from every route in `config.json` `expectedRoutes`. Every internal page is fetched for its status. Each 2xx HTML page is rendered and its links are followed. | A non-2xx response, a missing expected route, a `#fragment` with no matching id on its target page, or a placeholder href: `#`, empty, `TODO`/`TBD`, `javascript:`, anything in `placeholderHrefs`, or a hash-only link with no target. It warns when a nav link points at an in-page section while a route with the same name is expected (`#registry` vs `/registry`). External links are listed, and fetched only with `--external`. |
| `claims` | The honesty rules in `claims.json`. See [Claims](#claims-claimsjson-and-data-claim-source). | Banned copy or markup, an unsourced metric, a claim that does not match its source, or a benchmark page without "pending" |
| `docs` | Docs against reality. See [Docs vs reality](#docs-vs-reality). | An unknown `harnesskit` command or flag, a missing repo path, an unknown registry item, a not-built feature presented as available, or `src/data/` out of sync with its sources |
| `a11y` | axe-core with `wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`, `wcag22aa` and `best-practice` on every crawled page. It runs once per colour scheme only if the site renders differently in light and dark. The site has a light palette, so it runs twice. | Serious and critical violations. Moderate and minor ones are warnings. |
| `responsive` | Every page at 360, 768, 1280 and 1920px wide. Takes full-page screenshots. | `document.documentElement.scrollWidth > innerWidth`. The finding names the outermost overflowing elements. |
| `console` | Every browser visit: the crawl, a11y and responsive passes. The crawl and a11y passes emulate `prefers-reduced-motion: reduce`, and the responsive pass does not, so both preferences are covered. | A `console.error`, an uncaught exception, a failed request, or a 4xx/5xx subresource |
| `meta` | Every crawled page. | A missing or duplicate `<title>`, a missing meta description, an `<h1>` count other than 1, or a missing `<html lang>`. A missing `og:title` or `og:description` fails when the layout provides one on `/`. A canonical or `og:url` that does not match the page fails. A canonical missing from one page fails once any page has one; while no page has one, that is a warning. A duplicate description, or an `og:title` inherited from the site default, is a warning. |

### How text is read

The `claims` and `docs` checks read the rendered DOM, not the source code. Text is grouped into blocks:

- Each text node belongs to its nearest block-level ancestor, meaning any element whose display is not `inline` or `contents`.
- These elements are always block boundaries:
  - `pre` and `code`;
  - SVG `<text>`;
  - any element with `data-claim-source`, `data-feature-status`, `data-registry-item` or `data-benchmark-id`.
- Inline markup is joined, so `<b>42</b><i>%</i>` reads as `42%`.
- Text inside an element marked as described below is attributed to that element, not to the paragraph around it.
- Text hidden with CSS (responsive variants, `sr-only`) is still read: if it is in the DOM, it is content.

## Claims: `claims.json` and `data-claim-source`

### The `data-claim-source` convention

Any number that looks like a metric must be sourced:

- a percentage: `42%`;
- a multiplier: `3x`, `3×`;
- milliseconds: `120 ms`;
- money: `$15`, `15 USD`;
- a score: `pass rate 0.42`, `score 7`, `accuracy 91`.

To source one, wrap it in an element that names the repo file it comes from:

```tsx
<span data-claim-source="evals/results/latest.json#/entries/2/pass_rate">42%</span>

<td data-claim-source="capabilities/anthropic.json#/models/claude-opus-5-5/input_per_mtok">$15</td>

{/* Raw value differs from the display: give it explicitly */}
<span data-claim-source="evals/results/latest.json#/entries/2/pass_rate" data-claim-value="0.4213">42%</span>
```

| Attribute | Meaning |
|---|---|
| `data-claim-source` | `<repo-relative path>[#<JSON pointer>]`. The path is relative to the repository root, not to `site/`. The optional `#/a/0/b` is an RFC 6901 pointer into a JSON file. |
| `data-claim-value` | Optional. The raw value the display was formatted from. It must also be found in the source. |

The rules:

1. The source file must exist (`claim-source-missing`). If a pointer is given, it must resolve (`claim-pointer-missing`).
2. Every metric inside the element must match the source (`claim-mismatch`). With a pointer, it is compared with the value at that pointer. Without one, it is compared with any numeric leaf in the file. For text files, it is compared with any number in the text.
3. A match allows for the rounding the display implies (`42%` matches 0.415 to 0.425). A percentage also matches the value divided by 100, and `k`/`m` suffixes are scaled.
4. If the element also has `data-claim-value`, a display that matches that value is accepted.
5. A pointer into `evals/results/latest.json` that passes through an object with `"status": "pending"` fails (`claim-from-pending`). Pending results are shown as "pending", never as numbers.
6. Metrics inside `pre` or `code` are not treated as claims.

Use the most specific element: the number itself, a table cell or a stat tile. A wrapper around a whole section also works, but then every metric in that section must come from that one source.

### Benchmarks

Pages matching `config.json` `benchmarkPages` (`/`, `/benchmarks`, `/benchmarks/**`, `/docs/evals`, `/docs/agents/**`) are benchmark pages.

- While `evals/results/latest.json` does not exist, every benchmark page must show the word "pending".
- Once the file exists, mark each row or tile with `data-benchmark-id="<entry id>"`. For the export format the evals CLI writes (`"schema": "harnesskit-evals/latest/…"`), the entries are:
  - `<component eval id>` for each L2 result, such as `triage.grounding_gate` (status `measured`);
  - `<suite>/sanity/oracle` and `<suite>/sanity/null` (status `sanity`);
  - `<suite>/<model>` for each expected live-model run, such as `coding-tasks/anthropic:claude-opus-5-5`, with its own status (`pending` today).

  Then:
  - an id that is not in the results fails (`benchmark-unknown`);
  - a row for a pending entry must contain "pending" (`pending-missing`);
  - every pending entry must appear on some benchmark page (`pending-entry-absent`);
  - an entry shown without `data-benchmark-id` is a warning (`benchmark-unmarked`).

### `claims.json` format

```jsonc
{
  "banned": [
    // Regex (JavaScript source, case-insensitive) matched against every block of
    // page text plus <title> and the meta description. Any match is an error.
    { "id": "trusted-by", "pattern": "\\btrusted by\\b", "message": "…" }
  ],
  "bannedMarkup": [
    // CSS selector; any matching element is an error.
    { "id": "testimonial-markup", "selector": "[class*='testimonial' i], …", "message": "…" }
  ],
  "metrics": [
    // What counts as "a number that looks like a metric".
    { "id": "percent", "pattern": "(?<![\\w.])[-+]?\\d+(?:[.,]\\d+)?\\s?%" }
  ],
  "allow": [
    // A metric literal accepted without a data-claim-source wrapper, because
    // `source` backs it. Checked like data-claim-source; optional page globs.
    { "value": "$15", "source": "capabilities/anthropic.json#/models/claude-opus-5-5", "pages": ["/pricing"], "note": "Opus input price" }
  ],
  "ignore": [
    // Literal text that looks like a metric but is not a claim.
    // A metric match is ignored when its block contains `text` and `text` contains the match.
    { "text": "80×24", "reason": "terminal window size", "pages": ["/"] }
  ],
  "pending": { "pattern": "\\bpending\\b" }
}
```

- `pattern` fields are regex source strings. `flags` defaults to `"i"`.
- Page globs use `*` for one path segment and `**` for any number of segments.
- Prefer `data-claim-source` in the markup to `allow`. Use `ignore` only for numbers that are not claims.

The banned list covers:

- "trusted by";
- "used by N";
- "N+ developers" and other audience counts;
- star counts;
- "Nx faster" and comparative percentages;
- testimonial and endorsement copy;
- "production-ready", "production-grade" and "battle-tested", because the root README says "Not ready for production use";
- testimonial markup, logo walls, images whose alt text says "logo" (except ones marked `data-own-logo`), and star badges.

## Docs vs reality

| Sub-check | Input | When the input is absent |
|---|---|---|
| Every `harnesskit …` invocation in a `<pre>` or `<code>` element must be a real command, with real flags | `node cli/src/index.ts help --json`, or the file named by `HARNESSKIT_HELP_JSON` | skip (`skip:cli`), listing the unverified invocations |
| Every repo path mentioned in page text, or in a `github.com/<o>/<r>/(blob\|tree)/<ref>/<path>` link, must exist | the repository | always runs |
| Registry item names must exist: the arguments of `harnesskit add …`, and every `[data-registry-item="<name>"]` | `registry/registry.json` | skip (`skip:registry`), listing the names |
| Copy must not present an item from the README's **Not built yet** list as available, nor an item from its **Dropped by design** paragraph as available or planned | `README.md` + `harness/features.json` (+ `help --json` for `untilCommand` rows) | skip if the README paragraph is missing |
| The site's data copies in `src/data/` must equal what `scripts/sync-data.ts` generates from the repository (`data-stale`) | `cli/`, `registry/`, `evals/results/latest.json`, `capabilities/anthropic.json`, `README.md` | error if a source is missing |

Details:

- **Commands.** The invocation may be prefixed with `$ `, `npx`, `pnpm dlx`, `uvx`, `pipx run` or `bunx`, and is split on `&&`, `;` and `|`.
  - Lines are split outside quotes, so `--task "a; b"` stays one argument.
  - Placeholders (`<name>`, `[opts]`, `…`) are ignored.
  - The docs convention is that positional arguments come before flags, so a bare token after a flag is read as that flag's value (`--lang ts`).
  - Subcommands are resolved as deep as the help tree goes (`harnesskit repro run`).
  - The flags allowed for a command are its own flags, its parent commands' flags, the global flags, and `--help`, `-h`, `--version`, `-V` and `--json`.
  - A command marked `"passthrough": true` in the help JSON (`eval`, `conformance`) forwards every argument to another CLI, so its flags are not checked; the command itself still must exist.
- **Help JSON shape.** The format is normalised loosely: `{ commands: [...] }`, a top-level array, or an object keyed by command name. Each command has the shape `{ name, aliases?, flags|options: ["--x <v>" | { name|long|short }], subcommands|commands }`. Global flags come from top-level `flags`, `options` or `globalFlags`.
- **Registry JSON shape.** `registry/registry.json` may be `{ items: [...] }`, an array, or a map keyed by id. A name matches an item's `id`, `name`, `slug` or alias, or the last segment of its id (`context/segment-reset` matches `segment-reset`).
- **Repo paths.** Paths are recognised by their first segment, from `config.json` `repoPathRoots` (`ts/`, `docs/`, `evals/` and so on). Path-like text preceded by `/`, `.`, `@` or `:` is skipped, which excludes URLs and site routes. A missing path under a `generatedPaths` entry (`registry/r`, `evals/results/runs`) is accepted only if git ignores it: it is a documented build output, not a typo.
- **Not-built and dropped features.** `features.json` maps a phrase from the README's not-built list to a regex over site copy:

  ```json
  { "id": "checkpoints", "readme": "checkpoints", "site": "\\bcheckpoint(?:s|ing)?\\b" }
  ```

  - While the `readme` phrase is still in the **Not built yet** paragraph, any block of page text that matches `site` fails (`not-built:<id>`).
  - While the phrase is in the **Dropped by design** paragraph instead, any match fails (`dropped:<id>`) unless the block is inside `[data-feature-status="dropped"]`. Roadmap copy does not exempt it: a dropped feature is not planned either.
  - When the README drops the phrase from both, the rule turns itself off. If the phrase disappears from the README altogether, a `feature-map-stale` warning asks you to update the mapping.
  - A feature the README does not list can use `"untilCommand": "<command path>"` instead of `readme`. The rule applies while `harnesskit help --json` has no such command (`host-driven-mode` uses `mcp`), and turns itself off when the command ships.
  - Roadmap copy is allowed. Mark the block or a container around it:

    ```tsx
    <section data-feature-status="planned">
      <h2>Coming next</h2>
      <p>Install components with <code>npx harnesskit add</code> once the registry ships.</p>
    </section>
    ```

  - The mapping is deliberately small and heuristic. Add a row when the README gains a not-built item that marketing copy could plausibly claim.
- **Flags in prose.** Trailing punctuation after a flag (`--at-recorded,` in a CLI hint) is stripped before the flag is checked.

### Expected input shapes

| File | Shape used |
|---|---|
| `evals/results/latest.json` | An array under `entries`, `results`, `runs`, `rows`, `benchmarks` or `items`, or a map keyed by id, or a top-level array. Each entry has an id (`id`, `key`, `slug`, `name` or `strategy`) and `status` (`"pending"` means pending). |
| `registry/registry.json` | See above. |
| `cli` help | See above. |

## Configuration (`config.json`)

| Key | Meaning |
|---|---|
| `seeds` | Where the crawl starts (`["/"]`) |
| `expectedRoutes` | Routes that must exist. Each is crawled, and a non-2xx fails `links`. |
| `placeholderHrefs` | Hash hrefs that are placeholders even if a matching id exists |
| `widths` | Viewport widths for `responsive` |
| `benchmarkPages` | Page globs where benchmark results appear |
| `repoPathRoots` | First path segments recognised as repo paths |
| `generatedPaths` | Documented, gitignored build-output directories whose paths may be named on the site without existing in a fresh checkout |
| `ignoreConsole`, `ignoreRequests` | Regexes for console messages or requests to ignore. Prefetch requests aborted by navigation are ignored. |
| `axe` | `tags`, the `failImpacts` that fail the check, and `disableRules` |

## Status (2026-12-13)

The site was rebuilt for the current product: the docs are the user guide (`docs/guide/`), and the registry, harnesses and TypeScript-CLI pages are gone. All eight checks pass. What changed in the harness:

- `config.json`: the new routes; `repoPathRoots` without the removed `cli/`, `registry/`, `spec/`, `conformance/` and `capabilities/`; `evalsResults: null`, because `evals/results/latest.json` is the retired pending matrix and results now come from the pre-registered rounds in the README.
- `claims.json`: `percent-comparative` and `x-faster` are allowed inside an element with `data-claim-source` (then each number is checked against that source); `allow` backs two defaults quoted in the docs with the code that sets them.
- `docs`: a glob or placeholder in a repo path (`ts/hkkit-cli-*.tgz`) is recognised and skipped.
- Still skipped: the CLI sub-check (it reads the retired TypeScript CLI's `help --json`; the Rust `harnesskit` has no JSON help yet), the registry sub-check (no registry) and the features sub-check (the README has no "Not built yet" list).

The sections below describe the earlier site and are kept as history.

## Status (2026-12-07)

With the docs site in place, every check passes and none is skipped:

| check | status | errors | warnings |
|---|---|---|---|
| build | PASS | 0 | 0 (32 routes) |
| links | PASS | 0 | 0 |
| claims | PASS | 0 | 0 |
| docs | PASS | 0 | 0 (cli, registry, features and data sub-checks all run) |
| a11y | PASS | 0 | moderate/minor only, light and dark |
| responsive | PASS | 0 | 0 |
| console | PASS | 0 | 0 |
| meta | PASS | 0 | 0 |

Harness changes made with the docs workstream:

- `docs` gained the `data-stale` sub-check, which compares `src/data/` with what `scripts/sync-data.ts` generates.
- `loadEvalResults` understands the evals export format. Before, it found no entries in it, so every pending check passed vacuously.
- Command lines are split outside quotes. Before, `--task "add(2, 3) returns -1; fix it"`, an example in the CLI's own help, was split at the `;` and failed.
- Passthrough commands (`eval`, `conformance`) are not flag-checked, because their flags belong to the wrapped CLI. Before, the CLI's own `eval` examples failed.
- `generatedPaths` accepts named build outputs that git ignores. The CLI's help text names `registry/r/`.
- `features.json`: the rows whose README items are now built (`harnesskit add`, the eval runner, `repro run`) were removed, and rows were added for npm publishing (`npx harnesskit`), the queue executor and approval signals, and the LLM judge and L4 matrix. The memory, adapter, ports and env rows match more phrasings.
- `config.json`: `expectedRoutes` is the full route list, and `/docs/evals` and `/docs/agents/**` are benchmark pages.
- `claims.json`: `95% CI` is ignored as the confidence level of a Wilson interval, not a measurement.

### Phase 0 docs sync (2026-12-07)

After the Phase 0 changes (ADR-014, ADR-015, the safety, triage, multi-agent and research fixes, new L2 numbers), every check still passes with none skipped. Harness changes:

- `features.json` follows the README's new lists. `env-builder` (EnvSpec, `env.lock`, image builder, package mirror) now reads the **Dropped by design** paragraph, so naming them fails even in roadmap copy; `http-recording-proxy` split out of it as a not-built row. New rows: `host-driven-mode` (MCP server, `init --agent`; `untilCommand: "mcp"`, because the README does not list it), and `other-adapters` matches more phrasings (OpenAI-compatible endpoints, open-weight models, "any provider").
- The docs check supports `dropped` rows and `untilCommand` rows; text blocks carry a `dropped` flag from `[data-feature-status="dropped"]`.
- `scripts/sync-data.ts` copies the README's optional **Dropped by design** paragraph into `src/data/status.json`, which `/docs/status` renders.
- Flag tokens drop trailing prose punctuation.

## Baseline (2026-12-07, before the docs site)

These were the results against the original landing page, a single route, `/`, with hash-placeholder navigation. They are kept as the record of what the docs workstream fixed.

| check | status | errors | warnings |
|---|---|---|---|
| build | PASS | 0 | 0 |
| links | **FAIL** | 22 | 9 |
| claims | **FAIL** | 1 | 0 (pending-entries skipped: no `evals/results/latest.json`) |
| docs | **FAIL** | 33 | 0 (cli and registry sub-checks skipped: inputs absent) |
| a11y | PASS | 0 | 0 (47 axe rules pass, dark only) |
| responsive | PASS | 0 | 0 (after the fixes below) |
| console | PASS | 0 | 0 (after the fixes below) |
| meta | PASS | 0 | 1 (`canonical-absent`) |

All findings below are on page `/` unless stated otherwise.

### links: expected routes missing (5)

`/docs`, `/registry`, `/harnesses`, `/benchmarks` and `/pricing` all return 404.

### links: placeholder hrefs (17)

| Selector | href | Text |
|---|---|---|
| `div#top > header > nav > ul > li:nth-of-type(4) > a` | `#docs` | Documentation |
| `div#top > header > nav > ul > li:nth-of-type(5) > a` | `#pricing` | Pricing |
| `div#top > header > nav > div > a:nth-of-type(1)` | `#github` | HarnessKit on GitHub |
| `div#mobile-nav > ul > li:nth-of-type(4) > a` | `#docs` | Documentation |
| `div#mobile-nav > ul > li:nth-of-type(5) > a` | `#pricing` | Pricing |
| `main#main > section:nth-of-type(1) > div:nth-of-type(2) > div:nth-of-type(4) > a:nth-of-type(2)` (hero) | `#docs` | Read documentation |
| `main#main > section:nth-of-type(7) > div > div:nth-of-type(1) > div:nth-of-type(2) > a` (open source) | `#github` | View source on GitHub |
| `main#main > section:nth-of-type(8) > div:nth-of-type(2) > div:nth-of-type(2) > a:nth-of-type(2)` (final CTA) | `#github` | View on GitHub |
| `div#top > footer > div:nth-of-type(1) > nav:nth-of-type(1) > ul > li:nth-of-type(4) > a` | `#pricing` | Pricing |
| `div#top > footer > div:nth-of-type(1) > nav:nth-of-type(2) > ul > li:nth-of-type(1) > a` | `#docs` | Documentation |
| `div#top > footer > div:nth-of-type(1) > nav:nth-of-type(2) > ul > li:nth-of-type(2) > a` | `#guides` | Architecture guides |
| `div#top > footer > div:nth-of-type(1) > nav:nth-of-type(2) > ul > li:nth-of-type(3) > a` | `#changelog` | Changelog |
| `div#top > footer > div:nth-of-type(1) > nav:nth-of-type(2) > ul > li:nth-of-type(4) > a` | `#examples` | Examples |
| `div#top > footer > div:nth-of-type(1) > nav:nth-of-type(3) > ul > li:nth-of-type(1) > a` | `#github` | GitHub |
| `div#top > footer > div:nth-of-type(1) > nav:nth-of-type(3) > ul > li:nth-of-type(2) > a` | `#discussions` | Discussions |
| `div#top > footer > div:nth-of-type(1) > nav:nth-of-type(3) > ul > li:nth-of-type(3) > a` | `#contributing` | Contributing |
| `div#top > footer > div:nth-of-type(1) > nav:nth-of-type(3) > ul > li:nth-of-type(4) > a` | `#security` | Security |

The source of these links is `src/lib/site.ts` (`github: "#github"` and the `nav` list), plus `GROUPS` in `src/components/sections/footer.tsx` and the hero `#docs` button.

### links: warnings (9)

`#registry`, `#harnesses` and `#benchmarks` in the header nav, the mobile nav and the footer Product group point at in-page sections while the routes `/registry`, `/harnesses` and `/benchmarks` are expected.

### claims (1)

| Rule | Selector | Text |
|---|---|---|
| `banned:production-ready` | `main#main > section:nth-of-type(1) > div:nth-of-type(2) > div:nth-of-type(3) > p` (hero subhead) | "Explore, benchmark and install **production-ready** agent harnesses." The README says "Not ready for production use". |

### docs: repo paths that do not exist (8)

The primitive cards show `registry/<category>` labels, but there is no `registry/` directory yet. When the registry lands, its layout (`registry/primitives/<category>/<name>/`, per docs/design/07) may not match these labels either.

The labels are `registry/context`, `registry/memory`, `registry/execution`, `registry/routing`, `registry/tools`, `registry/security`, `registry/reliability` and `registry/evals`. They are at `section#registry > ul > li:nth-of-type(1…8) > a > div:nth-of-type(2) > span`.

### docs: not-built features presented as available (25)

| Feature (README "Not built yet") | Selector | Text |
|---|---|---|
| registry and `npx harnesskit add` | `main#main > section:nth-of-type(1) > div:nth-of-type(2) > div:nth-of-type(5) > div > code` | `npx harnesskit init` (hero) |
| 〃 | `section#harnesses > ul > li:nth-of-type(1…4) > div:nth-of-type(4) > div > code` (4) | `npx harnesskit add coding` / `bug-triage` / `deep-research` / `multi-agent` |
| 〃 | `section#get-started > div > div:nth-of-type(1) > ol > li:nth-of-type(1) > div > p:nth-of-type(2)` | `$ harnesskit list` |
| 〃 | `section#get-started > div > div:nth-of-type(1) > ol > li:nth-of-type(2) > div > p:nth-of-type(2)` | `$ harnesskit add <name>` |
| 〃 | `section#get-started > div > div:nth-of-type(2) > div > div > pre` (sr-only transcript) | `$ npx harnesskit init … $ npx harnesskit add coding …` |
| 〃 | `section#get-started > div > div:nth-of-type(2) > div > div > div:nth-of-type(2) > div:nth-of-type(1)` and `div:nth-of-type(4)` (2) | `$ npx harnesskit init`, `$ npx harnesskit add coding` (animated terminal) |
| eval runner and suites | `section#get-started > div > div:nth-of-type(1) > ol > li:nth-of-type(3) > div > p:nth-of-type(2)` | `$ harnesskit benchmark` |
| 〃 | `section#benchmarks > div > div:nth-of-type(2) > div:nth-of-type(3) > div > code` | `npx harnesskit benchmark --all` |
| checkpoints | `section#registry > ul > li:nth-of-type(7) > a > p` | "Checkpointing, retries and recovery." |
| 〃 | `section#harnesses > ul > li:nth-of-type(1) > div:nth-of-type(2) > svg > g:nth-of-type(5) > text` | `checkpoint` (coding diagram) |
| 〃 | `section#harnesses > ul > li:nth-of-type(1) > div:nth-of-type(3) > ul > li:nth-of-type(4)` | `checkpoint` (component chip) |
| 〃 | `section#get-started > div > div:nth-of-type(2) > div > div > pre` and `… > div:nth-of-type(2) > div:nth-of-type(9)` (2) | "Installing checkpoint" |
| memory layer (M2–M5) | `section#registry > ul > li:nth-of-type(2) > a > p` | "Session, episodic and semantic memory." |
| 〃 | `section#harnesses > ul > li:nth-of-type(2) > div:nth-of-type(3) > ul > li:nth-of-type(4)` | `semantic-memory` |
| 〃 | `section#harnesses > ul > li:nth-of-type(4) > div:nth-of-type(2) > svg > text` | `shared-memory · a2a` (diagram) |
| 〃 | `section#harnesses > ul > li:nth-of-type(4) > p` | "…share state through a common memory layer." |
| 〃 | `section#harnesses > ul > li:nth-of-type(4) > div:nth-of-type(3) > ul > li:nth-of-type(4)` | `shared-memory` |
| 〃 | `main#main > section:nth-of-type(7) > div > div:nth-of-type(2) > div > ul > li:nth-of-type(4) > span:nth-of-type(2)` | "# session, episodic, semantic" (file tree) |
| OpenAI / Google / OpenAI-compatible adapters | `main#main > section:nth-of-type(1) > div:nth-of-type(2) > div:nth-of-type(3) > p` | "model agnostic" (hero subhead) |
| 〃 | `main#main > section:nth-of-type(2) > ul > li:nth-of-type(2) > p:nth-of-type(2)` | "→ model-agnostic" (principles tag) |

Each of these can be fixed in one of two ways:

- make the copy describe what exists;
- mark it as roadmap with `data-feature-status="planned"`, with visible wording such as "planned" or "coming", because the attribute alone is not visible to readers.

### Skipped at the baseline, and run automatically once inputs landed

- `docs` `skip:cli`: `cli/src/index.ts` is absent. These 8 invocations are unverified: `npx harnesskit init`, `npx harnesskit add coding|bug-triage|deep-research|multi-agent`, and `npx harnesskit benchmark --all`.
- `docs` `skip:registry`: `registry/registry.json` is absent. These names are unverified: `coding`, `bug-triage`, `deep-research`, `multi-agent`.
- `claims` `skip:pending-entries`: `evals/results/latest.json` is absent. Until it exists, benchmark pages only have to say "pending", which `/` does.

### Fixed while building the harness

- **Console.** `InstallTerminal` read `useReducedMotion()` during hydration. Visitors with `prefers-reduced-motion: reduce` got React error #418, a hydration mismatch. It now uses `useSyncExternalStore` with a server snapshot.
- **Responsive.** There was horizontal overflow at 768px (scrollWidth 809). It had two causes:
  - Two hero crosshairs used `max-lg:hidden`, which lost to their base `md:block`.
  - The desktop nav row was about 30px too wide between 768px and about 830px.
