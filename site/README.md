# HarnessKit — website

The HarnessKit site: landing page, docs, guides, registry, harnesses, benchmarks and pricing. Next.js (App Router) + TypeScript + Tailwind CSS v4 + Motion + Lucide.

```bash
pnpm install
pnpm dev          # http://localhost:3000
pnpm build
pnpm lint
pnpm sync-data    # refresh src/data/ from the repository (see below)
pnpm verify       # build, crawl and check the site; see harness/README.md
```

## Data

The site deploys with only `site/` as the project root, so pages never read `../` at build time. They import committed copies in `src/data/`, written by `scripts/sync-data.ts`:

| File | Source |
|---|---|
| `cli-help.json` | `node ../cli/src/index.ts help --json` |
| `registry.json`, `registry-items.json` | `../registry/registry.json`, `../registry/items/*.json` |
| `evals-latest.json` | `../evals/results/latest.json` |
| `anthropic-capabilities.json` | `../capabilities/anthropic.json` |

Run `pnpm sync-data` after any of those change, and commit the result. `pnpm sync-data --check` and the harness's `docs` check fail when a copy is stale. `data-claim-source` attributes still name the repository paths (`evals/results/latest.json#/…`), because the harness runs inside the repository.

## Structure

- `src/app/` — routes: `/`, `/docs/**`, `/registry`, `/harnesses`, `/benchmarks`, `/pricing`
- `src/app/globals.css` — design tokens (dark default, light via `prefers-color-scheme`) and utilities
- `src/components/ui/` — shadcn-style primitives (button, copy command, section scaffolding, logo, crosshair)
- `src/components/docs/` — docs layout (sidebar, "On this page", prev/next, edit link) and prose components (`CodeBlock`, `Planned`, `Claim`, …)
- `src/components/evals/` — result tables rendered from `src/data/evals-latest.json`
- `src/components/diagram/` — SVG diagram kit and the hero / harness diagrams
- `src/components/sections/` — landing page sections, header and footer
- `src/lib/` — site config (`site.ts`), per-page metadata, docs navigation, and typed access to the synced data

Docs pages are TSX. Each page passes its path, TOC and source file to `DocPage`; the sidebar order (and prev/next) comes from `src/lib/docs-nav.ts`.

## Before launch

- The repository is private. `site.github` in `src/lib/site.ts` must point at a public repository, or every GitHub and "Edit this page" link 404s.
- Set `NEXT_PUBLIC_SITE_URL` to the production origin for canonical URLs (on Vercel the production URL is used by default).
