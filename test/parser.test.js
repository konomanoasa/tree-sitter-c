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

test("replacement tokens retain their boundaries regardless of the C reading", () => {
  const parser = createParser();
  for (const [body, ...tokens] of [
    ["T *p", "T", "*", "p"],
    ["(T) x + y", "(T)", "x", "+", "y"],
    ["T : 3;", "T", ":", "3", ";"],
    ["(int)(T[2]) value", "(int)", "(T[2])", "value"],
    ['(T) "a" "b"', "(T)", '"a"', '"b"'],
    ["int name(T,U) { return 1; }", "int", "name(T,U)", "{ return 1; }"],
    ["F(T[2])T", "F(T[2])", "T"],
    ["F([x]) G({a,b})", "F([x])", "G({a,b})"],
    ["F (/*gap*/ (x,y),z)", "F (/*gap*/ (x,y),z)"],
    ["_Atomic??/\r\n(int) value", "_Atomic??/\r\n(int)", "value"],
    ["sizeof(T)*(x),", "sizeof(T)", "*", "(x)", ","],
    ["!(a){", "!", "(a)", "{"],
    ["x(1) ( } y : 3", "x(1)", "(", "}", "y", ":", "3"],
  ]) {
    const root = parser.parse(`#define M ${body}\nint after;`).rootNode;
    assert.equal(root.hasError, false, body);
    const list = root.firstNamedChild?.childForFieldName("replacement");
    assert.equal(list?.text, body);
    assert.deepEqual(
      list.namedChildren.map((node) => node.text),
      tokens,
      body,
    );
    assert.equal(root.lastNamedChild?.text, "int after;");
  }
});

