# HarnessKit — landing page

Public marketing page for HarnessKit. Next.js (App Router) + TypeScript + Tailwind CSS v4 + Motion + Lucide.

```bash
pnpm install
pnpm dev      # http://localhost:3000
pnpm build
pnpm verify   # build, crawl and check the site; see harness/README.md
```

## Structure

- `src/app/globals.css` — design tokens and utilities (`bg-grid`, `bg-dots`, `bg-hatch`, `animate-blink`)
- `src/components/ui/` — shadcn-style primitives (button, copy command, section scaffolding, logo, crosshair)
- `src/components/diagram/` — SVG diagram kit and the hero / harness diagrams
- `src/components/sections/` — one file per page section
- `src/lib/site.ts` — nav links and the GitHub URL placeholder

Links to future pages (docs, pricing, registry pages) are hash placeholders. Set the real repository URL in `src/lib/site.ts`.
