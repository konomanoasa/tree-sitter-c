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

test("replacement candidates keep C fields and end at real source boundaries", () => {
  const parser = createParser();
  for (const { replacement, type, fields } of [
    {
      replacement: "(1.25 * (x))",
      type: "multiplicative_expression",
      fields: { left: "1.25", right: "(x)" },
    },
    {
      replacement: "((a)*(b))",
      type: "cast_or_expression",
      fields: { operator: "*", operand: "(b)" },
    },
    {
      replacement: "T *p",
      type: "declaration_or_expression",
      fields: { operator: "*" },
    },
    {
      replacement: "do { use(x); } while (0)",
      type: "iteration_statement_fragment",
      fields: { body: "{ use(x); }", condition: "0" },
    },
    {
      replacement: "do { use(x); } while (0);",
      type: "iteration_statement",
      fields: { body: "{ use(x); }", condition: "0" },
    },
    {
      replacement: "for (int i=0; i<n; ++i)",
      type: "iteration_statement_fragment",
      fields: { initializer: "int i=0;", condition: "i<n", update: "++i" },
    },
    {
      replacement: "} if (x) return",
      type: "selection_statement_fragment",
      fields: { condition: "x", consequence: "return" },
    },
    {
      replacement: "case 1: return x",
      type: "labeled_statement_fragment",
      fields: { label: "1", body: "return x" },
    },
    {
      replacement: "i++; return x",
      type: "jump_statement_fragment",
      fields: { value: "x" },
    },
    {
      replacement: "unsigned n : 3",
      type: "struct_declarator",
      fields: { width: "3" },
    },
    { replacement: "T : 3;", type: "label_or_bit_field", fields: {} },
    { replacement: "int *", type: "type_name", fields: {} },
    {
      replacement: "_Atomic??/\r\n(int) value",
      type: "atomic_type_specifier",
      fields: {},
    },
    {
      replacement: "int value = 2",
      type: "declaration_fragment",
      fields: { declarators: "value = 2" },
    },
    {
      replacement: "int name(T,U) { return 1; }",
      type: "function_definition",
      fields: { body: "{ return 1; }", declarator: "name(T,U)" },
    },
    { replacement: "{ .x = 2 }", type: "initializer_list", fields: {} },
    {
      replacement: "prefix ## (1+x)",
      type: "additive_expression",
      fields: { left: "1", right: "x" },
    },
  ]) {
    const root = parser.parse(
      `#define M(x) ${replacement}\nint after;\n`,
    ).rootNode;
    assert.equal(root.hasError, false, replacement);
    const list = root.firstNamedChild?.childForFieldName("replacement");
    assert.ok(list, replacement);
    assert.equal(list.text, replacement);
    const [node] = list.descendantsOfType(type);
    assert.ok(node, replacement);
    for (const [field, spelling] of Object.entries(fields))
      assert.equal(node.childForFieldName(field)?.text, spelling, replacement);
    if (type === "function_definition")
      assert.equal(
        node.descendantsOfType("parameter_identifiers")[0]?.text,
        "T,U",
      );
    assert.equal(root.lastNamedChild?.text, "int after;");
  }
});

test("replacement lists retain complete C constructs and trailing preprocessing tokens", () => {
  const parser = createParser();
  for (const [source, expected] of [
    ["(x) a", "cast_expression"],
    ["F((x) a)", "postfix_expression"],
    ["T((T[F]){1})", "postfix_expression"],
    ["T *(f((a)[2]));", "expression_statement"],
    ["(x) a + b", "additive_expression"],
    ["(x) a;", "expression_statement"],
    ["(int)(T[2]) value", "cast_expression"],
    ['(T) "a" "b"', "cast_expression"],
    ["(T)(T)(T)(f(x))(f(x))~a", "cast_expression"],
    ["F([x], int)", "macro_invocation_candidate"],
    [Array(40).fill("F((x)a)").join(" + "), "additive_expression"],
  ]) {
    const root = parser.parse(`#define M ${source}\n`).rootNode;
    const list = root.firstNamedChild?.childForFieldName("replacement");
    assert.equal(root.hasError, false, source);
    assert.deepEqual(
      list?.namedChildren.map((n) => [n.type, n.text]),
      [[expected, source]],
    );
    if (source === "(x) a") {
      assert.equal(list?.firstNamedChild?.childForFieldName("type")?.text, "x");
      assert.equal(
        list?.firstNamedChild?.childForFieldName("operand")?.text,
        "a",
      );
    }
    if (source === "(T)(T)(T)(f(x))(f(x))~a")
      assert.equal(list.descendantsOfType("cast_expression").length, 5);
  }
  const root = parser.parse("#define M F(T[2])T\nint after;\n").rootNode;
  const list = root.firstNamedChild?.childForFieldName("replacement");
  assert.equal(root.hasError, false);
  assert.deepEqual(
    list?.namedChildren.map((n) => [n.type, n.text]),
    [
      ["macro_invocation_candidate", "F(T[2])"],
      ["preprocessing_token", "T"],
    ],
  );
  assert.equal(list.descendantsOfType("postfix_expression")[0]?.text, "T[2]");
  assert.equal(root.lastNamedChild?.text, "int after;");
});

test("a parenthesized replacement prefix keeps its groups before a preprocessing-only tail", () => {
  const parser = createParser();
  for (const [tail, expected] of Object.entries({
    "a b": [
      ["preprocessing_token", "a"],
      ["preprocessing_token", "b"],
    ],
    "a +": [
      ["preprocessing_token", "a"],
      ["preprocessing_token", "+"],
    ],
    " @": [["preprocessing_token", "@"]],
    " 1e+": [["preprocessing_token", "1e+"]],
    "a ## b": [
      ["preprocessing_token", "a"],
      ["token_paste_operator", "##"],
      ["preprocessing_token", "b"],
    ],
  })) {
    const root = parser.parse(
      `#define M (T)(T)(T)(T)${tail}\nint after;`,
    ).rootNode;
    assert.equal(root.hasError, false, tail);
    const list = root.firstNamedChild?.childForFieldName("replacement");
    assert.deepEqual(
      list?.namedChildren.map((n) => [n.type, n.text]),
      [...Array(4).fill(["replacement_group", "(T)"]), ...expected],
    );
    for (const group of list.namedChildren.slice(0, 4)) {
      assert.equal(group.firstNamedChild?.type, "primary_expression", tail);
      assert.equal(group.firstNamedChild.text, "T", tail);
    }
    assert.equal(root.lastNamedChild?.text, "int after;");
  }
});

test("cast statements keep their C tree before a replacement-list fragment", () => {
  const parser = createParser();
  const selection = {
    text: "if (x)",
    type: "selection_statement_fragment",
    field: "condition",
    value: "x",
  };
  const declaration = {
    text: "int",
    type: "declaration_fragment",
    field: "specifiers",
    value: "int",
  };
  for (const { statement, casts, tail } of [
    { statement: "(T)(x) y;", casts: 2, tail: declaration },
    {
      statement: "(T)(T (*const *)(int,int,...))+c ;",
      casts: 2,
      tail: selection,
    },
    { statement: "(T)(f(x))(_Atomic(int))+c ;", casts: 3, tail: selection },
    { statement: "(f(x))(f(x))(int)+c ;", casts: 3, tail: selection },
    {
      statement: "(T)(f(x))(_Atomic(int))(p[i]);",
      casts: 3,
      tail: declaration,
    },
  ]) {
    const reference = parser.parse(`void g(void){${statement}}`).rootNode;
    assert.equal(reference.hasError, false);
    const [expected] = reference.descendantsOfType("expression_statement");
    const root = parser.parse(
      `#define M ${statement} ${tail.text}\nint after;`,
    ).rootNode;
    assert.equal(root.hasError, false, statement);
    const [list] = root.descendantsOfType("replacement_list");
    assert.deepEqual(
      list.namedChildren.map((node) => [node.type, node.text]),
      [
        ["expression_statement", statement],
        [tail.type, tail.text],
      ],
    );
    const [first, fragment] = list.namedChildren;
    assert.equal(first.toString(), expected.toString());
    assert.equal(first.descendantsOfType("cast_expression").length, casts);
    assert.equal(fragment.childForFieldName(tail.field)?.text, tail.value);
    assert.equal(root.lastNamedChild?.text, "int after;");
  }
});

test("a preprocessing tail preserves the cast inside its replacement group", () => {
  const parser = createParser();
  for (const type of ["T*", 'T _Pragma("p") *', `T${"*".repeat(65)}`]) {
    const expression = `(${type}) *p`;
    const root = parser.parse(`#define M (${expression}) +\n`).rootNode;
    assert.equal(root.hasError, false, type);
    const list = root.firstNamedChild?.childForFieldName("replacement");
    assert.ok(list);
    const [group, tail] = list.namedChildren;
    assert.equal(tail.text, "+");
    assert.equal(group.type, "replacement_group");
    const cast = group.firstNamedChild;
    assert.equal(cast?.type, "cast_expression");
    assert.equal(cast.text, expression);
    assert.equal(cast.childForFieldName("type")?.text, type);
    assert.equal(cast.childForFieldName("operand")?.text, "*p");
  }
});

