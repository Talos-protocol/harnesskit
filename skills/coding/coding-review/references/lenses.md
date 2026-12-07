# Lenses

Read in step 1. From poteto's `adversarial-review`: one reviewer per lens, count
scaled by diff size (under 50 changed lines: skeptic; 50+: + architect; 200+:
+ minimalist). Each lens runs in its own entry with a fresh context.

| Lens | Question | Typical blocking evidence |
|---|---|---|
| Skeptic | What input, state or sequence breaks this change? Is the verification real or does it only look like it passes? | A concrete input and its wrong output; a spec that passes for the wrong reason; an unhandled error path hit by a named caller |
| Architect | Does the design serve the stated goal, or a goal the author assumed? Is it in the right place? | The change bypasses the module that owns the responsibility; it contradicts a stated assumption; it changes a public API the intent says to keep |
| Minimalist | What can be deleted without losing the stated goal? | An unused parameter, a single-use abstraction, speculative configuration, a compatibility shim nothing calls |

Issue shape:

```json
{"severity": "blocking", "location": "src/slugify.ts:14",
 "evidence": "slugify('Straße') returns 'strae' (ran node -e); the FOLD table maps ß to ''",
 "options": ["map ß to 'ss' in FOLD", "document ß as unsupported", "do nothing"]}
```
