# Answer shape

Read in step 2 for a comparison or survey.

```markdown
Kafka and Pulsar both persist messages to replicated logs before acknowledging
when configured for it; RabbitMQ classic queues acknowledge after an fsync only
with publisher confirms [c1][c4][c7].

## Durability guarantees (q1)
Kafka with acks=all and min.insync.replicas=2 acknowledges after two replicas
have the write [c1]. ...

## Failure behaviour (q2)
...

## Where sources disagree
The maximum message size is 10 MB in the 4.x documentation and 25 MB in the 5.x
release notes [c2][c5].

## Limits
Assumes self-managed deployments (scope assumption 2). Cloud-managed defaults
were not researched.
```

- The first paragraph answers; a reader who stops there has the answer.
- Headings carry no facts (the gate skips them), so put numbers in sentences.
- A table is fine if every row that states a fact ends with markers.
- `- Open question: ...` bullets are exempt from the marker rule; list them in
  `open_questions` too.
