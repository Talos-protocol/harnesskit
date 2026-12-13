# HarnessKit — website

The HarnessKit site: landing page, docs (the user guide), benchmarks and pricing. Next.js (App Router) + TypeScript + Tailwind CSS v4 + Motion + Lucide.

```bash
pnpm install
pnpm dev          # http://localhost:3000
pnpm build
pnpm lint
pnpm sync-data    # refresh src/data/ from the repository (see below)
pnpm verify       # build, crawl and check the site; see harness/README.md
```

## Data

The site deploys with only `site/` as the project root, so pages never read `../` at build time. They import committed copies, written by `scripts/sync-data.ts`:

| Copy | Source | Used by |
|---|---|---|
| `src/data/guide.json` | `../docs/guide/*.md` | every `/docs` page |
| `src/data/results.json` | the `## Results` section of `../README.md` | `/benchmarks` |
| `public/results.svg` | `../docs/assets/results-dark.svg` | the results chart |

Run `pnpm sync-data` after any of those change, and commit the result. `pnpm sync-data --check` and the harness's `docs` check fail when a copy is stale. Numbers on the home page and `/benchmarks` sit inside `data-claim-source="README.md"`, so `pnpm verify` checks each one against the README.

## Structure

- `src/app/` — routes: `/`, `/docs` and `/docs/[slug]` (one per guide page), `/benchmarks`, `/pricing`. Pages of the earlier product redirect to their replacements (`next.config.ts`).
- `src/app/globals.css` — design tokens and utilities
- `src/components/ui/` — shadcn-style primitives (button, copy command, section scaffolding, logo, crosshair)
- `src/components/docs/` — docs layout (sidebar, "On this page", prev/next, edit link), prose components, and `GuideDoc`
- `src/components/diagram/` — SVG diagram kit and the hero diagram
- `src/components/sections/` — landing page sections, header and footer
- `src/lib/markdown.tsx` — the Markdown renderer for the guide (the subset it uses, rendered with the prose components)
- `src/lib/guide.ts`, `src/lib/docs-nav.ts` — guide pages, link mapping (`04-kits.md#…` → `/docs/kits#…`) and the sidebar order

The docs are the user guide in `docs/guide/`: edit the Markdown there, then `pnpm sync-data`. A new guide page must also be added to a section in `src/lib/docs-nav.ts` (the build fails otherwise).

## Before launch

- The repository is private. `site.github` in `src/lib/site.ts` must point at a public repository, or every GitHub and "Edit this page" link 404s.
- Set `NEXT_PUBLIC_SITE_URL` to the production origin for canonical URLs (on Vercel the production URL is used by default).
