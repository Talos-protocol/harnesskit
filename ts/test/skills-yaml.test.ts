import assert from "node:assert/strict";
import { test } from "node:test";
import { parseYaml, stringifyYaml, YamlError } from "../src/skills/yaml.ts";

/* --------------------------------- scalars -------------------------------- */

test("yaml: plain scalars follow the core schema", () => {
  assert.deepEqual(
    parseYaml(
      [
        "name: triage-reproduce",
        "version: 0.1.0",
        "count: 3",
        "neg: -7",
        "ratio: 1.5",
        "on: true",
        "off: False",
        "nothing: null",
        "tilde: ~",
        "empty:",
        "url: https://example.com/a#b",
        "spaced: hello world  # trailing comment",
      ].join("\n"),
    ),
    {
      name: "triage-reproduce",
      version: "0.1.0",
      count: 3,
      neg: -7,
      ratio: 1.5,
      on: true,
      off: false,
      nothing: null,
      tilde: null,
      empty: null,
      url: "https://example.com/a#b",
      spaced: "hello world",
    },
  );
});

test("yaml: single- and double-quoted strings with escapes", () => {
  assert.deepEqual(
    parseYaml(
      [
        `a: 'it''s # not a comment'`,
        `b: "tab\\there \\"q\\" \\u00e9 \\\\"`,
        `c: "Use when: a colon is quoted"  # comment`,
        `"quoted key": 1`,
        `d: ''`,
      ].join("\n"),
    ),
    { a: "it's # not a comment", b: 'tab\there "q" é \\', c: "Use when: a colon is quoted", "quoted key": 1, d: "" },
  );
});

test("yaml: a plain scalar may fold over more-indented continuation lines", () => {
  assert.deepEqual(parseYaml("description: first line\n  second line\n  third\nnext: x"), {
    description: "first line second line third",
    next: "x",
  });
});

/* ------------------------------ block scalars ------------------------------ */

test("yaml: folded >- joins lines with spaces and strips the final newline", () => {
  const doc = ["description: >-", "  Reproduce a bug as a red test.", "  Use when triaging.", "", "  New paragraph.", "next: 1"].join("\n");
  assert.deepEqual(parseYaml(doc), { description: "Reproduce a bug as a red test. Use when triaging.\nNew paragraph.", next: 1 });
});

test("yaml: literal | keeps newlines and one trailing newline; |- strips it; |+ keeps all", () => {
  assert.deepEqual(parseYaml("a: |\n  line 1\n    indented\n  line 3\n\nb: x"), { a: "line 1\n  indented\nline 3\n", b: "x" });
  assert.deepEqual(parseYaml("a: |-\n  one\n  two\n"), { a: "one\ntwo" });
  assert.deepEqual(parseYaml("a: |+\n  one\n\n\nb: 1"), { a: "one\n\n\n", b: 1 });
  assert.deepEqual(parseYaml("a: >\n  one\n  two\n"), { a: "one two\n" });
});

test("yaml: block scalar text is not comment-stripped", () => {
  assert.deepEqual(parseYaml("a: |-\n  keep # this\n  and: this"), { a: "keep # this\nand: this" });
});

/* ---------------------------------- lists ---------------------------------- */

test("yaml: inline flow lists", () => {
  assert.deepEqual(parseYaml(`gates: [repro.red, repro.symptom-match]\nempty: []\nq: ["a, b", 'c', 3, true]`), {
    gates: ["repro.red", "repro.symptom-match"],
    empty: [],
    q: ["a, b", "c", 3, true],
  });
});

test("yaml: block lists, indented or at the key's indent", () => {
  assert.deepEqual(parseYaml("tools:\n  - shell.run\n  - code.view\nguards:\n- no-source-edits\n- 'quoted'\n"), {
    tools: ["shell.run", "code.view"],
    guards: ["no-source-edits", "quoted"],
  });
});

test("yaml: lists of maps and nested lists", () => {
  assert.deepEqual(parseYaml("items:\n  - id: a\n    kind: golden\n  - id: b\n    tags: [x]\n  -\n    - deep\n"), {
    items: [{ id: "a", kind: "golden" }, { id: "b", tags: ["x"] }, ["deep"]],
  });
});

