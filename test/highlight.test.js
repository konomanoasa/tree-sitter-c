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
before(() => {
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

test("an old-style function definition does not color parameters of its return type as its own names", () => {
  const source =
    "int f(arg) int arg; {return arg;} int (*g(x))(T) int x; {return 0;} int h(U);";
  const query = new Parser.Query(
    C,
    readFileSync("queries/highlights.scm", "utf8"),
  );
  const names = query
    .captures(createParser().parse(source).rootNode)
    .filter((capture) => capture.name === "variable.parameter")
    .map((capture) => capture.node.text);
  assert.ok(names.includes("arg"));
  assert.equal(names.includes("T"), false);
  assert.equal(names.includes("U"), false);
});

test("floating significands have the same leaf captures inside and outside a macro", () => {
  const root = createParser().parse(
    "#define N 1.25\ndouble x=1\\\n.25;",
  ).rootNode;
  const query = new Parser.Query(
    C,
    readFileSync("queries/highlights.scm", "utf8"),
  );
  const numbers = query
    .captures(root)
    .filter(({ name }) => name === "number" || name === "number.float")
    .map(({ name, node }) => [name, node.type, node.text]);
  assert.deepEqual(numbers, [
    ["number.float", "significand_digits", "1"],
    ["number.float", "decimal_point", "."],
    ["number.float", "significand_digits", "25"],
    ["number.float", "significand_digits", "1"],
    ["number.float", "line_splice", "\\\n"],
    ["number.float", "decimal_point", "."],
    ["number.float", "significand_digits", "25"],
  ]);
});

const samples = [
  {
    name: "only recognized stringification and paste operators receive operator captures",
    checkFrom: "#x",
    spans: [
      ["#define F(x) "],
      ["#", "operator"],
      ["x", "variable.parameter"],
      [" #y "],
      ["##", "operator"],
      [" abc ##"],
    ],
  },
  {
    name: "number parts keep their numeric captures and only a sign outside a literal is an operator",
    checkFrom: "F(",
    spans: [
      ["int f(){return "],
      ["F", "function.call"],
      ["(", "punctuation.bracket"],
      [",", "punctuation.delimiter"],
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
    name: "offsetof colors a definite member and preserves the neutral first name in an ambiguous designator",
    checkFrom: "offsetof",
    spans: [
      ["int f(){return "],
      ["offsetof", "function.call"],
      ["(", "punctuation.bracket"],
      ["struct", "keyword.type"],
      [" "],
      ["S", "type"],
      [",", "punctuation.delimiter"],
      [" "],
      ["x", "property"],
      [")", "punctuation.bracket"],
      ["+", "operator"],
      ["offsetof", "function.call"],
      ["(", "punctuation.bracket"],
      ["T"],
      [",", "punctuation.delimiter"],
      [" "],
      ["a"],
      [".", "operator"],
      ["x", "property"],
      [")", "punctuation.bracket"],
      [";", "punctuation.delimiter"],
      ["}", "punctuation.bracket"],
    ],
  },
  {
    name: "unresolved names stay neutral beside a known va_arg type and operators",
    checkFrom: "va_arg",
    spans: [
      ["void f(){"],
      ["va_arg", "function.call"],
      ["(", "punctuation.bracket"],
      ["ap", "variable"],
      [",", "punctuation.delimiter"],
      [" "],
      ["int", "type.builtin"],
      [")", "punctuation.bracket"],
      [";", "punctuation.delimiter"],
      [" "],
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
    name: "literal escapes have their own capture in macro replacements while quoted header names stay whole",
    spans: [
      ["#", "keyword.directive"],
      ["define", "keyword.directive.define"],
      [" "],
      ["M", "constant.macro"],
      [" "],
      ['u8"a', "string"],
      ["\\n", "string.escape"],
      ["\\x41f", "string.escape"],
      ['g"', "string"],
      [" "],
      ["L'", "character"],
      ["\\123", "string.escape"],
      ["4'", "character"],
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
      [" x\n"],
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
    spans: [["char *s = "], ['"x"', "string"], [" "], ["/* gap */", "comment"]],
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
    assert.equal(actual.map(([char]) => char).join(""), source);
    const start = checkFrom === undefined ? 0 : source.indexOf(checkFrom);
    assert.ok(start >= 0);
    const expected = spans.flatMap(([text, scope]) =>
      [...text].map((char) => [char, scope ?? ""]),
    );
    assert.deepEqual(actual.slice(start), expected.slice(start));
  });
}
