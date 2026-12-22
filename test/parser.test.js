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
    ["a: :b", "a", ":", ":", "b"],
    ["a:/**/:b", "a", ":", "/**/", ":", "b"],
    ["a:??/\n:b", "a", ":??/\n:", "b"],
    [":::", "::", ":"],
    ["<::x", "<:", ":", "x"],
    ["(int)(T[2]) value", "(int)", "(T[2])", "value"],
    ['(T) "a" "b"', "(T)", '"a"', '"b"'],
    ["int name(T,U) { return 1; }", "int", "name", "(T,U)", "{ return 1; }"],
    ["F(T[2])T", "F", "(T[2])", "T"],
    ["F([x]) G({a,b})", "F", "([x])", "G", "({a,b})"],
    ["F (/*gap*/ (x,y),z)", "F", "(/*gap*/ (x,y),z)"],
    ["_Atomic??/\r\n(int) value", "_Atomic", "(int)", "value"],
    ["sizeof(T)*(x),", "sizeof", "(T)", "*", "(x)", ","],
    ["!(a){", "!", "(a)", "{"],
    ["x(1) ( } y : 3", "x", "(1)", "(", "}", "y", ":", "3"],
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

test("deeply nested and adjacent replacement groups exclude the preceding identifier", () => {
  const parser = createParser();
  const depth = 128;
  for (const text of [
    `${"F(".repeat(depth)}[x]${")".repeat(depth)}`,
    "F([x]) ".repeat(depth),
  ]) {
    const root = parser.parse(`#define M ${text}\n`).rootNode;
    assert.equal(root.hasError, false);
    const groups = root
      .descendantsOfType("pp_group")
      .filter((n) => n.firstChild?.type === "(");
    assert.equal(groups.length, depth);
    assert.ok(groups.every((n) => n.previousNamedSibling?.text === "F"));
    const inner = groups.at(-1)?.firstNamedChild;
    assert.equal(inner?.type, "pp_group");
    assert.equal(inner.text, "[x]");
    assert.equal(inner.firstNamedChild?.text, "x");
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
      [...Array(4).fill(["pp_group", "(T)"]), ...expected],
    );
    for (const group of list.namedChildren.slice(0, 4)) {
      assert.equal(group.firstNamedChild?.type, "preprocessing_token", tail);
      assert.equal(group.firstNamedChild.text, "T", tail);
    }
    assert.equal(root.lastNamedChild?.text, "int after;");
  }
});

test("adjacent replacement groups retain nested brackets, braces, commas and splices", () => {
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
      .descendantsOfType("pp_group")
      .map((group) => group.namedChildren.map((n) => n.text)),
    [
      ["FILE_DESCRIPTOR", ",", "IO_NUMBER_BEGIN_PIECE"],
      ["WORD", ",", "(A,B)"],
      ["A", ",", "B"],
      ["(S)", "{1,2}", ",", "int"],
      ["S"],
      ["1", ",", "2"],
      ["OUT", "(@ X(a,b), int)", "OTHER", "(,)"],
      ["@", "X", "(a,b)", ",", "int"],
      ["a", ",", "b"],
      [","],
      ["(a[i,j] @ (a,b))"],
      ["a", "[i,j]", "@", "(a,b)"],
      ["i", ",", "j"],
      ["a", ",", "b"],
    ],
  );
});

test("a do while replacement keeps keywords and names as preprocessing identifiers", () => {
  const root = createParser().parse(
    "#define M(x) do { if (x) break; f(x); } while (0)\n",
  ).rootNode;
  assert.equal(root.hasError, false);
  const [list] = root.descendantsOfType("replacement_list");
  assert.deepEqual(
    list.namedChildren.map((n) => [n.type, n.text]),
    [
      ["preprocessing_token", "do"],
      ["pp_group", "{ if (x) break; f(x); }"],
      ["preprocessing_token", "while"],
      ["pp_group", "(0)"],
    ],
  );
  const names = list.descendantsOfType("identifier");
  assert.deepEqual(
    names.map((n) => n.text),
    ["do", "if", "x", "break", "f", "x", "while"],
  );
  assert.ok(names.every((n) => n.parent?.type === "preprocessing_token"));
  assert.deepEqual(
    list.descendantsOfType("macro_parameter_reference").map((n) => n.text),
    ["x", "x"],
  );
});

test("replacement references match entire identifiers even before parentheses", () => {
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
    "F(...) #__VA_\\\nARGS__ ## __VA_ARGS__": [
      "__VA_\\\nARGS__",
      "__VA_ARGS__",
    ],
    "F(x) x1 + xx + x": ["x"],
    'F(L) L"L" /* L */ + L': ["L"],
    "F(x) 'x' + 1ex": [],
    "F (x) v.x": [],
    "F(__VA_ARGS__) __VA_ARGS__": ["__VA_ARGS__"],
    "F(x) __VA_ARGS__": [],
    "F(...) __VA_ARGS__suffix": [],
    "F($x) $x + $xy": ["$x"],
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
    assert.ok(
      refs.every((n) =>
        ["preprocessing_token", "stringification"].includes(
          n.parent?.parent?.type ?? "",
        ),
      ),
    );
  }
});

