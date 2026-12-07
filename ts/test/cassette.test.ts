import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CassetteAdapter } from "../src/adapters/cassette.ts";
import { ScriptedAdapter } from "../src/adapters/scripted.ts";
import type { StepRequest } from "../src/core/types.ts";
import { turn } from "../src/harnesses/common.ts";

const req = (): StepRequest => ({ model: "scripted:test", system: "s", messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }], tools: [], max_output_tokens: 100 });

test("cassette record returns what replay will return, and stores an unmutated request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-cassette-"));
  const path = join(dir, "c.cassette");
  // Live tool input in non-canonical key order: a harness that renders it into a
  // later prompt must see the same order when recording and when replaying.
  const live = turn.call("c1", "submit", { zeta: 1, alpha: 2 });
  const recorder = new CassetteAdapter(new ScriptedAdapter([live]), path, "record");
  const r = req();
  const recorded = await recorder.step(r);
  r.messages.push({ role: "assistant", parts: [] }); // the loop appends after the call

  const replayed = await new CassetteAdapter(null, path, "replay").step(req());
  assert.equal(JSON.stringify(recorded), JSON.stringify(replayed));
  const stored = JSON.parse(readFileSync(path, "utf8").trim());
  assert.equal(stored.request.messages.length, 1, "request snapshot taken at call time");
  rmSync(dir, { recursive: true, force: true });
});
