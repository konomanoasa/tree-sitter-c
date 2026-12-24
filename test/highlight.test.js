import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import C from "@konomanoasa/tree-sitter-c";
import Parser from "tree-sitter";
import { createParser } from "./support/parser.js";

let directory;
let highlightQuery;
before(() => {
  highlightQuery = new Parser.Query(
    C,
    readFileSync("queries/highlights.scm", "utf8"),
  );
  directory = mkdtempSync(join(tmpdir(), "c17-highlight-"));
  const config = JSON.parse(readFileSync(".tsqueryrc.json", "utf8"));
  const captures = Object.keys(config.valid_captures.highlights);
  writeFileSync(join(directory, "captures.txt"), captures.join("\n"));
  writeFileSync(
    join(directory, "config.json"),
    JSON.stringify({
      "parser-directories": [directory],
      theme: Object.fromEntries(captures.map((name, i) => [name, 17 + i])),
    }),
  );
});
after(() => rmSync(directory, { recursive: true, force: true }));

function identifierCaptures(source, role) {
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false, source);
  return highlightQuery
    .captures(root)
    .filter(({ name, node }) => name === role && node.type === "identifier")
    .map(({ node }) => [node.text, node.startIndex]);
}

test("old-style definitions identify their own parameters through grouped and returning function declarators", () => {
  for (const [source, expected] of Object.entries({
    "int f(arg) int arg; {return arg;}": [
      ["arg", 6],
      ["arg", 15],
    ],
    "int (((g(x)))) int x; {return x;}": [
      ["x", 9],
      ["x", 19],
    ],
    "int (*g(x))(T) int x; {return 0;} int h(U);": [
      ["x", 8],
      ["x", 19],
    ],
    "int (*g(\n#if A\nx\n#else\ny\n#endif\n))(T) int x,y; {return 0;}": [
      ["x", 15],
      ["y", 23],
      ["x", 42],
      ["y", 44],
    ],
  }))
    assert.deepEqual(
      identifierCaptures(source, "variable.parameter"),
      expected,
      source,
    );
});

test("declarator roles follow local specifiers through parentheses, arrays, pointers and conditional lists", () => {
  const source = [
    "typedef int A, *B, (*C)(int), D[4];",
    "int (f)(void) { return 0; } int (*fp)(int); int *(((g)))(int);",
    "int p(int x[3], int (*cb)(int y));",
    "struct S {int a[3]; int (*member)(int u); unsigned bit:3;};",
    "#if A1",
    "long E;",
    "#else",
    "long alternative;",
    "#endif",
    "typedef int",
    "#if A3",
    "L,",
    "#endif",
    "R;",
  ].join("\n");
  for (const [role, names] of Object.entries({
    "type.definition": ["A", "B", "C", "D", "S", "L", "R"],
    function: ["f", "g", "p"],
    variable: ["fp", "E", "alternative"],
    "variable.parameter": ["x", "cb", "y", "u"],
    "variable.member": ["a", "member", "bit"],
  }))
    assert.deepEqual(
      identifierCaptures(source, role).map(([name]) => name),
      names,
      role,
    );
});

test("complete functions and labels keep their captures inside branches", () => {
  const source = [
    "#if A",
    "int f(void){ L: goto L; }",
    "#else",
    "int g(void){ M: goto M; }",
    "#endif",
    "",
  ].join("\n");
  assert.deepEqual(
    identifierCaptures(source, "function").map(([text]) => text),
    ["f", "g"],
  );
  assert.deepEqual(
    identifierCaptures(source, "label").map(([text]) => text),
    ["L", "L", "M", "M"],
  );
});

test("a goto label in any branch is a label and an ifdef name is not", () => {
  const source = [
    "void f(void){ goto",
    "#ifdef A",
    "L",
    "#elif B",
    "M",
    "#else",
    "#ifdef C",
    "N",
    "#endif",
    "#endif",
    "; }",
  ].join("\n");
  assert.deepEqual(
    identifierCaptures(source, "label").map(([text]) => text),
    ["L", "M", "N"],
  );
});

test("operators in complete branch values have C operator captures", () => {
  const source = "int n = \n#if A\n1 + 2\n#else\n1 - 2\n#endif\n;";
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  assert.deepEqual(
    highlightQuery
      .captures(root)
      .filter(({ name }) => name === "operator")
      .map(({ node }) => node.text),
    ["=", "+", "-"],
  );
});

