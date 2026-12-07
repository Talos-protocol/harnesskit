import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "../src/serve/index.ts";
import { itest, SKILLS } from "./fixtures/integration/itest.ts";
import { call, connect, lookup, tempRepo } from "./serve-helpers.ts";

test("hk_status names the installed skills that drive the current phase", async () => {
  const repo = tempRepo("serve-skills");
  const entry = { harness: itest({ skills: { harness: "itest", root: SKILLS } }), summary: "itest", input: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"] } };
  const client = await connect(new SessionManager({ root: repo, harnesses: lookup({ itest: entry }), redaction: false }));
  const opened = await call(client, "hk_open", { harness: "itest", input: { topic: "x" } });
  assert.equal(opened.isError, false, opened.text);
  const runId = (opened.data as { run_id: string }).run_id;
  const st = await call(client, "hk_status", { run_id: runId });
  const skills = (st.data as { skills?: string[] }).skills;
  assert.ok(skills?.includes("harnesskit-itest-draft"), JSON.stringify(st.data));
  assert.match((st.data as { next: string }).next, /harnesskit-itest-draft/);
});
