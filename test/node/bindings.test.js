import assert from "node:assert/strict";
import { test } from "node:test";
import language from "@konomanoasa/tree-sitter-c";
import Parser from "tree-sitter";

test("Node.js parses a C macro definition and highlights its name", () => {
  const parser = new Parser();
  parser.setLanguage(language);
  assert.equal(parser.getLanguage(), language);
  const source = "#define N 2\nint a[N];\n";
  const root = parser.parse(source).rootNode;
  assert.ok(
    language.nodeTypeInfo.some((node) => node.type === "translation_unit"),
  );
  assert.equal(root.type, "translation_unit");
  assert.equal(root.hasError, false);
  assert.equal(root.text, source);
  const captures = new Parser.Query(
    language,
    language.HIGHLIGHTS_QUERY,
  ).captures(root);
  const macro = captures.filter((capture) => capture.name === "constant.macro");
  assert.deepEqual(
    macro.map(({ node }) => node.text),
    ["N"],
  );
});
