import assert from "node:assert/strict";
import { test } from "node:test";
import { createParser } from "./support/parser.js";

test("a null character outside literals and comments separates tokens like a space", () => {
  const parser = createParser();
  for (const source of [
    "int\0a;\0\n",
    "\0#\0define M a\0b\n",
    "#define M\0(x) x\n",
    "#if\0A\nint b;\n#\0endif\n",
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    assert.equal(
      root.toString(),
      parser.parse(source.replaceAll("\0", " ")).rootNode.toString(),
      source,
    );
  }
  assert.equal(parser.parse("int \\\0\na;").rootNode.hasError, true);
});

test("line splicing consumes intervening horizontal whitespace and preserves physical ranges", () => {
  const parser = createParser();
  for (const splice of [
    "\\ \n",
    "??/\t\r",
    "\\\v\r\n",
    "\\\f\n\r",
    "\\ \t\v\f\n",
  ]) {
    const source = `#define F${splice}(x) x\nin${splice}t x = 1${splice}.5; //a${splice}b\n`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    assert.equal(
      root.firstNamedChild?.childForFieldName("parameters")?.text,
      "(x)",
    );
    assert.deepEqual(
      root
        .descendantsOfType(["type_specifier", "line_splice", "comment"])
        .map((node) => node.text),
      [`in${splice}t`, splice, `//a${splice}b`],
    );
  }
});

test("a backslash keeps its own range when whitespace is followed by a token, comment or EOF", () => {
  const parser = createParser();
  for (const tail of [" \tu00e9\n", " /*gap*/\nint after;", "   "]) {
    const root = parser.parse(`#define M \\${tail}`).rootNode;
    assert.equal(root.hasError, tail === "   ");
    assert.deepEqual(
      root
        .descendantsOfType("other_preprocessing_token")
        .map((node) => node.text),
      ["\\"],
    );
  }
});

test("literal leaves retain their physical spellings across escapes, trigraphs and line splices", () => {
  const parser = createParser();
  const questionCount = 512;
  const questions = "?".repeat(questionCount);
  for (const { literal, type, leaves } of [
    {
      literal: '"\\\\  n\\ \t\nx"',
      type: "string_literal",
      leaves: [
        ['"', '"'],
        ["escape_sequence", "\\\\"],
        ["string_content", "  n"],
        ["line_splice", "\\ \t\n"],
        ["string_content", "x"],
        ['"', '"'],
      ],
    },
    {
      literal: `"${questions}??/n"`,
      type: "string_literal",
      leaves: [
        ['"', '"'],
        ["string_content", questions],
        ["escape_sequence", "??/n"],
        ['"', '"'],
      ],
    },
    {
      literal: 'u\\\n8\\\r\n"a\\1234\\x4\\\nFz???/n\\???/t??/\ny"',
      type: "string_literal",
      leaves: [
        ["encoding_prefix", "u\\\n8"],
        ["line_splice", "\\\r\n"],
        ['"', '"'],
        ["string_content", "a"],
        ["escape_sequence", "\\123"],
        ["string_content", "4"],
        ["escape_sequence", "\\x4\\\nF"],
        ["string_content", "z?"],
        ["escape_sequence", "??/n"],
        ["escape_sequence", "\\?"],
        ["escape_sequence", "??/t"],
        ["line_splice", "??/\n"],
        ["string_content", "y"],
        ['"', '"'],
      ],
    },
    {
      literal: "L'\\0\\18\\12\\\n3\\'\\\\\"'",
      type: "character_constant",
      leaves: [
        ["encoding_prefix", "L"],
        ["'", "'"],
        ["escape_sequence", "\\0"],
        ["escape_sequence", "\\1"],
        ["character_content", "8"],
        ["escape_sequence", "\\12\\\n3"],
        ["escape_sequence", "\\'"],
        ["escape_sequence", "\\\\"],
        ["character_content", '"'],
        ["'", "'"],
      ],
    },
  ]) {
    const root = parser.parse(`int x = ${literal};`).rootNode;
    assert.equal(root.hasError, false, literal);
    const [node] = root.descendantsOfType(type);
    assert.equal(node.text, literal);
    assert.deepEqual(
      node.children.map((child) => [child.type, child.text]),
      leaves,
    );
    assert.ok(node.children.every((child) => child.childCount === 0));
  }
});