test("deeply nested calls and adjacent calls keep every name and argument", () => {
  const parser = createParser();
  const depth = 128;
  for (const text of [
    `${"F(".repeat(depth)}[x]${")".repeat(depth)}`,
    "F([x]) ".repeat(depth),
  ]) {
    const root = parser.parse(`#define M ${text}\n`).rootNode;
    assert.equal(root.hasError, false);
    const calls = root.descendantsOfType("macro_invocation_candidate");
    assert.equal(calls.length, depth);
    assert.ok(
      calls.every((call) => call.childForFieldName("name")?.text === "F"),
    );
    assert.deepEqual(
      calls
        .at(-1)
        ?.childForFieldName("arguments")
        ?.firstNamedChild?.namedChildren.map((n) => [n.type, n.text]),
      [
        ["preprocessing_token", "["],
        ["preprocessing_token", "x"],
        ["preprocessing_token", "]"],
      ],
    );
  }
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
      assert.equal(group.firstNamedChild?.type, "preprocessing_token", tail);
      assert.equal(group.firstNamedChild.text, "T", tail);
    }
    assert.equal(root.lastNamedChild?.text, "int after;");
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

test("a replacement argument keeps nested candidates around other preprocessing tokens", () => {
  const root = createParser().parse(
    "#define M OUT(F(1, (T*)p) @ Z(a))\nint after;\n",
  ).rootNode;
  assert.equal(root.hasError, false);
  const [argument] = root.descendantsOfType("macro_argument");
  assert.deepEqual(
    argument.namedChildren.map((n) => [n.type, n.text]),
    [
      ["macro_invocation_candidate", "F(1, (T*)p)"],
      ["preprocessing_token", "@"],
      ["macro_invocation_candidate", "Z(a)"],
    ],
  );
  assert.equal(
    argument.descendantsOfType("macro_parenthesized_tokens")[0]?.text,
    "(T*)",
  );
});

test("replacement references match entire preprocessing identifiers including candidate names", () => {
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
      assert.equal(refs[0].parent?.parent?.type, "preprocessing_token");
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
  assert.equal(refs[0].text, name);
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

test("preprocessing numbers include literal dollars and identifier continuations", () => {
  const parser = createParser();
  const root = parser.parse(
    "#define M 0$ .5$e+2 1\\u0300x 1\\u0024a\n",
  ).rootNode;
  assert.equal(root.hasError, false);
  const [body] = root.descendantsOfType("replacement_list");
  assert.deepEqual(
    body.namedChildren.map((n) => [n.text, n.firstNamedChild?.type]),
    [
      ["0$", "pp_number"],
      [".5$e+2", "pp_number"],
      ["1\\u0300x", "pp_number"],
      ["1", "pp_number"],
      ["\\u0024", "other_preprocessing_token"],
      ["a", "identifier"],
    ],
  );
});

test("a literal dollar in an identifier or a C numeric constant is rejected", () => {
  const parser = createParser();
  for (const source of ["int p$;", "#define M $p\n", "int n = 0$;"])
    assert.equal(parser.parse(source).rootNode.hasError, true, source);
});

test("a universal character name above 10FFFF is one preprocessing token", () => {
  const root = createParser().parse(
    "#define M a\\U00110000b \\Uffffffff\n",
  ).rootNode;
  assert.equal(root.hasError, false);
  const [body] = root.descendantsOfType("replacement_list");
  assert.deepEqual(
    body.namedChildren.map((node) => [node.text, node.firstNamedChild?.type]),
    [
      ["a", "identifier"],
      ["\\U00110000", "other_preprocessing_token"],
      ["b", "identifier"],
      ["\\Uffffffff", "other_preprocessing_token"],
    ],
  );
});

test("error text keeps unmatched quotes, dollars and forbidden universal names", () => {
  const root = createParser().parse(
    'int a\n#if X\n#error \'\' "\\q\n#error can\'t use $x "ab" \\u0041 u8"\n#endif\n= 1;\n',
  ).rootNode;
  assert.equal(root.hasError, false);
  assert.deepEqual(
    root
      .descendantsOfType("control_line")
      .flatMap((line) => line.descendantsOfType("preprocessing_token"))
      .map((node) => [node.text, node.firstNamedChild?.type]),
    [
      ["'", "other_preprocessing_token"],
      ["'", "other_preprocessing_token"],
      ['"', "other_preprocessing_token"],
      ["\\", "other_preprocessing_token"],
      ["q", "identifier"],
      ["can", "identifier"],
      ["'", "other_preprocessing_token"],
      ["t", "identifier"],
      ["use", "identifier"],
      ["$x", "identifier"],
      ['"ab"', "string_literal"],
      ["\\u0041", "other_preprocessing_token"],
      ["u8", "identifier"],
      ['"', "other_preprocessing_token"],
    ],
  );
  const [declarator] = root.descendantsOfType("init_declarator");
  assert.equal(declarator.childForFieldName("initializer")?.text, "1");
});

test("crossed delimiters and invalid preprocessing numbers retain source order", () => {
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
      ["preprocessing_token", "return"],
      ["preprocessing_token", "2"],
    ],
  );
  assert.equal(replacement?.descendantsOfType("pp_number")[0].childCount, 0);
  assert.equal(root.lastNamedChild?.text, "int next;");
});

test("unmatched delimiters leave each intervening preprocessing token intact", () => {
  const parser = createParser();
  for (const [body, ...tokens] of [
    ["( }", "(", "}"],
    ["{ ( }", "{", "(", "}"],
    ["(a, b }", "(", "a", ",", "b", "}"],
    ["( int ]", "(", "int", "]"],
    ["F([", "F", "(", "["],
  ]) {
    const root = parser.parse(`#define M ${body}\nint next;`).rootNode;
    assert.equal(root.hasError, false, body);
    const list = root.firstNamedChild?.childForFieldName("replacement");
    assert.deepEqual(
      list?.namedChildren.map((n) => [n.type, n.text]),
      tokens.map((text) => ["preprocessing_token", text]),
      body,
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
    ["stringification", "#x"],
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

test("macro candidates preserve empty slots and split only on commas outside parentheses", () => {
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
    "F((_Alignas)x, (a)(static)x)": ["(_Alignas)x", "(a)(static)x"],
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

test("candidate arguments have the same token tree in C, replacements and preprocessing conditions", () => {
  const parser = createParser();
  const expression = "F(G(a+1,int) + H(b, int), a[i,j], int)";
  for (const source of [
    `int x=${expression};`,
    `${expression}\n`,
    `#define M ${expression}\n`,
    `#if ${expression} && 1\n#endif\n`,
    `#if prefix ${expression} tail\n#endif\n`,
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [outer, g, h] = root.descendantsOfType("macro_invocation_candidate");
    assert.equal(outer.text, expression, source);
    const args = outer.childForFieldName("arguments");
    assert.deepEqual(
      args?.children.map((n) => n.text),
      ["G(a+1,int) + H(b, int)", ",", "a[i", ",", "j]", ",", "int"],
      source,
    );
    assert.deepEqual(
      args.firstNamedChild?.namedChildren.map((n) => [n.type, n.text]),
      [
        ["macro_invocation_candidate", "G(a+1,int)"],
        ["preprocessing_token", "+"],
        ["macro_invocation_candidate", "H(b, int)"],
      ],
      source,
    );
    assert.equal(h.childForFieldName("name")?.text, "H");
    assert.deepEqual(
      g
        .childForFieldName("arguments")
        ?.firstNamedChild?.namedChildren.map((n) => [
          n.type,
          n.firstChild?.type,
          n.text,
        ]),
      [
        ["preprocessing_token", "identifier", "a"],
        ["preprocessing_token", "+", "+"],
        ["preprocessing_token", "pp_number", "1"],
      ],
      source,
    );
  }
});

test("defined and nested calls survive token arguments and an unmatched condition parenthesis", () => {
  const parser = createParser();
  const call = "F(defined X, (defined(Y) + 1), G(,))";
  for (const condition of [`${call} && 1`, `prefix ${call}`, `OPEN(${call}`]) {
    const root = parser.parse(`#if ${condition}\n#endif\n`).rootNode;
    assert.equal(root.hasError, false, condition);
    assert.deepEqual(
      root
        .descendantsOfType("defined_expression")
        .map((n) => n.childForFieldName("name")?.text),
      ["X", "Y"],
    );
    assert.deepEqual(
      root.descendantsOfType("macro_invocation_candidate").map((n) => n.text),
      [call, "G(,)"],
    );
    assert.equal(root.descendantsOfType("additive_expression").length, 0);
    assert.equal(
      root.descendantsOfType("logical_and_expression").length,
      condition.endsWith("&& 1") ? 1 : 0,
    );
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

test("only direct C calls keep expressions with distinct preprocessing separators", () => {
  const parser = createParser();
  for (const { spelling, cArgs, positions, tokens } of [
    {
      spelling: "H((S){1,2})",
      cArgs: [["postfix_expression", "(S){1,2}"]],
      positions: [5],
      tokens: ["(S){1", ",", "2}"],
    },
    {
      spelling: "H((T*)p, a[i,j])",
      cArgs: [
        ["cast_expression", "(T*)p"],
        ["macro_argument_separator", ","],
        ["postfix_expression", "a[i,j]"],
      ],
      positions: [5, 10],
      tokens: ["(T*)p", ",", "a[i", ",", "j]"],
    },
  ]) {
    const root = parser.parse(`int x=${spelling};`).rootNode;
    assert.equal(root.hasError, false, spelling);
    const [args] = root.descendantsOfType("call_or_macro_argument_list");
    assert.deepEqual(
      args.namedChildren.map((n) => [n.type, n.text]),
      cArgs,
      spelling,
    );
    assert.deepEqual(
      args
        .descendantsOfType("macro_argument_separator")
        .map((n) => n.startIndex - args.startIndex),
      positions,
      spelling,
    );
    for (const source of [
      `#define M ${spelling}\n`,
      `int x=OUT(${spelling},int);`,
    ]) {
      const tree = parser.parse(source).rootNode;
      assert.equal(tree.hasError, false, source);
      const nested = tree
        .descendantsOfType("macro_invocation_candidate")
        .find((n) => n.text === spelling);
      assert.deepEqual(
        nested?.childForFieldName("arguments")?.children.map((n) => n.text),
        tokens,
        source,
      );
      assert.equal(
        tree.descendantsOfType("macro_argument_separator").length,
        0,
      );
    }
  }
});

test("each call owns only preprocessing separators outside its nested parentheses", () => {
  const parser = createParser();
  const source = "int x=H(a[(i,j),k], (G((S){1,2})), test?u,v:w);";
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
});

test("a candidate inside a split C call suspends its outer separators", () => {
  const source = "int x=H(a[i,j],F(G(a,b), int),b[k,l]);";
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  assert.deepEqual(
    root.descendantsOfType("macro_argument_separator").map((n) => n.startIndex),
    [",j", ",F", ",b[", ",l"].map((t) => source.indexOf(t)),
  );
  assert.deepEqual(
    root.descendantsOfType("macro_argument_list").map((n) => n.text),
    ["G(a,b), int", "a,b"],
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

test("a conditional group in parentheses belongs to the only construct that can own it", () => {
  const parser = createParser();
  const either = (a, b) => `\n#if A\n${a}\n#else\n${b}\n#endif\n`;
  for (const [operand, owner] of [
    [`(a)(${either("b", "c")})`, "argument_expression_list"],
    [`(a)(b${either(",c", "")})&d`, "argument_expression_list"],
    [`(a(${either("b", "c")}))&d`, "argument_expression_list"],
    [`sizeof(a(${either("b", "c")}))`, "argument_expression_list"],
    [`(a[${either("b", "c")}])&d`, "postfix_expression"],
    [`(a)(b?${either("c", "d")}:e)`, "conditional_expression"],
    [`(a)((${either("b", "c")}))`, "primary_expression"],
    [`(${either("a", "b")})&c`, "primary_expression"],
    [`(${either("int", "a")})&c`, "specifier_qualifier_list"],
    [`(const${either("int", "a")}*)c`, "specifier_qualifier_list"],
    [`sizeof(${either("int*", '"a"')})`, "unary_expression"],
    [`sizeof(${either(either("int", "a"), "1")})`, "unary_expression"],
    [`(sizeof(${either("int*", '"a"')}))`, "unary_expression"],
  ]) {
    const source = `int v=${operand};`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [group] = root.descendantsOfType("if_section");
    assert.equal(group.parent?.type, owner, source);
  }
});

test("a directive inside parentheses keeps the readings it has alone", () => {
  const parser = createParser();
  for (const line of [
    "#define X (T)x",
    "#define X f(a b)",
    "#define X (a)(b)(c)d",
    "#define X(a) (a)(T)x",
    "#if (A)+(B)\n#endif",
    "#pragma omp (a)(b)",
  ]) {
    const type = line.startsWith("#if") ? "if_section" : "control_line";
    const [alone] = parser
      .parse(`${line}\nint a;`)
      .rootNode.descendantsOfType(type);
    for (const [before, after] of [
      ["((1)+", "(2)+(3)+(4)+(5))"],
      ["f((1),", "(2),(3),(4),(5))"],
      ["(a)", "(b)(c)&d"],
    ]) {
      const source = `int v=${before}\n${line}\n${after};`;
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      const [inside] = root.descendantsOfType(type);
      assert.equal(inside.toString(), alone.toString(), source);
    }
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

test("a missing token in a declaration or block leaves the following declaration intact", () => {
  const parser = createParser();
  for (const broken of [
    "int a b + c;",
    "int t a << 1;",
    "void f int a) { return; }",
    "int f)void) { return 1; }",
    "void f(void) { if (a) { } int g(void) { }",
  ]) {
    const root = parser.parse(`${broken} int after;`).rootNode;
    assert.equal(root.hasError, true, broken);
    assert.equal(root.lastNamedChild?.type, "external_declaration", broken);
    assert.equal(root.lastNamedChild?.text, "int after;", broken);
    assert.equal(root.lastNamedChild?.hasError, false, broken);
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

test("a typedef without a type takes the next identifier as its type", () => {
  const parser = createParser();
  for (const [source, ...types] of [
    ["typedef U (x);", "U"],
    ["const typedef U (x);", "U"],
    ["int typedef const U (x);"],
    ["#if A\ntypedef\n#endif\nU (x);", "U"],
    [
      "#if A\ntypedef\n#if B\nconst\n#endif\n#else\nextern\n#endif\nU (x);",
      "U",
    ],
    ["#if A\ntypedef int\n#else\nextern T\n#endif\nU (x);", "T"],
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    assert.deepEqual(
      root.descendantsOfType("typedef_name").map((node) => node.text),
      types,
      source,
    );
  }
});

test("a group keeps its owner when its branches hold further groups", () => {
  const parser = createParser();
  const split = (text) => `#if Y\n${text}\n#else\n${text}\n#endif`;
  for (const [source, owner] of [
    ["int f(int a,\n#if A\n@\nint\n#else\nlong\n#endif\n);", "parameter_list"],
    ["int f(int a,\n#if A\n@\n#endif\nint b);", "declaration_specifiers"],
    [
      "int f(int a,\n#if A\n@\n#endif\n#if B\nint\n#else\nlong\n#endif\n, int b);",
      "declaration_specifiers",
    ],
    [
      "int v = sizeof(\n#if A\n@\nint\n#else\nlong\n#endif\n);",
      "unary_expression",
    ],
    ["struct S {\n#if A\n@\n#endif\nint a; };", "specifier_qualifier_list"],
  ]) {
    for (const modifier of ["const", split("const"), split(split("const"))]) {
      const text = source.replace("@", modifier);
      const root = parser.parse(text).rootNode;
      assert.equal(root.hasError, false, text);
      const [group] = root.descendantsOfType("if_section");
      assert.equal(group.parent?.type, owner, text);
    }
  }
});

test("a name after types in every nested branch stays the declared parameter", () => {
  const types =
    "#if B\n#if C\nT\n#else\nint\n#endif\n#else\n#if D\nint\n#else\nU\n#endif\n#endif";
  const source = `int f(\n#if A\nint\n#else\n${types}\nx\n#endif\n);`;
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false, source);
  const name = root
    .descendantsOfType("identifier")
    .find((node) => node.text === "x");
  assert.equal(name?.parent?.type, "direct_declarator", source);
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
    "#if A\nunsigned\n#if B\nint\n#endif\ny\n#else\n#endif",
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

test("quadrupling the comments before a call argument reads a linear number of characters", () => {
  const parser = createParser();
  function characters(comments) {
    let count = 0;
    parser.setLogger((action) => {
      if (action === "consume") count++;
    });
    const source = `int v = f(${"/* c */\n".repeat(comments)}b);`;
    const root = parser.parse(source).rootNode;
    parser.setLogger(null);
    assert.equal(root.hasError, false);
    assert.equal(root.descendantsOfType("comment").length, comments);
    assert.ok(count >= source.length);
    return count;
  }
  assert.ok(characters(64) < 5 * characters(16));
});

test("a chain of subscripted cast candidates keeps each head and operator in source order", () => {
  const parser = createParser();
  const expression = "(a[i])+(b[j])-(c[k])*(d[l])&(e[m])+(f[n])";
  const source = `int x=${expression};`;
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
});

test("ambiguous C spellings retain their roles in blocks and operands", () => {
  const parser = createParser();
  for (const [item, type] of [
    ["a", "declaration_or_expression"],
    ["a*b", "declaration_or_expression"],
    ["a((b))", "declaration_or_expression"],
    ["a(b(c()))", "declaration_or_expression"],
    ["a()", "type_or_expression"],
    ["a[b]()", "type_or_expression"],
    ["a(b,c)", "type_or_expression"],
    ["a(b,c())", "type_or_expression"],
    ["a(b*c)", "type_or_expression"],
  ]) {
    const source =
      type === "type_or_expression"
        ? `int v=sizeof(${item});`
        : `void g(void){${item};}`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    assert.equal(root.descendantsOfType(type)[0]?.text, item);
  }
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
      argument: "(T)(int * _Atomic (*))p",
      kind: "cast_expression",
      types: ["T", "int * _Atomic (*)"],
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

test("an operand has the same tree in every expression context", () => {
  const parser = createParser();
  for (const [operand, type] of [
    ["(T (*)[n])c", "cast_expression"],
    ["(const c)d", "cast_expression"],
    ["(struct c *)d", "cast_expression"],
    ["(a)(b)(int)c", "cast_expression"],
    ["(a)(b)--(c){d}", "cast_expression"],
    ["(a)(b(int))&c", "cast_expression"],
    ["(a)(b)(c(int))&d", "cast_expression"],
    ["(b(int))(c)", "cast_expression"],
    ["(a)(b)(c)->d", "cast_or_expression"],
    ["(a)(f((int)b,c))->d", "cast_or_expression"],
    ["(va_arg(ap,int))&d", "and_expression"],
    ["sizeof(b(int))", "unary_expression"],
    ["sizeof(a((b*)(c)))", "unary_expression"],
    ["(a)(F(b.c d))", "cast_or_expression"],
  ]) {
    const trees = [
      `int v=${operand};`,
      `int v=f(${operand},x);`,
      `void g(void){f(${operand});}`,
      `void g(void){return ${operand};}`,
      `void g(void){if(x)y=${operand};}`,
    ].map((source) => {
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      return root
        .descendantsOfType(type)
        .find((node) => node.text === operand)
        ?.toString();
    });
    assert.ok(trees[0], operand);
    for (const tree of trees) assert.equal(tree, trees[0], operand);
  }
});

test("parentheses after a statement head start its body", () => {
  const parser = createParser();
  for (const [head, tail, body] of [
    ["if(q)", "", "(a)(b)+=c;"],
    ["while(q)", "", "(T)(x);"],
    ["for(;;)", "", "(a)(b)=c;"],
    ["switch(q)", "", "(a)&(b)&c;"],
    ["do ", "while(q);", "(a)(b)++;"],
  ]) {
    const source = `void g(void){${head}${body}${tail}}`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [statement] = root.descendantsOfType("expression_statement");
    assert.equal(statement.text, body, source);
    assert.equal(statement.parent?.parent?.type, "compound_statement", source);
  }
});

test("assignment syntax distinguishes grouped macro tokens from C expressions", () => {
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
      `int g(void){return f(v, ${expression});}`,
    ).rootNode;
    assert.equal(root.hasError, false, expression);
    const [jump] = root.descendantsOfType("jump_statement");
    const call = jump.childForFieldName("value");
    assert.equal(call?.type, "postfix_expression", expression);
    const node = call.childForFieldName("arguments")?.lastNamedChild;
    assert.equal(node?.type, kind, expression);
    assert.equal(node.text, expression);
    assert.equal(node.childForFieldName(field)?.text, value);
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

test("a semicolon in a replacement preserves the roles of following preprocessing tokens", () => {
  const parser = createParser();
  const statement = "(T)(f(x))(_Atomic(int))+c;";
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
      nodes: [["stringification", "#arg", "identifier"]],
    },
  ]) {
    const root = parser.parse(
      `#define ${macro} ${statement} ${tail}\nint after;`,
    ).rootNode;
    assert.equal(root.hasError, false, tail);
    const [list] = root.descendantsOfType("replacement_list");
    assert.deepEqual(
      list.namedChildren.slice(0, 6).map((n) => n.text),
      ["(T)", "(f(x))", "(_Atomic(int))", "+", "c", ";"],
    );
    const tokens = list.namedChildren.slice(6);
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

test("parenthesized tokens and nested invocations preserve their argument range", () => {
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
        assert.equal(
          argument.firstNamedChild?.type,
          "macro_parenthesized_tokens",
        );
        assert.equal(argument.firstNamedChild.text, "(T)");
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
      ["preprocessing_token", ";"],
      ["preprocessing_token", "int"],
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
        "preprocessing_token",
      );
      const sibling = list.namedChildren.find((n) => n.text === "(D)(E)(U*)*p");
      if (sibling)
        assert.deepEqual(
          sibling.namedChildren.map((n) => n.text),
          ["(D)", "(E)", "(U*)", "*", "p"],
        );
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
      assert.equal(args.lastNamedChild.lastChild?.type, "preprocessing_token");
      assert.equal(args.lastNamedChild.lastChild.text, ";");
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
    const source = `int v=${expression};`;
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
    assert.equal(candidate.childForFieldName("operand")?.text, operand, source);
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

test("type-dependent readings preserve only the ambiguity allowed by the surrounding syntax", () => {
  const parser = createParser();
  for (const [source, kind, spelling] of [
    ["void f(){T *p;}", "declaration_or_expression", "T *p"],
    ["void f(){for(T(*p)[n];;){}}", "declaration_or_expression", "T(*p)[n]"],
    ["void f(){T *(p)(T);}", "declaration_or_expression", "T *(p)(T)"],
    ["void f(){if(n) T*p;}", "multiplicative_expression", "T*p"],
    ["void f(){T*p+n; T x;}", "declaration", "T x;"],
    ["void f(){T *g(U[],V[],W[]);}", "declaration", "T *g(U[],V[],W[]);"],
    ["void f(){T((g)(U[],V[],W[]));}", "declaration", "T((g)(U[],V[],W[]));"],
    [
      "void f(){for(T *g(U[],V[],W[]);;);}",
      "declaration",
      "T *g(U[],V[],W[]);",
    ],
    ["void f(){T *g(U[],1);}", "macro_invocation_candidate", "g(U[],1)"],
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
    ["int f(int (T(b)));", "parenthesized_group", "(b)"],
    ["int f(int (T(b(c))));", "parenthesized_group", "(c)"],
    ["int f(T(b(c[n])));", "parenthesized_group", "(c[n])"],
    [
      "int f(int (T(b)[const *]));",
      "named_or_abstract_declarator",
      "(T(b)[const *])",
    ],
    ["int f(int (T(b,c)[const *]));", "declarator", "T(b,c)[const *]"],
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

test("a member declaration list owns its directives and directive-only groups", () => {
  const parser = createParser();
  const include = '#include "fields.h"\n';
  const group = `#if A\n${include}#else\n#if B\n#pragma note\n#endif\n#endif\n`;
  for (const [body, expected] of [
    [include, ["control_line"]],
    [group, ["if_section"]],
    [
      `${group}int a;\n${group}int b;\n${include}${group}`,
      [
        "if_section",
        "struct_declaration",
        "if_section",
        "struct_declaration",
        "control_line",
        "if_section",
      ],
    ],
  ]) {
    for (const source of [
      `struct S {\n${body}};`,
      `int a = (T)(struct S {\n${body}})b;`,
    ]) {
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      const [list] = root.descendantsOfType("struct_declaration_list");
      assert.deepEqual(
        list.namedChildren.map((child) => child.type),
        expected,
        source,
      );
    }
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
    ["int * _Atomic", "(x);", false],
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

test("each kind of list finds a separator path through nested groups", () => {
  const parser = createParser();
  for (const [owner, head, first, second, tail] of [
    ["argument_expression_list", "int n=f(", "1", "b", ");"],
    ["parameter_list", "int f(", "int a", "int *b", ");"],
    ["init_declarator_list", "int ", "a=1", "*b", ";"],
    ["init_declarator_list", "typedef int ", "a", "*b", ";"],
    ["init_declarator_list", "int f(a,b) int ", "a", "*b", ";{}"],
    ["struct_declarator_list", "struct S{int ", "a:1", "*b", ";};"],
    ["initializer_list", "int v[]={", "1", "{2}", "};"],
    ["enumerator_list", "enum E{", "A", "B=2", "};"],
    ["generic_assoc_list", "int n=_Generic(0,", "int:1", "default:2", ");"],
  ]) {
    for (const body of [
      `\n#if A\n${first}\n#elif B\n${first},\n#endif\n#if A\n#elif B\n#if C\n${first}\n#endif\n#if D\n,\n#endif\n#endif\n${second}`,
      `\n#if A\n#else\n#if B\n#elif C\n${first}\n#endif\n${second}\n#endif\n`,
    ]) {
      const source = `${head}${body}${tail}`;
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      const sections = root.descendantsOfType("if_section");
      assert.equal(sections.length, body.split("#if ").length - 1, source);
      for (const section of sections)
        assert.equal(section.parent?.type, owner, source);
    }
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

test("directives and pragma operators keep the word or operator before a parenthesis", () => {
  const parser = createParser();
  for (const gap of [
    "\n#define M(a) (a\n",
    "\n#if A\n#undef M\n#else\n#endif\n",
    ' _Pragma("p") ',
  ]) {
    for (const [source, type, text] of [
      [`int v = sizeof${gap}(T)(x);`, "postfix_expression", "(T)(x)"],
      [`_Alignas${gap}(T) int v;`, "type_or_expression", "T"],
      [`int v = &${gap}(a)(b) = 1;`, "cast_or_expression", "(a)(b)"],
      [`int v = *(T *)${gap}(a)(b) = 1;`, "cast_or_expression", "(a)(b)"],
    ]) {
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      assert.deepEqual(
        root.descendantsOfType(type).map((n) => n.text),
        [text],
        source,
      );
    }
  }
});

test("an assignment after #else is read without the last token of the branch before it", () => {
  const source = "int v = (\n#if A\n(a)\n#else\n(b)(c) = 1\n#endif\n);";
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  const [assignment] = root.descendantsOfType("assignment_expression");
  assert.equal(assignment?.text, "(b)(c) = 1");
  assert.equal(
    assignment.childForFieldName("left")?.type,
    "postfix_expression",
  );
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
        "preprocessing_token",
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
        "macro_invocation_candidate",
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

test("pragma operators stay within the argument including at either boundary", () => {
  const parser = createParser();
  const pragma = '_Pragma("p")';
  const argument = `${pragma} a ${pragma} + b ${pragma}`;
  const call = `F(G(${argument}, int) * c, ${pragma}, int)`;
  for (const source of [
    `#define M ${call}\n`,
    `#if ${call} && 1\n#endif\n`,
    `int v = ${call};`,
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [outer, inner] = root.descendantsOfType("macro_invocation_candidate");
    const args = outer.childForFieldName("arguments");
    assert.equal(args?.namedChild(1)?.text, pragma);
    assert.equal(args.namedChild(1)?.firstNamedChild?.type, "pragma_operator");
    const first = inner.childForFieldName("arguments")?.firstNamedChild;
    assert.equal(first?.text, argument);
    assert.deepEqual(
      first.namedChildren.map((n) => [n.type, n.text]),
      [
        ["pragma_operator", pragma],
        ["preprocessing_token", "a"],
        ["pragma_operator", pragma],
        ["preprocessing_token", "+"],
        ["preprocessing_token", "b"],
        ["pragma_operator", pragma],
      ],
    );
  }
});