test("floating significands have the same leaf captures inside and outside a macro", () => {
  const root = createParser().parse(
    "#define N 1.25\ndouble x=1\\\n.25;",
  ).rootNode;
  const numbers = highlightQuery
    .captures(root)
    .filter(({ name }) => name === "number" || name === "number.float")
    .map(({ name, node }) => [name, node.type, node.text]);
  assert.deepEqual(numbers, [
    ["number.float", "significand_digits", "1"],
    ["number.float", "decimal_point", "."],
    ["number.float", "significand_digits", "25"],
    ["number.float", "significand_digits", "1"],
    ["number.float", "line_continuation", "\\"],
    ["number.float", "decimal_point", "."],
    ["number.float", "significand_digits", "25"],
  ]);
});

test("parentheses leave preprocessing names unclassified and preserve defined and C references", () => {
  const source = [
    "#if (X)",
    "#elif X",
    "#elif ((X)) && defined(X)",
    "#endif",
    "int r = (X);",
  ].join("\n");
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  assert.deepEqual(
    highlightQuery
      .captures(root)
      .filter(({ node }) => node.text === "X")
      .map(({ name, node }) => [
        name,
        node.startPosition.row,
        node.startPosition.column,
      ]),
    [
      ["constant.macro", 2, 23],
      ["variable", 4, 9],
    ],
  );
});

test("only the directive operand and C pragma operator are highlighted among preprocessing spellings", () => {
  const source = [
    '#define P(x) x ## _Pragma("p")',
    "#if CHECK(A) && defined(B)",
    '#define Q F(while(a), _Pragma("p"), int)',
    "#endif",
    '_Pragma("q") int y;',
  ].join("\n");
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  const captures = highlightQuery
    .captures(root)
    .filter(({ node }) =>
      ["_Pragma", "CHECK", "A", "B", "F", "while"].includes(node.text),
    );
  assert.deepEqual(
    captures.map(({ name, node }) => [node.text, name, node.startPosition.row]),
    [
      ["B", "constant.macro", 1],
      ["_Pragma", "keyword.directive", 4],
    ],
  );
});

test("only standalone continuations receive a special punctuation capture", () => {
  const source =
    "\\\n\\\n\\\n#define F??/ \r\n(x) x\\\ny \\\n + 1\nint a\\\n\\u03C0;\\\n";
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  assert.deepEqual(
    highlightQuery
      .captures(root)
      .filter(({ name }) => name === "punctuation.special")
      .map(({ node }) => [node.startIndex, node.text]),
    [
      [0, "\\"],
      [2, "\\"],
      [4, "\\"],
      [source.indexOf("??/"), "??/"],
      [source.indexOf("\\\n +"), "\\"],
      [source.lastIndexOf("\\"), "\\"],
    ],
  );
});

