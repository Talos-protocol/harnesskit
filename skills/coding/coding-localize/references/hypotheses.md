# Worked localization payloads

Read in step 4 when shaping the submission.

Bug (spec: `slugify('Ünïcode Title')` returns `-nc-de-title`):

```json
{"hypotheses": [
  {"summary": "The accent-folding table lacks uppercase umlauts; Ü falls through to the non-alnum replace",
   "locations": [{"path": "src/slugify.ts", "symbol": "FOLD", "lines": "4-19"}], "confidence": 0.6},
  {"summary": "Lower-casing runs after folding, so uppercase accented letters are never matched",
   "locations": [{"path": "src/slugify.ts", "symbol": "slugify", "lines": "22-31"}], "confidence": 0.3},
  {"summary": "Input is NFD-normalised upstream, splitting Ü into U + combining mark",
   "locations": [{"path": "src/normalize.ts", "symbol": "normalizeInput", "lines": "8-15"}], "confidence": 0.1}],
 "related_tests": ["test/slugify.test.ts"]}
```

Feature (add `--json` to `report`):

```json
{"hypotheses": [
  {"summary": "Add a json option to the report command, mirroring export's --json (flag parse + JSON.stringify of the model)",
   "locations": [{"path": "src/commands/report.ts", "symbol": "reportCommand", "lines": "12-48"},
                 {"path": "src/commands/export.ts", "symbol": "exportCommand", "lines": "30-41"}], "confidence": 0.85}],
 "related_tests": ["test/commands/report.test.ts"]}
```

A hypothesis's confidence is your probability that the change belongs there;
the implementer starts at the top one.
