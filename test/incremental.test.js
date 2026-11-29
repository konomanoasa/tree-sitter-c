import assert from "node:assert/strict";
import { test } from "node:test";
import { createParser } from "./support/parser.js";

function point(source, index) {
  const prefix = source.slice(0, index);
  return {
    row: prefix.split("\n").length - 1,
    column: index - prefix.lastIndexOf("\n") - 1,
  };
}

function snapshot(node) {
  return [
    node.type,
    node.isNamed,
    node.isMissing,
    node.startIndex,
    node.endIndex,
    ...node.children.map((child, index) => [
      node.fieldNameForChild(index),
      snapshot(child),
    ]),
  ];
}

function editTree(tree, source, index, oldLength, replacement) {
  const oldEnd = index + oldLength;
  const newEnd = index + replacement.length;
  const updated = source.slice(0, index) + replacement + source.slice(oldEnd);
  tree.edit({
    startIndex: index,
    oldEndIndex: oldEnd,
    newEndIndex: newEnd,
    startPosition: point(source, index),
    oldEndPosition: point(source, oldEnd),
    newEndPosition: point(updated, newEnd),
  });
  return updated;
}

const nestedBranches = "#if BODY\n#if META\n#pragma n\n#endif\n".repeat(70);

const histories = [
  {
    name: "edits to formal parameters and delimiters change only the corresponding replacement readings",
    source: "#define F(x) #x #y #x\n#define LOOP } if (a) return\nint after;\n",
    edits: [
      { from: "F(x)", to: "F(y)", error: false },
      { from: "#x #y #x", to: "#y ## x #y", error: false },
      { from: "F(y)", to: "F (y)", error: false },
      { from: "F (y)", to: "F(y, ...)", error: false },
      { from: "#y ## x", to: "#__VA_ARGS__ ## x", error: false },
      {
        from: "} if (a) return",
        to: "do { if (a) return; } while (0)",
        error: false,
      },
      { from: "(0)", to: "(0);", error: false },
      { from: "{ if", to: "if", error: false },
      { from: "do if", to: "do { if", error: false },
    ],
  },
  {
    name: "edits switch directive operands between direct syntax and preprocessing tokens",
    source:
      '#if defined(X) && N > 1e+\n#line 008 "x.c"\n#pragma STDC FENV_ACCESS ON\n#endif\n',
    edits: [
      { from: "1e+", to: "1e+2", error: false },
      { from: "defined(X)", to: "defined X", error: false },
      { from: "&&", to: "OP", error: false },
      { from: "008", to: "NUMBER", error: false },
      { from: "NUMBER", to: "001", error: false },
      { from: "ON\n", to: "ON extra\n", error: false },
      { from: "ON extra", to: "DEFAULT", error: false },
    ],
  },
  {
    name: "editing separators, nested parentheses and closing delimiters switches between calls and macro candidates",
    source: "int f(){return F(a, b);} int after;",
    edits: [
      { from: "a, b", to: ",", error: false },
      { from: "F(,)", to: "(F)(,)", error: true },
      { from: "(F)(,)", to: "F(x+1,int)", error: false },
      { from: "int)", to: "1e+)", error: false },
      { from: "1e+)", to: "1e+2)", error: false },
      { from: "F(x+1,1e+2)", to: "F(a[1,2],int)", error: false },
      { from: "[1,2]", to: "[(1,2)]", error: false },
      { from: "int)", to: "int", error: true },
      { from: "int;", to: "int);", error: false },
    ],
  },
  {
    name: "editing a sibling variadic branch preserves the parent of a nested conditional after an ellipsis",
    source:
      "int f(int a,\n#if X\n...\n#if Y\nint y\n#endif\n#else\nint b\n#endif\n);",
    edits: [
      { from: "int b\n", to: "int b\n#if Z\n...\n#endif\n", error: false },
      { from: "int b\n#if Z\n...\n#endif\n", to: "int b\n", error: false },
    ],
  },
  {
    name: "editing the end of a number reclassifies its digits, exponent and suffix across splices",
    source: "int a=0xF\\\nF; int b=2e-3F;",
    edits: [
      { from: "F;", to: "Fp+2L;", error: false },
      { from: "p+2L", to: "ULL", error: false },
      { from: "ULL", to: "uLx", error: true },
      { from: "uLx", to: "uL", error: false },
      { from: "2e-3F", to: "2e-3 F", error: true },
      { from: "2e-3 F", to: "2e\\\n-3F", error: false },
      { from: "2e\\\n-3F", to: "2-3", error: false },
    ],
  },
  {
    name: "edits to a significand move the point, change the radix and preserve separate numeric tokens",
    source: "double x=1.25e2; int after;",
    edits: [
      { from: "1.25", to: ".25", error: false },
      { from: ".25", to: "2.", error: false },
      { from: "2.e2", to: "2.\\\n25e2", error: false },
      { from: "\\\n25e2", to: "\\\n 25e2", error: true },
      { from: "2.\\\n 25e2", to: "0x2.\\\nEfp2", error: false },
      { from: "0x2", to: "0x", error: false },
      { from: "p2", to: "p", error: true },
      { from: "p;", to: "p-2;", error: false },
    ],
  },
  {
    name: "conditional operands switch between sizeof and alignment expression syntax after edits",
    source: "int a=sizeof(\n#if A\nint\n#else\nx=4\n#endif\n);",
    edits: [
      { from: "x=4", to: "T[n]", error: false },
      { from: "int a=sizeof(", to: "_Alignas(", error: false },
      { from: ");", to: ") int a;", error: false },
      { from: "T[n]", to: "x=4", error: true },
      { from: "x=4", to: "2+2", error: false },
    ],
  },
  {
    name: "changing an offsetof type or callee reclassifies the member designator and preserves the following declaration",
    source: "int n=offsetof(struct S, a[1].x); int after;",
    edits: [
      { from: "struct S", to: "T", error: false },
      { from: "offsetof(", to: "(offsetof)(", error: false },
      { from: "T", to: "struct S", error: true },
      { from: "(offsetof)(", to: "offsetof(", error: false },
      { from: ".x)", to: ".x", error: true },
      { from: ".x;", to: ".x);", error: false },
    ],
  },
  {
    name: "edits switch name-dependent syntax between shared, type-only and expression-only structures",
    source:
      "void f(){T*p; int x=va_arg(ap,T); x=sizeof(T[n]); x=(T)*p;} int h(int (T));",
    edits: [
      { from: "T*p;", to: "T*p+n;", error: false },
      { from: "T*p+n;", to: "T p;", error: false },
      { from: "T p;", to: "T*p;", error: false },
      { from: "ap,T", to: "ap,const T *", error: false },
      { from: "ap,const T *", to: "ap,t+1", error: false },
      { from: "ap,t+1", to: "ap,T", error: false },
      { from: "sizeof(T[n])", to: "sizeof(T[])", error: false },
      { from: "sizeof(T[])", to: "sizeof(T[n])", error: false },
      { from: "(T)*p", to: "(T)p", error: false },
      { from: "(T)p", to: "(T)*p", error: false },
      { from: "int (T)", to: "int (*T)", error: false },
      { from: "int (*T)", to: "int (T)", error: false },
    ],
  },
  {
    name: "edits at the end of a long question mark run switch a trigraph between text and an escape",
    source: `int x = "${"?".repeat(514)}/n";`,
    edits: [
      { from: "/n", to: "=n", error: false },
      { from: "???=n", to: "??/t", error: false },
      { from: '"????', to: '"??/n', error: false },
    ],
  },
  {
    name: "edits to literal prefixes, escape lengths and closing quotes agree with fresh parses",
    source: "#define M u8\"a\\1234\\x41z\"\nint c=L'\\n';",
    edits: [
      { from: "\\1234", to: "\\18", error: false },
      { from: "\\x41", to: "\\x", error: true },
      { from: "\\xz", to: "\\x4\\\n1z", error: false },
      { from: 'u8"', to: 'u\\\n8\\\n"', error: false },
      { from: 'z"', to: "z", error: true },
      { from: "z\nint", to: 'z"\nint', error: false },
      { from: "'\\n'", to: "'n'", error: false },
    ],
  },
  {
    name: "edits to a later branch switch between identifier and parameter type lists",
    source: "int f(a,\n#if A\nb\n#else\nc\n#endif\n);",
    edits: [
      { from: "c\n#endif", to: "int c\n#endif", error: false },
      { from: "int c\n#endif", to: "c\n#endif", error: false },
      { from: "a,\n", to: "a,,\n", error: true },
      { from: "a,,\n", to: "a,\n", error: false },
    ],
  },
  {
    name: "an edit beyond the first nested openers changes the ownership of the entire section",
    source: `void f(){if(x)\n${nestedBranches};\n${"#endif\n".repeat(70)}g();}`,
    edits: [
      { from: ";\n#endif", to: "#pragma tail\n#endif", error: false },
      { from: "#pragma tail", to: "h();", error: false },
      { from: "#pragma n", to: "k();", error: true },
      { from: "h();", to: "#pragma tail", error: false },
    ],
  },
  {
    name: "adding and removing a statement in a nested branch changes the containing if field",
    source:
      "void f(){if(x)\n#if A\n#if B\n#pragma p\n#endif\n#else\n#pragma q\n#endif\ng();}",
    edits: [
      { from: "#pragma q", to: ";", error: false },
      { from: ";\n#endif\ng", to: "#pragma q\n#endif\ng", error: false },
      { from: "#pragma p", to: "h();", error: false },
      { from: "h();", to: "#pragma p", error: false },
    ],
  },
  {
    name: "editing a projected separator breaks and repairs all conditional paths",
    source: "int a[] = {1\n#if A\n2\n#else\n,3\n#endif\n};",
    edits: [
      { from: ",3", to: "3", error: true },
      { from: "1\n", to: "1,\n", error: false },
      { from: "2\n", to: ",2\n", error: false },
      { from: "3\n", to: ",3\n", error: true },
      { from: "1,\n", to: "1\n", error: false },
    ],
  },
  {
    name: "paired and repeated line endings change whether a splice joins a macro name to its parameters",
    source: "#define F\\\n\r(x) x\nint n;\n",
    edits: [
      { from: "\n\r(", to: "\n\n(", error: true },
      { from: "\n\n(", to: "\r\n(", error: false },
      { from: "\r\n(", to: "\n\r(", error: false },
    ],
  },
  {
    name: "the same conditional range switches between a return value and complete statements",
    source: "int f(void){return\n#if V\n1\n#else\n2\n#endif\n;}",
    edits: [
      {
        from: "return\n#if V\n1\n#else\n2",
        to: "\n#if V\nreturn 1;\n#else\nreturn 2;",
        error: false,
      },
      {
        from: "\n#if V\nreturn 1;\n#else\nreturn 2;",
        to: "return\n#if V\n1\n#else\n2",
        error: false,
      },
    ],
  },
  {
    name: "adding and removing a star moves a conditional qualifier into the pointer",
    source: "int\n#if V\nconst\n#endif\na;",
    edits: [
      { from: "int\n", to: "int *\n", error: false },
      { from: "int *\n", to: "int\n", error: false },
    ],
  },
  {
    name: "moving an ellipsis across the end of a conditional changes its owner",
    source: "int f(int n\n#if V\n, ...\n#endif\n);",
    edits: [
      { from: ", ...\n#endif\n", to: ",\n#endif\n...", error: false },
      { from: ",\n#endif\n...", to: ", ...\n#endif\n", error: false },
    ],
  },
  {
    name: "editing an else moves the intervening control line between its owners",
    source: "void f(){if(a) f();\n#pragma note\nelse g();}",
    edits: [
      { from: "else g()", to: "g()", error: false },
      { from: "note\ng()", to: "note\nelse g()", error: false },
    ],
  },
  {
    name: "removing and restoring separation repairs an object-like macro",
    source: "#define N +1\nint n;\n",
    edits: [
      { from: "N +", to: "N+", error: true },
      { from: "N+", to: "N/**/+", error: false },
    ],
  },
  {
    name: "editing the tail of an include switches between a header name and a token list",
    source: "#include <a.h>\nint n;\n",
    edits: [
      { from: "<a.h>", to: "<a.h> EMPTY", error: false },
      { from: "<a.h> EMPTY", to: "<a.h>", error: false },
    ],
  },
  {
    name: "macro adjacency and directive termination change after edits",
    source: "#define F(x) x\nint y;\n",
    edits: [
      { from: "F(", to: "F (", error: false },
      { from: "F (", to: "F(", error: false },
      { from: "x\nint", to: "x int", error: false },
      { from: "x int", to: "x\nint", error: false },
    ],
  },
  {
    name: "a conditional section regains its closing directive after repair",
    source: "#if A\nint x;\n#else\nint y;\n#endif\n",
    edits: [
      { from: "#endif", to: "", error: true },
      { from: "y;\n\n", to: "y;\n#endif\n", error: false },
    ],
  },
  {
    name: "deleting and restoring a declarator parenthesis repairs the pointer binding",
    source: "int (*f)(int);\n",
    edits: [
      { from: "f)", to: "f", error: true },
      { from: "f(", to: "f)(", error: false },
    ],
  },
  {
    name: "an edit across a comment switches the atomic keyword to a type specifier",
    source: "_Atomic /* gap */ int x;\n",
    edits: [
      { from: "int x", to: "(int) x", error: false },
      { from: "(int) x", to: "int x", error: false },
    ],
  },
  {
    name: "edits after a directive and pragma switch the atomic type and qualifier",
    source: '_Atomic\n#define N 1\n_Pragma("note") (int) x;',
    edits: [
      { from: "(int)", to: "int", error: false },
      {
        from: '1\n_Pragma("note") int',
        to: '2\n_Pragma("note") (int)',
        error: false,
      },
    ],
  },
];

