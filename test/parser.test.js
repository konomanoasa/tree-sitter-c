import assert from "node:assert/strict";
import { test } from "node:test";
import { createParser } from "./support/parser.js";

function conditionalSource(depth) {
  return (
    "#if X\n".repeat(depth) +
    "int z;\n" +
    "#else\nint b;\n#endif\n".repeat(depth)
  );
}

const deepestLimit = 512;

test("C17 numbers retain their prefix, significand, exponent and suffix within a single preprocessing token", () => {
  const parser = createParser();
  for (const [source, expected] of Object.entries({
    "0XefULL": [
      ["base_prefix", "0X"],
      ["integer_digits", "ef"],
      ["integer_suffix", "ULL"],
    ],
    "077lu": [
      ["integer_digits", "077"],
      ["integer_suffix", "lu"],
    ],
    ".08F": [
      ["significand", ".08"],
      ["floating_suffix", "F"],
    ],
    "2E-03l": [
      ["significand", "2"],
      ["exponent_marker", "E"],
      ["exponent_sign", "-"],
      ["exponent_digits", "03"],
      ["floating_suffix", "l"],
    ],
    "0x1.fp+2L": [
      ["base_prefix", "0x"],
      ["significand", "1.f"],
      ["exponent_marker", "p"],
      ["exponent_sign", "+"],
      ["exponent_digits", "2"],
      ["floating_suffix", "L"],
    ],
    "0\\\nxA??/\nP\\\n1\\\n2": [
      ["base_prefix", "0\\\nx"],
      ["significand", "A"],
      ["line_splice", "??/\n"],
      ["exponent_marker", "P"],
      ["line_splice", "\\\n"],
      ["exponent_digits", "1\\\n2"],
    ],
  })) {
    const root = parser.parse(`int v=-${source};`).rootNode;
    assert.equal(root.hasError, false, source);
    const [literal] = root.descendantsOfType([
      "integer_constant",
      "floating_constant",
    ]);
    assert.equal(literal.text, source);
    const [unary] = root.descendantsOfType("unary_expression");
    assert.equal(unary.childForFieldName("operator")?.text, "-");
    assert.equal(unary.childForFieldName("operand")?.text, source);
    assert.deepEqual(
      literal.namedChildren
        .flatMap((n) => (n.type === "exponent" ? n.namedChildren : [n]))
        .map((n) => [n.type, n.text]),
      expected,
    );
  }
  for (const source of [
    "0x",
    "08",
    "1e+",
    "0x1.f",
    "0xE+1",
    "1lL",
    "1f",
    "1e2FF",
    ".1e+",
    "1.2.3",
    "0x.p0",
  ]) {
    const root = parser.parse(`int a=${source}; int after;`).rootNode;
    assert.ok(root.hasError, source);
    assert.equal(root.lastNamedChild?.text, "int after;");
    const directive = parser.parse(`#define N ${source}\n`).rootNode;
    assert.equal(directive.hasError, false, source);
    assert.deepEqual(
      directive.descendantsOfType("pp_number").map((n) => n.text),
      [source],
    );
  }
});

test("a significand owns its digit runs, decimal point and intervening line splices", () => {
  const parser = createParser();
  const digits = (text) => ["significand_digits", text];
  const point = ["decimal_point", "."];
  for (const [source, expected] of Object.entries({
    "1.25e-3": [digits("1"), point, digits("25")],
    ".08F": [point, digits("08")],
    "1.\\\nF": [digits("1"), point],
    "2E-03l": [digits("2")],
    "0x1.fp+2L": [digits("1"), point, digits("f")],
    "0X\\\n.??/\nEfP0": [point, ["line_splice", "??/\n"], digits("Ef")],
    "12\\\n.3\\\n4": [
      digits("12"),
      ["line_splice", "\\\n"],
      point,
      digits("3\\\n4"),
    ],
  })) {
    const root = parser.parse(`double x=${source};`).rootNode;
    assert.equal(root.hasError, false, source);
    const [significand] = root.descendantsOfType("significand");
    assert.deepEqual(
      significand.children.map((leaf) => [leaf.type, leaf.text]),
      expected,
      source,
    );
    assert.equal(
      significand.text,
      expected.map(([, text]) => text).join(""),
      source,
    );
  }
  for (const source of ["1. 25e1", "1./**/25e1", "1.\\\n 25e1"]) {
    const root = parser.parse(`int a=${source}; int after;`).rootNode;
    assert.ok(root.hasError, source);
    assert.equal(root.lastNamedChild?.text, "int after;");
    assert.deepEqual(
      root.descendantsOfType("significand").map((n) => n.text),
      ["1.", "25"],
      source,
    );
  }
});

