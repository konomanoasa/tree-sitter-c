import assert from "node:assert/strict";
import { test } from "node:test";
import { createParser, editTree } from "./support/parser.js";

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

const nestedBranches = "#if BODY\n#if META\n#pragma n\n#endif\n".repeat(70);

const histories = [
  {
    name: "editing pragma operands and boundaries preserves replacement and argument ownership",
    source:
      '#define M F(a _Pragma("p") + b, int) _Pragma("q") /*tail*/\nint after;',
    edits: [
      { from: '"p"', to: "x", error: false },
      { from: "Pragma(x)", to: 'Pragma("p")', error: false },
      { from: " + b", to: "", error: false },
      { from: 'a _Pragma("p")', to: '_Pragma("p") b', error: false },
      { from: '"q")', to: '"q") @', error: false },
      { from: '"q") @', to: '"q")', error: false },
    ],
  },
  {
    name: "editing nested macro arguments and an unpaired replacement tail matches a fresh parse",
    source: "#define M (T) (a+) (\nF(G(H((x) @ y)))\nint after;",
    edits: [
      { from: "(a+) (", to: "(a+)", error: false },
      { from: "(x) @ y", to: "(x) + y", error: false },
      { from: "(a+)", to: "(a+) ]", error: false },
      { from: "(x) + y", to: "((x) @ y)", error: false },
    ],
  },
  {
    name: "editing a nested candidate operand switches its enclosing argument between an expression and tokens",
    source: "#define M F(G(a, int) + 1, int)\nint after;",
    edits: [
      { from: "+ 1", to: "+ @", error: false },
      { from: "+ @", to: "+ H(b, int)", error: false },
      { from: "a, int", to: "a, b", error: false },
      { from: "a, b", to: "a, int", error: false },
    ],
  },
  {
    name: "editing the middle of a cast candidate chain splits and rejoins its operators",
    source: "#define M (a[i])+(b[j])+(c[k])+(d[l])+(e[m])+(f[n])\n",
    edits: [
      { from: "c[k]", to: "c[k,m]", error: false },
      { from: "c[k,m]", to: "c[k]", error: false },
      { from: ")+(d", to: ")/(d", error: false },
      { from: ")/(d", to: ")+(d", error: false },
    ],
  },
  {
    name: "editing the last operand of a cast chain updates every preceding ambiguous group",
    source: "#define M (a)(b)(c)-d\nint after;",
    edits: [
      { from: "-d", to: "d", error: false },
      { from: "(c)d", to: "(c)", error: false },
      { from: "(b)(c)", to: "(b)-(c)", error: false },
      { from: "(b)-(c)", to: "(b)(T){}", error: false },
      { from: "(T){}", to: "(c)-d", error: false },
    ],
  },
  {
    name: "editing derived types and storage classes updates the roles of their declared identifiers",
    source: "int (*f(x))(T) int x; {return 0;} typedef int (*P)(int y);",
    edits: [
      { from: " int x; {return 0;}", to: ";", error: false },
      { from: "))(T);", to: "))(T) int x; {return 0;}", error: false },
      { from: "typedef int", to: "int", error: false },
      { from: "(*P)", to: "(P)", error: false },
      {
        from: "int (P)",
        to: "\n#if A\ntypedef\n#endif\nint (P)",
        error: false,
      },
      {
        from: "typedef\n#endif",
        to: "typedef\n#else\ntypedef\n#endif",
        error: false,
      },
    ],
  },
  {
    name: "editing unmatched brackets inside nested replacement calls preserves preprocessing argument boundaries",
    source: "#define M [F(G([,x),},int)]\nint after;",
    edits: [
      { from: "int)]\n", to: "int)\n", error: false },
      { from: "int)\n", to: "int)]\n", error: false },
      { from: "G([,x)", to: "G((a,b),x)", error: false },
      { from: "},int)", to: "},int", error: false },
      { from: "},int]", to: "},int)]", error: false },
      { from: "G((a,b),x)", to: "G([,x)", error: false },
    ],
  },
  {
    name: "editing nested candidate arguments restores the enclosing argument boundaries",
    source: "#define M F(G(a+1,int),int)\nint after;",
    edits: [
      { from: "a+1", to: "a[i,j]", error: false },
      { from: "G(a[i,j],int)", to: "@ G(H(a+1,int),int)", error: false },
      { from: "@ G(H(a+1,int),int)", to: "G(a+1,int)", error: false },
    ],
  },
  {
    name: "edits to an enclosing call move preprocessing separators between nested argument lists",
    source: "int x=OUT(H((T*)p,a[(i,j),k],G((S){1,2})),int);",
    edits: [
      { from: "[(i,j),k]", to: "[(i,j)]", error: false },
      { from: "G((S){1,2})", to: "G((S){1,2},int)", error: false },
      { from: ",int);", to: ",z);", error: false },
      { from: "[(i,j)]", to: "[i,j]", error: false },
      { from: ")),z)", to: ")),z", error: true },
      { from: ")),z;", to: ")),z);", error: false },
    ],
  },
  {
    name: "moving a paste to the edge and back updates the macro definition",
    source: "#define M a ## b\nint after;",
    edits: [
      { from: "a ## b", to: "## b", error: true },
      { from: "## b", to: "a ## b", error: false },
      { from: "a ## b", to: "a ##", error: true },
      { from: "a ##", to: "a ## b", error: false },
    ],
  },
  {
    name: "renaming a macro parameter changes its references in every syntactic role",
    source: "#define F(x, ...) v.x + x(y) + y(x) + __VA_ARGS__\nint x;\n",
    edits: [
      { from: "F(x,", to: "F(y,", error: false },
      { from: "y, ...", to: "y", error: true },
      { from: "v.x", to: "p->y", error: true },
      { from: "F(y)", to: "F (y)", error: true },
      { from: "F (y)", to: "F(x, ...)", error: false },
    ],
  },
  {
    name: "replacing a semicolon and keyword with a cast operand changes the reading of the same call argument",
    source: "int g(void){return f((A)(B)(C) ; int);} int after;",
    edits: [
      { from: " ; int", to: "1", error: false },
      { from: "1", to: " ; int", error: false },
    ],
  },
  {
    name: "removing and restoring a semicolon in the second argument switches the enclosing call",
    source: "int g(void){return f(w, (f(x))(A););} int after;",
    edits: [
      { from: ";);}", to: ");}", error: false },
      { from: ");}", to: ";);}", error: false },
    ],
  },
  {
    name: "editing replacement tails switches between casts, preprocessing groups, and a trailing declaration",
    source: "#define M (T)(T)(T)(T)a b\n#define N (T)(x) y; int\nint after;",
    edits: [
      { from: "a b", to: "a", error: false },
      { from: "a\n", to: "a +\n", error: false },
      { from: "a +\n", to: "a + z\n", error: false },
      { from: "a + z\n", to: "a b\n", error: false },
      { from: "y; int", to: "y", error: false },
      { from: "y\n", to: "y; int\n", error: false },
      { from: "; int\n", to: "; int z;\n", error: false },
      { from: "; int z;", to: "; int", error: false },
    ],
  },
  {
    name: "editing the cast head and the following fragment reparses both sides of a replacement semicolon",
    source: "#define M (T)(f(x))(_Atomic(int))+c; if (x)\nint after;",
    edits: [
      { from: "if (x)", to: "@", error: false },
      { from: "@", to: "0xG", error: false },
      { from: "0xG", to: "## y", error: false },
      { from: "## y", to: "##", error: true },
      { from: "##", to: "@", error: false },
      { from: "@", to: "if ()", error: false },
      { from: "if ()", to: "int", error: false },
      { from: "+c;", to: "(p[i]);", error: false },
      {
        from: "(T)(f(x))(_Atomic(int))(p[i])",
        to: "(f(x))(f(x))(int)+c",
        error: false,
      },
      { from: "; int\n", to: "; if (x) x ## y\n", error: false },
      { from: "if (x) x ## y", to: "if (x)", error: false },
    ],
  },
  {
    name: "adding and removing the operand of a pointer cast changes the second call argument",
    source: "int g(void){return f(v, /*gap*/ (B)(A)(U*));} int after;",
    edits: [
      { from: "(U*)", to: "(U*)*p", error: false },
      { from: "*p)", to: "*p, int)", error: false },
      { from: "*p, int)", to: ")", error: false },
      { from: "/*gap*/ ", to: "", error: false },
      { from: "v, ", to: "", error: false },
      { from: "(U*)", to: "(U*)*p", error: false },
    ],
  },
  {
    name: "parenthesizing an assignment operand switches between preprocessing tokens and a C expression",
    source: "#define M (T)((x))+z=q\nint g(void){return f(v, (T)(T (*)())p);}",
    edits: [
      { from: "(T)((x))+z", to: "((T)((x))+z)", error: false },
      { from: "(T)(T (*)())p", to: "(T*)(T (*)())(x)=q", error: false },
      { from: "((T)((x))+z)", to: "(T)((x))+z", error: false },
      { from: "(T*)(T (*)())(x)=q", to: "(T)(T (*)())p", error: false },
    ],
  },
  {
    name: "editing an array designator transfers its comma between C and preprocessing arguments",
    source: "int g(void){return f(v, (T)(A){[i]=2,3});}",
    edits: [
      { from: "[i]", to: "[i,j]", error: false },
      { from: "[i,j]", to: ".p[i]", error: false },
      { from: ".p[i]", to: "[i]", error: false },
    ],
  },
  {
    name: "editing a cast chain and its following argument switches between C and preprocessing readings",
    source: "int g(void){return f((T)(T)(T)1);} int after;",
    edits: [
      { from: "(T)(T)1", to: "((T)(T)1)", error: false },
      { from: "1))", to: "1), int)", error: false },
      { from: "1), int)", to: "1))", error: false },
      { from: "((T)(T)1)", to: "(T)(T)1", error: false },
      { from: "1)", to: "1 token)", error: false },
      { from: "1 token)", to: "1, int)", error: false },
      { from: "1, int)", to: "1)", error: false },
    ],
  },
  {
    name: "a trailing macro argument changes the ownership of the compound literal comma",
    source: "int x = H((S){1,2});",
    edits: [
      { from: "2})", to: "2},int)", error: false },
      { from: "2},int)", to: "2})", error: false },
    ],
  },
  {
    name: "replacement edits switch between a whole expression and preprocessing tokens",
    source: "#define M F(T[2])T\nint after;",
    edits: [
      { from: ")T", to: ") + T", error: false },
      { from: ") + T", to: ")T", error: false },
      { from: "F(T[2])T", to: "(T) x", error: false },
      { from: "(T) x", to: "(T) x;", error: false },
      { from: "(T) x;", to: "F(T[2])T", error: false },
    ],
  },
  {
    name: "adding a replacement call changes which commas belong to its neighbor",
    source: "#define M X((S){1,2}, a) X(b)\nint after;\n",
    edits: [
      { from: " X(b)", to: "", error: false },
      { from: ", a)", to: ", int)", error: false },
      { from: ", int)", to: ", a) X(b)", error: false },
      { from: "X(b)", to: "X(@ Y(,))", error: false },
      { from: " Y(,)", to: "", error: false },
    ],
  },
  {
    name: "editing past a closing parenthesis switches between a cast candidate, division and member access",
    source: "int f(){return (a) /* gap */ - (b) * p;}",
    edits: [
      { from: "gap */ -", to: "gap */ /", error: false },
      { from: "gap */ / (b)", to: "gap */ ->b", error: false },
      { from: "gap */ ->b", to: "gap */ - (b)", error: false },
      { from: "(a)", to: "(int)", error: false },
      { from: "(int)", to: "(a)", error: false },
    ],
  },
  {
    name: "editing a conditional type changes the role of the following parameter identifier",
    source: "int f(\n#if A\nconst\n#else\nvolatile\n#endif\nT);",
    edits: [
      { from: "volatile", to: "int", error: false },
      { from: "int\n#endif", to: "volatile\n#endif", error: false },
      { from: "T);", to: "#if B\nlong\n#endif\nT);", error: false },
      { from: "volatile", to: "int", error: false },
      { from: "int\n#endif", to: "int y,\n#endif", error: false },
      { from: "int y,", to: "int", error: false },
    ],
  },
  {
    name: "edits to formal parameters and delimiters change only the corresponding replacement readings",
    source: "#define F(x) #x y #x\n#define LOOP } if (a) return\nint after;\n",
    edits: [
      { from: "F(x)", to: "F(y)", error: true },
      { from: "#x y #x", to: "#y ## x #y", error: false },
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
    name: "editing a preprocessor call preserves its arguments across incomplete conditions",
    source: "#if (defined(X) && F(a+1, int))\n#endif\nint after;\n",
    edits: [
      { from: "a+1", to: "+", error: false },
      { from: "&&", to: "OP", error: false },
      { from: "int))", to: "int)", error: false },
      { from: "+, int)", to: "(+, int),)", error: false },
      { from: ",)\n", to: ",))\n", error: false },
      { from: "OP", to: "&&", error: false },
    ],
  },
  {
    name: "editing separators, nested parentheses and closing delimiters switches between calls and macro candidates",
    source: "int f(){return F(p->x);} int after;",
    edits: [
      { from: "F(p->x)", to: "F(p->x))", error: true },
      { from: "x))", to: "x)", error: false },
      { from: "p->x", to: "p->x, int", error: false },
      { from: "p->x, int", to: "p.x", error: false },
      { from: "p.x", to: "a, b", error: false },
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
    name: "moving numeric constants between a macro replacement and a C declaration restores their enclosing nodes",
    source: "#define VALUE 0x1.8p+2 + 7;\n",
    edits: [
      { from: "#define VALUE ", to: "double value = ", error: false },
      { from: "7;", to: "7U;", error: false },
      { from: "double value = ", to: "#define VALUE ", error: false },
      { from: "7U;", to: "7;", error: false },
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
      { from: "\n\r(", to: " \t\n\r(", error: false },
      { from: "\t\n\r(", to: "\t;\n\r(", error: true },
      { from: " \t;\n\r(", to: "\n\r(", error: false },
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
