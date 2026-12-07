# Source tiers

Read in step 4 when a source's tier is unclear. `web_fetch` tags each document
with the provider's `type`; use these signals before fetching.

| Tier | Signals | Examples |
|---|---|---|
| primary | Published by the party that did, measured or decided the thing | Vendor docs and changelogs, RFCs and specs, papers with data, government statistics, court filings, a project's own issue tracker |
| secondary | Reports on primary sources | News articles, analyst reports, conference talk write-ups, reputable blogs that cite primaries |
| tertiary | Summaries of summaries | Wikis, listicles, aggregators, Q&A sites, SEO comparison pages |

Independence: two pages count as two sources only when different publishers
produced them from different evidence. A news story quoting the vendor's press
release is the vendor's claim once.

Dates: prefer the newest primary source for "current" questions; the brief's
`Today's date` sets what current means. Note the `published` attribute.