test("adjacent replacement calls retain their names and preprocessing argument boundaries", () => {
  const root = createParser().parse(
    [
      "#define SH_LEXICAL_SOURCE_TOKENS(X) \\",
      "  X(FILE_DESCRIPTOR, IO_NUMBER_BEGIN_PIECE) \\",
      "  X(WORD, (A,B))",
      "#define M F((S){1,2},int)",
      "#define N (OUT(@ X(a,b), int) OTHER(,))",
      "#define P X((a[i,j] @ (a,b)))",
      "",
    ].join("\n"),
  ).rootNode;
  assert.equal(root.hasError, false);
  assert.deepEqual(
    root
      .descendantsOfType("macro_invocation_candidate")
      .map((call) => [
        call.childForFieldName("name")?.text,
        call.childForFieldName("arguments")?.children.map((n) => n.text),
      ]),
    [
      ["X", ["FILE_DESCRIPTOR", ",", "IO_NUMBER_BEGIN_PIECE"]],
      ["X", ["WORD", ",", "(A,B)"]],
      ["F", ["(S){1", ",", "2}", ",", "int"]],
      ["OUT", ["@ X(a,b)", ",", "int"]],
      ["X", ["a", ",", "b"]],
      ["OTHER", [","]],
      ["X", ["(a[i,j] @ (a,b))"]],
    ],
  );
});

test("a replacement argument keeps a complete call before trailing preprocessing tokens", () => {
  const root = createParser().parse(
    "#define M OUT(F(1, (T*)p) @ Z(a))\nint after;\n",
  ).rootNode;
  assert.equal(root.hasError, false);
  const [argument] = root.descendantsOfType("macro_argument");
  assert.deepEqual(
    argument.namedChildren.map((n) => [n.type, n.text]),
    [
      ["postfix_expression", "F(1, (T*)p)"],
      ["other_preprocessing_token", "@"],
      ["macro_invocation_candidate", "Z(a)"],
    ],
  );
  assert.equal(argument.descendantsOfType("cast_expression")[0]?.text, "(T*)p");
});

test("replacement parameter references retain their C roles and match preprocessing identifiers", () => {
  const parser = createParser();
  for (const [definition, expected] of Object.entries({
    "F(x) v.x": ["x"],
    "F(X) X(A,B) X(C,D)": ["X", "X"],
    "F(x,y) x ## y ## z": ["x", "y"],
    "F(if, ...) if(#__VA_ARGS__, __VA_ARGS__)": [
      "if",
      "__VA_ARGS__",
      "__VA_ARGS__",
    ],
    "F(x) x1 + xx + x": ["x"],
    'F(L) L"L" /* L */ + L': ["L"],
    "F(x) 'x' + 1ex": [],
    "F (x) v.x": [],
    "F(α) a.\\u03B1": ["\\u03B1"],
    "F(ab) a??/\nb": ["a??/\nb"],
  })) {
    const root = parser.parse(`#define ${definition}\nint x;\n`).rootNode;
    assert.equal(root.hasError, false, definition);
    const refs = root.descendantsOfType("macro_parameter_reference");
    assert.deepEqual(
      refs.map((n) => n.text),
      expected,
      definition,
    );
    assert.ok(refs.every((n) => n.parent?.type === "identifier"));
    if (definition === "F(x) v.x")
      assert.equal(
        refs[0].parent?.parent?.childForFieldName("member")?.id,
        refs[0].parent?.id,
      );
    if (definition.includes("X(A,B)"))
      assert.deepEqual(
        refs.map((n) => n.parent?.parent?.childForFieldName("name")?.text),
        expected,
      );
  }
});

test("stringification matches complete logical parameter names and paste operators retain their own ranges", () => {
  const parser = createParser();
  const long = "abc".repeat(600);
  for (const { definition, names, pastes, error = false } of [
    { error: true, definition: "F(x) #x #y #x", names: ["x", "x"], pastes: [] },
    {
      error: true,
      definition: "F(if, ...) %:if ??=__VA_ARGS__ #other",
      names: ["if", "__VA_ARGS__"],
      pastes: [],
    },
    {
      error: true,
      definition: "F(x) #__VA_ARGS__ # /*x*/ x",
      names: ["x"],
      pastes: [],
    },
    { definition: "F(α) #\\u03B1", names: ["\\u03B1"], pastes: [] },
    { definition: "F(\\u03B1) #α", names: ["α"], pastes: [] },
    {
      error: true,
      definition: `F(${long}z) #${long}a #${long}z`,
      names: [`${long}z`],
      pastes: [],
    },
    { definition: "F(ab) #a??/\nb", names: ["a??/\nb"], pastes: [] },
    {
      error: true,
      definition: "F(a,b) ## a ## b %:%: a ##",
      names: [],
      pastes: ["##", "%:%:"],
    },
    { definition: "F a ## b #x", names: [], pastes: ["##"] },
    { definition: 'F(x) "#x ##" /* #x */ #x', names: ["x"], pastes: [] },
  ]) {
    const root = parser.parse(`#define ${definition}\n`).rootNode;
    assert.equal(root.hasError, error, definition);
    assert.deepEqual(
      root
        .descendantsOfType("stringification")
        .map((node) => node.childForFieldName("parameter")?.text),
      names,
      definition,
    );
    assert.deepEqual(
      root.descendantsOfType("token_paste_operator").map((node) => node.text),
      pastes,
      definition,
    );
  }
});

test("replacement constraints report the offending token and recover before the next declaration", () => {
  const parser = createParser();
  for (const [definition, spelling] of [
    ["M ## a", "##"],
    ["M x %:%: /*tail*/", "%:%:"],
    ["M (T)(f(x))(_Atomic(int))+c; ## /*tail*/", "##"],
    ["M(x) (T)(f(x))(_Atomic(int))+c; #y", "#"],
    ["M() ##", "##"],
    ["M(x) %: /*gap*/ y", "%:"],
    ["M() ??=", "??="],
    ['M(L) #L"text"', "#"],
    ["M __VA_ARGS__", "__VA_ARGS__"],
    ["M(x) __VA_\\\nARGS__", "__VA_\\\nARGS__"],
  ]) {
    const root = parser.parse(`#define ${definition}\nint after;\n`).rootNode;
    assert.ok(
      root.descendantsOfType("ERROR").some((node) => node.text === spelling),
      definition,
    );
    assert.equal(root.lastNamedChild?.type, "external_declaration");
    assert.equal(root.lastNamedChild?.text, "int after;");
  }
  for (const definition of [
    "HASH #",
    "HASH_HASH # ## #",
    "M(x) # /*gap*/ x",
    "M(...) #__VA_ARGS__",
    "M(x) a ## +",
    'M "__VA_ARGS__" /* ## */',
    "M __VA_ARGS__suffix",
  ])
    assert.equal(
      parser.parse(`#define ${definition}\n`).rootNode.hasError,
      false,
      definition,
    );
});

test("a long mixed replacement can match every occurrence of its saved parameter", () => {
  const source = `#define F(x) ${"#x y ".repeat(4200)}\n`;
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  const matches = root.descendantsOfType("stringification");
  assert.equal(matches.length, 4200);
  assert.equal(matches.at(-1)?.startIndex, source.lastIndexOf("#x"));
});

test("a large parameter list retains stringification, keyword parameters and variadic references", () => {
  const name = "parameter".repeat(200);
  const source = `#define F(${name},int,x,...) v.${name} + ${"x + y + ".repeat(4200)}int + __VA_ARGS__ + #${name}\n`;
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  const refs = root.descendantsOfType("macro_parameter_reference");
  assert.equal(refs[0].parent?.parent?.childForFieldName("member")?.text, name);
  assert.equal(refs[1].text, "x");
  assert.equal(refs.at(-1)?.parent?.parent?.type, "stringification");
  assert.deepEqual(
    refs.slice(-3).map((n) => n.text),
    ["int", "__VA_ARGS__", name],
  );
  assert.ok(refs.slice(1, -3).every((n) => n.text === "x"));
});

test("replacement calls keep atomic parentheses and paste operators inside their macro arguments", () => {
  const root = createParser().parse(
    "#define M F(_Atomic(int), (a %:%: b), int)\n",
  ).rootNode;
  assert.equal(root.hasError, false);
  const [call] = root.descendantsOfType("macro_invocation_candidate");
  const args = call.childForFieldName("arguments")?.namedChildren;
  assert.deepEqual(
    args?.map((node) => node.text),
    ["_Atomic(int)", "(a %:%: b)", "int"],
  );
  assert.deepEqual(
    call.descendantsOfType("token_paste_operator").map((node) => node.text),
    ["%:%:"],
  );
});

test("literal dollars end identifiers and preprocessing numbers", () => {
  const parser = createParser();
  assert.equal(parser.parse("int p$;").rootNode.hasError, true);
  const root = parser.parse("#define M p$ 0$ 0\\u0024\n").rootNode;
  assert.equal(root.hasError, false);
  const [body] = root.descendantsOfType("replacement_list");
  assert.deepEqual(
    body.namedChildren.map((n) => [n.text, n.firstNamedChild?.type]),
    [
      ["p", "identifier"],
      ["$", "other_preprocessing_token"],
      ["0", "pp_number"],
      ["$", "other_preprocessing_token"],
      ["0\\u0024", "pp_number"],
    ],
  );
});

