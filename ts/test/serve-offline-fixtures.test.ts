import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FixtureSources } from "../src/recipes/research/sources.ts";
import { FixtureObservability } from "../src/recipes/triage/observability.ts";
import { LOCAL_CORPUS, LOCAL_OBSERVABILITY, researchEntry, triageEntry } from "../src/serve/resources.ts";
import { tempRepo } from "./serve-helpers.ts";

/*
 * Offline fixtures for host mode: a repository can carry recorded
 * observability data and a recorded source corpus, so triage's observe phase
 * and research's source reads work without credentials or network (offline
 * evals, air-gapped repos). Without the files, behaviour is unchanged.
 */

const ctx = (root: string, input: unknown) => ({ root, env: {}, config: {}, input, resumed: false });

test("triage host mode: .harnesskit/observability.json becomes the observe phase's provider", async () => {
  const repo = tempRepo("obs");
  mkdirSync(join(repo, ".harnesskit/issues"), { recursive: true });
  writeFileSync(join(repo, ".harnesskit/issues/issues.json"), JSON.stringify({ issues: [{ id: "7", title: "Crash", body: "boom", labels: [], state: "open" }], comments: [] }));
  const without = await triageEntry().resources!(ctx(repo, { issue: 7 }));
  assert.equal(without.resources!["obs"], undefined);
  assert.ok(without.notes!.some((n) => /Observability: none configured/.test(n)));

  writeFileSync(join(repo, LOCAL_OBSERVABILITY), JSON.stringify({ metrics: { "http.errors": [{ t: "2026-12-01T00:00:00Z", v: 3 }] }, logs: [], changes: [] }));
  const withObs = await triageEntry().resources!(ctx(repo, { issue: 7 }));
  const obs = withObs.resources!["obs"];
  assert.ok(obs instanceof FixtureObservability);
  assert.deepEqual((obs as FixtureObservability).metricNames(), ["http.errors"]);
  assert.ok(withObs.notes!.some((n) => n.includes(LOCAL_OBSERVABILITY) && /recorded/.test(n)), JSON.stringify(withObs.notes));
  rmSync(repo, { recursive: true, force: true });
});

test("research host mode: .harnesskit/corpus.json replaces the web with the recorded corpus", async () => {
  const repo = tempRepo("corpus");
  const online = await researchEntry().resources!(ctx(repo, { question: "What is the SLA?" }));
  assert.ok(!(online.resources!["sources"] instanceof FixtureSources));

  mkdirSync(join(repo, ".harnesskit"), { recursive: true });
  writeFileSync(join(repo, LOCAL_CORPUS), JSON.stringify([{ url: "https://docs.example/sla", title: "SLA", text: "We commit to 99.9% uptime.", type: "primary" }]));
  const offline = (await researchEntry().resources!(ctx(repo, { question: "What is the SLA?" })))!;
  const src = offline.resources!["sources"];
  assert.ok(src instanceof FixtureSources);
  assert.equal((await (src as FixtureSources).fetch("https://docs.example/sla"))?.title, "SLA");
  assert.equal(await (src as FixtureSources).fetch("https://example.com/"), null, "nothing outside the corpus");
  assert.ok(offline.notes!.some((n) => n.includes(LOCAL_CORPUS) && /offline|no web/i.test(n)), JSON.stringify(offline.notes));
  rmSync(repo, { recursive: true, force: true });
});
