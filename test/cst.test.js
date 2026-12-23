import assert from "node:assert/strict";
import { test } from "node:test";
import { createParser } from "./support/parser.js";

test("isolated UTF-16 surrogates trigger recovery and split pairs stay intact", () => {
  const parser = createParser();
  for (const [before, after] of [
    ['char *s = "a', 'b";'],
    ["int c = '", "';"],
    ["//a", "b\n"],
    ["/*a", "b*/"],
    ["#include <a", "b>\n"],
    ["#define x a", "b\n"],
  ]) {
    for (const unit of ["\uD800", "\uDC00"]) {
      assert.equal(
        parser.parse(`${before}${unit}${after}`).rootNode.hasError,
        true,
      );
    }
    const source = `${before}😀${after}`;
    const split = parser.parse(source, null, { bufferSize: before.length + 2 });
    assert.equal(split.rootNode.hasError, false, source);
    assert.equal(
      split.rootNode.toString(),
      parser.parse(source).rootNode.toString(),
    );
    assert.equal(
      parser.parse(`${before}\uFFFD${after}`).rootNode.hasError,
      false,
    );
  }
});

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
    const source = `#define F${splice}(x) x\nin${splice}t x = 1${splice}.5; //a${splice}  //b\n`;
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
      [`in${splice}t`, splice, `//a${splice}  //b`],
    );
  }
});

test("a spliced line comment stops at the first logical newline regardless of the following text", () => {
  const parser = createParser();
  for (const tail of [
    "int hidden;",
    "/x",
    "a/b",
    "  /x",
    "\\ /x",
    "  //x",
    "\\\n//x",
    "//b\\\nc",
    "",
    "  ",
  ]) {
    const comment = `//a\\\n${tail}`;
    const source = `${comment}\n/*b*/\nint next;`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    assert.deepEqual(
      root.namedChildren.map((node) => [node.type, node.text]),
      [
        ["comment", comment],
        ["comment", "/*b*/"],
        ["external_declaration", "int next;"],
      ],
      source,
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
        ["escape_prefix", "\\"],
        ["escape_digits", "123"],
        ["string_content", "4"],
        ["escape_prefix", "\\x"],
        ["escape_digits", "4\\\nF"],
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
      literal: '"??/\\\nx\\\n4fG\\u00a01\\U00012345"',
      type: "string_literal",
      leaves: [
        ['"', '"'],
        ["escape_prefix", "??/\\\nx"],
        ["line_splice", "\\\n"],
        ["escape_digits", "4f"],
        ["string_content", "G"],
        ["escape_prefix", "\\u"],
        ["escape_digits", "00a0"],
        ["string_content", "1"],
        ["escape_prefix", "\\U"],
        ["escape_digits", "00012345"],
        ['"', '"'],
      ],
    },
    {
      literal: '"\\\\ \n17\\\\ x\\??/\n1\\???/\n"',
      type: "string_literal",
      leaves: [
        ['"', '"'],
        ["escape_prefix", "\\"],
        ["line_splice", "\\ \n"],
        ["escape_digits", "17"],
        ["escape_sequence", "\\\\"],
        ["string_content", " x"],
        ["escape_prefix", "\\"],
        ["line_splice", "??/\n"],
        ["escape_digits", "1"],
        ["escape_sequence", "\\?"],
        ["line_splice", "??/\n"],
        ['"', '"'],
      ],
    },
    {
      literal: "U'ab'",
      type: "character_constant",
      leaves: [
        ["encoding_prefix", "U"],
        ["'", "'"],
        ["character_content", "ab"],
        ["'", "'"],
      ],
    },
    {
      literal: "L'\\0\\18\\12\\\n3\\'\\\\\"'",
      type: "character_constant",
      leaves: [
        ["encoding_prefix", "L"],
        ["'", "'"],
        ["escape_prefix", "\\"],
        ["escape_digits", "0"],
        ["escape_prefix", "\\"],
        ["escape_digits", "1"],
        ["character_content", "8"],
        ["escape_prefix", "\\"],
        ["escape_digits", "12\\\n3"],
        ["escape_sequence", "\\'"],
        ["escape_sequence", "\\\\"],
        ["character_content", '"'],
        ["'", "'"],
      ],
    },
  ]) {
    for (const source of [`int x = ${literal};`, `#error ${literal}\n`]) {
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      const [node] = root.descendantsOfType(type);
      assert.equal(node?.text, literal, source);
      const items = node.children.flatMap((child) =>
        child.childCount ? child.children : [child],
      );
      assert.deepEqual(
        items.map((child) => [child.type, child.text]),
        leaves,
        source,
      );
      assert.ok(items.every((child) => child.childCount === 0));
    }
  }
});

test("every token after whitespace is found from its start position", () => {
  const source = `
struct S { int a ; char * b ; } ;
enum E { A = 1 , B } ;
static const int t [ ] = { 1 , [ 2 ] = A , M ( 3 ) } ;
int main ( int argc , char * * argv ) {
  int x = argc + 1 , * q = & x ;
  for ( int i = 0 ; i < argc ; i ++ ) { g ( i , x ) ; }
  if ( x == 1 ) return x ; else x = - 2 ;
  while ( x -- ) h ( ) ;
  switch ( x ) { case 1 : y ( ) ; break ; default : z = 3 ; }
  do { w ( ) ; } while ( 0 ) ;
  k = ( int ) x ; k = sizeof ( int ) ; F ( x ) + G ( y ) ;
  return x ;
}
`;
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  const leaves = (node) =>
    node.childCount ? node.children.flatMap(leaves) : [node];
  for (const leaf of leaves(root)) {
    if (!/\s/.test(source[leaf.startIndex - 1])) continue;
    const found = root.descendantForIndex(leaf.startIndex);
    assert.deepEqual(
      [found.type, found.startIndex, found.endIndex],
      [leaf.type, leaf.startIndex, leaf.endIndex],
      `${leaf.type} at ${leaf.startIndex}`,
    );
  }
});