const samples = [
  {
    name: "joined tokens retain their usual colors and a continuation between tokens covers only the marker",
    spans: [
      ["in\\", "type.builtin"],
      ["\n"],
      ["t", "type.builtin"],
      [" "],
      ["??/", "punctuation.special"],
      [" \t\n"],
      ["fo\\", "variable"],
      ["\n"],
      ["o", "variable"],
      ["=", "operator"],
      ["1", "number"],
      ["<\\", "operator"],
      ["\n"],
      ["<", "operator"],
      ["2", "number"],
      [";", "punctuation.delimiter"],
      [" "],
      ["/\\", "comment"],
      ["\n"],
      ["*a\\", "comment"],
      ["\n"],
      ["b*\\", "comment"],
      ["\n"],
      ["/", "comment"],
    ],
  },
  {
    name: "a tag definition and a tag reference have distinct captures",
    spans: [
      ["enum", "keyword.type"],
      [" "],
      ["E", "type.definition"],
      [" "],
      ["{", "punctuation.bracket"],
      ["A", "constant"],
      ["}", "punctuation.bracket"],
      [";", "punctuation.delimiter"],
      [" "],
      ["struct", "keyword.type"],
      [" "],
      ["S", "type"],
      [";", "punctuation.delimiter"],
    ],
  },
  {
    name: "only escapes are highlighted in replacement names next to hashes",
    checkFrom: "#x",
    spans: [
      ["#define F(x, p\\u03C0, ...) "],
      ["#x #y ## abc ## p"],
      ["\\u03C0", "string.escape"],
      [" ## __VA_ARGS__"],
    ],
  },
  {
    name: "number parts keep their numeric captures and only a sign outside a literal is an operator",
    checkFrom: "F(",
    spans: [
      ["int f(){return "],
      ["F", "function.call"],
      ["(", "punctuation.bracket"],
      [")", "punctuation.bracket"],
      ["+", "operator"],
      ["0XfLLU", "number"],
      ["-", "operator"],
      ["0x1.fp+2L", "number.float"],
      ["+", "operator"],
      ["1e-3F", "number.float"],
      [";", "punctuation.delimiter"],
      ["}", "punctuation.bracket"],
    ],
  },
  {
    name: "offsetof with expression arguments has ordinary function call captures",
    checkFrom: "offsetof",
    spans: [
      ["int f(){return "],
      ["offsetof", "function.call"],
      ["(", "punctuation.bracket"],
      ["T", "variable"],
      [",", "punctuation.delimiter"],
      [" "],
      ["a", "variable"],
      [".", "operator"],
      ["x", "variable.member"],
      [")", "punctuation.bracket"],
      [";", "punctuation.delimiter"],
      ["}", "punctuation.bracket"],
    ],
  },
  {
    name: "shared declarator and expression names remain neutral beside C operators",
    checkFrom: "T",
    spans: [
      ["void f(){"],
      ["T"],
      [" "],
      ["*", "operator"],
      [" "],
      ["p"],
      [";", "punctuation.delimiter"],
      [" "],
      ["sizeof", "keyword.operator"],
      ["(", "punctuation.bracket"],
      ["T"],
      [")", "punctuation.bracket"],
      [";", "punctuation.delimiter"],
      ["}", "punctuation.bracket"],
    ],
  },
  {
    name: "escape captures distinguish macro and pragma literals from quoted header names",
    spans: [
      ["#", "keyword.directive"],
      ["define", "keyword.directive.define"],
      [" "],
      ["M", "constant.macro"],
      [" "],
      ["u8", "string"],
      ['"', "punctuation.delimiter"],
      ["a\\q", "string"],
      ["\\n", "string.escape"],
      ["\\x41f", "string.escape"],
      ["\\U00110000", "string.escape"],
      ["g\\x", "string"],
      ['"', "punctuation.delimiter"],
      [" "],
      ["L", "character"],
      ["'", "punctuation.delimiter"],
      ["\\uD800", "character"],
      ["\\123", "string.escape"],
      ["4", "character"],
      ["'", "punctuation.delimiter"],
      ["\n"],
      ["#", "keyword.directive"],
      ["pragma", "keyword.directive"],
      [" message "],
      ['"', "punctuation.delimiter"],
      ["\\q", "string"],
      ["\\t", "string.escape"],
      ['"', "punctuation.delimiter"],
      ["\n"],
      ["#", "keyword.directive"],
      ["include", "keyword.import"],
      [" "],
      ['"a\\n.h"', "string"],
    ],
  },
  {
    name: "macro definition, replacement and call retain their distinct captures",
    spans: [
      ["#", "keyword.directive"],
      ["define", "keyword.directive.define"],
      [" "],
      ["F", "function.macro"],
      ["(", "punctuation.bracket"],
      ["x", "variable.parameter"],
      [")", "punctuation.bracket"],
      [" "],
      ["x"],
      ["\n"],
      ["int", "type.builtin"],
      [" "],
      ["f", "function"],
      ["(", "punctuation.bracket"],
      [")", "punctuation.bracket"],
      ["{", "punctuation.bracket"],
      ["return", "keyword.return"],
      [" "],
      ["F", "function.call"],
      ["(", "punctuation.bracket"],
      ["1", "number"],
      [")", "punctuation.bracket"],
      [";", "punctuation.delimiter"],
      ["}", "punctuation.bracket"],
    ],
  },
  {
    name: "all replacement names stay neutral even in call and member syntax",
    checkFrom: "apply(value)",
    spans: [
      ["#define M(apply, value) "],
      ["apply"],
      ["(", "punctuation.bracket"],
      ["value"],
      [")", "punctuation.bracket"],
      [" + "],
      ["use"],
      ["(", "punctuation.bracket"],
      ["int name"],
      [",", "punctuation.delimiter"],
      [" obj"],
      [".", "punctuation.delimiter"],
      ["field"],
      [",", "punctuation.delimiter"],
      [" "],
      ["value"],
      [" + "],
      ["1e+", "number"],
      [")", "punctuation.bracket"],
    ],
  },
  {
    name: "keywords and names in a do while replacement have no captures",
    checkFrom: "do {",
    spans: [
      ["#define M(x) "],
      ["do "],
      ["{", "punctuation.bracket"],
      [" if "],
      ["(", "punctuation.bracket"],
      ["x"],
      [")", "punctuation.bracket"],
      [" break"],
      [";", "punctuation.delimiter"],
      [" "],
      ["}", "punctuation.bracket"],
      [" while "],
      ["(", "punctuation.bracket"],
      ["0", "number"],
      [")", "punctuation.bracket"],
    ],
  },
  {
    name: "conditional directive and included header keep their source ranges",
    spans: [
      ["#", "keyword.directive"],
      ["ifdef", "keyword.directive"],
      [" "],
      ["F", "constant.macro"],
      ["\n"],
      ["#", "keyword.directive"],
      ["include", "keyword.import"],
      [" "],
      ["<a.h>", "string"],
      ["\n"],
      ["#", "keyword.directive"],
      ["endif", "keyword.directive"],
    ],
  },
  {
    name: "the atomic keyword keeps its qualifier or type capture across a directive",
    spans: [
      ["_Atomic", "keyword.modifier"],
      [" "],
      ["int", "type.builtin"],
      [" "],
      ["a", "variable"],
      [";", "punctuation.delimiter"],
      ["\n"],
      ["_Atomic", "keyword.type"],
      ["\n"],
      ["#", "keyword.directive"],
      ["define", "keyword.directive.define"],
      [" "],
      ["N", "constant.macro"],
      ["\n"],
      ["(", "punctuation.bracket"],
      ["int", "type.builtin"],
      [")", "punctuation.bracket"],
      [" "],
      ["b", "variable"],
      [";", "punctuation.delimiter"],
    ],
  },
  {
    name: "a complete literal and comment keep their captures in an incomplete declaration",
    checkFrom: '"x"',
    spans: [
      ["char *s = "],
      ['"', "punctuation.delimiter"],
      ["x", "string"],
      ['"', "punctuation.delimiter"],
      [" "],
      ["/* gap */", "comment"],
    ],
  },
];