test("macro candidates preserve empty preprocessing arguments and complete expressions at their exact boundaries", () => {
  const p = createParser();
  for (const [source, slots] of Object.entries({
    "F(,)": ["", ""],
    "F(, int,)": ["", "int", ""],
    "F(x+1, int)": ["x+1", "int"],
    "F((x,y),,)": ["(x,y)", "", ""],
    "F(a[1,2],int)": ["a[1", "2]", "int"],
    "F({1,2},)": ["{1", "2}", ""],
    "F(_Atomic(int), int)": ["_Atomic(int)", "int"],
    "F(G((p), x), int)": ["G((p), x)", "int"],
    "F((a)+G((p),int), a ? b)": ["(a)+G((p),int)", "a ? b"],
    "F(({1;2;}),int)": ["({1;2;})", "int"],
    "F(,\n x;\n)": ["", "x;"],
    'F("),",G(1,2),@)': ['"),"', "G(1,2)", "@"],
    "offsetof(struct S, )": ["struct S", ""],
  })) {
    const root = p.parse(`int f(){return ${source};}`).rootNode;
    assert.equal(root.hasError, false, source);
    const [candidate] = root.descendantsOfType("macro_invocation_candidate");
    assert.ok(candidate, source);
    const args = candidate.childForFieldName("arguments");
    assert.ok(args);
    const found = [""];
    for (const child of args.children) {
      if (child.type === ",") found.push("");
      else found[found.length - 1] = child.text;
    }
    assert.deepEqual(found, slots, source);
    if (slots.includes("x+1"))
      assert.equal(
        args.firstNamedChild?.firstNamedChild?.type,
        "additive_expression",
      );
    if (slots.includes("G((p), x)"))
      assert.equal(
        args.firstNamedChild?.firstNamedChild?.type,
        "postfix_expression",
      );
  }
  for (const n of [
    "09",
    "1e+",
    "0x",
    "0x1p",
    "0x0e+1",
    "1lL",
    "0x\\\nG",
    ".1e+",
    "1.2.3",
  ]) {
    const root = p.parse(`int a=F(${n});`).rootNode;
    assert.equal(root.hasError, false, n);
    assert.deepEqual(
      root.descendantsOfType("pp_number").map((t) => [t.text, t.childCount]),
      [[n, 0]],
    );
  }
  for (const source of [
    "int x=F(a+b);",
    "int x=F(a[1,2]);",
    "int x=F(G(s.x+(y)), a[1,2]);",
    "int x=va_arg(ap,int);",
  ]) {
    const root = p.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    assert.equal(
      root.descendantsOfType("macro_invocation_candidate").length,
      0,
      source,
    );
  }
  for (const expr of ["(*fp)(,)", "F(,", "F((x,)", "F(1 + G(,"]) {
    const root = p.parse(`int f(){return ${expr};} int after;`).rootNode;
    assert.equal(root.hasError, true, expr);
    assert.equal(root.lastNamedChild?.text, "int after;", expr);
  }
  for (const source of ["F(,", "F((x,)", "F(/*", "F(,\n"]) {
    const root = p.parse(source).rootNode;
    assert.equal(root.hasError, true, source);
    assert.equal(root.endIndex, source.length, source);
  }
  assert.equal(
    p.parse("#define F(a,b)\nF(,)\nint after;").rootNode.hasError,
    false,
  );
});

