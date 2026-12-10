---
name: multi-hop-questions
description: "Answer questions that chain several facts across documents. Use when a question refers to something through another thing (the capital of the country where X was born)."
metadata:
  harnesskit:
    harness: answer
---
# Multi-hop questions

## Steps

1. **Write the chain.** Split the question into single facts, each answering the next one's
   blank: "X was born in → [country]; the capital of [country] is → [answer]".
2. **Answer each hop from a passage.** Use `search` with the hop's words and the previous
   answer, and `read` the passage. Note the passage id for each fact.
3. **Check the bridge.** The entity a hop returns must be the same one the next hop asks about
   (same person, same place, same period), not a namesake.
4. **Answer with the last hop only:** a short span copied from the passage, not a sentence.

Done when: every hop has a passage id, and the answer is copied exactly from the last one.
Call `answer` with the steps and the answer.

## If a step fails

- No passage answers a hop: search with a synonym or the entity's other name before giving up.
- Two passages disagree: prefer the one that names the bridge entity explicitly.