for (const { name, spans, checkFrom } of samples) {
  test(name, () => {
    const file = join(directory, "sample.c");
    const source = spans.map(([text]) => text).join("");
    writeFileSync(file, `${source}\n`);
    const result = spawnSync(
      process.execPath,
      [
        "scripts/tree-sitter.js",
        "highlight",
        "--grammar-path",
        ".",
        "--config-path",
        join(directory, "config.json"),
        "--captures-path",
        join(directory, "captures.txt"),
        "--check",
        "--html",
        "--layout",
        "fragment",
        "--style",
        "classes",
        file,
      ],
      { encoding: "utf8" },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const code = result.stdout
      .split("<pre><code>")[1]
      ?.split("</code></pre>")[0];
    assert.notEqual(code, undefined, result.stdout);
    const actual = [];
    const stack = [];
    for (const [, style, close, text] of code.matchAll(
      /<span class='([^']*)'>|(<[/]span>)|([^<]+)/g,
    )) {
      if (style !== undefined) stack.push(style.replaceAll(" ", "."));
      else if (close) assert.notEqual(stack.pop(), undefined);
      else {
        const decoded = text
          .replaceAll("&lt;", "<")
          .replaceAll("&gt;", ">")
          .replaceAll("&quot;", '"')
          .replaceAll("&#39;", "'")
          .replaceAll("&amp;", "&");
        for (const char of decoded) actual.push([char, stack.at(-1) ?? ""]);
      }
    }
    const text = actual.map(([char]) => char).join("");
    assert.equal(text.replace(/\n$/, ""), source);
    const start = checkFrom === undefined ? 0 : source.indexOf(checkFrom);
    assert.ok(start >= 0);
    const expected = spans.flatMap(([text, scope]) =>
      [...text].map((char) => [char, scope ?? ""]),
    );
    assert.deepEqual(actual.slice(start, source.length), expected.slice(start));
  });
}

test("comment and escape captures end at leaf boundaries", () => {
  const root = createParser().parse(
    '/* x */ char *s = "\\101\\x41\\n"; //ok',
  ).rootNode;
  assert.equal(root.hasError, false);
  assert.deepEqual(
    highlightQuery
      .captures(root)
      .filter(({ name }) => name === "comment" || name === "string.escape")
      .map(({ node, name }) => [node.childCount, node.text, name]),
    [
      [0, "/*", "comment"],
      [0, " x ", "comment"],
      [0, "*/", "comment"],
      [0, "\\", "string.escape"],
      [0, "101", "string.escape"],
      [0, "\\x", "string.escape"],
      [0, "41", "string.escape"],
      [0, "\\n", "string.escape"],
      [0, "//", "comment"],
      [0, "ok", "comment"],
    ],
  );
});
