import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ErrorCode, isEngineError, openWorkspace } from "../src/engine/index.ts";

/*
 * The evidence engine through the TypeScript client (doc 24), on the three-hop MuSiQue question
 * whose answer paragraph shares no words with the question: Vasilopita → Greece; Christianity
 * spread from Jerusalem; the mosque on the old temple site in Jerusalem is Al-Aqsa.
 */

const fx = JSON.parse(readFileSync(join(import.meta.dirname, "../../rust/crates/hk-evidence/tests/al_aqsa.json"), "utf8")) as { question: string; docs: { url: string; title: string; text: string }[] };

test("evidence: hop-by-hop with the register; citations must be read; the pack leads with the next hop", async () => {
  const ws = await openWorkspace({ root: mkdtempSync(join(tmpdir(), "hk-ev-")), persist: false });
  try {
    const ev = ws.evidence;
    assert.deepEqual((await ev.add("q", fx.docs)).added, 20);
    assert.equal((await ev.add("q", fx.docs)).added, 0, "adding is idempotent");
    const whole = (await ev.search("q", fx.question, { k: 20 })).findIndex((h) => h.url === "p17");
    assert.ok(whole > 0, `the whole question does not put the answer first (rank ${whole + 1})`);

    let { register, next } = await ev.register({ question: fx.question, items: [] });
    for (const op of [
      { op: "add" as const, text: "Which country is Vasilopita from?" },
      { op: "add" as const, text: "From which city did Christianity spread to Rome, Egypt, Judea and that country?", depends_on: ["R1"] },
      { op: "add" as const, text: "Which great mosque was built on the site of the old temple in that city?", depends_on: ["R2"] },
    ]) ({ register, next } = await ev.register(register, op, { collection: "q" }));
    assert.equal(next.item?.id, "R1");

    // R1: search, read, resolve.
    const h1 = await ev.search("q", next.query, { k: 1 });
    assert.equal(h1[0]!.url, "p18");
    await assert.rejects(ev.register(register, { op: "resolve", id: "R1", answer: "Greece", evidence: [h1[0]!.id] }, { collection: "q" }), (e) => isEngineError(e, ErrorCode.RegisterRule) && /not read yet/.test(e.message));
    await ev.read("q", [h1[0]!.url]);
    ({ register, next } = await ev.register(register, { op: "resolve", id: "R1", answer: "Greece", evidence: [h1[0]!.id] }, { collection: "q" }));
    assert.deepEqual(next.carry, ["Greece"]);

    // R2 carries Greece; R3 carries Jerusalem and finds Al-Aqsa first.
    await ev.read("q", ["p5"]);
    ({ register, next } = await ev.register(register, { op: "resolve", id: "R2", answer: "Jerusalem", evidence: ["p5#0"] }, { collection: "q" }));
    const h3 = await ev.search("q", next.query, { carry: next.carry, unreadOnly: true, k: 3 });
    assert.equal(h3[0]!.url, "p17");
    const pack = await ev.pack("q", register, { budgetTokens: 1200 });
    assert.match(pack.text, /\[x\] R2 .*→ Jerusalem/);
    assert.ok(pack.candidates[0]!.startsWith("p17#"));
    assert.equal((await ev.stats("q")).read >= 2, true);
    await assert.rejects(ev.search("missing", "x"), (e) => isEngineError(e, ErrorCode.UnknownPassage));
    assert.equal(await ev.drop("q"), true);
  } finally {
    await ws.close();
  }
});