test("stringification matches complete logical parameter names and paste operators retain their own ranges", () => {
  const parser = createParser();
  const prefixRepeats = 600;
  const long = "abc".repeat(prefixRepeats);
  for (const { definition, names, pastes } of [
    { definition: "F(x) #x #y #x", names: ["x", "x"], pastes: [] },
    {
      definition: "F(if, ...) %:if ??=__VA_ARGS__ #other",
      names: ["if", "__VA_ARGS__"],
      pastes: [],
    },
    {
      definition: "F(x) #__VA_ARGS__ # /*x*/ x",
      names: ["x"],
      pastes: [],
    },
    {
      definition: "F(__VA_ARGS__, x, ...) #x #__VA_ARGS__",
      names: ["x", "__VA_ARGS__"],
      pastes: [],
    },
    { definition: "F(α) #\\u03B1", names: ["\\u03B1"], pastes: [] },
    { definition: "F(\\u03B1) #α", names: ["α"], pastes: [] },
    {
      definition: `F(${long}z) #${long}a #${long}z`,
      names: [`${long}z`],
      pastes: [],
    },
    { definition: "F(ab) #a??/\nb", names: ["a??/\nb"], pastes: [] },
    {
      definition: "F(a,b) ## a ## b %:%: a ##",
      names: [],
      pastes: ["##", "%:%:"],
    },
    { definition: "HASH_HASH # ## #", names: [], pastes: ["##"] },
    { definition: "M(x) a ## +", names: [], pastes: ["##"] },
    { definition: 'M "__VA_ARGS__" /* ## */', names: [], pastes: [] },
    { definition: "F a ## b #x", names: [], pastes: ["##"] },
    { definition: 'F(x) "#x ##" /* #x */ #x', names: ["x"], pastes: [] },
  ]) {
    const root = parser.parse(`#define ${definition}\n`).rootNode;
    assert.equal(root.hasError, false, definition);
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

test("hash and paste spellings outside their operator forms remain individual preprocessing tokens", () => {
  const parser = createParser();
  for (const [definition, spelling] of [
    ["M ## a", "##"],
    ["M x %:%: /*tail*/", "%:%:"],
    ["M (T)(f(x))(_Atomic(int))+c; ## /*tail*/", "##"],
    ["M(x) (T)(f(x))(_Atomic(int))+c; #y", "#"],
    ["M() ##", "##"],
    ["M(x) %: /*gap*/ y", "%:"],
    ["M(y) ( #x( { ) )", "#"],
    ["M() ??=", "??="],
    ['M(L) #L"text"', "#"],
  ]) {
    const root = parser.parse(`#define ${definition}\nint after;\n`).rootNode;
    assert.equal(root.hasError, false, definition);
    assert.deepEqual(
      root
        .descendantsOfType("preprocessing_token")
        .filter((node) => node.text === spelling)
        .map((node) => node.firstChild?.type),
      [spelling === "##" || spelling === "%:%:" ? "##" : "#"],
      definition,
    );
    assert.equal(root.lastNamedChild?.type, "external_declaration");
    assert.equal(root.lastNamedChild?.text, "int after;");
  }
});

test("ordinary identifiers retain the spelling of the variadic placeholder outside variadic replacements", () => {
  const parser = createParser();
  for (const source of [
    "#define M __VA_ARGS__",
    "#define M(x) __VA_\\\nARGS__",
    "#define F(__VA_ARGS__) 1",
    "#define F(__VA_ARGS__, ...) 1",
    "#define F(x, __VA_\\\nARGS__) x",
    "#define __VA_ARGS__ 1",
    "#undef __VA_ARGS__",
    "#if defined(__VA_ARGS__)\n#endif",
    "#ifdef __VA_ARGS__\n#endif",
    "#pragma vendor __VA_ARGS__",
    "#error __VA_ARGS__",
    "#__VA_ARGS__",
    "int __VA_ARGS__;",
    "int x = __VA_ARGS__;",
    "int x = F(__VA_ARGS__, int);",
  ]) {
    const root = parser.parse(`${source}\nint after;\n`).rootNode;
    assert.equal(root.hasError, false, source);
    const names = root
      .descendantsOfType("identifier")
      .filter((node) => node.text.replace("\\\n", "") === "__VA_ARGS__");
    assert.deepEqual(
      names.map((node) => node.namedChildCount),
      [0],
      source,
    );
    assert.equal(root.lastNamedChild?.text, "int after;", source);
  }
});

test("a long mixed replacement can match every occurrence of its saved parameter", () => {
  const stringificationCount = 4200;
  const source = `#define F(x) ${"#x y ".repeat(stringificationCount)}\n`;
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  const matches = root.descendantsOfType("stringification");
  assert.equal(matches.length, stringificationCount);
  assert.equal(matches.at(-1)?.startIndex, source.lastIndexOf("#x"));
});

test("a large parameter list retains stringification, keyword parameters and variadic references", () => {
  const nameRepeats = 200;
  const expressionRepeats = 4200;
  const name = "parameter".repeat(nameRepeats);
  const source = `#define F(${name},int,x,...) v.${name} + ${"x + y + ".repeat(expressionRepeats)}int + __VA_ARGS__ + #${name}\n`;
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

test("nested replacement groups retain atomic parentheses and paste operators", () => {
  const root = createParser().parse(
    "#define M F(_Atomic(int), (a %:%: b), int)\n",
  ).rootNode;
  assert.equal(root.hasError, false);
  const [group] = root.descendantsOfType("pp_group");
  assert.deepEqual(
    group.namedChildren.map((node) => node.text),
    ["_Atomic", "(int)", ",", "(a %:%: b)", ",", "int"],
  );
  assert.deepEqual(
    group.descendantsOfType("token_paste_operator").map((node) => node.text),
    ["%:%:"],
  );
});

test("preprocessing numbers include literal dollars and identifier continuations", () => {
  const parser = createParser();
  const root = parser.parse("#define M 0$ .5$e+2 1\\u0300x\n").rootNode;
  assert.equal(root.hasError, false);
  const [body] = root.descendantsOfType("replacement_list");
  assert.deepEqual(
    body.namedChildren.map((n) => [n.text, n.firstNamedChild?.type]),
    [
      ["0$", "pp_number"],
      [".5$e+2", "pp_number"],
      ["1\\u0300x", "pp_number"],
    ],
  );
});

test("direct dollars belong to identifiers and preprocessing numbers but not C numeric constants", () => {
  const parser = createParser();
  for (const name of ["$", "p$", "$p", "p$\\\nq"]) {
    const root = parser.parse(`int ${name};`).rootNode;
    assert.equal(root.hasError, false, name);
    assert.deepEqual(
      root.descendantsOfType("identifier").map((node) => node.text),
      [name],
    );
  }
  assert.equal(parser.parse("int n = 0$;").rootNode.hasError, true);
});

test("universal names for dollar, at sign and grave accent form separate tokens outside literals", () => {
  const parser = createParser();
  for (const spelling of ["\\u0024", "\\U00000040", "\\u00\\\n60"]) {
    const source = `#define M a${spelling}b "${spelling}"\n#error ${spelling}\n`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    assert.deepEqual(
      root
        .descendantsOfType(["escape_sequence", "other_preprocessing_token"])
        .map((node) => [node.type, node.text]),
      [
        ["other_preprocessing_token", spelling],
        ["escape_sequence", spelling],
        ["other_preprocessing_token", spelling],
      ],
    );
  }
});

test("a universal character name after a directive spelling leaves a non-directive", () => {
  const parser = createParser();
  for (const { source, directives } of [
    { source: "#e\\u00e9 x\n", directives: ["#e\\u00e9 x\n"] },
    { source: "# if\\u00e9\n", directives: ["# if\\u00e9\n"] },
    {
      source: "#if 0\n#e\\u00e9\n#elif\\U000000e9\n#endif\n",
      directives: ["#e\\u00e9\n", "#elif\\U000000e9\n"],
    },
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    assert.deepEqual(
      root.descendantsOfType("non_directive").map((node) => node.text),
      directives,
      source,
    );
  }
});

test("Unicode whitespace separates identifiers and directive tokens without ending a logical line", () => {
  const parser = createParser();
  for (const value of [
    "0085",
    "00a0",
    "1680",
    "180e",
    ...Array.from({ length: 11 }, (_, i) => (0x2000 + i).toString(16)),
    "2028",
    "2029",
    "202f",
    "205f",
    "3000",
  ]) {
    const character = String.fromCodePoint(Number.parseInt(value, 16));
    const spaces = value === "0085" ? [character] : [character, `\\u${value}`];
    for (const space of spaces) {
      const source = `#${space}if 1\n#define M${space}(x) x\nint${space}x;\n#endif\n`;
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, value);
      assert.equal(
        root.toString(),
        parser.parse(source.replaceAll(space, " ")).rootNode.toString(),
        value,
      );
    }
    const source = `#define M "${character}" /*${character}*/\n#include <a${character}b>\n`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, value);
    assert.deepEqual(
      root
        .descendantsOfType(["string_content", "comment", "header_name"])
        .map((n) => n.text),
      [character, `/*${character}*/`, `<a${character}b>`],
    );
  }
  assert.equal(parser.parse("#define M \\u0085\n").rootNode.hasError, true);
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
        ["pp_group", "(T)"],
        ["pp_group", "(a+)"],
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
  const parameterNameBytes = 400;
  const unsaved = ["a", "b", "c"]
    .map((name) => name.repeat(parameterNameBytes))
    .join(", ");
  const stringified = [
    ["preprocessing_token", "("],
    ["stringification", "#x"],
    ["preprocessing_token", "("],
    ["preprocessing_token", "{"],
    ["preprocessing_token", ")"],
    ["preprocessing_token", ")"],
  ];
  for (const parameters of ["x", `${unsaved}, x`]) {
    const source = `#define M(${parameters}) ( #x( { ) )\nint next;`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    assert.deepEqual(
      root.firstNamedChild
        ?.childForFieldName("replacement")
        ?.namedChildren.map((node) => [node.type, node.text]),
      stringified,
      source,
    );
    assert.equal(root.lastNamedChild?.text, "int next;");
  }
});

test("identifiers and digraphs do not shield crossed replacement delimiters", () => {
  const parser = createParser();
  for (const [source, groups] of Object.entries({
    "F([,int)": [],
    "F(<%,:>)": [],
    "[F(G([,x),},(x,y))]": ["(x,y)"],
    "F/* gap */(],(x,[)) } return 2": [],
    "F(<%a<:x:>%>)": ["(<%a<:x:>%>)", "<%a<:x:>%>", "<:x:>"],
    "OPEN {": [],
  })) {
    const root = parser.parse(
      `#define M ${source}\n#define CLOSE }\nint next;`,
    ).rootNode;
    assert.equal(root.hasError, false, source);
    assert.deepEqual(
      root.descendantsOfType("pp_group").map((n) => n.text),
      groups,
      source,
    );
    assert.equal(root.lastNamedChild?.text, "int next;");
  }
});

test("preprocessor conditions retain precedence, source operands and unexpanded tokens", () => {
  const parser = createParser();
  const root = parser.parse(
    "#if defined X || CHECK && N > 0x1UL\n#elif defined(defined) OP B\n#endif\n",
  ).rootNode;
  assert.equal(root.hasError, false);
  const [or] = root.descendantsOfType("logical_or_expression");
  assert.equal(or.childForFieldName("left")?.text, "defined X");
  const and = or.childForFieldName("right");
  assert.ok(and);
  assert.equal(and.type, "logical_and_expression");
  assert.equal(and.childForFieldName("left")?.text, "CHECK");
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

test("a non-expression condition keeps its full token sequence and nested defined operands", () => {
  const root = createParser().parse(
    "#if CHECK(A) && defined(B)\n#elif (prefix defined Y G((a,b),[c,d],,)) tail\n#endif\n",
  ).rootNode;
  assert.equal(root.hasError, false);
  const [first, second] = root.descendantsOfType("pp_tokens");
  assert.deepEqual(
    first.namedChildren.map((n) => [n.type, n.text]),
    [
      ["preprocessing_token", "CHECK"],
      ["pp_group", "(A)"],
      ["preprocessing_token", "&&"],
      ["defined_expression", "defined(B)"],
    ],
  );
  assert.deepEqual(
    second
      .descendantsOfType("defined_expression")
      .map((n) => n.childForFieldName("name")?.text),
    ["Y"],
  );
  const [group, nested] = second.descendantsOfType("pp_group");
  assert.deepEqual(
    group.namedChildren.map((n) => n.text),
    ["prefix", "defined Y", "G", "((a,b),[c,d],,)"],
  );
  assert.deepEqual(
    nested.namedChildren.map((n) => n.text),
    ["(a,b)", ",", "[c,d]", ",", ","],
  );
});

test("line numbers and standard pragmas require the entire directly written form", () => {
  const parser = createParser();
  const line = (s) => parser.parse(`#${s}\n`).rootNode.namedChildren[0];
  for (const gap of [" ", "　", "\\u3000", "\\U00002028", "/**/"]) {
    const direct = line(`line 008${gap}"file.c"`);
    assert.equal(direct.childForFieldName("line_number")?.text, "008", gap);
    assert.equal(direct.childForFieldName("file_name")?.text, '"file.c"', gap);
    assert.equal(line(`line 3${gap}"\\q"`).hasError, true, gap);
  }
  assert.equal(line("line 123").childForFieldName("line_number")?.text, "123");
  for (const source of [
    "line 0x10",
    'line 7 L"file.c"',
    "line 1 FILE",
    "line N",
    "line 1\\u0024",
    "line 3\\u3000FILE",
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
  for (const tail of ["once", "vendor STDC OTHER ON", "STDCX ON"])
    assert.equal(
      line(`pragma ${tail}`).lastNamedChild?.type,
      "pp_tokens",
      tail,
    );
  for (const tail of [
    "STDC",
    "STDC FENV_ACCESS",
    "STDC OTHER ON",
    "STDC CX_LIMITED_RANGE off",
    "STDC FP_CONTRACT ON extra",
    "/*gap*/ ST\\\nDC FENV_ACCESS BAD",
  ]) {
    const source = `#pragma ${tail}\nint next;\n`;
    assert.equal(parser.parse(source).rootNode.hasError, true, source);
  }
});

test("nonstandard pragma names do not change the lexical structure of literal contents", () => {
  const parser = createParser();
  for (const prefix of [
    "",
    "vendor ",
    "message ",
    "/* gap */ mes\\\nsage ",
    "GCC warning ",
    "GCC error ",
    "clang /* gap */ diagnostic ",
    "clang attribute ",
  ]) {
    const source = `#pragma ${prefix}"\\x\\"a\\n" L'\\u0085'\nint next;`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [tokens] = root.descendantsOfType("pp_tokens");
    assert.deepEqual(
      tokens
        .descendantsOfType([
          "string_content",
          "character_content",
          "escape_sequence",
        ])
        .map((node) => [node.type, node.text]),
      [
        ["string_content", "\\x"],
        ["escape_sequence", '\\"'],
        ["string_content", "a"],
        ["escape_sequence", "\\n"],
        ["character_content", "\\u0085"],
      ],
      source,
    );
  }
});

test("pragma literals require closed quotes and end at the logical newline", () => {
  const parser = createParser();
  for (const tail of [
    "''",
    "'\\q",
    '"\\q\\"',
    "\\u0085",
    '"\\q"\nchar *p = "\\q";',
  ]) {
    const source = `#pragma vendor ${tail}\nint next;`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, true, source);
    assert.equal(root.lastNamedChild?.text, "int next;", source);
  }
});

const deepestLimit = 512;

test("numeric constants have the same parts in expressions and preprocessing numbers", () => {
  const parser = createParser();
  for (const [source, expected] of Object.entries({
    "0XefULL": [
      ["base_prefix", "0X"],
      ["integer_digits", "ef"],
      ["integer_suffix", "ULL"],
    ],
    "0xf16": [
      ["base_prefix", "0x"],
      ["integer_digits", "f16"],
    ],
    "077lu": [
      ["integer_digits", "077"],
      ["integer_suffix", "lu"],
    ],
    ".08F": [
      ["significand", ".08"],
      ["floating_suffix", "F"],
    ],
    "1.0f16": [
      ["significand", "1.0"],
      ["floating_suffix", "f16"],
    ],
    "1.0q": [
      ["significand", "1.0"],
      ["floating_suffix", "q"],
    ],
    "1.\\\nF\\\n1??/\n6": [
      ["significand", "1."],
      ["line_splice", "\\\n"],
      ["floating_suffix", "F\\\n1??/\n6"],
    ],
    "2e0Q": [
      ["significand", "2"],
      ["exponent_marker", "e"],
      ["exponent_digits", "0"],
      ["floating_suffix", "Q"],
    ],
    "0x1p0F16": [
      ["base_prefix", "0x"],
      ["significand", "1"],
      ["exponent_marker", "p"],
      ["exponent_digits", "0"],
      ["floating_suffix", "F16"],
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
    const root = parser.parse(
      `#define N ${source}\nint v=-${source};`,
    ).rootNode;
    assert.equal(root.hasError, false, source);
    const [number] = root.descendantsOfType("pp_number");
    assert.equal(number.text, source);
    const [unary] = root.descendantsOfType("unary_expression");
    assert.equal(unary.childForFieldName("operator")?.text, "-");
    assert.equal(unary.childForFieldName("operand")?.text, source);
    const [literal] = unary.descendantsOfType([
      "integer_constant",
      "floating_constant",
    ]);
    const constant = number.childForFieldName("constant");
    assert.equal(constant?.type, literal.type, source);
    for (const node of [literal, constant]) {
      assert.equal(node.text, source);
      assert.deepEqual(
        node.namedChildren
          .flatMap((n) => (n.type === "exponent" ? n.namedChildren : [n]))
          .map((n) => [n.type, n.text]),
        expected,
        source,
      );
    }
  }
  for (const source of [
    "0x",
    "08",
    "1e+",
    "0x1.f",
    "0xE+1",
    "1lL",
    "1f",
    "1f16",
    "1q",
    "1.0f1",
    "1.0f128",
    "1.0F160",
    "1.0q1",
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
      directive
        .descendantsOfType("pp_number")
        .map((n) => [n.text, n.childCount]),
      [[source, 0]],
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

test("non-C operands keep the entire outer spelling as tokens and balanced groups", () => {
  const parser = createParser();
  for (const expression of [
    "F(,)",
    "F(, int,)",
    "F(x+1, int)",
    "F(a::b)",
    "F(p->x, int)",
    "F((T)(T)(T)1, int)",
    "F((T)((T)(T)1), int)",
    "F((T)(T)(T)1 other)",
    "F((T)(1)2)",
    "F((_Alignas)x, (a)(static)x)",
    "F(x, (1)(f())(x)1)",
    "F((U)(f(x))(f(x))(T[2])1, int)",
    "F((x,y),,)",
    "H((S){1,2},int)",
    "H((T*)p,a[i,j],int)",
    "F(a[1,2],int)",
    "F({1,2},)",
    "F(_Atomic(int), int)",
    "F(G((p), x), int)",
    "F((a)+G((p),int), a ? b)",
    "F(({1;2;}),int)",
    "F(,\n x;\n)",
    "offsetof(struct S, )",
    "F(!(a())[,])",
    "F(!(a())[1,])",
    "F(!(a())?,:3)",
    "F(-(a()){,})",
    "F(a((b())@a)1)",
    "F(if(x), int)",
    'F(G("\\U00110000"), int)',
    "F((A)(B)(C)G(,))",
    "F((a)(F(b.c d)), x)",
    "H(a[i,j],F(G(a,b), int),b[k,l])",
    "F(G(H((x) @ y)))",
    "F(G(H(((x) @ y))))",
    "F(G(H((x) 1e+ y)))",
    'F("\\q")',
    'F(int, "\\q")',
    'F("\\x", int)',
    "F(G('\\q'), y)",
    'F((G(u8"\\q")))',
    'F(G("\\q", ,))',
    'F("a" "\\uD800" "b")',
    "F(G(H((x) (y+))))",
  ]) {
    const root = parser.parse(`int a=${expression}; int after;`).rootNode;
    assert.equal(root.hasError, false, expression);
    const [tokens] = root.descendantsOfType("pp_tokens");
    assert.equal(tokens?.text, expression, expression);
    const [name, group] = tokens.namedChildren;
    assert.equal(name.type, "preprocessing_token");
    assert.equal(name.firstNamedChild?.type, "identifier");
    assert.equal(group.type, "pp_group");
    assert.equal(group.text, expression.slice(expression.indexOf("(")));
    assert.equal(group.firstChild?.type, "(");
    assert.equal(group.lastChild?.type, ")");
    assert.equal(
      group.descendantsOfType([
        "postfix_expression",
        "type_name",
        "argument_expression_list",
      ]).length,
      0,
    );
    assert.equal(root.lastNamedChild?.text, "int after;");
  }
});

test("invalid numbers stay whole in preprocessing groups and unresolved runs", () => {
  const p = createParser();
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
    for (const value of [`F(${n})`, `${n} X`, `X ${n}`, `F(x) ${n} X`]) {
      const root = p.parse(`int a=${value};`).rootNode;
      assert.equal(root.hasError, false, value);
      assert.deepEqual(
        root.descendantsOfType("pp_number").map((t) => [t.text, t.childCount]),
        [[n, 0]],
        value,
      );
      assert.deepEqual(
        root.descendantsOfType("pp_tokens").map((t) => t.text),
        [value],
        value,
      );
    }
  }
});

test("unresolved runs preserve preprocessing literals and other tokens on either side of a name", () => {
  const parser = createParser();
  const name = ["identifier", "X"];
  for (const [text, type, content] of [
    ['"\\q"', "string_literal", "string_content"],
    ["'\\q'", "character_constant", "character_content"],
    ["@", "other_preprocessing_token"],
  ]) {
    const atom = [type, text];
    for (const expected of [
      [atom, name],
      [name, atom],
    ]) {
      const value = expected.map(([, spelling]) => spelling).join(" ");
      const root = parser.parse(`int a = ${value};`).rootNode;
      assert.equal(root.hasError, false, value);
      const runs = root.descendantsOfType("pp_tokens");
      assert.deepEqual(
        runs.map((node) => node.text),
        [value],
        value,
      );
      assert.deepEqual(
        runs[0].namedChildren.map((node) => [
          node.firstNamedChild?.type,
          node.text,
        ]),
        expected,
        value,
      );
      if (content)
        assert.deepEqual(
          runs[0].descendantsOfType(content).map((node) => node.text),
          ["\\q"],
          value,
        );
    }
  }
});

test("an indirect call with missing arguments or an unclosed group uses C error recovery", () => {
  const p = createParser();
  for (const expr of [
    "(*fp)(,)",
    '(*fp)("\\q")',
    "F(,",
    "F((x,)",
    "F(1 + G(,",
  ]) {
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

test("the same nested groups keep the same token boundaries in each preprocessing context", () => {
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
    const groups = root.descendantsOfType("pp_group");
    assert.deepEqual(
      groups.map((n) => n.namedChildren.map((item) => item.text)),
      [
        ["G", "(a+1,int)", "+", "H", "(b, int)", ",", "a", "[i,j]", ",", "int"],
        ["a", "+", "1", ",", "int"],
        ["b", ",", "int"],
        ["i", ",", "j"],
      ],
      source,
    );
    assert.equal(
      groups[0].previousNamedSibling?.firstNamedChild?.type,
      "identifier",
    );
    assert.ok(
      groups.every((group) =>
        group.namedChildren.every(
          (n) =>
            n.type === "pp_group" ||
            (n.type === "preprocessing_token" && n.childCount === 1),
        ),
      ),
    );
  }
});

test("defined expressions survive nested groups and an unmatched condition parenthesis", () => {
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
      root.descendantsOfType("pp_group").map((n) => n.text),
      [call.slice(1), "(defined(Y) + 1)", "(,)"],
    );
    assert.equal(root.descendantsOfType("additive_expression").length, 0);
    assert.equal(root.descendantsOfType("logical_and_expression").length, 0);
  }
});

test("only commas between C arguments belong to the argument list", () => {
  const parser = createParser();
  for (const [spelling, ...args] of [
    ["F(a+b)", "a+b"],
    ["F((int[]){1,2},x)", "(int[]){1,2}", "x"],
    ["H((S){1,2})", "(S){1,2}"],
    ["H((T*)p, a[i,j])", "(T*)p", "a[i,j]"],
    ["F(G(s.x+(y)), a[1,2])", "G(s.x+(y))", "a[1,2]"],
    [
      "H(a[(i,j),k], (G((S){1,2})), test?u,v:w)",
      "a[(i,j),k]",
      "(G((S){1,2}))",
      "test?u,v:w",
    ],
    ["F(a[(i,j)])", "a[(i,j)]"],
    ["(*fp)(a[i,j])", "a[i,j]"],
  ]) {
    const root = parser.parse(`int x=${spelling};`).rootNode;
    assert.equal(root.hasError, false, spelling);
    const [call] = root.descendantsOfType("postfix_expression");
    const list = call.childForFieldName("arguments");
    assert.equal(list?.type, "argument_expression_list", spelling);
    assert.deepEqual(
      list.namedChildren.map((n) => n.text),
      args,
    );
    assert.equal(
      list.children.filter((n) => n.type === ",").length,
      args.length - 1,
    );
    assert.equal(root.descendantsOfType("pp_tokens").length, 0);
  }
});

test("unresolved tokens keep their enclosing syntax and source boundaries", () => {
  const parser = createParser();
  const groupCount = 32;
  const run = Array(groupCount).fill("F(x)").join(" ");
  for (const [prefix, text, suffix, owner] of [
    ["", "Array(int) items", ";", "translation_unit"],
    ["", "Array(int) f(void)", " {}", "function_definition"],
    ["typedef ", "Array(T) List", ";", "init_declarator_list"],
    ["int a, ", "L(I) b", ";", "init_declarator_list"],
    [
      "struct S { ",
      "Array(int) items",
      "; int n; };",
      "struct_declaration_list",
    ],
    ["void f(void){ ", "F(x)", " return; }", "compound_statement"],
    ["void f(void){ ", "F", " return; }", "compound_statement"],
    ["void f(void){ ", "F(x) G(y)", "; }", "compound_statement"],
    ["void f(void){ ", run, " label: return; }", "compound_statement"],
    [
      "void f(void){ ",
      Array(17).fill("a").join("/**/"),
      " label: return; }",
      "compound_statement",
    ],
    [
      "void f(void){ ",
      'a _Pragma("x") a _Pragma("x") a',
      " label: ; }",
      "compound_statement",
    ],
    ["void f(void){ ", "F(x) G(y) z", " = 0; }", "assignment_expression"],
    ["struct S { ", "F(x) G(y)", " T a[N]; };", "struct_declaration_list"],
    ["enum E { ", "L(I) END", " };", "enumerator_list"],
    ["enum E { N = ", "1 L(I)", ", END };", "enumerator"],
    ["int a[] = { ", "L(I) M(I)", ", 2 };", "initializer_list"],
    ["int a[] = { ", "f(1) /* gap */\ng(2)", " };", "initializer_list"],
    ["int a[] = { ", "F(x)\\\nG(y)", " };", "initializer_list"],
    ["int a = ", "0 L(P)", ";", "initializer"],
    ["int a = ", "0 PLUS 1", ";", "initializer"],
    ["int a = ", '09 @ "a\\qb" X', ";", "initializer"],
    ["int a = ", "g(0 F(x), 1)", ";", "initializer"],
    ["int a = 1 + ", "0 PLUS 1", ";", "additive_expression"],
    ["int f(", "Array(int) items", ", int n);", "parameter_list"],
    ["int n = _Alignof(", "F(,)", ");", "unary_expression"],
  ]) {
    const source = prefix + text + suffix;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const tokens = root.descendantsOfType("pp_tokens");
    assert.deepEqual(
      tokens.map((n) => n.text),
      [text],
      source,
    );
    const [node] = tokens;
    assert.equal(node.parent?.type, owner, source);
    assert.equal(node.startIndex, prefix.length, source);
    if (owner === "enumerator")
      assert.equal(node.parent.childForFieldName("value")?.id, node.id, source);
    if (
      suffix.startsWith(";") &&
      (owner === "translation_unit" ||
        owner === "struct_declaration_list" ||
        owner === "compound_statement")
    )
      assert.equal(node.nextSibling?.type, ";", source);
    for (const child of node.namedChildren)
      assert.ok(
        [
          "preprocessing_token",
          "pp_group",
          "comment",
          "pragma_operator",
        ].includes(child.type),
        source,
      );
  }
});

test("commas, operators and declaration syntax take precedence over a token sequence", () => {
  const parser = createParser();
  for (const [source, type, spelling] of [
    ["int a[] = { L(I), M(I) };", "initializer_list", "L(I), M(I)"],
    ["int n = 0 + L(P);", "additive_expression", "0 + L(P)"],
    ["void f(void){ T(p); }", "declaration_or_expression_statement", "T(p);"],
    ["struct S { T x; };", "struct_declaration", "T x;"],
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    assert.equal(root.descendantsOfType("pp_tokens").length, 0, source);
    assert.equal(root.descendantsOfType(type)[0]?.text, spelling, source);
  }
});

test("a directive separates unresolved parts without supplying a comma", () => {
  const parser = createParser();
  for (const [prefix, suffix, owner] of [
    ["int a[] = {", "\n#undef M\n[2] = 3, 4 };", "initializer_list"],
    ["int a =", ";", "initializer"],
    ["enum E {", ", END };", "enumerator_list"],
    ["struct S {", " int n; };", "struct_declaration_list"],
    ["void f(void){", " return; }", "compound_statement"],
  ]) {
    const source = `${prefix} L(I)\n#undef L\nM(I)${suffix}`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const tokens = root.descendantsOfType("pp_tokens");
    assert.deepEqual(
      tokens.map((n) => n.text),
      ["L(I)", "M(I)"],
      source,
    );
    for (const node of tokens) assert.equal(node.parent?.type, owner, source);
    assert.equal(tokens[0].nextNamedSibling?.type, "control_line", source);
  }
});

test("a directive after the first name of an item keeps the item's reading and no field", () => {
  const parser = createParser();
  for (const { source, directive, owner, text, tokens } of [
    {
      source: "T\n#undef Z\nv[2];",
      directive: "control_line",
      owner: "declaration",
      text: "T\n#undef Z\nv[2];",
      tokens: [],
    },
    {
      source: "void f(void){ T\n#ifdef Z\n#endif\n*v; }",
      directive: "if_section",
      owner: "declaration_or_expression",
      text: "T\n#ifdef Z\n#endif\n*v",
      tokens: [],
    },
    {
      source: "void f(void){ s\n#warning w\n.a = 1; }",
      directive: "non_directive",
      owner: "postfix_expression",
      text: "s\n#warning w\n.a",
      tokens: [],
    },
    {
      source: "void f(void){ if (x) v\n#undef Z\n++; }",
      directive: "control_line",
      owner: "postfix_expression",
      text: "v\n#undef Z\n++",
      tokens: [],
    },
    {
      source: "void f(void){ if (x) a b\n#undef Z\n; }",
      directive: "control_line",
      owner: "selection_statement",
      text: "if (x) a b\n#undef Z\n;",
      tokens: ["a b"],
    },
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [line] = root.descendantsOfType(directive);
    assert.deepEqual(
      root
        .descendantsOfType("pp_tokens")
        .filter(
          (n) => n.endIndex <= line.startIndex || n.startIndex >= line.endIndex,
        )
        .map((n) => n.text),
      tokens,
      source,
    );
    const parent = line.parent;
    assert.equal(parent?.type, owner, source);
    assert.equal(parent.text, text, source);
    const index = parent.children.findIndex((child) => child.id === line.id);
    assert.equal(parent.fieldNameForChild(index), undefined, source);
  }
});

test("an unresolved value followed only by directives keeps them with the value", () => {
  const parser = createParser();
  for (const [source, tokens, directive, owner] of [
    ["int a = b c\n#undef Z\n;", "b c", "control_line", "initializer"],
    [
      "int a = 0 F(x)\n#ifdef Z\n#endif\n, d;",
      "0 F(x)",
      "if_section",
      "initializer",
    ],
    [
      "int a[] = { b c\n#undef Z\n};",
      "b c",
      "control_line",
      "initializer_list",
    ],
    [
      "enum E { b c\n#warning w\n, D };",
      "b c",
      "non_directive",
      "enumerator_list",
    ],
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const nodes = root
      .descendantsOfType("pp_tokens")
      .filter((n) => n.parent?.type === owner);
    assert.deepEqual(
      nodes.map((n) => n.text),
      [tokens],
      source,
    );
    assert.equal(nodes[0].nextNamedSibling?.type, directive, source);
  }
});

test("a complete alternative does not split unresolved entries on another branch", () => {
  const parser = createParser();
  for (const [alternative, expected] of [
    ["a, b", ["F(x) G(y)"]],
    ["a(b) c(d)", ["F(x) G(y)", "a(b) c(d)"]],
  ]) {
    const source = `int a[] = {\n#if A\nF(x) G(y)\n#else\n${alternative}\n#endif\n};`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    assert.deepEqual(
      root
        .descendantsOfType("pp_tokens")
        .filter((n) => n.parent?.type === "initializer_list")
        .map((n) => n.text),
      expected,
      source,
    );
  }
});

test("an identifier with parentheses has its own reading in each enclosing list", () => {
  const parser = createParser();
  const group = section("Array(int)", "int");
  for (const [source, owner, item, following] of [
    [
      `struct S {${group}items; };`,
      "struct_declaration_list",
      "pp_tokens",
      "typedef_name",
    ],
    [
      `void f(){${group}items; }`,
      "compound_statement",
      "pp_tokens",
      "declaration_or_expression",
    ],
    [
      `int f(${group}items);`,
      "parameter_list",
      "parameter_list",
      "typedef_name",
    ],
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [groupNode] = root.descendantsOfType("if_section");
    assert.equal(groupNode.parent?.type, owner, source);
    const first = groupNode.firstNamedChild?.lastNamedChild;
    assert.equal(first?.type, item, source);
    assert.equal(first?.text, "Array(int)", source);
    const name = root.descendantsOfType("identifier").at(-1);
    assert.equal(name?.text, "items", source);
    assert.equal(name.parent?.type, following, source);
  }
});

test("a directive interrupts adjacency before every kind of source atom", () => {
  const parser = createParser();
  for (const atom of [
    "x",
    "x\\u03C0",
    "1",
    ".25",
    "0x1p2",
    "09",
    "1e+",
    "'c'",
    'L"x"',
    '"\\q"',
    "'\\q'",
    "@",
  ]) {
    for (const [gap, separated] of [
      ["\n/* gap */ ", false],
      ["\n#undef X\n/* gap */ ", true],
    ]) {
      const source = `int a = M${gap}${atom};`;
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, separated, source);
      assert.deepEqual(
        root.descendantsOfType("pp_tokens").map((n) => n.text),
        separated ? [] : [`M${gap}${atom}`],
        source,
      );
    }
  }
});

test("an unresolved sequence cannot supply missing syntax or connect literals alone", () => {
  const parser = createParser();
  for (const source of [
    "int a = ;",
    "int a = 0 1;",
    "int a = 09;",
    'int a = X "\\q;',
    "int a = '' X;",
    "int a = F(x;",
    'int a = F("x);',
    "int a = 0 PLUS 1 + ;",
    "#define F(\nint a = 0 PLUS 1;",
  ])
    assert.equal(parser.parse(source).rootNode.hasError, true, source);
});

test("a complete declaration takes precedence over a file-scope token sequence", () => {
  const root = createParser().parse("F(x);\nF(x)\nF(,)\nint after;").rootNode;
  assert.equal(root.hasError, false);
  assert.deepEqual(
    root.namedChildren.map((n) => [n.type, n.text]),
    [
      ["external_declaration", "F(x);"],
      ["pp_tokens", "F(x)\nF(,)"],
      ["external_declaration", "int after;"],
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
    [`(${either("int", "a")})&c`, "pp_tokens"],
    [`(const${either("int", "a")}*)c`, "pp_tokens"],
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

test("a directive inside parentheses keeps unresolved tokens inside the argument list", () => {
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
      assert.equal(inside.hasError, args === ",", `${directive} ${args}`);
      if (args === "x y") {
        const [list] = inside.descendantsOfType("argument_expression_list");
        assert.equal(list?.firstNamedChild?.type, "pp_tokens", directive);
        assert.equal(list?.firstNamedChild?.text, args, directive);
      }
      assert.equal(
        inside.descendantsOfType("pp_group").length,
        0,
        `${directive} ${args}`,
      );
      const before = parser.parse(
        `int y = f\n${directive}\n(${args});`,
      ).rootNode;
      assert.equal(before.hasError, false, `${directive} ${args}`);
      assert.equal(
        before.descendantsOfType("pp_group")[0]?.text,
        `(${args})`,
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

test("parentheses and sizeof preserve the full extent of a preprocessing sequence", () => {
  const parser = createParser();
  for (const sequence of [
    "F(G(,), y)",
    "F(G(x+1, int), y)",
    "F(a[G(,)], x)",
    "F((T){G(,)}, x)",
  ]) {
    for (const expression of [
      sequence,
      `(${sequence})`,
      `sizeof(${sequence})`,
    ]) {
      const root = parser.parse(`int r = ${expression};`).rootNode;
      assert.equal(root.hasError, false, expression);
      assert.deepEqual(
        root.descendantsOfType("pp_tokens").map((n) => n.text),
        [sequence],
        expression,
      );
    }
  }
});

test("a nested non-expression makes the entire enclosing sequence preprocessing tokens", () => {
  const parser = createParser();
  const depth = 128;
  for (const inner of ["a[0]", "H(,)", "H(x, int)"]) {
    const expression = `F(${"F(".repeat(depth)}${inner}${")".repeat(depth)}, G(,))`;
    const root = parser.parse(`int v=${expression};`).rootNode;
    assert.equal(root.hasError, false, inner);
    assert.deepEqual(
      root.descendantsOfType("pp_tokens").map((n) => n.text),
      [expression],
    );
    const groups = root.descendantsOfType("pp_group");
    assert.equal(groups.length, depth + 3);
    assert.equal(groups.at(-1)?.text, "(,)");
    assert.equal(root.descendantsOfType("postfix_expression").length, 0);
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
      "parameter_list",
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

test("the spelling of a library macro does not determine argument types or member roles", () => {
  const parser = createParser();
  for (const [expression, ...args] of [
    ["va_arg(state->ap, int)"],
    ["va_arg(state->ap, struct S *)"],
    ["va_arg(state->ap, T *)"],
    ["va_arg(state->ap, T)", "postfix_expression", "primary_expression"],
    ["va_arg(state->ap, T[n])", "postfix_expression", "postfix_expression"],
    ["va_arg(state->ap, T(U *p))", "postfix_expression", "postfix_expression"],
    ["va_arg(state->ap, n + 1)", "postfix_expression", "additive_expression"],
    ["alignof(int)"],
    ["alignof(T)", "primary_expression"],
    ["alignof(n + 1)", "additive_expression"],
    ["offsetof(struct S, a[i].x)"],
    ["offsetof(T, x)", "primary_expression", "primary_expression"],
    ["offsetof(T, a[i].x)", "primary_expression", "postfix_expression"],
    ["offsetof(T, x + 1)", "primary_expression", "additive_expression"],
    ["p->offsetof(T, x)", "primary_expression", "primary_expression"],
  ]) {
    const source = `#include <stdarg.h>\nint f(){return ${expression};}`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const value = root
      .descendantsOfType("jump_statement")[0]
      .childForFieldName("value");
    assert.equal(value?.text, expression);
    assert.equal(
      value.type,
      args.length ? "postfix_expression" : "pp_tokens",
      source,
    );
    if (args.length)
      assert.deepEqual(
        value.childForFieldName("arguments")?.namedChildren.map((n) => n.type),
        args,
        source,
      );
    else
      assert.equal(
        value.descendantsOfType(["type_name", "postfix_expression"]).length,
        0,
      );
  }
  for (const source of [
    "int va_arg; int (va_arg)(int, int);",
    "#define va_arg(ap, t) replacement\nint x=va_arg(1, 2);",
    "struct S { int va_arg; }; int f(struct S s){return s.va_arg;}",
    "int f(va_arg, x) int va_arg, x; {return va_arg;}",
    "int f(){return va_\\\narg/**/(ap, const int *);}",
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

test("specifiers in branches cannot declare the following identifier", () => {
  const parser = createParser();
  for (const group of [
    section("const"),
    section("_Alignas(4)"),
    section("int", "long"),
    section("int", ""),
    section("", "int"),
    section(section("volatile"), "int"),
    section("int") + section("long"),
    "\n#if A\nconst\n#elif B\nint\n#else\nlong\n#endif\n",
  ]) {
    for (const [source, owner] of [
      [`${group}T;`, "translation_unit"],
      [`struct S {${group}T; };`, "struct_declaration_list"],
      [`int f(int z,${group}T);`, "parameter_list"],
      [`int f(${group}T[3]);`, "parameter_list"],
    ]) {
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      const name = root.descendantsOfType("identifier").at(-1);
      assert.equal(name?.text, "T", source);
      assert.equal(name.parent?.type, "typedef_name", source);
      assert.equal(
        root.descendantsOfType("if_section")[0].parent?.type,
        owner,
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
    ["#if A\ntypedef int\n#else\nextern T\n#endif\nU (x);", "U"],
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
    ["int f(int a,\n#if A\n@\n#endif\nint b);", "parameter_list"],
    [
      "int f(int a,\n#if A\n@\n#endif\n#if B\nint\n#else\nlong\n#endif\n, int b);",
      "parameter_list",
    ],
    [
      "int v = sizeof(\n#if A\n@\nint\n#else\nlong\n#endif\n);",
      "unary_expression",
    ],
    ["struct S {\n#if A\n@\n#endif\nint a; };", "struct_declaration_list"],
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

test("nested conditional types leave an independent type name in the containing branch", () => {
  const types =
    "#if B\n#if C\nT\n#else\nint\n#endif\n#else\n#if D\nint\n#else\nU\n#endif\n#endif";
  const source = `int f(\n#if A\nint\n#else\n${types}\nx\n#endif\n);`;
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false, source);
  const name = root
    .descendantsOfType("identifier")
    .find((node) => node.text === "x");
  assert.equal(name?.parent?.type, "typedef_name", source);
});

test("a complete named parameter in a branch keeps its declarator and the next parameter keeps its type", () => {
  const parser = createParser();
  for (const section of [
    "#if A\nint y\n#else\n#endif",
    "#if A\n#else\nstruct S y\n#endif",
    "#if A\n#if B\nlong\n#endif\nint y\n#else\n#endif",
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

test("parenthesized unresolved tokens are a type only as one run that the following tokens allow", () => {
  const parser = createParser();
  for (const { source, kind, text, tokens } of [
    {
      source: "int a = (b c);",
      kind: "primary_expression",
      text: "(b c)",
      tokens: ["b c"],
    },
    {
      source: "int a = (b c, d) ? 1 : 2;",
      kind: "comma_expression",
      text: "b c, d",
      tokens: ["b c"],
    },
    {
      source: "int a = (b c 1)[0];",
      kind: "postfix_expression",
      text: "(b c 1)[0]",
      tokens: ["b c 1"],
    },
    {
      source: "void f(void){ (b c)++; }",
      kind: "postfix_expression",
      text: "(b c)++",
      tokens: ["b c"],
    },
    {
      source: "int a = (b 1) x;",
      kind: "cast_expression",
      text: "(b 1) x",
      tokens: ["b 1"],
    },
    {
      source: "int a = (b c) x;",
      kind: "cast_expression",
      text: "(b c) x",
      tokens: [],
    },
    {
      source: "int a = (q r->a) * s;",
      kind: "multiplicative_expression",
      text: "(q r->a) * s",
      tokens: ["q r"],
    },
    {
      source: "int a = (b c)[x y];",
      kind: "postfix_expression",
      text: "(b c)[x y]",
      tokens: ["b c", "x y"],
    },
    {
      source: "int a = sizeof (q r)[0];",
      kind: "postfix_expression",
      text: "(q r)[0]",
      tokens: ["q r"],
    },
    {
      source: "int a = sizeof (q r) * x;",
      kind: "type_name",
      text: "q r",
      tokens: [],
    },
    {
      source: "_Alignas(q r->a) int a;",
      kind: "constant_expression",
      text: "q r->a",
      tokens: ["q r"],
    },
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    assert.equal(root.descendantsOfType(kind)[0]?.text, text, source);
    assert.deepEqual(
      root.descendantsOfType("pp_tokens").map((n) => n.text),
      tokens,
      source,
    );
  }
});

test("a parenthesized name before braces or a non-C atom is a cast type", () => {
  const parser = createParser();
  for (const { source, kind, text, tokens } of [
    {
      source: "int a = (T){b c};",
      kind: "postfix_expression",
      text: "(T){b c}",
      tokens: ["b c"],
    },
    {
      source: "int a = (T)(U){{b c}};",
      kind: "cast_expression",
      text: "(T)(U){{b c}}",
      tokens: ["b c"],
    },
    {
      source: "void f(void){ (T){1, b c}.a; }",
      kind: "postfix_expression",
      text: "(T){1, b c}.a",
      tokens: ["b c"],
    },
    {
      source: "int a = (T)@ q;",
      kind: "cast_expression",
      text: "(T)@ q",
      tokens: ["@ q"],
    },
    {
      source: "int a = (T)09 q;",
      kind: "cast_expression",
      text: "(T)09 q",
      tokens: ["09 q"],
    },
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    assert.equal(root.descendantsOfType(kind)[0]?.text, text, source);
    assert.deepEqual(
      root.descendantsOfType("pp_tokens").map((n) => n.text),
      tokens,
      source,
    );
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
    ["(va_arg(ap,int))&d", "cast_expression"],
    ["(T)(f(int))&x", "cast_expression"],
    ["sizeof(b(int))", "unary_expression"],
    ['F(G("\\U00110000"), y)', "postfix_expression"],
    ["sizeof(a((b*)(c)))", "unary_expression"],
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
    assert.equal(call?.type, "pp_tokens");
    const group = call.lastNamedChild;
    assert.equal(group?.type, "pp_group");
    assert.deepEqual(
      group.namedChildren.map((n) => n.text),
      ["v", ",", ...tokens],
    );
    assert.deepEqual(
      body.namedChildren.map((n) => n.text),
      tokens,
    );
    assert.deepEqual(
      group.namedChildren.slice(2).map((n) => n.toString()),
      body.namedChildren.map((n) => n.toString()),
    );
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

test("a compound literal keeps its designators only when they satisfy C syntax", () => {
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
    assert.equal(call.childForFieldName("arguments")?.namedChildCount, 2);
  }
  for (const initializer of ["{[i,j]=v}", "{[i=j]=v}", "{.x += 1}"]) {
    const root = parser.parse(
      `int g(void){return f(v, (T)(A)${initializer});}`,
    ).rootNode;
    assert.equal(root.hasError, false, initializer);
    const [tokens] = root.descendantsOfType("pp_tokens");
    assert.deepEqual(
      tokens.lastNamedChild?.namedChildren.map((n) => n.text),
      ["v", ",", "(T)", "(A)", initializer],
    );
    assert.equal(root.descendantsOfType("designator_list").length, 0);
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

test("incomplete casts retain successive group ranges and surrounding punctuation", () => {
  const parser = createParser();
  for (const [args, ...parts] of [
    ["(B)(A)(U*), v", "(B)", "(A)", "(U*)", ",", "v"],
    [
      "v, /*gap*/ (B)(A)(U*), a[i,j]",
      "v",
      ",",
      "/*gap*/",
      "(B)",
      "(A)",
      "(U*)",
      ",",
      "a",
      "[i,j]",
    ],
    [
      "(D)(E)(U*)*p, (B)(A)(U*), v",
      "(D)",
      "(E)",
      "(U*)",
      "*",
      "p",
      ",",
      "(B)",
      "(A)",
      "(U*)",
      ",",
      "v",
    ],
    [
      "v, (B)(A)(U*), (D)(E)(U*)*p",
      "v",
      ",",
      "(B)",
      "(A)",
      "(U*)",
      ",",
      "(D)",
      "(E)",
      "(U*)",
      "*",
      "p",
    ],
    [
      "(B)(A)(U*), (G(x,int))(f(x))(P*)a, v",
      "(B)",
      "(A)",
      "(U*)",
      ",",
      "(G(x,int))",
      "(f(x))",
      "(P*)",
      "a",
      ",",
      "v",
    ],
    [
      "int,(T)(T)(U*) + G(x,int),v",
      "int",
      ",",
      "(T)",
      "(T)",
      "(U*)",
      "+",
      "G",
      "(x,int)",
      ",",
      "v",
    ],
    [
      "int,(A)(union S)(G(p.m(int), 1)),v",
      "int",
      ",",
      "(A)",
      "(union S)",
      "(G(p.m(int), 1))",
      ",",
      "v",
    ],
    ["(A)(B)(C) ; int", "(A)", "(B)", "(C)", ";", "int"],
    ["w, (f(x))(A);", "w", ",", "(f(x))", "(A)", ";"],
  ]) {
    for (const source of [
      `int g(void){return f(${args});}`,
      `#define M f(${args})\n`,
    ]) {
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      const [group] = root.descendantsOfType("pp_group");
      assert.equal(group?.text, `(${args})`, source);
      assert.deepEqual(
        group.namedChildren.map((n) => n.text),
        parts,
        source,
      );
      for (const n of group.namedChildren) {
        if (n.text.startsWith("(")) assert.equal(n.type, "pp_group");
        if (n.text === "(U*)")
          assert.deepEqual(
            n.children.map((child) => child.text),
            ["(", "U", "*", ")"],
          );
      }
    }
  }
  const root = parser.parse("int g(void){return f(w, (f(x))(A));}").rootNode;
  assert.equal(root.hasError, false);
  const [list] = root.descendantsOfType("argument_expression_list");
  assert.equal(list.lastNamedChild?.type, "cast_or_expression");
  assert.equal(list.lastNamedChild.text, "(f(x))(A)");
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
    ["void f(){T *g(U[],1);}", "pp_tokens", "g(U[],1)"],
    ["T(*x);", "declaration", "T(*x);"],
    ["T(*x)", "pp_tokens", "T(*x)"],
    ["int v=(T)*p;", "cast_or_expression", "(T)*p"],
    ["int v=(T)(x,y);", "cast_or_expression", "(T)(x,y)"],
    ["int v=(T)x;", "cast_expression", "(T)x"],
    ["int v=(int)*p;", "cast_expression", "(int)*p"],
    ["int v=sizeof(T[n]);", "type_or_expression", "T[n]"],
    ["int v=sizeof(F(G(x, int), y));", "type_name", "F(G(x, int), y)"],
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

test("invalid escapes are literal content in replacements and errors in C expressions", () => {
  const parser = createParser();
  for (const [spelling, accepted] of [
    ["\\8", false],
    ["\\q", false],
    ["\\x", false],
    ["\\u0024", true],
    ["\\u0040", true],
    ["\\u0060", true],
    ["\\u00a", false],
    ["\\u0085", false],
    ["\\u009f", false],
    ["\\u00a0", true],
    ["\\uD7FF", true],
    ["\\uD800", false],
    ["\\uDFFF", false],
    ["\\uE000", true],
    ["\\U0000D800", false],
    ["\\U0011000", false],
    ["\\U0010ffff", true],
    ["\\U00110000", true],
    ["\\U80000000", true],
    ["\\UFFFFFFFF", true],
  ]) {
    for (const [quote, content] of [
      ['"', "string_content"],
      ["'", "character_content"],
    ]) {
      const literal = `U${quote}${spelling}${quote}`;
      const definition = `#define M ${literal}\n`;
      const replacement = parser.parse(definition).rootNode;
      assert.equal(replacement.hasError, false, definition);
      assert.deepEqual(
        replacement
          .descendantsOfType(["escape_sequence", content])
          .map((node) => [node.type, node.text]),
        [[accepted ? "escape_sequence" : content, spelling]],
        definition,
      );
      const source = `int x = ${literal};`;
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

test("preprocessing literals keep their spelling and escape boundaries regardless of macro expansion", () => {
  const parser = createParser();
  const literal = '"a\\q\\n\\x\\U00110000"';
  for (const source of [
    `#define F(x) 1\nint n=F(${literal});`,
    `#define F(x) x\nint n=F(${literal});`,
    `int f(const char *); int n=f(${literal});`,
    `F(int, ${literal})`,
    `#if F(${literal})\n#endif`,
    `#if 0\n#elif F(${literal})\n#endif`,
    `#line F(${literal})`,
    `#line 3 F(${literal})`,
    `#line 3 ${literal} EXTRA`,
    `#include F(${literal})`,
    `#pragma message F(${literal})`,
    `#error ${literal}`,
    `#other ${literal}`,
    `_Pragma(${literal})`,
  ]) {
    const root = parser.parse(`${source}\nint after;`).rootNode;
    assert.equal(root.hasError, false, source);
    const owner = root
      .descendantsOfType(["pp_tokens", "pragma_operator"])
      .find((node) => node.text.includes(literal));
    assert.ok(owner, source);
    assert.equal(
      owner.descendantsOfType("string_literal")[0]?.text,
      literal,
      source,
    );
    assert.deepEqual(
      owner
        .descendantsOfType(["string_content", "escape_sequence"])
        .map((node) => [node.type, node.text]),
      [
        ["string_content", "a\\q"],
        ["escape_sequence", "\\n"],
        ["string_content", "\\x"],
        ["escape_sequence", "\\U00110000"],
      ],
      source,
    );
    assert.equal(root.lastNamedChild?.text, "int after;", source);
  }
});

test("direct conditions and line filenames keep a spliced eight-digit universal character name intact", () => {
  const parser = createParser();
  const spelling = "\\U0011\\\n0000";
  for (const source of [
    `#if U'${spelling}'\n#endif\n`,
    `#if 0\n#elif U'${spelling}'\n#endif\n`,
    `#line 3 "${spelling}"\n`,
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    assert.deepEqual(
      root.descendantsOfType("escape_sequence").map((node) => node.text),
      [spelling],
      source,
    );
  }
});

test("direct conditions and line filenames use C escapes but a preprocessing group preserves literal text", () => {
  const parser = createParser();
  for (const spelling of ["\\q", "\\x", "\\uD800"]) {
    for (const source of [
      `#if '${spelling}'\n#endif\n`,
      `#if 0\n#elif '${spelling}'\n#endif\n`,
      `#line 3 "${spelling}"\n`,
    ])
      assert.equal(parser.parse(source).rootNode.hasError, true, source);
    for (const directive of ["#if", "#if 0\n#elif"]) {
      const source = `${directive} F('${spelling}')\n#endif\n`;
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      const [group] = root.descendantsOfType("pp_group");
      assert.equal(group?.text, `('${spelling}')`, source);
      assert.equal(
        group.descendantsOfType("character_content")[0]?.text,
        spelling,
        source,
      );
    }
  }
});

test("empty character constants and unterminated literals remain errors in replacements and C expressions", () => {
  const parser = createParser();
  for (const literal of ["''", "'\\\n'", '"a\nb"', '"a\\']) {
    for (const source of [`int x = ${literal};`, `#define M ${literal}\n`])
      assert.equal(parser.parse(source).rootNode.hasError, true, source);
  }
  for (const head of [
    'int x = "open',
    "#define X 'open",
    '#define X "\\u12\\"',
  ]) {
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

function section(first, other) {
  const alternate = other === undefined ? "" : `#else\n${other}\n`;
  return `\n#if A\n${first}\n${alternate}#endif\n`;
}

test("trailing statement fragments leave one independent return after the branches", () => {
  const parser = createParser();
  for (const [heads, expected] of [
    [section("L:", "M:"), ["L:", "M:"]],
    [section("case 2:", "default:"), ["case 2:", "default:"]],
    [section("L:", ""), ["L:"]],
    [section("L: M:", "N:"), ["L: M:", "N:"]],
    [section("L:") + section("M:"), ["L:", "M:"]],
    [section(section("L:", "M:"), "N:"), ["L:", "M:", "N:"]],
    [section("if(a)", "while(b)"), ["if(a)", "while(b)"]],
    [section("switch(a)", "switch(b)"), ["switch(a)", "switch(b)"]],
    [section("while(a)", "for(i=0;i<n;++i)"), ["while(a)", "for(i=0;i<n;++i)"]],
    [section("L:\n#pragma note\n/*end*/"), ["L:"]],
  ]) {
    const source = `void f(){${heads} /*next*/ return;}`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const branches = root.descendantsOfType(["if_group", "else_group"]);
    const fragments = branches.flatMap((branch) =>
      branch.namedChildren.filter(
        (node) =>
          node.type === "pp_tokens" &&
          node.id !== branch.childForFieldName("condition")?.id,
      ),
    );
    assert.deepEqual(
      fragments.map((n) => n.text),
      expected,
      source,
    );
    const jumps = root.descendantsOfType("jump_statement");
    assert.deepEqual(
      jumps.map((n) => [n.parent?.type, n.text]),
      [["compound_statement", "return;"]],
      source,
    );
  }
});

test("complete block items stay beside trailing heads while the common statement stays outside", () => {
  const parser = createParser();
  for (const [first, second, items] of [
    ["L:", "++x;", ["pp_tokens"]],
    ["++x; L:", "int y;", ["expression_statement", "pp_tokens"]],
    ["L:;", "M:;", ["labeled_statement"]],
  ]) {
    const source = `void f(){${section(first, second)}return;}`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [block] = root.descendantsOfType("compound_statement");
    assert.deepEqual(
      block.namedChildren.map((node) => node.type),
      ["if_section", "jump_statement"],
      source,
    );
    const [branch] = block.descendantsOfType("if_group");
    assert.deepEqual(
      branch.namedChildren.map((node) => node.type),
      ["pp_tokens", ...items],
      source,
    );
  }
});

test("a semicolon outside the branches does not complete a declaration or return statement", () => {
  const parser = createParser();
  for (const [prefix, suffix, owner, first, second] of [
    ["", "", "translation_unit", "int a", "long b"],
    ["void f(){", "}", "compound_statement", "int a", "long b"],
    ["struct S {", "};", "struct_declaration_list", "int a", "long b"],
    ["", "", "translation_unit", "int a[] = {1, 2}", "struct S {int x;}"],
    [
      "int f(void){",
      "}",
      "compound_statement",
      "return (int){1}",
      "return (int){2}",
    ],
  ]) {
    const source = `${prefix}${section(first, second)};${suffix}`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [group] = root.descendantsOfType("if_section");
    assert.equal(group.parent?.type, owner, source);
    assert.deepEqual(
      group.namedChildren.slice(0, 2).map((branch) => {
        const part = branch.lastNamedChild;
        return [part?.type, part?.text];
      }),
      [
        ["pp_tokens", first],
        ["pp_tokens", second],
      ],
      source,
    );
  }
});

test("a lone branch semicolon is an empty statement only in a block", () => {
  const parser = createParser();
  for (const [prefix, head, tail, suffix, owner, lone] of [
    [
      "void f(void){",
      "int x",
      "= 1",
      "}",
      "compound_statement",
      "expression_statement",
    ],
    [
      "void f(void){",
      "F(x).y",
      "+= 1",
      "}",
      "compound_statement",
      "expression_statement",
    ],
    ["", "int x", "= 1", "", "translation_unit", ";"],
    ["struct S {", "unsigned x", ": 3", "};", "struct_declaration_list", ";"],
    ["int f(x) ", "int x", "[2]", "{return 0;}", "declaration_list", ";"],
  ]) {
    const source = `${prefix}${head}${section(";", `${tail};`)}${suffix}`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [group] = root.descendantsOfType("if_section");
    assert.equal(group.parent?.type, owner, source);
    assert.equal(group.previousSibling?.type, "pp_tokens", source);
    assert.equal(group.previousSibling.text, head, source);
    const [first, second] = group.namedChildren;
    assert.equal(first.lastChild?.type, lone, source);
    assert.equal(first.lastChild.text, ";", source);
    assert.deepEqual(
      second.children.slice(2).map((n) => [n.type, n.text]),
      [
        ["pp_tokens", tail],
        [";", ";"],
      ],
      source,
    );
  }
});

test("branch ends leave complete items between the two fragments intact", () => {
  const group = section("; int y; int z", "= 1; ++x; long z");
  const source = `void f(){int x${group}, last; return;}`;
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  const [block] = root.descendantsOfType("compound_statement");
  const [first, second] = root.descendantsOfType(["if_group", "else_group"]);
  assert.deepEqual(
    first.namedChildren.slice(1).map((n) => [n.type, n.text]),
    [
      ["expression_statement", ";"],
      ["declaration", "int y;"],
      ["pp_tokens", "int z"],
    ],
  );
  assert.deepEqual(
    second.children.slice(2).map((n) => [n.type, n.text]),
    [
      ["pp_tokens", "= 1"],
      [";", ";"],
      ["expression_statement", "++x;"],
      ["pp_tokens", "long z"],
    ],
  );
  assert.deepEqual(
    block.namedChildren.map((n) => [n.type, n.text]),
    [
      ["pp_tokens", "int x"],
      ["if_section", group.trimStart()],
      ["pp_tokens", ", last"],
      ["jump_statement", "return;"],
    ],
  );
});

test("a terminated branch preserves complete expressions and nested preprocessing groups", () => {
  const parser = createParser();
  const nested = `= (int){1}${section("+ (int){2}")}`;
  for (const [head, body, type, groups] of [
    ["return 1", "+ (int){2};", "expression_statement", []],
    ["x =", "1;", "expression_statement", []],
    ["int a[] = {1, 2}", ", b[] = {3};", "pp_tokens", ["[]", "{3}"]],
    ["int x", `${nested};`, "pp_tokens", ["(int)", "{1}", "(int)", "{2}"]],
  ]) {
    const source = `int f(void){${head}${section(body, ";")}g();}`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [group] = root.descendantsOfType("if_section");
    assert.equal(group.previousNamedSibling?.text, head, source);
    const item = group.firstNamedChild?.lastNamedChild;
    assert.equal(item?.type, type, source);
    assert.equal(
      item.text,
      type === "pp_tokens" ? body.slice(0, -1) : body,
      source,
    );
    assert.deepEqual(
      item.descendantsOfType("pp_group").map((n) => n.text),
      groups,
      source,
    );
    assert.equal(group.nextNamedSibling?.type, "expression_statement", source);
    assert.equal(group.nextNamedSibling.text, "g();", source);
  }
});

test("a split do loop keeps its body and the branch statements independent", () => {
  const parser = createParser();
  const tails = section("while(x);", "while(y);");
  for (const [body, type] of [
    [";", "expression_statement"],
    ["f();", "expression_statement"],
    ["{f();}", "compound_statement"],
  ]) {
    const source = `void f(){do ${body}${tails}}`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [block] = root.descendantsOfType("compound_statement");
    assert.deepEqual(
      block.namedChildren.map((n) => [n.type, n.text]),
      [
        ["pp_tokens", "do"],
        [type, body],
        ["if_section", tails.trimStart()],
      ],
      source,
    );
    assert.deepEqual(
      block.descendantsOfType("iteration_statement").map((n) => n.text),
      ["while(x);", "while(y);"],
      source,
    );
  }
});

test("a comma after a split declaration stays outside the branches", () => {
  const parser = createParser();
  for (const [prefix, suffix] of [
    ["", ""],
    ["void f(){", "}"],
    ["struct S {", "};"],
  ]) {
    const source = `${prefix}${section("int a", "long b")}, c, d;${suffix} int after;`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [group] = root.descendantsOfType("if_section");
    const tail = group.nextNamedSibling;
    assert.equal(tail?.type, "pp_tokens", source);
    assert.equal(tail.text, ", c, d", source);
    assert.equal(tail.nextSibling?.type, ";", source);
    assert.equal(root.lastNamedChild?.text, "int after;", source);
  }
});

test("detached braces keep their groups without claiming a function or tag definition", () => {
  const parser = createParser();
  for (const head of [
    section("int f(void)"),
    `${section("int f(x)", "long g(x)")}int x; `,
    section("int f(x) int x;", "long g(y) long y;"),
    section("int (*f(void))(int)", "int (*g(void))(int)"),
    section("int a; int f(void)", "int b; int g(void)"),
    section("int f(void)") + section("", "long g(void)"),
    `int${section("f", "g")}(void)`,
    `int${section("f(void)", "g(void)")}`,
  ]) {
    const source = `${head}{return (1);} int after;`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    assert.equal(
      root.descendantsOfType(["function_definition", "jump_statement"]).length,
      0,
      source,
    );
    const body = root.namedChildren.at(-2);
    assert.equal(body?.type, "pp_tokens", source);
    assert.deepEqual(
      body.descendantsOfType("pp_group").map((n) => n.text),
      ["{return (1);}", "(1)"],
      source,
    );
    assert.equal(root.lastNamedChild?.text, "int after;", source);
  }
  for (const source of [
    `${section("struct S", "union T")}{int x;};`,
    `${section("enum E", "enum F")}{X};`,
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    assert.deepEqual(
      root.namedChildren.map((n) => n.type),
      ["if_section", "pp_tokens"],
      source,
    );
  }
});

test("a guard retains complete definitions and declarations on both sides of a split header", () => {
  const source =
    "#ifndef H\n#define H\nstruct S { int n; };\n" +
    section("int a; int f(void)", "int b; int g(void)") +
    "{ return 1; }\nint keep(void){return 0;}\n#endif\nint after;";
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  assert.deepEqual(
    root.descendantsOfType("struct_declaration").map((n) => n.text),
    ["int n;"],
  );
  assert.deepEqual(
    root.descendantsOfType("declaration").map((n) => n.text),
    ["struct S { int n; };", "int a;", "int b;", "int after;"],
  );
  assert.deepEqual(
    root.descendantsOfType("function_definition").map((n) => n.text),
    ["int keep(void){return 0;}"],
  );
});

test("an enclosing delimiter gives each complete branch its own expression or type", () => {
  const parser = createParser();
  for (const [source, owner, child] of [
    [`int n=${section("1", "2")};`, "initializer", "initializer"],
    [
      `int f(void){ return${section("(int){1}", "(int){2}")}; }`,
      "jump_statement",
      "postfix_expression",
    ],
    [`int a[${section("1", "2")}];`, "direct_declarator", "primary_expression"],
    [
      `struct S{unsigned x:${section("1", "2")};};`,
      "constant_expression",
      "constant_expression",
    ],
    [
      `enum E{X=${section("1", "2")}};`,
      "constant_expression",
      "constant_expression",
    ],
    [
      `int n=_Alignof(${section("int", "long")});`,
      "unary_expression",
      "type_name",
    ],
    [
      `int n=_Generic(${section("1", "2")},int:0);`,
      "generic_selection",
      "primary_expression",
    ],
    [
      `int n=_Generic(0,int:${section("1", "2")});`,
      "generic_association",
      "primary_expression",
    ],
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [group] = root.descendantsOfType("if_section");
    assert.equal(group.parent?.type, owner, source);
    assert.deepEqual(
      group.namedChildren
        .slice(0, 2)
        .map((branch) => branch.lastNamedChild?.type),
      [child, child],
      source,
    );
  }
});

test("a split initializer keeps the entire value, all nested sections and its own terminator outside", () => {
  const parser = createParser();
  for (const spelling of [
    `a${section("+ b")}+ c`,
    `1*${section("2+3", "4")}`,
    `1+${section("2*3", "")}`,
    `${section("2*3", "4")}+1`,
    `1${section("+", "*")}2*3`,
    `a${section("+ b", section("* b", "- c"))}`,
    `a${section("+ b")}${section("* c")}`,
    `${section("1", "2")}+ b${section("+ c")}`,
    `x${section("++", "--")}`,
    `s.${section("x", "y")}`,
    `${section("f", "g")}(x)`,
    `a${section("&& b>1")}`,
    `x${section("? 1 : 2")}`,
    `${section('"a"', '"b"')}"c"`,
  ]) {
    const source = `int n=${spelling}; int after;`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [value] = root.descendantsOfType("initializer");
    assert.equal(value?.firstNamedChild?.type, "pp_tokens", source);
    assert.equal(value.firstNamedChild.text, spelling.trimStart(), source);
    assert.equal(
      value.descendantsOfType("if_section").length,
      spelling.split("#if ").length - 1,
      source,
    );
    assert.equal(
      value.descendantsOfType([
        "primary_expression",
        "additive_expression",
        "postfix_expression",
        "multiplicative_expression",
      ]).length,
      0,
      source,
    );
    assert.equal(
      root.firstNamedChild?.lastNamedChild?.lastChild?.type,
      ";",
      source,
    );
    assert.equal(root.lastNamedChild?.text, "int after;", source);
  }
});

test("split return values keep brace groups before, inside and after a conditional", () => {
  const parser = createParser();
  const nested = `{${section("1", "2")}}`;
  for (const [value, groups] of [
    [`1${section("+ (int){2}")}`, ["(int)", "{2}"]],
    [`(int)${nested}${section("+ 3")}`, ["(int)", nested]],
    [`(x) + y${section("+ (T){2}")}`, ["(x)", "(T)", "{2}"]],
    [
      `1${section("+ 2")}+ (int[]){3, 4}[0]`,
      ["(int[])", "[]", "{3, 4}", "[0]"],
    ],
  ]) {
    const source = `int f(void){ return ${value}; }`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [statement] = root.descendantsOfType("jump_statement");
    const tokens = statement.childForFieldName("value");
    assert.equal(tokens?.type, "pp_tokens", source);
    assert.equal(tokens.text, value, source);
    assert.equal(
      tokens.descendantsOfType("postfix_expression").length,
      0,
      source,
    );
    assert.deepEqual(
      tokens.descendantsOfType("pp_group").map((node) => node.text),
      groups,
      source,
    );
  }
});

test("a split compound literal stays in the initializer of a local declaration", () => {
  const value = `(int)${section("{1}", "{2}")}`;
  const source = `int f(void){ int x = ${value}; return x; }`;
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  const [initializer] = root.descendantsOfType("initializer");
  const tokens = initializer.firstNamedChild;
  assert.equal(tokens?.type, "pp_tokens");
  assert.equal(tokens.text, value);
  assert.deepEqual(
    tokens.descendantsOfType("pp_group").map((node) => node.text),
    ["(int)", "{1}", "{2}"],
  );
});

test("a split expression preserves preprocessing numbers, quotes and punctuation", () => {
  const parser = createParser();
  const first = String.raw`+ 1e+ + "a\qb" + '\q'`;
  const other = "+ _Atomic(int) + @ + 0x10u";
  const source = `int n=a${section(first, other)}+1;`;
  const root = parser.parse(source).rootNode;
  assert.equal(root.hasError, false);
  const [group] = root.descendantsOfType("if_section");
  assert.deepEqual(
    group
      .descendantsOfType("pp_number")
      .map((node) => [node.text, node.childForFieldName("constant")?.type]),
    [
      ["1e+", undefined],
      ["0x10u", "integer_constant"],
    ],
  );
  assert.deepEqual(
    group
      .descendantsOfType([
        "string_content",
        "character_content",
        "pp_group",
        "other_preprocessing_token",
      ])
      .map((node) => node.text),
    [String.raw`a\qb`, String.raw`\q`, "(int)", "@"],
  );
  for (const value of ["1e+", String.raw`"a\qb"`, String.raw`'\q'`, "@"])
    assert.equal(
      parser.parse(`int n=${value};`).rootNode.hasError,
      true,
      value,
    );
});

test("a pragma inside a split expression keeps the identifier and the group", () => {
  const source = `int n=a${section('+ _Pragma("p")')}+c;`;
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  const [branch] = root.descendantsOfType("if_group");
  const part = branch.lastNamedChild;
  assert.equal(part?.type, "pp_tokens");
  assert.deepEqual(
    part.namedChildren.map((node) => [node.type, node.text]),
    [
      ["preprocessing_token", "+"],
      ["preprocessing_token", "_Pragma"],
      ["pp_group", '("p")'],
    ],
  );
  assert.equal(part.namedChild(1)?.firstNamedChild?.type, "identifier");
});

test("declaration and statement fragments do not require a matching continuation", () => {
  const parser = createParser();
  for (const source of [
    `void f(){${section("L:")}}`,
    `void f(){${section("L:")}int x;}`,
    `void f(){if(x)${section("if(y)")}--x; else ++x;}`,
    `void f(){${section("if(x)")}${section("++x;--x;", "--x;")}}`,
    `void f(){${section("do")}--x;${section("while(x);")}}`,
    `void f(){${section("do", "if(x)")}--x; while(x);}`,
    `void f(){if(x) ++x;${section("else --x;")}}`,
    `void f(){${section("if(x) ++x; else", "if(y) --x; else")}return;}`,
    `int f(void)${section(";", "{}")}`,
    `int f(void)${section("{}", "{return 0;}")}`,
    `${section("int x", "long y")}=1;`,
    `int${section("a", "b")}=1;`,
    `int${section("a=", "b=")}1;`,
    `int x${section("=1")};`,
    `int${section("*", "**")}p;`,
    `int a${section("[2]", "[3]")};`,
    `int x[]={${section("[0]=", "[1]=")}1};`,
    `struct S x={${section(".x", ".y")}=1};`,
    `struct S { int${section("const", "volatile")}n; };`,
  ]) {
    const root = parser.parse(`${source}\nint after;`).rootNode;
    assert.equal(root.hasError, false, source);
    assert.equal(
      root.descendantsOfType("if_section").length,
      source.split("#if ").length - 1,
      source,
    );
    assert.equal(root.lastNamedChild?.text, "int after;", source);
  }
});

test("local syntax errors and unbalanced delimiters still trigger recovery", () => {
  const parser = createParser();
  for (const source of [
    section("int x = ;", "int y;"),
    section("int x = 1 2;", "int y;"),
    `int x${section("= ;", ";")}`,
    `${section("int x", "long y")}= ;`,
    `void f(){${section("int x", "long y")}int z = ;}`,
    `int x${section("= 1; int y = ;", ";")}`,
    `void f(){int x${section("= 1 + ;", ";")}}`,
    `void f(){if(x)${section("; f();", ";")}}`,
    `void f(){do {int x = ;}${section("while(x);", "while(y);")}}`,
    section("void f(void){ int x = ; }", "int y;"),
    section("int f(void){ return 1 }", "int y;"),
    `${section("int x = ;", "int y;")}{}`,
    `void f(){${section("int x = ;")}return;}`,
    `void f(){${section("if(x){", "while(x){")}--x;}}`,
    `int n=${section("f(", "g(")}x);`,
    `int f(void){ return 1${section("+ (int){2")}}; }`,
    `int a[]={1,${section("2,,3", "4")}};`,
    `int a[]={1${section("2,,3", "4")}};`,
    `int a[]={${section("1 2", "3")}};`,
    `int a[]={1${section("2 3", "4")}};`,
    `int a[]={1 2${section("3", "4")}};`,
    `int n=${section("1 2", "3")};`,
    "int a[]={1 2};",
    "void f(){ L: }",
    "#if A\nint x;\n",
    "#if 0\n#define\n#endif\n",
  ])
    assert.equal(parser.parse(source).rootNode.hasError, true, source);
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

test("each braced list owns directives without requiring an expanded element", () => {
  const parser = createParser();
  const include = '#include "fields.h"\n';
  const group = `#if A\n${include}#else\n#if B\n#pragma note\n#endif\n#endif\n`;
  for (const [owner, head, tail] of [
    ["struct_declaration_list", "struct S {", "};"],
    ["struct_declaration_list", "int n = (T)(struct S {", "})b;"],
    ["enumerator_list", "enum E {", "};"],
    ["enumerator_list", "int n = (T)(enum E {", "})b;"],
    ["initializer_list", "int a[] = {", "};"],
    ["initializer_list", "int n = (T){", "};"],
    ["initializer_list", "int n = F((T){", "}, x);"],
  ]) {
    for (const [body, expected] of [
      [include, ["control_line"]],
      [group, ["if_section"]],
      ["#if A\n#endif\n", ["if_section"]],
      [
        "#define N 1\n#\n#foo\n#pragma note\n",
        ["control_line", "control_line", "non_directive", "control_line"],
      ],
    ]) {
      const source = `${head}/* left */\n${body}/* right */${tail}`;
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      const [list] = root.descendantsOfType(owner);
      assert.equal(list.text, body, source);
      assert.deepEqual(
        list.namedChildren.map((child) => child.type),
        expected,
        source,
      );
    }
  }

  const body = `${group}int a;\n${group}int b;\n${include}${group}`;
  for (const source of [
    `struct S {\n${body}};`,
    `int a = (T)(struct S {\n${body}})b;`,
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [list] = root.descendantsOfType("struct_declaration_list");
    assert.deepEqual(
      list.namedChildren.map((child) => child.type),
      [
        "if_section",
        "struct_declaration",
        "if_section",
        "struct_declaration",
        "control_line",
        "if_section",
      ],
      source,
    );
  }
});

test("empty braces, comments and pragma operators cannot supply a required list", () => {
  const parser = createParser();
  for (const head of [
    "struct S",
    "union U",
    "enum E",
    "int a[] =",
    "int n = (T)",
  ])
    for (const body of ["", "/* only */", '_Pragma("note")']) {
      const source = `${head}{${body}};`;
      assert.equal(parser.parse(source).rootNode.hasError, true, source);
    }
});

test("directives supply neither an element nor a comma in a mixed list", () => {
  const parser = createParser();
  const line = '\n#include "more.h"\n';
  const group = `\n#if A${line}#endif\n`;
  for (const [head, continuation] of [
    ["enum E", "= 1"],
    ["int a[] =", "+ 1"],
    ["int n = (T)", "+ 1"],
  ]) {
    for (const [body, accepted] of [
      [`${line}a,${group}b,`, true],
      [`a${group}${continuation}`, true],
      [`a${line}, b`, true],
      [`${line},`, false],
      [`${group}, a`, false],
      [`a${line}b`, false],
      [`a,${group}, b`, false],
      [`${line}#if A\n,\n#endif\n`, true],
      [`${line}#if A\nb\n#endif\n${line}`, true],
    ]) {
      const source = `${head}{${body}};`;
      assert.equal(parser.parse(source).rootNode.hasError, !accepted, source);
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

test("a directive after an identifier can interrupt a member declaration or belong to the member list", () => {
  const parser = createParser();
  for (const [directive, type] of [
    ["#pragma p", "control_line"],
    ["#vendor p", "non_directive"],
    ["#if A\n#undef M\n#endif", "if_section"],
  ]) {
    for (const [tail, owner, extra, first] of [
      ["*x;", "struct_declaration", true, "specifier_qualifier_list"],
      ["", "struct_declaration_list", false, "pp_tokens"],
    ]) {
      const source = `typedef int T; struct S { T\n${directive}\n${tail} };`;
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      const [node] = root.descendantsOfType(type);
      assert.equal(node?.parent?.type, owner, source);
      assert.equal(node.isExtra, extra, source);
      const [name] = node.parent.namedChildren;
      assert.equal(name.type, first, source);
      assert.equal(name.text, "T", source);
    }
  }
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
    "struct S {\n#if A\nT | (x);\n#endif\n};",
    "#if A\nstatic | int x;\n#endif\n",
    "#if A\nint | x = 1;\n#endif\n",
    "struct S {\n#if A\nint | a;\n#endif\n};\n",
    "int f(a)\n#if A\nint | a;\n#endif\n{ return a; }\n",
    "void f(void){\n#if A\ny++ | ;\n#endif\n}\n",
    "void f(void){ if (y)\n#if A\ny++ | ;\n#else\ny--;\n#endif\nelse y = 0; }\n",
    "int a[] = {\n#if A\n1 | , 2,\n#endif\n};\n",
    "int a[] = {\n#if A\n| (T) *x\n#endif\n};",
    "int a[] = {\n#if A\n| x +\n#endif\ny};",
    "enum E {\n#if A\n| X =\n#endif\n};",
    "int a[] = {\n#if A\n, |\n#endif\n};\n",
    "enum E {\n#if A\n|\n#else\nB\n#endif\n};\n",
    "int n = (T){ |\n#if A\n1\n#endif\n};\n",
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

test("a pragma stays in the C syntax of a complete branch", () => {
  const parser = createParser();
  const pragma = '_Pragma("p")';
  for (const [source, owner] of [
    [`int n = ${section("x | + 2", "0")};`, "additive_expression"],
    [`int n = ${section("0", "& | x")};`, "unary_expression"],
    [`int a[${section("sizeof | (int)")}];`, "unary_expression"],
    [`int n = ${section("( | int)x")};`, "cast_expression"],
    [`int n = ${section("( | x)")};`, "primary_expression"],
    [`int n = ${section("( | T) *x")};`, "cast_or_expression"],
    [`void f(){${section("int i; ++ | i;")}}`, "unary_expression"],
    [`int n = ${section("_Generic | (x, default: 1)")};`, "generic_selection"],
    [`int a[] = {${section("[ | 0] = 2")}};`, "designator"],
    [`struct S s = {${section(". | x = 2")}};`, "designator"],
    [`int n = ${section("{ | 1 }")};`, "initializer"],
    [`void f(){${section("{ | x; }")}}`, "compound_statement"],
    [`struct S { int ${section(": | 3")}; };`, "struct_declarator"],
    [`int f(int n, ${section("... |")});`, "if_group"],
  ]) {
    const root = parser.parse(source.replace("|", pragma)).rootNode;
    assert.equal(root.hasError, false, source);
    const [operator] = root.descendantsOfType("pragma_operator");
    assert.equal(operator?.parent?.type, owner, source);
    assert.equal(operator.isExtra, true, source);
    assert.equal(operator.text, pragma, source);
    assert.deepEqual(
      root.descendantsOfType("pp_tokens").map((part) => part.text),
      ["A"],
      source,
    );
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

test("extras before a block item leave its conditional consequence intact", () => {
  const parser = createParser();
  for (const extra of [
    "\\\n",
    "??/\n",
    "\r\n",
    "\r",
    "\\u3000",
    '_Pragma("x")',
    "\n%:define X\n",
    "\n??=define X\n",
  ]) {
    const source = `void f(int a){${extra}if(a)\n#if V\n;\n#else\nreturn;\n#endif\nelse;}`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [selection] = root.descendantsOfType("selection_statement");
    assert.equal(
      selection.childForFieldName("consequence")?.type,
      "if_section",
      source,
    );
    assert.equal(selection.childForFieldName("alternative")?.text, ";", source);
  }
});

test("commas at branch boundaries stay on their own side of each list", () => {
  const parser = createParser();
  for (const [owner, head, first, second, tail] of [
    ["argument_expression_list", "int f(){return g(", "1", "2", ");}"],
    ["init_declarator_list", "int ", "*p[1]", "*q[2]", ";"],
    ["struct_declarator_list", "struct S{int ", "p:1", "q:2", ";};"],
    ["parameter_list", "int f(", "int p[1]", "int q[2]", ");"],
    ["initializer_list", "int a[]={", "1", "2", "};"],
    ["enumerator_list", "enum E{", "A=1", "B=2", "};"],
    ["generic_assoc_list", "int n=_Generic(0,", "int:1", "long:2", ");"],
    ["parameter_identifiers", "int f(", "p", "q", ") int p,q;{}"],
  ]) {
    for (const body of [
      `${first},${section(`,${second}`, `,${second}`)}`,
      first + section(second, `,${second}`),
      first + section(",", ","),
      `${first},${section(`,${second}`)}${second}`,
      first + section(second, second),
      `${section(first)},${section(second)}`,
    ]) {
      const source = `${head}${body}${tail}`;
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      const [group] = root.descendantsOfType("if_section");
      assert.equal(group.parent?.type, owner, source);
    }
  }
});

test("adjacent and nested conditional initializers retain every element without projected separators", () => {
  const parser = createParser();
  for (const [body, ...values] of [
    [`1${section("2", "3")}`, "1", "2", "3"],
    [`1${section(", 2", "3")}${section("4", "5")}`, "1", "2", "3", "4", "5"],
    [
      "1\n#if A\n2\n#elif B\n#if C\n3\n#else\n4\n#endif\n#else\n5\n#endif\n",
      "1",
      "2",
      "3",
      "4",
      "5",
    ],
    ["\n#if A\n#if META\n#pragma note\n#endif\n,\n#endif\n1", "1"],
    [section(",")],
    [`\n#pragma note${section("1", "2")}`, "1", "2"],
    [`1${section("2", "3")}#pragma note\n`, "1", "2", "3"],
    [`1${section("2")}#pragma note${section("3")}`, "1", "2", "3"],
  ]) {
    const source = `int a[]={${body}};`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [list] = root.descendantsOfType("initializer_list");
    assert.equal(
      list.descendantsOfType("if_section").length,
      body.split("#if ").length - 1,
      source,
    );
    assert.deepEqual(
      list.descendantsOfType("initializer").map((n) => n.text),
      values,
      source,
    );
  }
});

test("nested sections keep the enclosing list kind on every branch", () => {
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

test("an ellipsis can border a section without a comma on either side", () => {
  const parser = createParser();
  for (const body of [
    `int a${section("...", "...")}`,
    section("...", "..."),
    `int a${section(", ...", ", ...")}, int z`,
    `int a${section(", ...", ", int b")}, int z`,
    `int a, ...${section(", int z")}`,
    "int a\n#if V\n,\n#elif W\n, int b\n#endif\n...",
    `int a${section("int b", "int c")}...`,
  ]) {
    const source = `int f(${body});`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    assert.equal(root.descendantsOfType("if_section").length, 1, source);
    assert.equal(
      root.descendantsOfType("parameter_type_list").length,
      1,
      source,
    );
  }
});

test("identifier lists require separate identifiers within each branch", () => {
  const parser = createParser();
  for (const [body, kind] of [
    [
      "#if A\n#if B\nx y\n#endif\n#if C\n#else\n,\n#endif\n,\n#endif\n",
      "parameter_type_list",
    ],
    [
      "#if A\nx,\n#endif\n#if B\n#if C\ny,\n#endif\nz,\n#endif\n",
      "parameter_identifiers",
    ],
    [
      "#if A\nx,\n#endif\n#if B\n#elif C\n#elif D\n,\n#endif\n",
      "parameter_identifiers",
    ],
  ]) {
    const source = `int f(\n${body});`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    const [declarator] = root.descendantsOfType("direct_declarator");
    assert.equal(
      declarator.childForFieldName("parameters")?.type,
      kind,
      source,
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

test("a pragma between an identifier and parentheses follows the enclosing syntax", () => {
  const parser = createParser();
  for (const gap of [
    '/* gap */ _Pragma("p")',
    '\\u3000\\u3000_Pragma("vendor \\q")',
    '_Pragma(_Pragma("p") "q")',
    '_Pragma("p") _Pragma("q")',
  ]) {
    const count = gap.split("_Pragma").length - 1;
    for (const source of [`int v = F ${gap} (int);`, `F ${gap} (int)\n`]) {
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      const [tokens] = root.descendantsOfType("pp_tokens");
      assert.equal(tokens?.text, `F ${gap} (int)`);
      assert.equal(tokens.firstNamedChild?.text, "F");
      assert.equal(tokens.descendantsOfType("pragma_operator").length, 0);
      assert.equal(tokens.descendantsOfType("pp_group").length, count + 1);
      assert.equal(
        tokens
          .descendantsOfType("identifier")
          .filter((n) => n.text === "_Pragma").length,
        count,
      );
    }
    for (const [source, kind] of [
      [`int v = F ${gap} (x);`, "postfix_expression"],
      [`F ${gap} (x);`, "declaration"],
      [`int f ${gap} (int);`, "declaration"],
    ]) {
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false, source);
      assert.equal(root.descendantsOfType(kind).length, 1, source);
      assert.equal(
        root.descendantsOfType("pragma_operator").length,
        count,
        source,
      );
      assert.equal(root.descendantsOfType("pp_tokens").length, 0, source);
    }
  }
});

test("_Pragma is an identifier throughout preprocessing groups, even next to token pasting", () => {
  const parser = createParser();
  const pragma = '_Pragma("p")';
  const nested = `_Pragma(${pragma} L"q")`;
  for (const body of [
    `${pragma} ${nested}`,
    `${pragma} x ${pragma} ${nested}`,
    `@ ${nested} @`,
    `[ ${pragma}`,
    `${pragma} (T) (a+)`,
    "(a)(b) _Pragma(x)",
    `x ## ${pragma}`,
  ]) {
    const root = parser.parse(`#define M(x) ${body} /* tail */\n`).rootNode;
    assert.equal(root.hasError, false, body);
    const line = root.firstNamedChild;
    const replacement = line?.childForFieldName("replacement");
    assert.equal(replacement?.text, body);
    assert.equal(line?.lastNamedChild?.type, "comment");
    assert.equal(root.descendantsOfType("pragma_operator").length, 0);
    const words = replacement
      .descendantsOfType("identifier")
      .filter((n) => n.text === "_Pragma");
    assert.equal(words.length, body.split("_Pragma").length - 1);
    assert.ok(
      words.every((n) => n.parent?.nextNamedSibling?.type === "pp_group"),
    );
    assert.equal(
      replacement.descendantsOfType("token_paste_operator").length,
      body.includes("##") ? 1 : 0,
    );
  }

  const tokens = `F(G(${pragma} a ${pragma} + b ${pragma}, int) * c, ${pragma}, int)`;
  for (const source of [
    `#if ${tokens} && 1\n#endif\n`,
    `int v = ${tokens};`,
    `#define M ${tokens}\n`,
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    assert.equal(root.descendantsOfType("pragma_operator").length, 0);
    assert.equal(
      root.descendantsOfType("identifier").filter((n) => n.text === "_Pragma")
        .length,
      4,
    );
  }
});
