import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { closeServers, Harness, HarnessError, loadNative, ModelError, textReply, toolCall, type StepResult, type Transport } from "../src/harness/index.ts";

/*
 * The TypeScript client of the Rust harness engine (doc 26), on both transports: in process
 * (N-API, when built) and out of process (`harnesskit serve`). The model is a TypeScript
 * function returning prepared replies, so this runs offline.
 */

const transports: Transport[] = ["process", ...(loadNative() ? (["native"] as Transport[]) : [])];
const ORDERS = "id,customer,amount,status\n1,ana,10.5,paid\n2,ben,4,paid\n3,ana,7,refunded\n4,cy,20,paid\n";
const TOTAL = "SELECT SUM(amount) AS total FROM orders WHERE status = 'paid'";
const dataDir = () => {
  const d = mkdtempSync(join(tmpdir(), "hk-ts-harness-"));
  writeFileSync(join(d, "orders.csv"), ORDERS);
  return d;
};
const scripted = (...replies: StepResult[]) => {
  const seen: Record<string, any>[] = [];
  return { seen, fn: (req: Record<string, any>) => (seen.push(req), replies.shift() ?? textReply("(no more turns)")) };
};

after(() => closeServers());

for (const transport of transports) {
  test(`harness client (${transport}): TypeScript tools, checks, context and landing around the Rust loop`, async () => {
    const root = dataDir();
    const m = scripted(toolCall("fx_rate", { currency: "USD" }, "c1"), toolCall("data_sql", { query: TOTAL }, "c2"), toolCall("answer", { sql: TOTAL, answer: "34.5" }, "c3"), toolCall("answer", { sql: TOTAL, answer: "34.5 USD" }, "c4"));
    const landed: unknown[] = [];
    const events: string[] = [];
    const h = new Harness("analyze", { root, model: "openai-compatible:vllm/small-model", transport, runId: `ts-${transport}` })
      .model(m.fn)
      .tool("fx_rate", { description: "The exchange rate to EUR.", inputSchema: { type: "object", properties: { currency: { type: "string" } }, required: ["currency"] }, readOnly: true }, async ({ currency }) => `1 ${currency} = 0.92 EUR`)
      .check("mentions_currency", (sub) => String(sub.answer).includes("USD") || "Say which currency the amount is in.")
      .provider("Business rules", () => "Amounts are in USD. Refunded orders do not count.")
      .land((sub, support, preset) => (landed.push([sub.answer, support, (preset as { answer: string }).answer]), { stored: true }));
    h.onEvent = (e) => events.push(String(e.type));
    const r = await h.run("What is the total amount of paid orders?");
    assert.equal(r.outcome, "finished");
    assert.equal(r.support, "verified");
    assert.deepEqual(r.landed, { stored: true });
    assert.deepEqual(landed, [["34.5 USD", "verified", "34.5 USD"]]);
    const first = m.seen[0]!.messages[0].parts[0].text as string;
    assert.match(first, /Table orders \(4 rows\)/);
    assert.match(first, /### Business rules\nAmounts are in USD\. Refunded orders do not count\./);
    assert.match(JSON.stringify(m.seen[1]!.messages.at(-1)), /0\.92 EUR/);
    assert.match(JSON.stringify(m.seen[3]!.messages.at(-1)), /Say which currency/);
    assert.equal(events[0], "run.started");
    assert.equal(events.at(-1), "run.finished");
    assert.ok(existsSync(join(root, ".harness", "runs", `ts-${transport}`, "journal.jsonl")));
  });

  test(`harness client (${transport}): TypeScript hooks and the project's skills`, async () => {
    const root = dataDir();
    mkdirSync(join(root, ".harness", "skills", "paid-totals"), { recursive: true });
    writeFileSync(join(root, ".harness", "skills", "paid-totals", "SKILL.md"), "---\nname: paid-totals\ndescription: Totals of paid orders. Use when a question asks for an amount of paid orders.\n---\nAlways filter on status = 'paid'; refunded orders never count.\n");
    const unfiltered = "SELECT SUM(amount) AS total FROM orders";
    const m = scripted(toolCall("data_sql", { query: unfiltered }, "c1"), toolCall("data_sql", { query: TOTAL }, "c2"), toolCall("answer", { sql: TOTAL, answer: "34.5" }, "c3"));
    const seenEvents: string[] = [];
    const h = new Harness("analyze", { root, model: "openai-compatible:vllm/small-model", transport, runId: `ts-hooks-${transport}` })
      .model(m.fn)
      .hook("run_start", () => ({ context: "House rule: report amounts with two decimals when they have cents." }))
      .hook("before_tool", ({ input }) => (/status/.test(String(input.query)) ? undefined : { deny: "Totals must filter on status; see the paid-totals skill." }), { tools: ["data_sql"], id: "filter-status" })
      .hook(["after_check", "run_end"], (p, event) => void seenEvents.push(`${event}:${p.support ?? p.outcome}`));
    const r = await h.run("What is the total amount of paid orders?");
    assert.equal(r.outcome, "finished");
    assert.deepEqual(r["skills"], ["paid-totals"]);
    const first = m.seen[0]!.messages[0].parts[0].text as string;
    assert.match(first, /Skill: paid-totals/);
    assert.match(first, /House rule: report amounts/);
    assert.match(JSON.stringify(m.seen[1]!.messages.at(-1)), /refused this call\. Totals must filter on status/);
    assert.deepEqual(seenEvents, ["after_check:verified", "run_end:verified"]);
    const journal = readFileSync(join(root, ".harness", "runs", `ts-hooks-${transport}`, "journal.jsonl"), "utf8");
    assert.match(journal, /"hook":"filter-status"/);
  });

  test(`harness client (${transport}): failures in TypeScript code are contained`, async () => {
    let calls = 0;
    const h = new Harness("analyze", { root: dataDir(), model: "openai-compatible:vllm/small-model", transport })
      .model((req) => {
        calls++;
        if (calls === 1) throw new ModelError("rate limited", "transient");
        if (calls === 2) return toolCall("broken", {});
        assert.match(JSON.stringify(req.messages.at(-1)), /TypeError: no such thing/, "the tool's exception reached the model as an error");
        return toolCall("answer", { sql: TOTAL, answer: "34.5" });
      })
      .tool("broken", { description: "Always fails." }, () => {
        throw new TypeError("no such thing");
      })
      .check(
        "flaky",
        () => {
          throw new Error("service down");
        },
        { hard: true },
      );
    const r = await h.run("What is the total amount of paid orders?");
    assert.equal(r.outcome, "finished");
    assert.equal(r.support, "partial", "a check that throws is inconclusive, not a failure");
  });

  test(`harness client (${transport}): stepping by hand, cancelling, and bad specs`, async () => {
    const h = new Harness("analyze", { root: dataDir(), model: "openai-compatible:vllm/small-model", transport }).model(() => toolCall("data_tables", {}));
    const s = h.start("List the tables.");
    const gen = s.effects();
    let step = await gen.next();
    let models = 0;
    while (!step.done) {
      if (step.value.kind === "model" && ++models === 2) await s.cancel();
      step = await gen.next(await h.answer(step.value));
    }
    await s.close();
    assert.equal(step.value.outcome, "stopped");
    assert.equal(models, 2);

    await assert.rejects(new Harness("no-such-preset", { root: dataDir(), model: "openai-compatible:vllm/m", transport }).run("x"), (e: Error) => e instanceof HarnessError && /neither a preset/.test(e.message));
    assert.throws(() => new Harness("analyze", { transport }).spec("x"), /give a model/);
  });

  test(`harness client (${transport}): an inline spec in a sandboxed workspace`, async () => {
    const root = mkdtempSync(join(tmpdir(), "hk-ts-ws-"));
    writeFileSync(join(root, "notes.txt"), "widgets 12\n");
    const outside = join(homedir(), `.hk-sandbox-escape-${transport}`);
    const spec = { name: "notes", instructions: "Answer from the files.", environment: { kind: "workspace" }, finish: { name: "reply", schema: { type: "object", properties: { units: { type: "integer" } }, required: ["units"] } } };
    const m = scripted(toolCall("shell", { command: `echo escaped > ${outside}; cat notes.txt` }), toolCall("reply", { units: 12 }));
    const r = await new Harness(spec, { root, model: "openai-compatible:vllm/m", transport, sandbox: "auto" }).model(m.fn).run("How many widgets?");
    assert.equal(r.outcome, "finished");
    assert.deepEqual(r.submission, { units: 12 });
    if (/sandbox: none/.test(r.environment)) rmSync(outside, { force: true }); // no platform sandbox on this machine
    else assert.ok(!existsSync(outside), "a command wrote outside the workspace");
    assert.match(JSON.stringify(m.seen[1]!.messages.at(-1)), /widgets 12/);
  });
}

test("harness client: several runs at once share one engine process", async () => {
  const run = (i: number) =>
    new Harness("analyze", { root: dataDir(), model: "openai-compatible:vllm/m", transport: "process" })
      .model(() => toolCall("answer", { sql: TOTAL, answer: `34.5 (${i})` }))
      .run("What is the total amount of paid orders?");
  const results = await Promise.all([1, 2, 3, 4].map(run));
  assert.deepEqual(
    results.map((r) => r.outcome),
    ["finished", "finished", "finished", "finished"],
  );
  assert.deepEqual(
    results.map((r) => (r.submission as { answer: string }).answer),
    ["34.5 (1)", "34.5 (2)", "34.5 (3)", "34.5 (4)"],
  );
});