for (const history of histories) {
  test(history.name, () => {
    const parser = createParser();
    const reference = createParser();
    let source = history.source;
    let tree = parser.parse(source);
    assert.equal(tree.rootNode.hasError, false);
    for (const edit of history.edits) {
      const index = source.indexOf(edit.from);
      assert.notEqual(index, -1);
      source = editTree(tree, source, index, edit.from.length, edit.to);
      tree = parser.parse(source, tree);
      const fresh = reference.parse(source);
      assert.equal(fresh.rootNode.hasError, edit.error, source);
      assert.equal(tree.rootNode.hasError, edit.error, source);
      const expected = snapshot(fresh.rootNode);
      assert.deepEqual(snapshot(reference.parse(source).rootNode), expected);
      if (!edit.error) assert.deepEqual(snapshot(tree.rootNode), expected);
    }
  });
}

test("edits to adjacent macro names preserve definition kinds and match fresh parses", () => {
  const macroCount = 12;
  const editCount = 48;
  const seed = 17;
  const gaps = ["", " ", "/**/", "\\\n"];
  const names = Array.from({ length: macroCount }, (_, i) => `M${i}`);
  const gapIndices = names.map(() => 0);
  let source = names.map((name) => `#define ${name}(x) x\n`).join("");
  const parser = createParser();
  const reference = createParser();
  let tree = parser.parse(source);
  let random = seed;
  for (let step = 0; step < editCount; step++) {
    random = (Math.imul(1664525, random) + 1013904223) >>> 0;
    const index = (random >>> 16) % macroCount;
    const name = names[index];
    const previous = gapIndices[index];
    const next = (previous + 1 + (random % (gaps.length - 1))) % gaps.length;
    const prefix = `#define ${name}`;
    const start = source.indexOf(`${prefix}${gaps[previous]}(`);
    assert.notEqual(start, -1, name);
    source = editTree(
      tree,
      source,
      start + prefix.length,
      gaps[previous].length,
      gaps[next],
    );
    tree = parser.parse(source, tree);
    gapIndices[index] = next;
    const fresh = reference.parse(source);
    assert.equal(tree.rootNode.hasError, false, `edit ${step}`);
    assert.deepEqual(
      snapshot(tree.rootNode),
      snapshot(fresh.rootNode),
      `edit ${step}`,
    );
    for (const [i, definition] of tree.rootNode.namedChildren.entries()) {
      const gap = gaps[gapIndices[i]];
      assert.equal(
        Boolean(definition.childForFieldName("parameters")),
        gap === "" || gap === "\\\n",
        names[i],
      );
    }
    assert.equal(tree.rootNode.namedChildCount, macroCount);
  }
});