test("nested direct calls preserve the innermost argument boundaries and stop at a sibling", () => {
  const parser = createParser();
  const depth = 128;
  for (const [inner, candidates] of Object.entries({
    "a[0]": ["G(,)"],
    "H(,)": ["H(,)", "G(,)"],
    "H(x, int)": ["H(x, int)", "G(,)"],
  })) {
    const source = `int v=F(${"F(".repeat(depth)}${inner}${")".repeat(depth)}, G(,));`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, inner);
    assert.deepEqual(
      root
        .descendantsOfType("macro_invocation_candidate")
        .map((node) => node.text),
      candidates,
    );
    assert.equal(
      root
        .descendantsOfType("postfix_expression")
        .filter((node) => node.childForFieldName("base")?.text === "F").length,
      depth + 1,
    );
  }
});

test("parameter lists own ambiguous conditional groups and each variadic branch owns its following groups", () => {
  const p = createParser();
  for (const [source, nested, parent] of [
    [
      "int f(p,\n#if A\np p\n#endif\n#if B\n#else\n#if D\n#else\n#if C\np\n#endif\np p\n#endif\n#endif\n){}",
      "C",
      "parameter_list",
    ],
    [
      "int f(\n#if C\nconst\n#else\nvolatile\n#endif\n int n);",
      "C",
      "declaration_specifiers",
    ],
    ...["", "\n#if Z\n...\n#endif"].map((extra) => [
      `int f(int a,\n#if X\n...\n#if Y\nint y\n#endif\n#else\nint b${extra}\n#endif\n);`,
      "Y",
      "if_group",
    ]),
  ]) {
    const root = p.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const section = root
      .descendantsOfType("if_section")
      .find((n) => n.text.startsWith(`#if ${nested}\n`));
    assert.equal(section?.parent?.type, parent, source);
  }
});

test("direct va_arg calls distinguish type names, expressions and operands with both readings", () => {
  const parser = createParser();
  for (const [argument, type] of [
    ["int", "type_name"],
    ["struct S *", "type_name"],
    ["T *", "type_name"],
    ["T", "type_or_expression"],
    ["T[n]", "type_or_expression"],
    ["T(U *p)", "type_or_expression"],
    ["n + 1", "additive_expression"],
  ]) {
    const source = `#include <stdarg.h>\nint f(){return va_arg(state->ap, ${argument});}`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [call] = root.descendantsOfType("postfix_expression");
    const args = call.childForFieldName("arguments");
    assert.equal(call.childForFieldName("base")?.text, "va_arg");
    assert.equal(args?.firstNamedChild?.text, "state->ap");
    assert.equal(args?.lastNamedChild?.type, type, source);
    assert.equal(args?.lastNamedChild?.text, argument);
  }
  for (const source of [
    "int va_arg; int (va_arg)(int, int);",
    "#define va_arg(ap, t) replacement\nint x=va_arg(1, 2);",
    "struct S { int va_arg; }; int f(struct S s){return s.va_arg;}",
    "int f(va_arg, x) int va_arg, x; {return va_arg;}",
    "int f(){return va_\\\narg/**/(ap, const int *);}",
  ])
    assert.equal(parser.parse(source).rootNode.hasError, false, source);
});

test("alignment and offset calls retain the type, member or expression readings supported by their arguments", () => {
  const parser = createParser();
  for (const [expression, expected] of Object.entries({
    "alignof(int)": ["type_name"],
    "alignof(T)": ["type_or_expression"],
    "alignof(n + 1)": ["additive_expression"],
    "offsetof(struct S, a[i].x)": ["type_name", "member_designator"],
    "offsetof(T, a[i].x)": [
      "type_or_expression",
      "member_designator_or_expression",
    ],
    "offsetof(T, x + 1)": ["primary_expression", "additive_expression"],
    "p->offsetof(T, x)": ["primary_expression", "primary_expression"],
  })) {
    const root = parser.parse(`int f(){return ${expression};}`).rootNode;
    assert.equal(root.hasError, false, expression);
    const [args] = root.descendantsOfType("argument_expression_list");
    assert.ok(args, expression);
    assert.deepEqual(
      args.namedChildren.map((child) => child.type),
      expected,
      expression,
    );
    if (expression.includes("a[i]")) {
      const member = args.lastNamedChild;
      assert.ok(member, expression);
      assert.deepEqual(
        member.childrenForFieldName("index").map((n) => n.text),
        ["i"],
      );
      assert.deepEqual(
        member.childrenForFieldName("member").map((n) => n.text),
        expected[1] === "member_designator" ? ["a", "x"] : ["x"],
      );
    }
  }
  for (const source of [
    "int f(alignof, offsetof) int alignof, offsetof; {return alignof + offsetof;}",
    "#define offsetof(a,b) a\nint v=offse\\\ntof(struct S, x);",
  ])
    assert.equal(parser.parse(source).rootNode.hasError, false, source);
});

