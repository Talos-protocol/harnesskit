# Brand — HarnessKit

_Status: defined_

Vercel-grade minimalism crossed with retro Unix terminal aesthetics. Serious infrastructure, built by engineers for engineers. Dark by default; a light palette follows `prefers-color-scheme`.

## Palette (tokens in `src/app/globals.css`)

| Token | Dark | Light | Use |
|---|---|---|---|
| `background` | `#080808` | `#FAFAFA` | Page |
| `foreground` | `#FAFAFA` | `#0A0A0A` | Headings, body, primary button |
| `card` | `#0C0C0C` | `#FFFFFF` | Raised panels (terminal, diagrams, code) |
| `muted` | `#111111` | `#F4F4F5` | Inline code background |
| `muted-foreground` | `#A1A1AA` | `#52525B` | Secondary copy |
| `subtle-foreground` | `#85858F` | `#6B6B74` | Metadata, indices (min. legible tier, ≥5:1) |
| `border` | `#262626` | `#E4E4E7` | Rules, grid lines |
| `border-strong` | `#3A3A3F` | `#CFCFD6` | Panel outlines, diagram strokes |
| `terminal` | `#86EFAC` | `#15803D` | Sparingly: prompts, ✓, execution pulses |
| `dot` | `#2A2A2E` | `#D4D4D8` | Dot-matrix fill |

## Type

- Geist Sans — headings (semibold, tight tracking) and body
- Geist Mono — labels, commands, metadata, diagram text

## Rules

Sharp corners (radius 0), 1px borders, no shadows, no gradients beyond grid fades, no glassmorphism. Blueprint crosshairs mark selected grid intersections. Components use tokens only, never raw colours, so both schemes work.

Never fabricate metrics, stars, logos or testimonials. Every number on the site carries a `data-claim-source`, and roadmap copy sits inside `data-feature-status="planned"` with visible "Planned" wording (see `harness/README.md`).