test("crossed delimiters, invalid preprocessing numbers and a resumed fragment retain source order", () => {
  const root = createParser().parse(
    "#define F ([)] 1e+ } return 2\nint next;\n",
  ).rootNode;
  const replacement = root.firstNamedChild?.childForFieldName("replacement");
  assert.equal(root.hasError, false);
  assert.deepEqual(
    replacement?.namedChildren.map((node) => [node.type, node.text]),
    [
      ["preprocessing_token", "("],
      ["preprocessing_token", "["],
      ["preprocessing_token", ")"],
      ["preprocessing_token", "]"],
      ["preprocessing_token", "1e+"],
      ["preprocessing_token", "}"],
      ["jump_statement_fragment", "return 2"],
    ],
  );
  assert.equal(replacement?.descendantsOfType("pp_number")[0].childCount, 0);
  assert.equal(root.lastNamedChild?.text, "int next;");
});

test("replacement lists that begin with an unpaired delimiter keep the following spans", () => {
  const parser = createParser();
  for (const [source, expected] of Object.entries({
    "( }": [
      ["preprocessing_token", "("],
      ["preprocessing_token", "}"],
    ],
    "{ ( }": [
      ["preprocessing_token", "{"],
      ["preprocessing_token", "("],
      ["preprocessing_token", "}"],
    ],
    "(a, b }": [
      ["preprocessing_token", "("],
      ["comma_expression", "a, b"],
      ["preprocessing_token", "}"],
    ],
    "( int ]": [
      ["preprocessing_token", "("],
      ["type_name", "int"],
      ["preprocessing_token", "]"],
    ],
  })) {
    const root = parser.parse(`#define M ${source}\nint next;`).rootNode;
    assert.equal(root.hasError, false, source);
    assert.deepEqual(
      root.firstNamedChild
        ?.childForFieldName("replacement")
        ?.namedChildren.map((node) => [node.type, node.text]),
      expected,
      source,
    );
    assert.equal(root.lastNamedChild?.text, "int next;");
  }
});

test("a replacement span keeps its reading when a later span follows an unpaired delimiter", () => {
  const parser = createParser();
  for (const [source, expected] of Object.entries({
    "x(1) ( } y : 3": [
      ["postfix_expression", "x(1)"],
      ["preprocessing_token", "("],
      ["preprocessing_token", "}"],
      ["label_or_bit_field", "y : 3"],
    ],
    "x(1) ( } ;": [
      ["postfix_expression", "x(1)"],
      ["preprocessing_token", "("],
      ["preprocessing_token", "}"],
      ["expression_statement", ";"],
    ],
    "x(1) ] y : 3": [
      ["postfix_expression", "x(1)"],
      ["preprocessing_token", "]"],
      ["label_or_bit_field", "y : 3"],
    ],
  })) {
    const root = parser.parse(`#define M ${source}\nint next;`).rootNode;
    assert.equal(root.hasError, false, source);
    assert.deepEqual(
      root.firstNamedChild
        ?.childForFieldName("replacement")
        ?.namedChildren.map((node) => [node.type, node.text]),
      expected,
      source,
    );
    assert.equal(root.lastNamedChild?.text, "int next;");
  }
});

test("a trailing unpaired delimiter preserves both preceding replacement groups", () => {
  const parser = createParser();
  for (const tail of ["", " (", " ]"]) {
    const root = parser.parse(`#define M (T) (a+)${tail}\nint after;`).rootNode;
    assert.equal(root.hasError, false);
    const parts =
      root.firstNamedChild?.childForFieldName("replacement")?.namedChildren;
    assert.deepEqual(
      parts?.map((n) => [n.type, n.text]),
      [
        ["replacement_group", "(T)"],
        ["replacement_group", "(a+)"],
        ...(tail ? [["preprocessing_token", tail.trim()]] : []),
      ],
    );
    assert.deepEqual(
      parts[1].namedChildren.map((n) => n.text),
      ["a", "+"],
    );
    assert.equal(root.lastNamedChild?.text, "int after;");
  }
});

test("a stringified parameter before a parenthesis does not shield unmatched delimiters", () => {
  const parser = createParser();
  const unsaved = ["a", "b", "c"].map((name) => name.repeat(400)).join(", ");
  const stringified = [
    ["preprocessing_token", "("],
    ["primary_expression", "#x"],
    ["preprocessing_token", "("],
    ["preprocessing_token", "{"],
    ["preprocessing_token", ")"],
    ["preprocessing_token", ")"],
  ];
  for (const [parameters, expected] of [
    ["x", stringified],
    [`${unsaved}, x`, stringified],
    ["y", [["replacement_group", "( #x( { ) )"]]],
  ]) {
    const source = `#define M(${parameters}) ( #x( { ) )\nint next;`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, parameters === "y", source);
    assert.deepEqual(
      root.firstNamedChild
        ?.childForFieldName("replacement")
        ?.namedChildren.map((node) => [node.type, node.text]),
      expected,
      source,
    );
    assert.equal(root.lastNamedChild?.text, "int next;");
  }
});

test("replacement calls retain preprocessing arguments across unmatched brackets and braces", () => {
  const parser = createParser();
  for (const [source, expected] of Object.entries({
    "F([,int)": [["F", ["[", "int"]]],
    "F(<%,:>)": [["F", ["<%", ":>"]]],
    "[F(G([,x),},(x,y))]": [
      ["F", ["G([,x)", "}", "(x,y)"]],
      ["G", ["[", "x"]],
    ],
    "F/* gap */(],(x,[)) } return 2": [["F", ["]", "(x,[)"]]],
    "F([": [],
  })) {
    const root = parser.parse(`#define M ${source}\nint next;`).rootNode;
    assert.equal(root.hasError, false, source);
    const replacement = root.firstNamedChild?.childForFieldName("replacement");
    assert.ok(replacement);
    const calls = replacement.descendantsOfType("macro_invocation_candidate");
    assert.deepEqual(
      calls.map((call) => [
        call.childForFieldName("name")?.text,
        call
          .childForFieldName("arguments")
          ?.namedChildren.map((argument) => argument.text),
      ]),
      expected,
      source,
    );
    assert.equal(root.lastNamedChild?.text, "int next;");
  }
});

test("preprocessor conditions retain precedence, source operands and unexpanded tokens", () => {
  const parser = createParser();
  const root = parser.parse(
    "#if defined X || CHECK(A, B) && N > 0x1UL\n#elif defined(defined) OP B\n#endif\n",
  ).rootNode;
  assert.equal(root.hasError, false);
  const [or] = root.descendantsOfType("logical_or_expression");
  assert.equal(or.childForFieldName("left")?.text, "defined X");
  const and = or.childForFieldName("right");
  assert.ok(and);
  assert.equal(and.type, "logical_and_expression");
  assert.equal(
    and.childForFieldName("left")?.type,
    "macro_invocation_candidate",
  );
  assert.equal(and.childForFieldName("right")?.type, "relational_expression");
  const [number] = root.descendantsOfType("pp_number");
  assert.equal(number.childForFieldName("constant")?.text, "0x1UL");
  const [elif] = root.descendantsOfType("elif_group");
  assert.deepEqual(
    elif
      .childForFieldName("condition")
      ?.namedChildren.map((node) => [node.type, node.text]),
    [
      ["defined_expression", "defined(defined)"],
      ["preprocessing_token", "OP"],
      ["preprocessing_token", "B"],
    ],
  );
});

test("parenthesized preprocessor conditions keep calls with token arguments", () => {
  const root = createParser().parse(
    "#if (defined(X) && F(+, int))\n#elif (prefix defined Y G((a,b),[c,d],,)) tail\n#endif\n",
  ).rootNode;
  assert.equal(root.hasError, false);
  const [and] = root.descendantsOfType("logical_and_expression");
  assert.equal(and?.parent?.type, "primary_expression");
  assert.equal(and.childForFieldName("left")?.type, "defined_expression");
  const call = and.childForFieldName("right");
  assert.equal(call?.type, "macro_invocation_candidate");
  assert.equal(call.childForFieldName("name")?.text, "F");
  assert.deepEqual(
    call.childForFieldName("arguments")?.namedChildren.map((n) => n.text),
    ["+", "int"],
  );

  const [elif] = root.descendantsOfType("elif_group");
  const group = elif.childForFieldName("condition")?.firstNamedChild;
  assert.equal(group?.type, "macro_parenthesized_tokens");
  assert.equal(group.namedChild(1)?.childForFieldName("name")?.text, "Y");
  const nested = group.lastNamedChild;
  assert.equal(nested?.childForFieldName("name")?.text, "G");
  assert.deepEqual(
    nested
      .childForFieldName("arguments")
      ?.children.map((n) => [n.type, n.text]),
    [
      ["macro_argument", "(a,b)"],
      [",", ","],
      ["macro_argument", "[c"],
      [",", ","],
      ["macro_argument", "d]"],
      [",", ","],
      [",", ","],
    ],
  );
});