test("incomplete type arguments and indirect calls with a type recover at the following declaration", () => {
  const parser = createParser();
  for (const expression of [
    "va_arg(ap, int",
    "(va_arg)(ap, int)",
    "(offsetof)(struct S, )",
    "(alignof)(int)",
  ]) {
    const root = parser.parse(
      `void f(){return ${expression};} int after;`,
    ).rootNode;
    assert.equal(root.hasError, true, expression);
    assert.equal(root.lastNamedChild?.text, "int after;", expression);
    assert.equal(root.lastNamedChild?.hasError, false, expression);
  }
});

test("type-dependent readings preserve only the ambiguity allowed by the surrounding syntax", () => {
  const parser = createParser();
  for (const [source, kind, spelling] of [
    ["void f(){T *p;}", "declaration_or_expression", "T *p"],
    ["void f(){for(T(*p)[n];;){}}", "declaration_or_expression", "T(*p)[n]"],
    ["void f(){T *(p)(T);}", "declaration_or_expression", "T *(p)(T)"],
    ["void f(){if(n) T*p;}", "multiplicative_expression", "T*p"],
    ["void f(){T*p+n; T x;}", "declaration", "T x;"],
    ["int v=(T)*p;", "cast_or_expression", "(T)*p"],
    ["int v=(T)(x,y);", "cast_or_expression", "(T)(x,y)"],
    ["int v=(T)x;", "cast_expression", "(T)x"],
    ["int v=(int)*p;", "cast_expression", "(int)*p"],
    ["int v=sizeof(T[n]);", "type_or_expression", "T[n]"],
    ["_Alignas(T) int v;", "type_or_expression", "T"],
    ["int v=_Alignof(T);", "type_name", "T"],
    ["int f(T, U);", "parameter_identifiers", "T, U"],
    ["int f(int (T));", "named_or_abstract_declarator", "(T)"],
    ["int f(const T);", "typedef_name", "T"],
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    assert.ok(
      root.descendantsOfType(kind).some((node) => node.text === spelling),
      source,
    );
  }
  for (const source of [
    "int v=(T);",
    "int v=(T)++x;",
    "int v=(T)(x)=y;",
    "int v=sizeof(n+1);",
    "void f(){g(); g(a,b);}",
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    assert.equal(
      root.descendantsOfType([
        "declaration_or_expression",
        "cast_or_expression",
        "type_or_expression",
      ]).length,
      0,
      source,
    );
  }
});

test("string and character escapes accept only C17 universal character names", () => {
  const parser = createParser();
  for (const [spelling, accepted] of [
    ["\\u0024", true],
    ["\\u0040", true],
    ["\\u0060", true],
    ["\\u00a", false],
    ["\\u009f", false],
    ["\\u00a0", true],
    ["\\uD7FF", true],
    ["\\uD800", false],
    ["\\uDFFF", false],
    ["\\uE000", true],
    ["\\U0010ffff", true],
    ["\\U00110000", false],
  ]) {
    for (const quote of ['"', "'"]) {
      const source = `int x = U${quote}${spelling}${quote};`;
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, !accepted, source);
      if (accepted)
        assert.deepEqual(
          root.descendantsOfType("escape_sequence").map((node) => node.text),
          [spelling],
        );
    }
  }
});

test("literal leaves retain their physical spellings across escapes, trigraphs and line splices", () => {
  const parser = createParser();
  const questions = "?".repeat(512);
  for (const { literal, type, leaves } of [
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

test("malformed escapes and unterminated literals report errors and recover at the next declaration", () => {
  const parser = createParser();
  for (const literal of [
    '"\\8"',
    '"\\x"',
    '"\\q"',
    "''",
    "'\\\n'",
    '"a\nb"',
    '"a\\',
  ]) {
    assert.equal(
      parser.parse(`int x = ${literal};`).rootNode.hasError,
      true,
      literal,
    );
  }
  for (const head of ['int x = "open', "#define X 'open"]) {
    const root = parser.parse(`${head}\nint next;`).rootNode;
    assert.equal(root.hasError, true);
    assert.ok(
      root
        .descendantsOfType("declaration")
        .some((node) => node.text === "int next;"),
    );
    assert.equal(parser.parse(head).rootNode.hasError, true);
  }
});

test("conditional list separators stay in the branch that spells them", () => {
  const parameters = "int f(int n\n#if V\n,\n#else\n,\n#endif\n...);";
  const cases = [
    [parameters, "parameter_list"],
    [
      "int f(\n#if V\nx,\n#else\ny,\n#endif\nz) int x,y,z; {return z;}",
      "parameter_identifiers",
    ],
    [
      "struct S {int a\n#if V\n,b:3\n#else\n,c:1\n#endif\n;};",
      "struct_declarator_list",
    ],
    [
      "int a=_Generic(1,\n#if V\nint:1,\n#else\nchar:2,\n#endif\ndefault:0);",
      "generic_assoc_list",
    ],
  ];
  const parser = createParser();
  for (const [source, owner] of cases) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [section] = root.descendantsOfType("if_section");
    assert.equal(section.parent?.type, owner);
    for (const branch of section.namedChildren.slice(0, 2)) {
      assert.deepEqual(
        branch.children
          .filter((child) => child.type === ",")
          .map((child) => child.text),
        [","],
      );
    }
    if (source === parameters) {
      const ellipsis = root.descendantForIndex(source.indexOf("..."));
      assert.equal(ellipsis.type, "...");
      assert.equal(ellipsis.parent?.type, "parameter_type_list");
    }
  }
});
test("512 nested conditional sections retain every branch and the full source range", () => {
  const source = conditionalSource(deepestLimit);
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  assert.equal(root.endIndex, source.length);
  assert.equal(root.descendantsOfType("if_section").length, deepestLimit);
  assert.equal(root.descendantsOfType("else_group").length, deepestLimit);
});

test("a conditional separator and trailing directives keep their owners around an ellipsis", () => {
  const parser = createParser();
  const tail =
    "\n#if INNER\n, int b,\n#else\n,\n#endif\n...\n#if NOTE\n#pragma note\n#endif\n";
  for (const [prefix, suffix, owner] of [
    ["int f(int a", ");", "parameter_type_list"],
    ["int f(int a\n#if OUTER\n", "#else\n, int c\n#endif\n);", "if_group"],
  ]) {
    const source = prefix + tail + suffix;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const token = root.descendantForIndex(source.indexOf("..."));
    assert.equal(token.type, "...");
    assert.equal(token.parent?.type, owner);
    assert.equal(token.nextNamedSibling?.type, "if_section");
    assert.equal(token.previousNamedSibling?.type, "parameter_list");
  }
});

test("nested directive-only sections can surround a single branch value", () => {
  const parser = createParser();
  for (const [prefix, value, suffix, expected] of [
    ["void f(){if(x)", "g();", "else h();}", "expression_statement"],
    ["int a[] =", "{1}", ";", "initializer"],
    ["int f(){return", "1", ";}", "primary_expression"],
  ]) {
    const meta = "#if META\n#pragma p\n#endif\n";
    const source = `${prefix}\n#if A\n${meta}${value}\n${meta}#endif\n${suffix}`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [branch] = root.descendantsOfType("if_group");
    assert.deepEqual(
      branch.namedChildren.map((child) => child.type),
      ["pp_tokens", "if_section", expected, "if_section"],
    );
  }
});

test("an else after a directive belongs to the nearest unmatched if across loops and labels", () => {
  for (const tail of ["else h();", "h();"]) {
    const source = `void f(){if(a) while(b) if(c) again: if(d) g();\n#pragma note\n${tail}}`;
    const root = createParser().parse(source).rootNode;
    assert.equal(root.hasError, false);
    const owners = root
      .descendantsOfType("selection_statement")
      .filter((selection) => selection.childForFieldName("alternative"))
      .map((selection) => selection.childForFieldName("condition")?.text);
    assert.deepEqual(owners, tail === "else h();" ? ["d"] : []);
    const [line] = root.descendantsOfType("control_line");
    assert.equal(
      line.parent?.type,
      tail === "else h();" ? "selection_statement" : "compound_statement",
    );
  }
});

test("a directive-only section preserves the fields and token ranges around it", () => {
  const parser = createParser();
  const meta =
    '#if A\n#if B\n#include "endif.h"\n#elif C\n_Pragma("note")\n#else\n/* #endif */\n#endif\n#else\n#pragma note\n#endif\n';
  for (const [prefix, suffix, type, field, expected] of [
    [
      "void f(){if(x)",
      "g(); else h();}",
      "selection_statement",
      "consequence",
      "g();",
    ],
    ["int n = a +", "b;", "additive_expression", "right", "b"],
    ["int f(){return", ";}", "jump_statement", "value", ""],
  ]) {
    const root = parser.parse(`${prefix}\n${meta}${suffix}`).rootNode;
    assert.equal(root.hasError, false);
    const [owner] = root.descendantsOfType(type);
    assert.equal(owner.childForFieldName(field)?.text ?? "", expected);
    const [section] = root.descendantsOfType("if_section");
    assert.equal(section.parent?.type, type);
    assert.equal(section.text, meta);
    assert.equal(section.firstNamedChild?.firstChild?.text, "#");
    const [pragma] = section.descendantsOfType("pragma_operator");
    const [comment] = section.descendantsOfType("comment");
    assert.equal(pragma.parent?.type, "elif_group");
    assert.equal(comment.parent?.type, "else_group");
  }
  for (const [prefix, suffix, error] of [
    ["_Atomic", "(int) n;", false],
    ["int * _Atomic", "(x);", true],
    ["void f(){if(x)", "}", true],
    ["int n = a +", ";", true],
  ])
    assert.equal(
      parser.parse(`${prefix}\n${meta}${suffix}`).rootNode.hasError,
      error,
    );
});

test("a statement in any nested branch makes the whole conditional the consequence", () => {
  const source =
    'void f(){if(x)\n#if A\n_Pragma("note")\n#elif B\n#if C\n;\n#endif\n#endif\ng();}';
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  const [selection] = root.descendantsOfType("selection_statement");
  assert.equal(selection.childForFieldName("consequence")?.type, "if_section");
  assert.equal(selection.nextNamedSibling?.text, "g();");
  const [pragma] = root.descendantsOfType("pragma_operator");
  assert.equal(pragma.parent?.type, "if_group");
});

test("conditional commas require a complete path through each kind of C list", () => {
  const parser = createParser();
  const branch = (a, b) => `\n#if A\n${a}\n#else\n${b}\n#endif\n`;
  for (const [owner, head, first, second, tail, trailing] of [
    ["argument_expression_list", "int f(){return g(", "1", "2", ");}", false],
    ["init_declarator_list", "int ", "*p[1]", "*q[2]", ";", false],
    ["struct_declarator_list", "struct S{int ", "p:1", "q:2", ";};", false],
    ["parameter_list", "int f(", "int p[1]", "int q[2]", ");", false],
    ["initializer_list", "int a[]={", "1", "2", "};", true],
    ["enumerator_list", "enum E{", "A=1", "B=2", "};", true],
    ["generic_assoc_list", "int n=_Generic(0,", "int:1", "long:2", ");", false],
    ["parameter_identifiers", "int f(", "p", "q", ") int p,q;{}", false],
  ]) {
    const cases = [
      [`${first},${branch(`,${second}`, `,${second}`)}`, false],
      [first + branch(second, `,${second}`), true],
      [first + branch(",", ","), trailing],
      [`${first},\n#if A\n,${second}\n#endif\n${second}`, true],
    ];
    // In a prototype, two consecutive identifiers may name a type and declarator.
    if (owner !== "parameter_identifiers")
      cases.push([first + branch(second, second), false]);
    for (const [body, accepted] of cases) {
      const source = `${head}${body}${tail}`;
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, !accepted, source);
      if (accepted) {
        const [section] = root.descendantsOfType("if_section");
        assert.equal(section.parent?.type, owner, source);
      }
    }
  }
});

test("the same separator path must pass through nested and successive groups", () => {
  const parser = createParser();
  const first = "\n#if A\n, 2\n#elif B\n3\n#else\n, 4\n#endif\n";
  for (const { body, accepted } of [
    { body: `1${first}\n#if C\n5\n#else\n6\n#endif\n`, accepted: false },
    { body: `1${first}\n#if C\n5\n#else\n, 6\n#endif\n`, accepted: true },
    {
      body: "1\n#if A\n2\n#elif B\n#if C\n,3\n#else\n4\n#endif\n#else\n5\n#endif\n",
      accepted: true,
    },
    {
      body: "1\n#if A\n2\n#elif B\n#if C\n3\n#else\n4\n#endif\n#else\n5\n#endif\n",
      accepted: false,
    },
    { body: "1,\n#if A\n2,,3\n#else\n4\n#endif\n", accepted: true },
    {
      body: "\n#if A\n#if META\n#pragma note\n#endif\n,\n#endif\n1",
      accepted: true,
    },
    { body: "\n#if A\n,\n#endif\n", accepted: false },
  ]) {
    const source = `int a[]={${body}};`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, !accepted, source);
    if (accepted)
      assert.equal(
        root.descendantsOfType("if_section").length,
        body.split("#if ").length - 1,
      );
  }
});

test("a projected ellipsis follows a fixed parameter and ends the selected path", () => {
  const parser = createParser();
  for (const [body, accepted] of [
    ["int a\n#if V\n...\n#else\n...\n#endif\n", false],
    ["\n#if V\n...\n#else\n...\n#endif\n", false],
    ["int a\n#if V\n, ...\n#else\n, ...\n#endif\n, int z", false],
    ["int a\n#if V\n, ...\n#else\n, int b\n#endif\n, int z", true],
    ["int a, ...\n#if V\n, int z\n#endif\n", true],
    ["int a\n#if V\n,\n#elif W\n, int b\n#endif\n...", true],
    ["int a\n#if V\nint b\n#else\nint c\n#endif\n...", false],
  ]) {
    const source = `int f(${body});`;
    assert.equal(parser.parse(source).rootNode.hasError, !accepted, source);
  }
});

test("skipping nested conditional separators preserves an empty identifier list", () => {
  const parser = createParser();
  for (const body of [
    "#if A\n#if B\nx y\n#endif\n#if C\n#else\n,\n#endif\n,\n#endif\n",
    "#if A\nx,\n#endif\n#if B\n#if C\ny,\n#endif\nz,\n#endif\n",
    "#if A\nx,\n#endif\n#if B\n#elif C\n#elif D\n,\n#endif\n",
  ]) {
    const source = `int f(\n${body});`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [declarator] = root.descendantsOfType("direct_declarator");
    assert.equal(
      declarator.childForFieldName("parameters")?.type,
      "parameter_identifiers",
    );
  }
  const typed =
    "int f(\n#if A\n#if B\n,\n#endif\n#if C\n#elif D\n...\n#endif\n#else\n...\n#endif\n);";
  const root = parser.parse(typed).rootNode;
  assert.equal(root.hasError, false);
  assert.equal(root.descendantsOfType("parameter_type_list").length, 1);
});

test("directives inside a pragma operand preserve its surrounding C context", () => {
  const parser = createParser();
  const group = "\n#if META\n#pragma x\n#endif\n";
  for (const pragma of [
    `_Pragma(${group}"outer")`,
    '_Pragma(_Pragma("inner") "outer")',
    '_Pragma(u8\\\n"??/n\\"#else")',
  ]) {
    for (const [head, tail, owner] of [
      ["int a = 1 +\n#if A\n", "\n#endif\n2;", "additive_expression"],
      ["int f(x,", "y);", "parameter_identifiers"],
      ["_Atomic ", " (int) x;", "atomic_type_specifier"],
    ]) {
      const source = head + pragma + tail;
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      assert.equal(root.descendantsOfType(owner).length, 1, source);
    }
  }
});