test("a comment right after an item is found from its start position", () => {
  const source = "/* a */int x;/* b */void f(void) { x;/* c */ }// d\n";
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  const comments = root.descendantsOfType("comment");
  assert.equal(comments.length, 4);
  for (const comment of comments)
    assert.equal(
      root.descendantForIndex(comment.startIndex).parent?.id,
      comment.id,
      comment.text,
    );
});

test("invalid replacement escapes preserve logical characters, splices and adjacent escaped quotes", () => {
  const parser = createParser();
  for (const splice of ["\\\n", "\\ \t\n", "??/\r\n"]) {
    const literal = `"\\${splice}q\\x${splice}\\u12\\"b"`;
    const root = parser.parse(`#define M ('\\??'' ${literal})\n`).rootNode;
    assert.equal(root.hasError, false, literal);
    const [replacement] = root.descendantsOfType("replacement_list");
    assert.deepEqual(
      replacement
        .descendantsOfType([
          "character_content",
          "string_content",
          "escape_sequence",
          "line_splice",
        ])
        .map((node) => [node.type, node.text]),
      [
        ["character_content", "\\??'"],
        ["string_content", `\\${splice}q\\x`],
        ["line_splice", splice],
        ["string_content", "\\u12"],
        ["escape_sequence", '\\"'],
        ["string_content", "b"],
      ],
    );
  }
});

test("only logical comment delimiters separate the physical body", () => {
  const source = "/\\\n*ab**cd*\\\n/ /**/ //\n//a\\\nb";
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  assert.deepEqual(
    root
      .descendantsOfType("comment")
      .map((node) => node.children.map((child) => child.text)),
    [["/\\\n*", "ab**cd", "*\\\n/"], ["/*", "*/"], ["//"], ["//", "a\\\nb"]],
  );
});

test("a UTF-16 buffer boundary inside a character preserves one identifier", () => {
  const parser = createParser();
  const source = "int a𝒜b;";
  const index = source.indexOf("𝒜");
  const root = parser.parse(source, null, { bufferSize: index + 2 }).rootNode;
  assert.equal(root.hasError, false, source);
  assert.equal(root.descendantForIndex(index).text, "a𝒜b", source);
});

test("header delimiters and universal character names keep their source boundaries", () => {
  const root = createParser().parse(
    '#include <sub/a.h>\n#include "a.h"\n#include <\\\na.\\\nh\\\n>\n#include "a.??/\nh"\nint a\\u03C0b, a\\U000003C0b;',
  ).rootNode;
  assert.equal(root.hasError, false);
  assert.deepEqual(
    root
      .descendantsOfType(["header_name", "identifier"])
      .map((n) => n.children.map((c) => c.text)),
    [
      ["<", "sub/a.h", ">"],
      ['"', "a.h", '"'],
      ["<", "\\\na.\\\nh\\\n", ">"],
      ['"', "a.??/\nh", '"'],
      ["a", "\\u", "03C0", "b"],
      ["a", "\\U", "000003C0", "b"],
    ],
  );
});

test("a name with universal character names ends before a separate or incomplete universal name or a trailing splice", () => {
  const parser = createParser();
  for (const { source, tokens } of [
    {
      source: "int a\\u03C0\\u3000b;",
      tokens: [
        ["identifier", "a\\u03C0"],
        ["identifier", "b"],
      ],
    },
    {
      source: "int \\u03C0\\\n, a\\u03C0b\\\n;",
      tokens: [
        ["identifier", "\\u03C0"],
        ["identifier", "a\\u03C0b"],
      ],
    },
    {
      source: "#define M a\\u03C0\\U00000040b\n",
      tokens: [
        ["identifier", "M"],
        ["identifier", "a\\u03C0"],
        ["other_preprocessing_token", "\\U00000040"],
        ["identifier", "b"],
      ],
    },
    {
      source: "#define F(\\u03C0) #\\u03C0\\u3000\\u03C0\\\n\n",
      tokens: [
        ["identifier", "F"],
        ["identifier", "\\u03C0"],
        ["identifier", "\\u03C0"],
        ["identifier", "\\u03C0"],
      ],
    },
    {
      source: "#define M a\\u12 ??/U00e9 \\u0\\\n0e9\n",
      tokens: [
        ["identifier", "M"],
        ["identifier", "a"],
        ["other_preprocessing_token", "\\"],
        ["identifier", "u12"],
        ["other_preprocessing_token", "??/"],
        ["identifier", "U00e9"],
        ["identifier", "\\u0\\\n0e9"],
      ],
    },
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    assert.deepEqual(
      root
        .descendantsOfType(["identifier", "other_preprocessing_token"])
        .map((node) => [node.type, node.text]),
      tokens,
      source,
    );
  }
});
