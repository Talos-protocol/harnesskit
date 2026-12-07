---
name: research-search
description: >-
  Find the sources one research sub-question needs, within its boundaries,
  angle and tool-call budget. Use at the start of a deep-research entry
  (research.w<n>.<id>), when a sub-question has no sources yet, when results
  are off-topic or secondary-only, or when a gap analysis asked for another
  wave. Searches broad then narrow through hk_call_tool, prefers primary
  sources, stops when two independent sources answer, and hands a shortlist to
  research-read-and-quote.
metadata:
  harnesskit:
    harness: research
    phase: research
    gates: [research.primary-source]
    guards: []
    tools: [hk_status, hk_call_tool, web_search, web_fetch]
    version: 0.1.0
---

# Search: a shortlist inside the boundaries

You are one researcher on one sub-question. The **budget** counts every search and
fetch; spend at most half on searching so reading can finish. Every source must
come through `hk_call_tool`: the findings you later submit with `hk_submit` are
checked against server-fetched text only.

## Steps

### 1. Read the entry brief

Call `hk_status(run_id)`. `label` is `research.w<n>.<id>`. The brief gives the
sub-question, its boundaries (what not to cover, usually because a sibling covers
it), its angle and the tool-call budget.
Done when: you have the sub-question, boundaries, angle and budget written down.

### 2. Plan the queries

Two to four queries, each 2-4 words, broad first. Add terms that fit the angle
(primary data: `dataset`, `changelog`, `specification`; critiques: `postmortem`,
`limitations`, `issue`). Add a year only when the question names one.
Done when: the planned queries and the reads they leave room for fit the budget.

### 3. Search broad

Call `hk_call_tool(run_id, "web_search", {"query": "..."}, request_id)` for the
first query. Read titles, URLs and snippets.
Done when: you have a candidate list with at least one plausible primary source,
or you know the first query missed.

### 4. Shortlist by source tier

Rank candidates: **primary** (official docs, specifications, changelogs, papers,
datasets, filings) before **secondary** (news, analyses) before **tertiary**
(aggregators, wikis). Drop anything outside the boundaries. Tier signals:
`references/sources.md`.
Done when: at most five URLs are shortlisted, each with its tier and one reason.

### 5. Narrow or stop

Stop when two independent sources (different publishers) answer the
sub-question, or when 60% of the budget is spent. Otherwise search again with a
narrower query: an exact phrase, a named entity, a version, a document type.
Done when: one of the stop conditions holds.

### 6. Hand over to reading

Read the shortlist with `research-read-and-quote` in this same entry. Record each
abandoned query or source for `dead_ends` and each unread promising one for
`leads`.
Done when: the shortlist is passed on and every query you ran is either in use, a
dead end with a reason, or a lead.

## If a step fails

| Signal | Cause | Recovery |
|---|---|---|
| `No results. Try a broader query.` | Query too specific | Drop qualifiers down to 2-3 core nouns; remove any year |
| Only secondary or tertiary hits | Primary sources use other words | Search the official name plus `documentation`, `release notes`, `specification`, or the standard's number |
| Hits fall outside the boundaries | Sibling's territory | Add the boundary's distinguishing term to the query; skip those hits |
| Same source syndicated on many sites | One source, not several | Count it once; find a second publisher |
| Budget at 60% with no answer | Question harder than the tier | Stop; submit what is verified and list the open part in `leads` for the gap analysis |