/* ---------------------------------- maps ---------------------------------- */

test("yaml: nested maps (the frontmatter shape)", () => {
  const doc = [
    "---",
    "name: triage-reproduce",
    "description: >-",
    "  Reproduce a reported bug as a red test before any fix.",
    "metadata:",
    "  harnesskit:",
    "    harness: triage",
    "    phase: reproduce   # kernel phase",
    "    gates: [repro.red]",
    "    guards:",
    "      - no-source-edits",
    "    version: 0.1.0",
    "  other: 1",
    "# trailing comment",
  ].join("\n");
  assert.deepEqual(parseYaml(doc), {
    name: "triage-reproduce",
    description: "Reproduce a reported bug as a red test before any fix.",
    metadata: { harnesskit: { harness: "triage", phase: "reproduce", gates: ["repro.red"], guards: ["no-source-edits"], version: "0.1.0" }, other: 1 },
  });
});

test("yaml: empty document and empty flow map", () => {
  assert.deepEqual(parseYaml(""), {});
  assert.deepEqual(parseYaml("# only a comment\n"), {});
  assert.deepEqual(parseYaml("a: {}"), { a: {} });
});

/* --------------------------------- errors --------------------------------- */

function throwsAt(doc: string, line: number, pattern: RegExp) {
  assert.throws(
    () => parseYaml(doc),
    (e: unknown) => {
      assert.ok(e instanceof YamlError, `expected YamlError, got ${String(e)}`);
      assert.equal(e.line, line, `line for ${JSON.stringify(doc)}: ${e.message}`);
      assert.match(e.message, pattern);
      return true;
    },
  );
}

test("yaml: unsupported features fail with a clear message and line", () => {
  throwsAt("a: 1\nb: &anchor x", 2, /anchor/i);
  throwsAt("a: *ref", 1, /alias/i);
  throwsAt("a: !!str 1", 1, /tag/i);
  throwsAt("a: {b: 1}", 1, /flow map/i);
  throwsAt("a: [1, [2]]", 1, /nested flow/i);
  throwsAt("a: [1,\n  2]", 1, /single line/i);
  throwsAt("? complex\n: key", 1, /complex key/i);
  throwsAt("a: 1\n---\nb: 2", 2, /multiple documents/i);
  throwsAt("a: |2\n  x", 1, /indentation indicator/i);
  throwsAt('a: "unterminated', 1, /unterminated/i);
});

test("yaml: structural mistakes fail with a clear message and line", () => {
  throwsAt("a: 1\na: 2", 2, /duplicate key "a"/i);
  throwsAt("a:\n\tb: 1", 2, /tab/i);
  throwsAt("description: Use when: something", 1, /quote/i);
  throwsAt("a: 1\n   b: 2", 2, /indent/i);
  throwsAt("just a string", 1, /expected a "key: value"/i);
  throwsAt("a:\n  - x\n  y: 1", 3, /indent|expected/i);
  throwsAt("a: @x", 1, /reserved/i);
  throwsAt('a: "x" trailing', 1, /after the closing quote/i);
});

/* -------------------------------- stringify -------------------------------- */

test("yaml: stringify round-trips through parse", () => {
  const value = {
    name: "harnesskit-triage-reproduce",
    description: "Reproduce a bug. Use when: triaging, with 'quotes' and \"doubles\" # not a comment",
    "allowed-tools": ["Bash", "Read"],
    plain: "hello world",
    looksLikeNumber: "1.0",
    looksLikeBool: "true",
    empty: "",
    n: 3,
    b: false,
    nil: null,
    nested: { deep: { list: ["a b", "c: d"], emptyList: [], emptyMap: {} } },
    multiline: "line 1\nline 2",
  };
  assert.deepEqual(parseYaml(stringifyYaml(value)), value);
});

test("yaml: stringify keeps simple values plain", () => {
  assert.equal(stringifyYaml({ name: "x-y", description: "Do a thing. Use when asked." }), "name: x-y\ndescription: Do a thing. Use when asked.\n");
});