test("line numbers and standard pragmas require the entire directly written form", () => {
  const parser = createParser();
  const line = (s) => parser.parse(`#${s}\n`).rootNode.namedChildren[0];
  const direct = line('line 008 "file.c"');
  assert.equal(direct.childForFieldName("line_number")?.text, "008");
  assert.equal(direct.childForFieldName("file_name")?.text, '"file.c"');
  assert.equal(line("line 123").childForFieldName("line_number")?.text, "123");
  for (const source of [
    "line 0x10",
    'line 7 L"file.c"',
    "line 1 FILE",
    "line N",
    'line 1 "x" tail',
  ]) {
    const node = line(source);
    assert.equal(node.hasError, false, source);
    assert.equal(node.childForFieldName("line_number"), null, source);
    assert.equal(node.lastNamedChild?.type, "pp_tokens", source);
  }
  for (const option of ["FP_CONTRACT", "FENV_ACCESS", "CX_LIMITED_RANGE"])
    for (const setting of ["ON", "OFF", "DEFAULT"]) {
      const pragma = line(`pragma STDC ${option} ${setting}`).lastNamedChild;
      assert.ok(pragma);
      assert.equal(pragma.type, "stdc_pragma");
      assert.equal(pragma.childForFieldName("name")?.text, option);
      assert.equal(pragma.childForFieldName("setting")?.text, setting);
    }
  for (const tail of [
    "STDC",
    "STDC FENV_ACCESS",
    "STDC OTHER ON",
    "STDC FP_CONTRACT ON extra",
    "once",
  ])
    assert.equal(
      line(`pragma ${tail}`).lastNamedChild?.type,
      "pp_tokens",
      tail,
    );
});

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
    "F(p->x, int)": ["p->x", "int"],
    "F((T)(T)(T)1, int)": ["(T)(T)(T)1", "int"],
    "F((T)((T)(T)1), int)": ["(T)((T)(T)1)", "int"],
    "F((T)(T)(T)1 other)": ["(T)(T)(T)1 other"],
    "F((T)(1)2)": ["(T)(1)2"],
    "F(x, (1)(f())(x)1)": ["x", "(1)(f())(x)1"],
    "F((U)(f(x))(f(x))(T[2])1, int)": ["(U)(f(x))(f(x))(T[2])1", "int"],
    "F((x,y),,)": ["(x,y)", "", ""],
    "H((S){1,2},int)": ["(S){1", "2}", "int"],
    "H((T*)p,a[i,j],int)": ["(T*)p", "a[i", "j]", "int"],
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
    if (slots[0] === "(T)((T)(T)1)")
      assert.equal(
        args.firstNamedChild?.firstNamedChild?.type,
        "cast_or_expression",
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

test("nested macro candidates preserve complete argument expressions and local preprocessing commas", () => {
  const parser = createParser();
  for (const expression of [
    "F(G(a+1,int),int)",
    "F(@ G(,H(a+1,int),a[i,j]),b*2,int)",
  ]) {
    for (const source of [
      `int x=${expression};`,
      `#define M ${expression}\n`,
    ]) {
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      const [sum] = root.descendantsOfType("additive_expression");
      assert.equal(sum?.parent?.type, "macro_argument", source);
      assert.equal(sum.parent.text, "a+1", source);
      assert.equal(sum.childForFieldName("left")?.text, "a", source);
      assert.equal(sum.childForFieldName("right")?.text, "1", source);
      const calls = root.descendantsOfType("macro_invocation_candidate");
      assert.equal(
        calls.at(-1)?.childForFieldName("arguments")?.firstNamedChild
          ?.firstNamedChild?.id,
        sum.id,
        source,
      );
      if (expression.includes("@")) {
        assert.deepEqual(
          calls[1].childForFieldName("arguments")?.children.map((n) => n.text),
          [",", "H(a+1,int)", ",", "a[i", ",", "j]"],
          source,
        );
        assert.equal(
          root.descendantsOfType("multiplicative_expression")[0]?.parent?.text,
          "b*2",
          source,
        );
      }
    }
  }
});

test("nested invocations keep their argument boundaries around preprocessing-only operands", () => {
  const parser = createParser();
  for (const operand of ["(x) @ y", "((x) @ y)", "(x) 1e+ y", "(x) (y+)"]) {
    const inner = `H(${operand})`;
    const middle = `G(${inner})`;
    for (const prefix of ["", "#define M "]) {
      const source = `${prefix}F(${middle})\nint after;`;
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      const calls = root.descendantsOfType([
        "postfix_expression",
        "macro_invocation_candidate",
      ]);
      assert.deepEqual(
        calls.map((n) => [
          (n.childForFieldName("name") ?? n.childForFieldName("base"))?.text,
          n
            .childForFieldName("arguments")
            ?.namedChildren.map((arg) => arg.text),
        ]),
        [
          ["F", [middle]],
          ["G", [inner]],
          ["H", [operand]],
        ],
        source,
      );
      assert.equal(calls[2].type, "macro_invocation_candidate");
      assert.equal(root.lastNamedChild?.text, "int after;");
    }
  }
});

test("a complete macro argument keeps nested candidates as operands of its expression", () => {
  const parser = createParser();
  for (const right of ["1", "H(b, int)"]) {
    const argument = `G(a, int) + ${right}`;
    const expression = `F(${argument}, int)`;
    for (const source of [
      `int x=${expression};`,
      `#define M ${expression}\n`,
    ]) {
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      const [outer] = root.descendantsOfType("macro_invocation_candidate");
      const args = outer.childForFieldName("arguments")?.namedChildren;
      assert.deepEqual(
        args?.map((n) => n.text),
        [argument, "int"],
        source,
      );
      const sum = args[0].firstNamedChild;
      assert.equal(sum?.type, "additive_expression", source);
      assert.equal(sum.text, argument, source);
      assert.equal(
        sum.childForFieldName("left")?.type,
        "macro_invocation_candidate",
      );
      assert.equal(sum.childForFieldName("left")?.text, "G(a, int)");
      assert.equal(sum.childForFieldName("operator")?.text, "+");
      assert.equal(sum.childForFieldName("right")?.text, right);
      if (right !== "1")
        assert.equal(
          sum.childForFieldName("right")?.type,
          "macro_invocation_candidate",
        );
    }
  }
});

test("macro candidates keep preprocessing arguments when a comma operand or a call result rules out C", () => {
  const parser = createParser();
  for (const [expression, expected] of Object.entries({
    "F(!(a())[,])": ["!(a())[", "]"],
    "F(!(a())[1,])": ["!(a())[1", "]"],
    "F(!(a())?,:3)": ["!(a())?", ":3"],
    "F(-(a()){,})": ["-(a()){", "}"],
    "F(a((b())@a)1)": ["a((b())@a)1"],
  })) {
    for (const source of [
      `int x = ${expression};`,
      `#define M ${expression}\n`,
    ]) {
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      const [call] = root.descendantsOfType("macro_invocation_candidate");
      assert.equal(call?.text, expression, source);
      assert.deepEqual(
        call
          .childForFieldName("arguments")
          ?.namedChildren.map((node) => node.text),
        expected,
        source,
      );
    }
  }
});

test("a compound literal supplies one C call argument in each preprocessing context", () => {
  const parser = createParser();
  for (const source of [
    "int x = H((S){1,2});",
    "#define M H((S){1,2})\n",
    "int x = OUT(H((S){1,2}), int);",
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const call = root
      .descendantsOfType("postfix_expression")
      .find((node) => node.childForFieldName("base")?.text === "H");
    const args = call?.childForFieldName("arguments");
    assert.deepEqual(
      args?.namedChildren.map((node) => node.text),
      ["(S){1,2}"],
      source,
    );
    assert.equal(
      args?.firstNamedChild?.childForFieldName("type")?.text,
      "S",
      source,
    );
  }
});

test("a direct call with different argument boundaries retains the C expressions and preprocessing separators", () => {
  const parser = createParser();
  for (const source of [
    "int x = H((T*)p, a[i,j]);",
    "int x = OUT(H((T*)p, a[i,j]), int);",
    "#define M H((T*)p, a[i,j])\n",
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [args] = root.descendantsOfType("call_or_macro_argument_list");
    assert.deepEqual(
      args?.namedChildren.map((n) => [n.type, n.text]),
      [
        ["cast_expression", "(T*)p"],
        ["macro_argument_separator", ","],
        ["postfix_expression", "a[i,j]"],
      ],
    );
    assert.deepEqual(
      args
        .descendantsOfType("macro_argument_separator")
        .map((n) => n.startIndex - args.startIndex),
      [5, 10],
    );
  }
});

test("each call owns only preprocessing separators outside its nested parentheses", () => {
  const parser = createParser();
  const source = "int x=OUT(H(a[(i,j),k], (G((S){1,2})), test?u,v:w), int);";
  const root = parser.parse(source).rootNode;
  assert.equal(root.hasError, false);
  assert.deepEqual(
    root
      .descendantsOfType("macro_argument_separator")
      .map((n) => [
        n.startIndex,
        n
          .closest("call_or_macro_argument_list")
          ?.parent?.childForFieldName("base")?.text,
      ]),
    [
      [source.indexOf(",k"), "H"],
      [source.indexOf(", (G"), "H"],
      [source.indexOf(",2"), "G"],
      [source.indexOf(", test"), "H"],
      [source.indexOf(",v"), "H"],
    ],
  );
  for (const spelling of ["F(a[(i,j)])", "(*fp)(a[i,j])", "F(a[i,j], x @ y)"]) {
    const tree = parser.parse(`int x=${spelling};`).rootNode;
    assert.equal(tree.hasError, false, spelling);
    assert.equal(
      tree.descendantsOfType("macro_argument_separator").length,
      0,
      spelling,
    );
  }
  const fragment = parser.parse("#define M(X) X(a[i,j]) X(b[k,l])\n").rootNode;
  assert.equal(fragment.hasError, false);
  assert.deepEqual(
    fragment
      .descendantsOfType("macro_invocation_candidate")
      .map((n) => [
        n.childForFieldName("name")?.firstNamedChild?.type,
        n.childForFieldName("arguments")?.type,
        n
          .descendantsOfType("macro_argument_separator")
          .map((comma) => comma.startIndex),
      ]),
    [
      ["macro_parameter_reference", "call_or_macro_argument_list", [18]],
      ["macro_parameter_reference", "call_or_macro_argument_list", [28]],
    ],
  );
});

test("an operand in one conditional branch leaves the preceding parenthesized argument intact", () => {
  const parser = createParser();
  for (const [left, right] of [
    ["x", ""],
    ["", "x"],
  ]) {
    const source = `int f(){return G((T)\n#if A\n${left}\n#else\n${right}\n#endif\n);}`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const args = root
      .descendantsOfType("postfix_expression")[0]
      ?.childForFieldName("arguments");
    assert.equal(args?.firstNamedChild?.text, "(T)", source);
    assert.equal(args?.lastNamedChild?.type, "if_section", source);
  }
});

test("a directive after an opening parenthesis requires C arguments but one before it keeps a candidate", () => {
  const parser = createParser();
  for (const directive of [
    "#if A\n#endif",
    "#if A\n#else\n#endif",
    "#pragma p",
  ]) {
    for (const args of ["x y", ","]) {
      const inside = parser.parse(
        `int y = f(\n${directive}\n${args});`,
      ).rootNode;
      assert.equal(inside.hasError, true, `${directive} ${args}`);
      assert.equal(
        inside.descendantsOfType("macro_invocation_candidate").length,
        0,
        `${directive} ${args}`,
      );
      const before = parser.parse(
        `int y = f\n${directive}\n(${args});`,
      ).rootNode;
      assert.equal(before.hasError, false, `${directive} ${args}`);
      assert.equal(
        before.descendantsOfType("macro_invocation_candidate").length,
        1,
        `${directive} ${args}`,
      );
    }
    const call = parser.parse(`int y = f(\n${directive}\np->x);`).rootNode;
    assert.equal(call.hasError, false, directive);
    const [postfix] = call.descendantsOfType("postfix_expression");
    assert.equal(
      postfix.childForFieldName("arguments")?.text,
      "p->x",
      directive,
    );
  }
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

test("conditional specifiers supply a type only when a branch contains one", () => {
  const parser = createParser();
  const cases = [
    ["#if A\nconst\n#endif", "typedef_name"],
    ["#if A\n_Alignas(4)\n#endif", "typedef_name"],
    ["#if A\n#if B\nvolatile\n#endif\n#elif C\nconst\n#endif", "typedef_name"],
    ["#if A\nint\n#endif", "direct_declarator", "parameter_name_or_typedef"],
    [
      "#if A\nconst\n#elif B\n#if C\nint\n#endif\n#endif",
      "direct_declarator",
      "parameter_name_or_typedef",
    ],
    [
      "#if A\nconst\n#else\nint\n#endif",
      "direct_declarator",
      "parameter_name_or_typedef",
    ],
    ["int\n#if A\nconst\n#endif", "direct_declarator"],
  ];
  for (const [prefix, suffix] of [
    ["", ";"],
    ["int f(", ");"],
    ["struct S {", "; };"],
  ]) {
    for (const [specifiers, kind, parameterKind = kind] of cases) {
      const source = `${prefix}\n${specifiers}\nT${suffix}`;
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      const name = root
        .descendantsOfType("identifier")
        .find((node) => node.text === "T");
      assert.equal(
        name?.parent?.type,
        prefix === "int f(" ? parameterKind : kind,
        source,
      );
    }
  }
});

test("conditional parameter names depend on the projected specifiers in every branch order", () => {
  const parser = createParser();
  for (const [section, role] of Object.entries({
    "#if A\nint\n#else\n#endif": "parameter_name_or_typedef",
    "#if A\n#else\nint\n#endif": "parameter_name_or_typedef",
    "#if A\nint\n#elif B\nconst\n#else\nlong\n#endif":
      "parameter_name_or_typedef",
    "#if A\nlong\n#elif B\nint\n#else\nvolatile\n#endif":
      "parameter_name_or_typedef",
    "#if A\n#if B\nint\n#endif\n#else\nlong\n#endif":
      "parameter_name_or_typedef",
    "#if A\nlong\n#else\nint\n#endif": "direct_declarator",
    "#if A\nconst\n#else\nvolatile\n#endif": "typedef_name",
  })) {
    for (const suffix of ["", "[3]"]) {
      const source = `int f(int z,\n${section}\nx${suffix});`;
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      const name = root
        .descendantsOfType("identifier")
        .find((n) => n.text === "x");
      assert.equal(name?.parent?.type, role, source);
      const group = root.descendantsOfType("if_section")[0];
      assert.equal(group.parent?.type, "declaration_specifiers", source);
    }
  }
});

test("successive conditional types belong to the same parameter in either branch order", () => {
  const parser = createParser();
  for (const first of ["int\n#else", "#else\nint"]) {
    for (const second of ["long\n#else", "#else\nlong"]) {
      const a = `#if A\n${first}\n#endif\n`;
      const b = `#if B\n${second}\n#endif\n`;
      const source = `int f(\n${a}${b}x);`;
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      const [list] = root.descendantsOfType("parameter_list");
      assert.deepEqual(
        list.namedChildren.map((node) => node.type),
        ["parameter_declaration"],
        source,
      );
      const parameter = list.firstNamedChild;
      assert.deepEqual(
        parameter
          ?.childForFieldName("specifiers")
          ?.namedChildren.map((node) => node.text),
        [a, b],
        source,
      );
      assert.equal(
        parameter?.lastNamedChild?.type,
        "parameter_name_or_typedef",
        source,
      );
    }
  }
});

test("a complete named parameter in a branch keeps its declarator and the next parameter keeps its type", () => {
  const parser = createParser();
  for (const section of [
    "#if A\nint y\n#else\n#endif",
    "#if A\n#else\nstruct S y\n#endif",
    "#if A\nlong\n#if B\nconst\n#endif\ny\n#else\n#endif",
  ]) {
    const root = parser.parse(`int f(\n${section}\nx);`).rootNode;
    assert.equal(root.hasError, false, section);
    const identifier = (text) =>
      root.descendantsOfType("identifier").find((n) => n.text === text);
    assert.equal(identifier("x")?.parent?.type, "typedef_name", section);
    const defined = identifier("y");
    assert.equal(
      defined?.parent?.childForFieldName("parameter")?.text,
      "y",
      section,
    );
  }
});

test("quadrupling a chain of parenthesized operands takes linear parser work", () => {
  const parser = createParser();
  function reductions(terms, suffix) {
    let count = 0;
    parser.setLogger((action) => {
      if (action === "reduce") count++;
    });
    const expression = Array.from(
      { length: terms },
      (_, i) => `(a${i}${suffix})`,
    ).join("-");
    const root = parser.parse(`int x=${expression};`).rootNode;
    parser.setLogger(null);
    assert.equal(root.hasError, false);
    assert.equal(root.descendantsOfType("initializer")[0]?.text, expression);
    const candidates = root.descendantsOfType("cast_or_expression");
    assert.equal(candidates.length, 1);
    assert.equal(
      candidates[0].childrenForFieldName("operator").length,
      terms - 1,
    );
    assert.ok(count > 0);
    return count;
  }
  for (const suffix of ["", "[i]"]) {
    const small = reductions(32, suffix);
    assert.ok(reductions(128, suffix) < 5 * small, suffix);
  }
});

test("a chain of subscripted cast candidates keeps each head and operator in source order", () => {
  const parser = createParser();
  const expression = "(a[i])+(b[j])-(c[k])*(d[l])&(e[m])+(f[n])";
  for (const source of [`int x=${expression};`, `#define M ${expression}\n`]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const candidates = root.descendantsOfType("cast_or_expression");
    assert.equal(candidates.length, 1, source);
    const candidate = candidates[0];
    assert.deepEqual(
      candidate.children
        .filter(
          (n, i) =>
            n.type === "type_or_expression" ||
            candidate.fieldNameForChild(i) === "operator",
        )
        .map((n) => n.text),
      ["a[i]", "+", "b[j]", "-", "c[k]", "*", "d[l]", "&", "e[m]", "+"],
      source,
    );
    assert.equal(candidate.childForFieldName("operand")?.text, "(f[n])");
  }
});

test("an operator before a definite cast retains the shared head and incomplete macro lists retain their tokens", () => {
  const parser = createParser();
  const complete = parser.parse("#define M (a())+(T(*))x\n").rootNode;
  assert.equal(complete.hasError, false);
  const [shared] = complete.descendantsOfType("cast_or_expression");
  assert.equal(shared?.firstNamedChild?.text, "a()");
  assert.equal(shared?.childForFieldName("operand")?.type, "cast_expression");
  const replacement = "x+(T(*))-(T(x,y))-(T(x))-";
  const root = parser.parse(`#define M ${replacement}\nint after;`).rootNode;
  assert.equal(root.hasError, false);
  const body = root.firstNamedChild?.childForFieldName("replacement");
  assert.equal(body?.text, replacement);
  assert.equal(body?.lastNamedChild?.type, "preprocessing_token");
  assert.equal(body?.lastNamedChild?.text, "-");
  assert.equal(root.lastNamedChild?.text, "int after;");
});

test("a run of parenthesized types before a cast-only operand nests definite casts", () => {
  const parser = createParser();
  for (const { source, casts, operand } of [
    {
      source: "int g(void) { return (T)((T)(T)(T)a); }",
      casts: 3,
      operand: "a",
    },
    {
      source: "void g(void) { x = (T)((T)(T)(T){1}); }",
      casts: 2,
      operand: "(T){1}",
    },
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [group] = root.descendantsOfType("parenthesized_group");
    let cast = group.firstNamedChild;
    for (let depth = 0; depth < casts; depth++) {
      assert.equal(cast?.type, "cast_expression", source);
      assert.equal(cast.childForFieldName("type")?.text, "T", source);
      cast = cast.childForFieldName("operand");
    }
    assert.equal(cast?.text, operand, source);
  }
});

test("passing a cast chain as a call argument preserves its standalone expression tree", () => {
  const parser = createParser();
  for (const { argument, kind, types } of [
    { argument: "(A)(B)(C)1", kind: "cast_expression", types: ["A", "B", "C"] },
    {
      argument: "(B)(A)(U*)*p",
      kind: "cast_expression",
      types: ["B", "A", "U*"],
    },
    { argument: "(T)((T)(T)1)", kind: "cast_or_expression", types: ["T", "T"] },
    {
      argument: "((A)(T*)(f(x)) y)",
      kind: "primary_expression",
      types: ["A", "T*", "f(x)"],
    },
    {
      argument: "(A)(B)(C)G(,)",
      kind: "cast_expression",
      types: ["A", "B", "C"],
    },
    {
      argument: "(T)(T (*const *)(int,int,...))p",
      kind: "cast_expression",
      types: ["T", "T (*const *)(int,int,...)"],
    },
    {
      argument: "(int (*)(float))(T)(G(x,int))(T*) *p",
      kind: "cast_expression",
      types: ["int (*)(float)", "T", "G(x,int)", "T*"],
    },
    {
      argument: '(T)(f(x))(T)(T _Pragma("q") *)(struct S *)"a" "b"',
      kind: "cast_expression",
      types: ["T", "f(x)", "T", 'T _Pragma("q") *', "struct S *"],
    },
  ]) {
    const root = parser.parse(
      `int g(void){return ${argument};} int h(void){return f(${argument});} int i(void){return f(v, ${argument});}`,
    ).rootNode;
    assert.equal(root.hasError, false, argument);
    const [standalone, ...calls] = root
      .descendantsOfType("jump_statement")
      .map((jump) => jump.childForFieldName("value"));
    assert.equal(standalone?.type, kind, argument);
    assert.equal(calls.length, 2);
    for (const [index, call] of calls.entries()) {
      assert.equal(call?.type, "postfix_expression", argument);
      assert.equal(call.childForFieldName("base")?.text, "f", argument);
      const args = call.childForFieldName("arguments");
      assert.equal(args?.type, "argument_expression_list", argument);
      assert.equal(args.namedChildCount, index + 1, argument);
      assert.equal(args.lastNamedChild?.text, argument);
      assert.equal(
        args.lastNamedChild.toString(),
        standalone.toString(),
        argument,
      );
    }
    assert.deepEqual(
      standalone
        .descendantsOfType("cast_expression")
        .map((cast) => cast.childForFieldName("type")?.text),
      types,
      argument,
    );
  }
});

test("assignment operands in macro tokens retain their grouping and conditional precedence", () => {
  const parser = createParser();
  for (const [expression, tokens] of Object.entries({
    "(T)((x))+z=q": ["(T)", "((x))", "+", "z", "=", "q"],
    "(T)((x)) ? a : c=d": ["(T)", "((x))", "?", "a", ":", "c", "=", "d"],
    "(T*)(T (*)())(x)=q": ["(T*)", "(T (*)())", "(x)", "=", "q"],
  })) {
    const root = parser.parse(
      `#define M ${expression}\nint g(void){return f(v, ${expression});}`,
    ).rootNode;
    assert.equal(root.hasError, false, expression);
    const [body] = root.descendantsOfType("replacement_list");
    const [jump] = root.descendantsOfType("jump_statement");
    const call = jump.childForFieldName("value");
    assert.equal(call?.type, "macro_invocation_candidate");
    const args = call.childForFieldName("arguments");
    assert.deepEqual(
      args?.children.map((n) => n.text),
      ["v", ",", expression],
    );
    const argument = args.lastNamedChild;
    assert.equal(argument?.type, "macro_argument");
    for (const { node, group } of [
      { node: body, group: "replacement_group" },
      { node: argument, group: "macro_parenthesized_tokens" },
    ]) {
      assert.equal(node.text, expression);
      assert.deepEqual(
        node.children.map((n) => n.text),
        tokens,
      );
      assert.ok(
        node.children
          .filter((n) => n.text.startsWith("("))
          .every((n) => n.type === group),
      );
    }
  }

  for (const [expression, kind, field, value] of [
    ["((T)((x))+z)=q", "assignment_expression", "left", "((T)((x))+z)"],
    ["(T)((x)) ? a=b : c", "conditional_expression", "consequence", "a=b"],
    ["(T)((x)) ? a : (c=d)", "conditional_expression", "alternative", "(c=d)"],
  ]) {
    const root = parser.parse(
      `#define M ${expression}\nint g(void){return f(v, ${expression});}`,
    ).rootNode;
    assert.equal(root.hasError, false, expression);
    const [body] = root.descendantsOfType("replacement_list");
    const [jump] = root.descendantsOfType("jump_statement");
    const call = jump.childForFieldName("value");
    assert.equal(call?.type, "postfix_expression", expression);
    const arg = call.childForFieldName("arguments")?.lastNamedChild;
    for (const node of [body.firstNamedChild, arg]) {
      assert.equal(node?.type, kind, expression);
      assert.equal(node.text, expression);
      assert.equal(node.childForFieldName(field)?.text, value);
    }
  }
});

test("a compound literal after a cast keeps its designators and the preprocessing comma boundaries", () => {
  const parser = createParser();
  for (const [initializer, designator] of [
    ["{.p[i].x = f(1,2)}", ".p[i].x"],
    ["{[1]=2,3}", "[1]"],
  ]) {
    const cast = `(T)(T (*)())${initializer}`;
    const root = parser.parse(`int g(void){return f(v, ${cast});}`).rootNode;
    assert.equal(root.hasError, false, cast);
    const [jump] = root.descendantsOfType("jump_statement");
    const call = jump.childForFieldName("value");
    assert.equal(call?.type, "postfix_expression");
    const argument = call.childForFieldName("arguments")?.lastNamedChild;
    assert.equal(argument?.type, "cast_expression");
    assert.equal(argument.text, cast);
    const [designation] = argument.descendantsOfType("designator_list");
    assert.equal(designation.text, designator);
    assert.deepEqual(
      argument
        .descendantsOfType("macro_argument_separator")
        .map((n) => n.startIndex),
      designator === "[1]" ? [root.text.indexOf("2,3") + 1] : [],
    );
  }
  for (const [initializer, boundaries] of Object.entries({
    "{[i,j]=v}": ["(T)(A){[i", ",", "j]=v}"],
    "{[i=j]=v}": ["(T)(A){[i=j]=v}"],
    "{.x += 1}": ["(T)(A){.x += 1}"],
  })) {
    const root = parser.parse(
      `int g(void){return f(v, (T)(A)${initializer});}`,
    ).rootNode;
    assert.equal(root.hasError, false, initializer);
    const [call] = root.descendantsOfType("macro_invocation_candidate");
    assert.deepEqual(
      call.childForFieldName("arguments")?.children.map((n) => n.text),
      ["v", ",", ...boundaries],
    );
  }
});

test("a preprocessing tail keeps the preceding cast statement and the paste operator", () => {
  const statement = "(f(x))(f(x))(int)+c;";
  const root = createParser().parse(
    `#define M ${statement} if (x) x ## y\nint after;`,
  ).rootNode;
  assert.equal(root.hasError, false);
  const [list] = root.descendantsOfType("replacement_list");
  assert.deepEqual(
    list.namedChildren.map((node) => [node.type, node.text]),
    [
      ["expression_statement", statement],
      ["preprocessing_token", "if"],
      ["replacement_group", "(x)"],
      ["preprocessing_token", "x"],
      ["token_paste_operator", "##"],
      ["preprocessing_token", "y"],
    ],
  );
  assert.equal(root.lastNamedChild?.text, "int after;");
});

test("a preprocessing token can immediately follow a cast statement in a replacement list", () => {
  const parser = createParser();
  const statement = "(T)(f(x))(_Atomic(int))+c;";
  const reference = parser.parse(`void g(void){${statement}}`).rootNode;
  assert.equal(reference.hasError, false);
  const [expected] = reference.descendantsOfType("expression_statement");
  for (const { macro, tail, nodes } of [
    {
      macro: "M",
      tail: "@",
      nodes: [["preprocessing_token", "@", "other_preprocessing_token"]],
    },
    {
      macro: "M",
      tail: "1e+",
      nodes: [["preprocessing_token", "1e+", "pp_number"]],
    },
    {
      macro: "M",
      tail: "%:%: y",
      nodes: [
        ["token_paste_operator", "%:%:", null],
        ["preprocessing_token", "y", "identifier"],
      ],
    },
    { macro: "M", tail: "#", nodes: [["preprocessing_token", "#", null]] },
    {
      macro: "M(arg)",
      tail: "#arg",
      nodes: [["primary_expression", "#arg", "stringification"]],
    },
  ]) {
    const root = parser.parse(
      `#define ${macro} ${statement} ${tail}\nint after;`,
    ).rootNode;
    assert.equal(root.hasError, false, tail);
    const [list] = root.descendantsOfType("replacement_list");
    const [first, ...tokens] = list.namedChildren;
    assert.equal(first.text, statement);
    assert.equal(first.toString(), expected.toString());
    assert.deepEqual(
      tokens.map((node) => [
        node.type,
        node.text,
        node.firstNamedChild?.type ?? null,
      ]),
      nodes,
    );
    assert.equal(root.lastNamedChild?.text, "int after;");
  }
});

test("mixed statement tails remain valid replacement lists at both parameter-name sizes", () => {
  const parser = createParser();
  for (const parameters of ["x,z", `x,${"z".repeat(914)}`]) {
    for (const body of [
      "(f(x))(int)+c; (T)(U*)p; if()",
      "(T)(f(x))(T)(U*)*p; if (x) while(y)",
    ]) {
      const root = parser.parse(
        `#define M(${parameters}) ${body}\nint after;`,
      ).rootNode;
      assert.equal(root.hasError, false, body);
      const [list] = root.descendantsOfType("replacement_list");
      assert.equal(list.text, body);
      assert.equal(root.lastNamedChild?.text, "int after;");
    }
  }
});

test("a cast operand can contain a nested macro when a sibling argument needs preprocessing tokens", () => {
  const parser = createParser();
  const cast = "(T)(T)(U*) + G(x,int)";
  const indirect = "(A)(union S)(G(p.m(int), 1))";
  for (const expression of [cast, indirect]) {
    for (const source of [
      `int g(void){return f(int,${expression},v);}`,
      `#define M f(int,${expression},v)\n`,
    ]) {
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      const [outer] = root.descendantsOfType("macro_invocation_candidate");
      const args = outer.childForFieldName("arguments");
      assert.deepEqual(
        args?.children.map((n) => n.text),
        ["int", ",", expression, ",", "v"],
      );
      const argument = args.namedChild(1);
      assert.equal(argument?.type, "macro_argument");
      assert.equal(argument.startIndex, source.indexOf(expression));
      assert.equal(argument.endIndex, argument.startIndex + expression.length);
      if (expression === cast) {
        assert.equal(argument.firstNamedChild?.type, "cast_expression");
        assert.equal(argument.firstNamedChild.text, cast);
        const [nested] = argument.descendantsOfType(
          "macro_invocation_candidate",
        );
        assert.equal(nested.text, "G(x,int)");
      }
    }
  }
});

test("a semicolon after parenthesized tokens stays inside one macro argument", () => {
  const root = createParser().parse(
    "int g(void){return f((A)(B)(C) ; int);}",
  ).rootNode;
  assert.equal(root.hasError, false);
  const [jump] = root.descendantsOfType("jump_statement");
  const call = jump.childForFieldName("value");
  assert.equal(call?.type, "macro_invocation_candidate");
  const args = call.childForFieldName("arguments");
  assert.equal(args?.type, "macro_argument_list");
  assert.equal(args.namedChildCount, 1);
  const argument = args.firstNamedChild;
  assert.equal(argument?.type, "macro_argument");
  assert.deepEqual(
    argument.children.map((child) => [child.type, child.text]),
    [
      ["macro_parenthesized_tokens", "(A)"],
      ["macro_parenthesized_tokens", "(B)"],
      ["macro_parenthesized_tokens", "(C)"],
      [";", ";"],
      ["identifier", "int"],
    ],
  );
});

test("a cast prefix without an operand retains balanced tokens and the other macro arguments", () => {
  const parser = createParser();
  const raw = "(B)(A)(U*)";
  const derived = "(G(x,int))(f(x))(f(x))(P*)a";
  for (const [args, expected] of Object.entries({
    [`${raw}, v`]: [raw, ",", "v"],
    [`${raw}, ${derived}, v`]: [raw, ",", derived, ",", "v"],
    [`v, ${raw}, (D)(E)(U*)*p`]: ["v", ",", raw, ",", "(D)(E)(U*)*p"],
    [`(D)(E)(U*)*p, ${raw}, v`]: ["(D)(E)(U*)*p", ",", raw, ",", "v"],
    [`v, /*gap*/ ${raw}, a[i,j]`]: [
      "v",
      ",",
      "/*gap*/",
      raw,
      ",",
      "a[i",
      ",",
      "j]",
    ],
  })) {
    for (const source of [
      `int g(void){return f(${args});}`,
      `#define M f(${args})\n`,
    ]) {
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, args);
      const [call] = root.descendantsOfType("macro_invocation_candidate");
      assert.equal(call?.childForFieldName("name")?.text, "f", source);
      const list = call.childForFieldName("arguments");
      assert.deepEqual(
        list?.children.map((n) => n.text),
        expected,
      );
      const argument = list.namedChildren.find((n) => n.text === raw);
      assert.ok(argument);
      assert.equal(argument.startIndex, source.indexOf(raw));
      assert.equal(argument.endIndex, argument.startIndex + raw.length);
      assert.deepEqual(
        argument.namedChildren.map((n) => [n.type, n.text]),
        ["(B)", "(A)", "(U*)"].map((text) => [
          "macro_parenthesized_tokens",
          text,
        ]),
      );
      assert.deepEqual(
        argument.lastNamedChild?.children.map((n) => n.text),
        ["(", "U", "*", ")"],
      );
      assert.equal(
        list.namedChildren.find((n) => n.text === "v")?.firstNamedChild?.type,
        "primary_expression",
      );
      for (const sibling of list.namedChildren.filter(
        (n) => n.text === "(D)(E)(U*)*p",
      )) {
        assert.equal(sibling.firstNamedChild?.type, "cast_expression");
        assert.deepEqual(
          sibling
            .descendantsOfType("cast_expression")
            .map((n) => n.childForFieldName("type")?.text),
          ["D", "E", "U*"],
        );
      }
    }
  }
});

test("a semicolon in the second argument keeps the nested call and both argument boundaries", () => {
  const parser = createParser();
  for (const [tail, kind, last] of [
    [";", "macro_invocation_candidate", "macro_argument"],
    ["", "postfix_expression", "cast_or_expression"],
  ]) {
    const root = parser.parse(
      `int g(void){return f(w, (f(x))(A)${tail});}`,
    ).rootNode;
    assert.equal(root.hasError, false);
    const [jump] = root.descendantsOfType("jump_statement");
    const call = jump.childForFieldName("value");
    assert.equal(call?.type, kind);
    const args = call.childForFieldName("arguments");
    assert.deepEqual(
      args?.children.map((n) => n.text),
      ["w", ",", `(f(x))(A)${tail}`],
    );
    assert.equal(args.lastNamedChild?.type, last);
    if (tail === ";") {
      const [inner] = args.descendantsOfType("macro_invocation_candidate");
      assert.equal(inner.childForFieldName("name")?.text, "f");
      assert.equal(
        inner.childForFieldName("arguments")?.firstNamedChild?.text,
        "x",
      );
      assert.equal(args.lastNamedChild.lastChild?.type, ";");
    }
  }
});

test("adjacent cast and call candidates keep every ambiguous parenthesized type", () => {
  const parser = createParser();
  for (const [expression, heads, operand] of [
    ["(a)(b)(c)", ["a", "b"], "(c)"],
    ["(a)(b)-(c)", ["a", "b"], "(c)"],
    ["(a)(b)(c)-d", ["a", "b", "c"], "d"],
    ["(a)(b[n])*(c)", ["a", "b[n]"], "(c)"],
    ["(a)(b)++(c)", ["a", "b"], "(c)"],
    ["(a)(b)((T*)p)", ["a", "b"], "((T*)p)"],
  ]) {
    for (const source of [
      `int v=${expression};`,
      `#define M ${expression}\n`,
    ]) {
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      const [candidate] = root.descendantsOfType("cast_or_expression");
      assert.equal(candidate?.text, expression, source);
      assert.deepEqual(
        candidate.namedChildren
          .filter((n) => n.type === "type_or_expression")
          .map((n) => n.text),
        heads,
        source,
      );
      assert.equal(
        candidate.childForFieldName("operand")?.text,
        operand,
        source,
      );
    }
  }
  const count = 128;
  const chain = "(a)".repeat(count);
  for (const { tail, kind, length } of [
    { tail: ";", kind: "type_or_expression", length: count - 1 },
    { tail: "x;", kind: "cast_expression", length: count },
  ]) {
    const root = parser.parse(`int v=${chain}${tail}`).rootNode;
    assert.equal(root.hasError, false);
    assert.equal(root.descendantsOfType(kind).length, length);
  }
  for (const replacement of ["&(a())(T){}", "&(a())(b[n])(c) /"]) {
    const root = parser.parse(`#define M ${replacement}\nint after;`).rootNode;
    assert.equal(root.hasError, false, replacement);
    assert.equal(
      root.firstNamedChild?.childForFieldName("replacement")?.text,
      replacement,
    );
    assert.equal(root.lastNamedChild?.text, "int after;");
  }
});

test("cast candidates span postfix operators and directive-only groups before an infix operator", () => {
  const parser = createParser();
  for (const expression of [
    "(a)++ - (b)++ - c",
    "(a)\n#pragma p\n+ (b)\n#if X\n#define M 1\n#endif\n& c",
  ]) {
    const root = parser.parse(`int x=${expression};`).rootNode;
    assert.equal(root.hasError, false, expression);
    const candidates = root.descendantsOfType("cast_or_expression");
    assert.equal(candidates.length, 1, expression);
    assert.deepEqual(
      candidates[0].namedChildren
        .filter((n) => n.type === "type_or_expression")
        .map((n) => n.text),
      ["a", "b"],
      expression,
    );
    assert.equal(candidates[0].childForFieldName("operand")?.text, "c");
  }
});

test("a macro candidate keeps raw arguments and definite casts after a closing parenthesis", () => {
  const root = createParser().parse("int x=F((a)+;, (int)-b, int);").rootNode;
  assert.equal(root.hasError, false);
  const args = root.descendantsOfType("macro_argument");
  assert.equal(args[0]?.firstNamedChild?.type, "macro_parenthesized_tokens");
  assert.equal(args[1]?.firstNamedChild?.type, "cast_expression");
});

test("type-dependent readings preserve only the ambiguity allowed by the surrounding syntax", () => {
  const parser = createParser();
  for (const [source, kind, spelling] of [
    ["void f(){T *p;}", "declaration_or_expression", "T *p"],
    ["void f(){for(T(*p)[n];;){}}", "declaration_or_expression", "T(*p)[n]"],
    ["void f(){T *(p)(T);}", "declaration_or_expression", "T *(p)(T)"],
    ["void f(){if(n) T*p;}", "multiplicative_expression", "T*p"],
    ["void f(){T*p+n; T x;}", "declaration", "T x;"],
    ["T(*x);", "declaration", "T(*x);"],
    ["T(*x)", "macro_invocation_candidate", "T(*x)"],
    ["int v=(T)*p;", "cast_or_expression", "(T)*p"],
    ["int v=(T)(x,y);", "cast_or_expression", "(T)(x,y)"],
    ["int v=(T)x;", "cast_expression", "(T)x"],
    ["int v=(int)*p;", "cast_expression", "(int)*p"],
    ["int v=sizeof(T[n]);", "type_or_expression", "T[n]"],
    ["_Alignas(T) int v;", "type_or_expression", "T"],
    ["int v=_Alignof(T);", "type_name", "T"],
    ["int f(T, U);", "parameter_identifiers", "T, U"],
    ["int f(int (T));", "named_or_abstract_declarator", "(T)"],
    ["int f(int (x[*]));", "named_or_abstract_declarator", "(x[*])"],
    ["int f(int (x[const *]));", "declarator", "(x[const *])"],
    ["int f(int (x)[const *]);", "declarator", "(x)[const *]"],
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
  const questions = "?".repeat(512);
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

test("a control line between the tokens of a conditional branch keeps the reading of that branch", () => {
  const parser = createParser();
  const shape = (node) =>
    node.type === "control_line"
      ? []
      : [
          node.type,
          ...node.children.flatMap((child, index) => {
            const inner = shape(child);
            return inner.length ? [[node.fieldNameForChild(index), inner]] : [];
          }),
        ];
  for (const source of [
    "#if A\nstatic | int x;\n#endif\n",
    "#if A\nint | x = 1;\n#endif\n",
    "struct S {\n#if A\nint | a;\n#endif\n};\n",
    "int f(a)\n#if A\nint | a;\n#endif\n{ return a; }\n",
    "void f(void){\n#if A\ny++ | ;\n#endif\n}\n",
    "void f(void){ if (y)\n#if A\ny++ | ;\n#else\ny--;\n#endif\nelse y = 0; }\n",
    "int a[] = {\n#if A\n1 | , 2,\n#endif\n};\n",
    "int n = sizeof(\n#if A\nint | *\n#endif\n);\n",
    "int f(int a,\n#if X\n...\n#if Y\n | int y\n#endif\n#else\nint b\n#endif\n);\n",
  ]) {
    const plain = parser.parse(source.replace("|", "")).rootNode;
    const directed = parser.parse(
      source.replace("|", "\n#pragma p\n"),
    ).rootNode;
    assert.equal(plain.hasError, false, source);
    assert.equal(directed.hasError, false, source);
    assert.deepEqual(shape(directed), shape(plain), source);
    assert.equal(directed.descendantsOfType("control_line").length, 1, source);
  }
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

test("a replacement owns complete pragma operators through its last token", () => {
  const parser = createParser();
  const pragma = '_Pragma("p")';
  const nested = `_Pragma(${pragma} L"q")`;
  for (const { body, children } of [
    {
      body: `${pragma} ${nested}`,
      children: ["pragma_operator", "pragma_operator"],
    },
    {
      body: `${pragma} x ${pragma} ${nested}`,
      children: [
        "pragma_operator",
        "declaration_or_expression",
        "pragma_operator",
        "pragma_operator",
      ],
    },
    {
      body: `@ ${nested} @`,
      children: [
        "preprocessing_token",
        "pragma_operator",
        "preprocessing_token",
      ],
    },
    {
      body: `[ ${pragma}`,
      children: ["preprocessing_token", "pragma_operator"],
    },
    {
      body: `${pragma} (T) (a+)`,
      children: ["pragma_operator", "replacement_group", "replacement_group"],
    },
    {
      body: "(a)(b) _Pragma(x)",
      children: [
        "replacement_group",
        "replacement_group",
        "preprocessing_token",
        "replacement_group",
      ],
    },
  ]) {
    const root = parser.parse(`#define M ${body} /* tail */\n`).rootNode;
    assert.equal(root.hasError, false, body);
    const line = root.firstNamedChild;
    const replacement = line?.childForFieldName("replacement");
    assert.equal(replacement?.text, body);
    assert.deepEqual(
      replacement.namedChildren.map((child) => child.type),
      children,
    );
    assert.equal(line?.lastNamedChild?.type, "comment");
  }
});

test("pragma operators preserve nested candidate expressions and argument boundaries", () => {
  const parser = createParser();
  const pragma = '_Pragma("p")';
  const argument = `${pragma} a ${pragma} + b ${pragma}`;
  const call = `F(G(${argument}, int) * c, ${pragma})`;
  for (const source of [`#define M ${call}\n`, `int v = ${call};`]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [product] = root.descendantsOfType("multiplicative_expression");
    assert.equal(
      product.childForFieldName("left")?.type,
      "macro_invocation_candidate",
    );
    assert.equal(product.childForFieldName("right")?.text, "c");
    const args = root.descendantsOfType("macro_argument");
    const inner = args.find((arg) => arg.text === argument);
    assert.deepEqual(
      inner?.namedChildren.map((n) => n.type),
      ["pragma_operator", "additive_expression", "pragma_operator"],
    );
    const sum = inner?.namedChild(1);
    assert.equal(sum?.childForFieldName("left")?.text, "a");
    assert.equal(sum?.childForFieldName("right")?.text, "b");
    assert.equal(sum?.namedChild(1)?.type, "pragma_operator");
    assert.equal(args.at(-1)?.text, pragma);
    assert.equal(args.at(-1)?.firstNamedChild?.type, "pragma_operator");
  }
});

test("pragma parentheses preserve a replacement's cast chain and parameter identifiers", () => {
  const parser = createParser();
  const pragma = '_Pragma("p")';
  for (const [body, expected] of [
    [`(a) ${pragma} (b) + c`, "cast_or_expression"],
    [`int f(a, _Pragma(${pragma} "q") b);`, "parameter_identifiers"],
  ]) {
    const root = parser.parse(`#define M ${body}\n`).rootNode;
    assert.equal(root.hasError, false, body);
    const [node] = root.descendantsOfType(expected);
    assert.ok(node?.descendantsOfType("pragma_operator").length, body);
  }
});
