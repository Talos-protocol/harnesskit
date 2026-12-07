# Claims no wider than their quotes

Read in step 4 when a claim adds anything to its quotes.

| Quote | Too wide | Right |
|---|---|---|
| "Our status page shows 99.99% uptime this quarter." | The vendor guarantees 99.99% uptime | The vendor's status page showed 99.99% uptime for the quarter |
| "In our EU region, p95 latency dropped to 120 ms after the upgrade." | Latency dropped to 120 ms | EU p95 latency dropped to 120 ms after the upgrade |
| "We expect to ship v5 in Q2." | v5 shipped in Q2 | The vendor expected to ship v5 in Q2 |
| "Three of the five teams we surveyed adopted it." | Most teams adopted it | Three of five surveyed teams adopted it |

What the relevance check does (deterministic, lexical): it rejects a finding when
none of the claim's numbers or named entities appear in its quotes, or when fewer
than two of the claim's content words do. It cannot see a contradiction or a
changed tense; that discipline is yours.

Interpretive additions are allowed when marked as such
("..., which is a measurement, not a commitment"), as long as the factual part
shares its numbers and names with the quote.
