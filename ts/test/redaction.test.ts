import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalize } from "../src/core/jcs.ts";
import type { Event } from "../src/core/types.ts";
import { userMessage } from "../src/core/types.ts";
import { Crash, DurableContext } from "../src/durable/context.ts";
import { MemoryJournalStore } from "../src/durable/journal.ts";
import { PhaseScriptAdapter, turn } from "../src/harnesses/common.ts";
import { runLoop, type LoopResult } from "../src/runtime/loop.ts";
import { createRedactor, redactDeep, secretEnvValues } from "../src/runtime/redact.ts";
import { toolSpec, type Tool } from "../src/runtime/tool.ts";

const ENV = {
  ACME_API_KEY: "acme-live-0123456789abcdef",
  GITHUB_TOKEN: "not-a-ghp-but-secret-77",
  DB_PASSWORD: "hunter2hunter2",
  SHORT_TOKEN: "abc", // too short to redact safely
  FEATURE_KEY: "true", // boolean-ish
  PWD: "/home/me/project", // not a secret
  CREDENTIALS_FILE_SECRET: "/etc/creds.json", // a path
  PATH: "/usr/bin",
};

const SAMPLES = {
  anthropic: "sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
  openai: "sk-proj-AbCdEfGhIjKlMnOpQrStUvWx0123",
  github: "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
  aws: "AKIAIOSFODNN7EXAMPLE",
  pem: "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234\nabcd\n-----END RSA PRIVATE KEY-----",
};

test("redactor: host env secrets and key formats become [REDACTED:<kind>]", () => {
  const r = createRedactor({ env: ENV });
  const out = r(
    [
      `key=${ENV.ACME_API_KEY} token=${ENV.GITHUB_TOKEN} pw=${ENV.DB_PASSWORD}`,
      `anthropic ${SAMPLES.anthropic}`,
      `openai ${SAMPLES.openai}`,
      `github ${SAMPLES.github}`,
      `aws ${SAMPLES.aws}`,
      `Authorization: Bearer abc123.def456-ghi789`,
      `postgres://app:s3cretpw@db:5432/x`,
      SAMPLES.pem,
      "abc true /home/me/project /etc/creds.json Bearer authentication",
    ].join("\n"),
  );
  for (const s of [ENV.ACME_API_KEY, ENV.GITHUB_TOKEN, ENV.DB_PASSWORD, ...Object.values(SAMPLES), "abc123.def456-ghi789", "s3cretpw", "MIIEowIBAAKCAQEA1234"]) {
    assert.ok(!out.includes(s), `leaked ${s}`);
  }
  for (const kind of ["env:ACME_API_KEY", "env:GITHUB_TOKEN", "env:DB_PASSWORD", "anthropic_api_key", "openai_api_key", "github_token", "aws_access_key_id", "bearer_token", "url_password", "private_key"]) {
    assert.ok(out.includes(`[REDACTED:${kind}]`), `missing ${kind}:\n${out}`);
  }
  assert.ok(out.includes("Authorization: Bearer [REDACTED:bearer_token]"), "scheme kept");
  assert.ok(out.endsWith("abc true /home/me/project /etc/creds.json Bearer authentication"), "non-secrets untouched");
});

test("redactor: deterministic, and env selection is explicit", () => {
  assert.deepEqual(
    secretEnvValues(ENV).map((e) => e.name),
    ["ACME_API_KEY", "GITHUB_TOKEN", "DB_PASSWORD"],
  );
  const text = `x ${ENV.ACME_API_KEY} ${SAMPLES.github}`;
  assert.equal(createRedactor({ env: ENV })(text), createRedactor({ env: ENV })(text));
  assert.equal(createRedactor({ env: {}, patterns: false })(text), text);
  assert.deepEqual(redactDeep({ a: [SAMPLES.aws], n: 1 }, createRedactor({ env: {} })), { a: ["[REDACTED:aws_access_key_id]"], n: 1 });
});

/* ------------------------- loop: redaction + replay ------------------------ */

const leaky: Tool<{ name: string }> = {
  spec: toolSpec({ name: "read_config", description: "Read a config value.", input_schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } }),
  async run({ name }) {
    return { content: `${name}=${ENV.ACME_API_KEY}\nfallback=${SAMPLES.anthropic}` };
  },
};
const submit: Tool = {
  spec: toolSpec({ name: "submit", description: "Done.", input_schema: { type: "object", properties: {} } }),
  terminal: true,
  async run() {
    return { content: "ok" };
  },
};
const script = () =>
  new PhaseScriptAdapter({
    main: [turn.call("t1", "read_config", { name: "acme" }), turn.call("t2", "read_config", { name: "backup" }), turn.call("t3", "submit", {})],
  });

async function run(store: MemoryJournalStore, crashAfterAppends?: number): Promise<LoopResult | "crashed"> {
  const ctx = new DurableContext(store, { runId: "redact", clock: () => "t", ...(crashAfterAppends !== undefined ? { crashAfterAppends } : {}) });
  try {
    return await runLoop(ctx, {
      model: "scripted:test",
      adapter: script(),
      system: "s",
      messages: [userMessage("go")],
      tools: [leaky, submit],
      budgets: { max_steps: 5 },
      max_output_tokens: 100,
      redact: createRedactor({ env: ENV }),
    });
  } catch (e) {
    if (e instanceof Crash) return "crashed";
    throw e;
  }
}

const norm = (events: Event[]) => events.map((e) => canonicalize({ seq: e.seq, type: e.type, data: e.data }));

test("loop: tool output is redacted before the conversation and the journal", async () => {
  const store = new MemoryJournalStore();
  const res = await run(store);
  assert.notEqual(res, "crashed");
  const journal = JSON.stringify(store.events);
  assert.ok(!journal.includes(ENV.ACME_API_KEY) && !journal.includes(SAMPLES.anthropic), "journal is clean");
  assert.ok(journal.includes("[REDACTED:env:ACME_API_KEY]"));
  const conversation = JSON.stringify((res as LoopResult).messages);
  assert.ok(!conversation.includes(ENV.ACME_API_KEY), "the model never sees the secret");
  assert.ok(conversation.includes("acme=[REDACTED:env:ACME_API_KEY]\\nfallback=[REDACTED:anthropic_api_key]"));
});

test("loop: crash at every journal position and resume with redaction on replays identically", async () => {
  const reference = new MemoryJournalStore();
  const ref = (await run(reference)) as LoopResult;
  const expected = norm(reference.events);
  const hashes = reference.events.filter((e) => e.type === "model.request").map((e) => e.data["request_hash"]);
  assert.equal(hashes.length, 3);
  for (let n = 1; n < expected.length; n++) {
    const store = new MemoryJournalStore();
    assert.equal(await run(store, n), "crashed", `crash after ${n}`);
    const resumed = await run(store); // replay checks every emitted event, request hashes included
    assert.notEqual(resumed, "crashed");
    assert.deepEqual(norm(store.events), expected, `trajectory after crash at ${n}`);
    assert.deepEqual((resumed as LoopResult).messages, ref.messages, `conversation after crash at ${n}`);
  }
});
