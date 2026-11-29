import assert from "node:assert/strict";
import { test } from "node:test";
import C from "@konomanoasa/tree-sitter-c";
import Parser from "tree-sitter";

test("the c binding parses a macro definition and highlights its name", () => {
  const parser = new Parser();
  parser.setLanguage(C);
  const source = "#define N 2\nint a[N];\n";
  const tree = parser.parse(source);
  assert.equal(parser.getLanguage(), C);
  assert.ok(C.nodeTypeInfo.some((node) => node.type === "translation_unit"));
  assert.equal(tree.rootNode.type, "translation_unit");
  assert.equal(tree.rootNode.text, source);
  assert.equal(tree.rootNode.hasError, false);
  const captures = new Parser.Query(C, C.HIGHLIGHTS_QUERY).captures(
    tree.rootNode,
  );
  const macro = captures.filter((capture) => capture.name === "constant.macro");
  assert.deepEqual(
    macro.map(({ node }) => node.text),
    ["N"],
  );
});
