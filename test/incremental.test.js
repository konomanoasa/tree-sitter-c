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
    node.startPosition,
    node.endPosition,
    node.children.map((child, index) => [
      node.fieldNameForChild(index),
      snapshot(child),
    ]),
  ];
}

const branchCount = 70;
const nestedBranches = "#if BODY\n#if META\n#pragma n\n#endif\n".repeat(
  branchCount,
);

const questionMarkCount = 514;
const histories = [
  {
    name: "separators and operators restore C expressions around unresolved tokens",
    source: "int a[] = { L(I), M(I), 2 }; int n = 0 + 1;",
    edits: [
      { remove: ", M", insert: " M", hasError: false },
      { remove: " + ", insert: " PLUS ", hasError: false },
      { remove: " M", insert: "\n#undef L\nM", hasError: false },
      { remove: " PLUS ", insert: " ", hasError: true },
      { remove: "\n#undef L\n", insert: ", ", hasError: true },
      { remove: "0 1", insert: "0 + 1", hasError: false },
    ],
  },
  {
    name: "an identifier completes a preprocessing run only on its side of a directive",
    source: 'int a = 09 @ "\\q" X; int after;',
    edits: [
      { remove: " X", insert: "", hasError: true },
      { remove: "09", insert: "X 09", hasError: false },
      { remove: " @", insert: "\n#undef M\n@ Y", hasError: false },
      { remove: "\n#undef M\n@ Y", insert: " @", hasError: false },
      { remove: "X 09", insert: "09 X", hasError: false },
      { remove: " X", insert: "\n#undef M\nX", hasError: true },
      { remove: "\n#undef M\n", insert: "/**/", hasError: false },
    ],
  },
  {
    name: "changing detached labels to if fragments leaves the next statement independent",
    source: "void f(){\n#if A\nL:\n#endif\nreturn;\n}",
    edits: [
      { remove: "#endif", insert: "#else\nM:\n#endif", hasError: false },
      { remove: "L:", insert: "if(x)", hasError: false },
      { remove: "M:", insert: "if(y)", hasError: false },
      { remove: "return;", insert: "return; else ;", hasError: false },
      { remove: "if(x)", insert: "L:", hasError: false },
      { remove: " else ;", insert: "", hasError: false },
    ],
  },
  {
    name: "moving a semicolon into a branch switches between an empty statement and a fragment terminator",
    source: "void f(){int x\n#if A\n;\n#else\n= 1;\n#endif\nreturn;}",
    edits: [
      { remove: "= 1;", insert: ";", hasError: false },
      { remove: ";\n#else", insert: "= 2;\n#else", hasError: false },
      { remove: "= 2;", insert: "= ;", hasError: true },
      { remove: "= ;", insert: "= 2;", hasError: false },
      {
        remove: "= 2;\n#else\n;\n#endif",
        insert: "= 2\n#else\n\n#endif\n;",
        hasError: false,
      },
    ],
  },
  {
    name: "replacing a terminator with detached braces keeps the header fragments separate",
    source: "#if A\nint f(void)\n#else\nlong g(void)\n#endif\n;",
    edits: [
      { remove: ";", insert: "{return 0;}", hasError: false },
      { remove: "#else\nlong g(void)\n", insert: "", hasError: false },
      {
        remove: "#endif",
        insert: "#else\nint h(void)\n#endif",
        hasError: false,
      },
      { remove: "{return 0;}", insert: ";", hasError: false },
    ],
  },
  {
    name: "inserting a conditional into an expression and removing its tokens restores the surrounding operators",
    source: "int x = a + b + c; int after;",
    edits: [
      { remove: "+ b", insert: "\n#if A\n+ b\n#endif\n", hasError: false },
      { remove: "+ b", insert: "#pragma note", hasError: false },
      { remove: "#pragma note", insert: "+ b", hasError: false },
      { remove: "\n#if A\n+ b\n#endif\n", insert: "+ b", hasError: false },
    ],
  },
  {
    name: "edits across a compound literal switch between a split value and a C expression",
    source: "int f(void){ return (int){1} + 2; }",
    edits: [
      { remove: " + 2", insert: "\n#if A\n+ 2\n#endif\n", hasError: false },
      { remove: "+ 2", insert: "+ (int){2}", hasError: false },
      { remove: "{2}", insert: "{2", hasError: true },
      { remove: "{2", insert: "{2}", hasError: false },
      {
        remove: "\n#if A\n+ (int){2}\n#endif\n",
        insert: " + (int){2}",
        hasError: false,
      },
    ],
  },
  {
    name: "changes to operator precedence preserve a split initializer",
    source: "int x=1+\n#if A\n2*3\n#else\n4\n#endif\n;",
    edits: [
      { remove: "2*3", insert: "2+3", hasError: false },
      { remove: "2+3", insert: "(2+3)", hasError: false },
      { remove: "1+", insert: "1*", hasError: false },
      { remove: "(2+3)", insert: "2*3", hasError: false },
      { remove: "1*", insert: "1+", hasError: false },
    ],
  },
  {
    name: "changing a numeric escape and a block closer restores the same boundaries",
    source: "int a = '\\1234'; /* x */\n",
    edits: [
      { remove: "1234", insert: "x1f", hasError: false },
      { remove: "*/", insert: "*", hasError: true },
      { remove: "x *", insert: "x */", hasError: false },
      { remove: "x1f", insert: "1234", hasError: false },
    ],
  },
  {
    name: "separating a double colon restores the closing bracket digraph",
    source: "#define M <:x::>\nint after;",
    edits: [
      { remove: "::", insert: ": :", hasError: false },
      { remove: ": :", insert: ":\\\n:", hasError: false },
      { remove: "\\\n", insert: "/**/", hasError: false },
      { remove: "/**/", insert: "", hasError: false },
    ],
  },
  {
    name: "an intervening pragma switches between an operator and tokens when an operand changes",
    source: 'int v = F _Pragma("p") (x); int after;',
    edits: [
      { remove: "(x)", insert: "(int)", hasError: false },
      { remove: '_Pragma("p")', insert: "/*gap*/", hasError: false },
      { remove: "/*gap*/", insert: '_Pragma("p")', hasError: false },
      { remove: "(int)", insert: "(x)", hasError: false },
    ],
  },
  {
    name: "completing a branch switches a pragma from preprocessing tokens to an operator",
    source: 'int n =\n#if A\nx _Pragma("p") +\n#else\n0\n#endif\n;',
    edits: [
      { remove: "+", insert: "+ 2", hasError: false },
      { remove: "+ 2", insert: "+", hasError: false },
    ],
  },
  {
    name: "a leading directive preserves the choice between a cast candidate and a split initializer",
    source: 'int a[] = {\n#if A\n(_Pragma("p") T) *x\n#endif\n};',
    edits: [
      { remove: "*x", insert: "*x +", hasError: false },
      { remove: "#if A", insert: "#if A\n#pragma p", hasError: false },
      { remove: "*x +", insert: "*x", hasError: false },
      { remove: "#pragma p\n", insert: "", hasError: false },
    ],
  },
  {
    name: "editing _Pragma text preserves nested groups and the replacement boundary",
    source:
      '#define M F(a _Pragma("p") + b, int) _Pragma("q") /*tail*/\nint after;',
    edits: [
      { remove: '"p"', insert: "x", hasError: false },
      { remove: "Pragma(x)", insert: 'Pragma("p")', hasError: false },
      { remove: " + b", insert: "", hasError: false },
      { remove: 'a _Pragma("p")', insert: '_Pragma("p") b', hasError: false },
      { remove: '"q")', insert: '"q") @', hasError: false },
      { remove: '"q") @', insert: '"q")', hasError: false },
    ],
  },
  {
    name: "edits to nested file-scope groups and an unpaired replacement tail match a fresh parse",
    source: "#define M (T) (a+) (\nF(G(H((x) @ y)))\nint after;",
    edits: [
      { remove: "(a+) (", insert: "(a+)", hasError: false },
      { remove: "(x) @ y", insert: "(x) + y", hasError: false },
      { remove: "(a+)", insert: "(a+) ]", hasError: false },
      { remove: "(x) + y", insert: "((x) @ y)", hasError: false },
    ],
  },
  {
    name: "editing a replacement changes the tokens within nested groups",
    source: "#define M F(G(a, int) + 1, int)\nint after;",
    edits: [
      { remove: "+ 1", insert: "+ @", hasError: false },
      { remove: "+ @", insert: "+ H(b, int)", hasError: false },
      { remove: "a, int", insert: "a, b", hasError: false },
      { remove: "a, b", insert: "a, int", hasError: false },
    ],
  },
  {
    name: "editing an inner bracket group preserves its neighboring replacement groups",
    source: "#define M (a[i])+(b[j])+(c[k])+(d[l])+(e[m])+(f[n])\n",
    edits: [
      { remove: "c[k]", insert: "c[k,m]", hasError: false },
      { remove: "c[k,m]", insert: "c[k]", hasError: false },
      { remove: ")+(d", insert: ")/(d", hasError: false },
      { remove: ")/(d", insert: ")+(d", hasError: false },
    ],
  },
  {
    name: "adding a name before a group preserves its nested commas and brackets",
    source: "#define M (a[i,j], (b,c), {d,e})\nint after;",
    edits: [
      { remove: "M (", insert: "M F(", hasError: false },
      { remove: "F(", insert: "F /*gap*/ (", hasError: false },
      { remove: "F /*gap*/ ", insert: "", hasError: false },
      { remove: "})", insert: "}", hasError: false },
      { remove: "M (", insert: "M G(", hasError: false },
      { remove: "}\n", insert: "})\n", hasError: false },
    ],
  },
  {
    name: "editing derived types and storage classes updates the roles of their declared identifiers",
    source: "int (*f(x))(T) int x; {return 0;} typedef int (*P)(int y);",
    edits: [
      { remove: " int x; {return 0;}", insert: ";", hasError: false },
      { remove: "))(T);", insert: "))(T) int x; {return 0;}", hasError: false },
      { remove: "typedef int", insert: "int", hasError: false },
      { remove: "(*P)", insert: "(P)", hasError: false },
      {
        remove: "int (P)",
        insert: "\n#if A\ntypedef\n#endif\nint (P)",
        hasError: false,
      },
      {
        remove: "typedef\n#endif",
        insert: "typedef\n#else\ntypedef\n#endif",
        hasError: false,
      },
    ],
  },
  {
    name: "editing unmatched brackets restores only balanced replacement groups",
    source: "#define M [F(G([,x),},int)]\nint after;",
    edits: [
      { remove: "int)]\n", insert: "int)\n", hasError: false },
      { remove: "int)\n", insert: "int)]\n", hasError: false },
      { remove: "G([,x)", insert: "G((a,b),x)", hasError: false },
      { remove: "},int)", insert: "},int", hasError: false },
      { remove: "},int]", insert: "},int)]", hasError: false },
      { remove: "G((a,b),x)", insert: "G([,x)", hasError: false },
    ],
  },
  {
    name: "editing a nested replacement restores the enclosing group boundaries",
    source: "#define M F(G(a+1,int),int)\nint after;",
    edits: [
      { remove: "a+1", insert: "a[i,j]", hasError: false },
      {
        remove: "G(a[i,j],int)",
        insert: "@ G(H(a+1,int),int)",
        hasError: false,
      },
      { remove: "@ G(H(a+1,int),int)", insert: "G(a+1,int)", hasError: false },
    ],
  },
  {
    name: "commas inside brackets and braces stay in their groups as the enclosing expression changes",
    source: "int x=OUT(H((T*)p,a[(i,j),k],G((S){1,2})),int);",
    edits: [
      { remove: "[(i,j),k]", insert: "[(i,j)]", hasError: false },
      { remove: "G((S){1,2})", insert: "G((S){1,2},int)", hasError: false },
      { remove: ",int);", insert: ",z);", hasError: false },
      { remove: "[(i,j)]", insert: "[i,j]", hasError: false },
      { remove: ")),z)", insert: ")),z", hasError: true },
      { remove: ")),z;", insert: ")),z);", hasError: false },
    ],
  },
  {
    name: "moving a paste to the edge and back updates the macro definition",
    source: "#define M a ## b\nint after;",
    edits: [
      { remove: "a ## b", insert: "## b", hasError: false },
      { remove: "## b", insert: "a ## b", hasError: false },
      { remove: "a ## b", insert: "a ##", hasError: false },
      { remove: "a ##", insert: "a ## b", hasError: false },
    ],
  },
  {
    name: "moving the variadic placeholder between a replacement and a parameter list changes its role",
    source: "#define F(...) __VA_ARGS__\nint after;\n",
    edits: [
      { remove: "...) __VA_ARGS__", insert: "__VA_ARGS__)", hasError: false },
      { remove: "__VA_ARGS__)", insert: "__VA_ARGS__, ...)", hasError: false },
      {
        remove: "__VA_ARGS__, ...)",
        insert: "x, ...) #__VA_ARGS__",
        hasError: false,
      },
    ],
  },
  {
    name: "renaming a parameter updates its references inside and outside groups",
    source: "#define F(x, ...) v.x + x(y) + y(x) + __VA_ARGS__\nint x;\n",
    edits: [
      { remove: "F(x,", insert: "F(y,", hasError: false },
      { remove: "y, ...", insert: "y", hasError: false },
      { remove: "v.x", insert: "p->y", hasError: false },
      { remove: "F(y)", insert: "F (y)", hasError: false },
      { remove: "F (y)", insert: "F(x, ...)", hasError: false },
    ],
  },
  {
    name: "replacing a semicolon and keyword with a cast operand changes the reading of the same call argument",
    source: "int g(void){return f((A)(B)(C) ; int);} int after;",
    edits: [
      { remove: " ; int", insert: "1", hasError: false },
      { remove: "1", insert: " ; int", hasError: false },
    ],
  },
  {
    name: "removing and restoring a semicolon in the second argument switches the enclosing call",
    source: "int g(void){return f(w, (f(x))(A););} int after;",
    edits: [
      { remove: ";);}", insert: ");}", hasError: false },
      { remove: ");}", insert: ";);}", hasError: false },
    ],
  },
  {
    name: "edits on both sides of a replacement semicolon retain groups and paste operators",
    source: "#define M (T)(f(x))(_Atomic(int))+c; if (x)\nint after;",
    edits: [
      { remove: "if (x)", insert: "@", hasError: false },
      { remove: "@", insert: "0xG", hasError: false },
      { remove: "0xG", insert: "## y", hasError: false },
      { remove: "## y", insert: "##", hasError: false },
      { remove: "##", insert: "@", hasError: false },
      { remove: "@", insert: "if ()", hasError: false },
      { remove: "if ()", insert: "int", hasError: false },
      { remove: "+c;", insert: "(p[i]);", hasError: false },
      {
        remove: "(T)(f(x))(_Atomic(int))(p[i])",
        insert: "(f(x))(f(x))(int)+c",
        hasError: false,
      },
      { remove: "; int\n", insert: "; if (x) x ## y\n", hasError: false },
      { remove: "if (x) x ## y", insert: "if (x)", hasError: false },
    ],
  },
  {
    name: "adding and removing the operand of a pointer cast changes the second call argument",
    source: "int g(void){return f(v, /*gap*/ (B)(A)(U*));} int after;",
    edits: [
      { remove: "(U*)", insert: "(U*)*p", hasError: false },
      { remove: "*p)", insert: "*p, int)", hasError: false },
      { remove: "*p, int)", insert: ")", hasError: false },
      { remove: "/*gap*/ ", insert: "", hasError: false },
      { remove: "v, ", insert: "", hasError: false },
      { remove: "(U*)", insert: "(U*)*p", hasError: false },
    ],
  },
  {
    name: "replacement parentheses and a following C call update independently",
    source: "#define M (T)((x))+z=q\nint g(void){return f(v, (T)(T (*)())p);}",
    edits: [
      { remove: "(T)((x))+z", insert: "((T)((x))+z)", hasError: false },
      {
        remove: "(T)(T (*)())p",
        insert: "(T*)(T (*)())(x)=q",
        hasError: false,
      },
      { remove: "((T)((x))+z)", insert: "(T)((x))+z", hasError: false },
      {
        remove: "(T*)(T (*)())(x)=q",
        insert: "(T)(T (*)())p",
        hasError: false,
      },
    ],
  },
  {
    name: "editing an array designator switches between an initializer and preprocessing groups",
    source: "int g(void){return f(v, (T)(A){[i]=2,3});}",
    edits: [
      { remove: "[i]", insert: "[i,j]", hasError: false },
      { remove: "[i,j]", insert: ".p[i]", hasError: false },
      { remove: ".p[i]", insert: "[i]", hasError: false },
    ],
  },
  {
    name: "editing a cast chain and its following argument switches between C and preprocessing readings",
    source: "int g(void){return f((T)(T)(T)1);} int after;",
    edits: [
      { remove: "(T)(T)1", insert: "((T)(T)1)", hasError: false },
      { remove: "1))", insert: "1), int)", hasError: false },
      { remove: "1), int)", insert: "1))", hasError: false },
      { remove: "((T)(T)1)", insert: "(T)(T)1", hasError: false },
      { remove: "1)", insert: "1 token)", hasError: false },
      { remove: "1 token)", insert: "1, int)", hasError: false },
      { remove: "1, int)", insert: "1)", hasError: false },
    ],
  },
  {
    name: "a trailing type switches a compound literal to preprocessing groups",
    source: "int x = H((S){1,2});",
    edits: [
      { remove: "2})", insert: "2},int)", hasError: false },
      { remove: "2},int)", insert: "2})", hasError: false },
    ],
  },
  {
    name: "removing a leading identifier preserves the following replacement group",
    source: "#define M F(T[2])T\nint after;",
    edits: [
      { remove: ")T", insert: ") + T", hasError: false },
      { remove: ") + T", insert: ")T", hasError: false },
      { remove: "F(T[2])T", insert: "(T) x", hasError: false },
      { remove: "(T) x", insert: "(T) x;", hasError: false },
      { remove: "(T) x;", insert: "F(T[2])T", hasError: false },
    ],
  },
  {
    name: "adjacent replacement groups stay separate after edits",
    source: "#define M X((S){1,2}, a) X(b)\nint after;\n",
    edits: [
      { remove: " X(b)", insert: "", hasError: false },
      { remove: ", a)", insert: ", int)", hasError: false },
      { remove: ", int)", insert: ", a) X(b)", hasError: false },
      { remove: "X(b)", insert: "X(@ Y(,))", hasError: false },
      { remove: " Y(,)", insert: "", hasError: false },
    ],
  },
  {
    name: "editing past a closing parenthesis switches between a cast candidate, division and member access",
    source: "int f(){return (a) /* gap */ - (b) * p;}",
    edits: [
      { remove: "gap */ -", insert: "gap */ /", hasError: false },
      { remove: "gap */ / (b)", insert: "gap */ ->b", hasError: false },
      { remove: "gap */ ->b", insert: "gap */ - (b)", hasError: false },
      { remove: "(a)", insert: "(int)", hasError: false },
      { remove: "(int)", insert: "(a)", hasError: false },
    ],
  },
  {
    name: "editing conditional types leaves the following parameter independent",
    source: "int f(\n#if A\nconst\n#else\nvolatile\n#endif\nT);",
    edits: [
      { remove: "volatile", insert: "int", hasError: false },
      { remove: "int\n#endif", insert: "volatile\n#endif", hasError: false },
      { remove: "T);", insert: "#if B\nlong\n#endif\nT);", hasError: false },
      { remove: "volatile", insert: "int", hasError: false },
      { remove: "int\n#endif", insert: "int y,\n#endif", hasError: false },
      { remove: "int y,", insert: "int", hasError: false },
    ],
  },
  {
    name: "edits to macro parameters and delimiters update references and groups",
    source: "#define F(x) #x y #x\n#define LOOP } if (a) return\nint after;\n",
    edits: [
      { remove: "F(x)", insert: "F(y)", hasError: false },
      { remove: "#x y #x", insert: "#y ## x #y", hasError: false },
      { remove: "F(y)", insert: "F (y)", hasError: false },
      { remove: "F (y)", insert: "F(y, ...)", hasError: false },
      { remove: "#y ## x", insert: "#__VA_ARGS__ ## x", hasError: false },
      {
        remove: "} if (a) return",
        insert: "do { if (a) return; } while (0)",
        hasError: false,
      },
      { remove: "(0)", insert: "(0);", hasError: false },
      { remove: "{ if", insert: "if", hasError: false },
      { remove: "do if", insert: "do { if", hasError: false },
    ],
  },
  {
    name: "edits switch directive operands between direct syntax and preprocessing tokens",
    source:
      '#if defined(X) && N > 1e+\n#line 008 "x.c"\n#pragma STDC FENV_ACCESS ON\n#endif\n',
    edits: [
      { remove: "1e+", insert: "1e+2", hasError: false },
      { remove: "defined(X)", insert: "defined X", hasError: false },
      { remove: "&&", insert: "OP", hasError: false },
      { remove: "008", insert: "NUMBER", hasError: false },
      { remove: "NUMBER", insert: "001", hasError: false },
      { remove: "ON\n", insert: "ON extra\n", hasError: true },
      { remove: "ON extra", insert: "DEFAULT", hasError: false },
    ],
  },
  {
    name: "moving va_arg and a call across the end of a directive restores C roles",
    source: "#define M va_arg(ap, int) + f(a+b);\nint after;",
    edits: [
      { remove: "#define M ", insert: "int v=", hasError: false },
      { remove: "f(a+b)", insert: "F(f(a+b), int)", hasError: false },
      { remove: "int v=", insert: "#define M ", hasError: false },
      { remove: "F(f(a+b), int)", insert: "f(a+b)", hasError: false },
    ],
  },
  {
    name: "edits to an incomplete preprocessor condition preserve balanced groups",
    source: "#if (defined(X) && F(a+1, int))\n#endif\nint after;\n",
    edits: [
      { remove: "a+1", insert: "+", hasError: false },
      { remove: "&&", insert: "OP", hasError: false },
      { remove: "int))", insert: "int)", hasError: false },
      { remove: "+, int)", insert: "(+, int),)", hasError: false },
      { remove: ",)\n", insert: ",))\n", hasError: false },
      { remove: "OP", insert: "&&", hasError: false },
    ],
  },
  {
    name: "changing a nested argument under sizeof restores the outer C call or token sequence",
    source: "int r = sizeof(F(G(,), 1)); int after;",
    edits: [
      { remove: "G(,)", insert: "G(0)", hasError: false },
      { remove: "G(0)", insert: "G(,)", hasError: false },
    ],
  },
  {
    name: "an empty nested argument changes the entire outer expression to preprocessing tokens and back",
    source: "int r = F(G(x), y); int after;",
    edits: [
      { remove: "G(x)", insert: "G(,)", hasError: false },
      { remove: "G(,)", insert: "G(x)", hasError: false },
      { remove: "G(x)", insert: "if(x)", hasError: false },
      { remove: "if(x)", insert: "G(x)", hasError: false },
    ],
  },
  {
    name: "editing separators and parentheses switches between calls and preprocessing tokens",
    source: "int f(){return F(p->x);} int after;",
    edits: [
      { remove: "F(p->x)", insert: "F(p->x))", hasError: true },
      { remove: "x))", insert: "x)", hasError: false },
      { remove: "p->x", insert: "p->x, int", hasError: false },
      { remove: "p->x, int", insert: "p.x", hasError: false },
      { remove: "p.x", insert: "a, b", hasError: false },
      { remove: "a, b", insert: ",", hasError: false },
      { remove: "F(,)", insert: "(F)(,)", hasError: true },
      { remove: "(F)(,)", insert: "F(x+1,int)", hasError: false },
      { remove: "int)", insert: "1e+)", hasError: false },
      { remove: "1e+)", insert: "1e+2)", hasError: false },
      { remove: "F(x+1,1e+2)", insert: "F(a[1,2],int)", hasError: false },
      { remove: "[1,2]", insert: "[(1,2)]", hasError: false },
      { remove: "int)", insert: "int", hasError: true },
      { remove: "int;", insert: "int);", hasError: false },
    ],
  },
  {
    name: "editing a sibling variadic branch preserves the parent of a nested conditional after an ellipsis",
    source:
      "int f(int a,\n#if X\n...\n#if Y\nint y\n#endif\n#else\nint b\n#endif\n);",
    edits: [
      {
        remove: "int b\n",
        insert: "int b\n#if Z\n...\n#endif\n",
        hasError: false,
      },
      {
        remove: "int b\n#if Z\n...\n#endif\n",
        insert: "int b\n",
        hasError: false,
      },
    ],
  },
  {
    name: "editing the end of a number reclassifies its digits, exponent and suffix across splices",
    source: "int a=0xF\\\nF; int b=2e-3F;",
    edits: [
      { remove: "F;", insert: "Fp+2L;", hasError: false },
      { remove: "p+2L", insert: "ULL", hasError: false },
      { remove: "ULL", insert: "uLx", hasError: true },
      { remove: "uLx", insert: "uL", hasError: false },
      { remove: "2e-3F", insert: "2e-3 F", hasError: false },
      { remove: "2e-3 F", insert: "2e\\\n-3F", hasError: false },
      { remove: "2e\\\n-3F", insert: "2-3", hasError: false },
    ],
  },
  {
    name: "editing a floating suffix switches between a constant and a raw preprocessing number",
    source: "#define N 1.0f\ndouble v = F(0x1p0Q);",
    edits: [
      { remove: "1.0f", insert: "1.0f1", hasError: false },
      { remove: "f1", insert: "f16", hasError: false },
      { remove: "Q", insert: "F1", hasError: false },
      { remove: "F1", insert: "F16", hasError: false },
      { remove: "f16", insert: "q", hasError: false },
    ],
  },
  {
    name: "a universal name splits the preprocessing number at a literal dollar",
    source: "#define N 1$a\n",
    edits: [
      { remove: "$", insert: "\\u0024", hasError: false },
      { remove: "\\u0024", insert: "$", hasError: false },
    ],
  },
  {
    name: "editing the text after a line splice preserves the comment boundary",
    source: "//a\\\n  //b\nint next;\n",
    edits: [
      { remove: "//b", insert: "b", hasError: false },
      { remove: "b", insert: "//c", hasError: false },
    ],
  },
  {
    name: "moving numeric constants between a macro replacement and a C declaration restores their enclosing nodes",
    source: "#define VALUE 0x1.8p+2 + 7;\n",
    edits: [
      { remove: "#define VALUE ", insert: "double value = ", hasError: false },
      { remove: "7;", insert: "7U;", hasError: false },
      { remove: "double value = ", insert: "#define VALUE ", hasError: false },
      { remove: "7U;", insert: "7;", hasError: false },
    ],
  },
  {
    name: "edits to a significand move the point, change the radix and preserve separate numeric tokens",
    source: "double x=1.25e2; int after;",
    edits: [
      { remove: "1.25", insert: ".25", hasError: false },
      { remove: ".25", insert: "2.", hasError: false },
      { remove: "2.e2", insert: "2.\\\n25e2", hasError: false },
      { remove: "\\\n25e2", insert: "\\\n 25e2", hasError: true },
      { remove: "2.\\\n 25e2", insert: "0x2.\\\nEfp2", hasError: false },
      { remove: "0x2", insert: "0x", hasError: false },
      { remove: "p2", insert: "p", hasError: true },
      { remove: "p;", insert: "p-2;", hasError: false },
    ],
  },
  {
    name: "conditional operands switch between sizeof and alignment expression syntax after edits",
    source: "int a=sizeof(\n#if A\nint\n#else\nx=4\n#endif\n);",
    edits: [
      { remove: "x=4", insert: "T[n]", hasError: false },
      { remove: "int a=sizeof(", insert: "_Alignas(", hasError: false },
      { remove: ");", insert: ") int a;", hasError: false },
      { remove: "T[n]", insert: "x=4", hasError: true },
      { remove: "x=4", insert: "2+2", hasError: false },
    ],
  },
  {
    name: "editing the first offsetof operand switches between groups and a C argument list",
    source: "int n=offsetof(struct S, a[1].x); int after;",
    edits: [
      { remove: "struct S", insert: "T", hasError: false },
      { remove: "offsetof(", insert: "(offsetof)(", hasError: false },
      { remove: "T", insert: "struct S", hasError: true },
      { remove: "(offsetof)(", insert: "offsetof(", hasError: false },
      { remove: ".x)", insert: ".x", hasError: true },
      { remove: ".x;", insert: ".x);", hasError: false },
    ],
  },
  {
    name: "edits switch name-dependent syntax between shared, type-only and expression-only structures",
    source:
      "void f(){T*p; int x=va_arg(ap,T); x=sizeof(T[n]); x=(T)*p;} int h(int (T));",
    edits: [
      { remove: "T*p;", insert: "T*p+n;", hasError: false },
      { remove: "T*p+n;", insert: "T p;", hasError: false },
      { remove: "T p;", insert: "T*p;", hasError: false },
      { remove: "ap,T", insert: "ap,const T *", hasError: false },
      { remove: "ap,const T *", insert: "ap,t+1", hasError: false },
      { remove: "ap,t+1", insert: "ap,T", hasError: false },
      { remove: "sizeof(T[n])", insert: "sizeof(T[])", hasError: false },
      { remove: "sizeof(T[])", insert: "sizeof(T[n])", hasError: false },
      { remove: "(T)*p", insert: "(T)p", hasError: false },
      { remove: "(T)p", insert: "(T)*p", hasError: false },
      { remove: "int (T)", insert: "int (*T)", hasError: false },
      { remove: "int (*T)", insert: "int (T)", hasError: false },
    ],
  },
  {
    name: "edits at the end of a long question mark run switch a trigraph between text and an escape",
    source: `int x = "${"?".repeat(questionMarkCount)}/n";`,
    edits: [
      { remove: "/n", insert: "=n", hasError: false },
      { remove: "???=n", insert: "??/t", hasError: false },
      { remove: '"????', insert: '"??/n', hasError: false },
    ],
  },
  {
    name: "edits to literal prefixes, escape lengths and closing quotes agree with fresh parses",
    source: "#define M u8\"a\\1234\\x41z\"\nint c=L'\\n';",
    edits: [
      { remove: "\\1234", insert: "\\18", hasError: false },
      { remove: "\\x41", insert: "\\x", hasError: false },
      { remove: "\\xz", insert: "\\x4\\\n1z", hasError: false },
      { remove: 'u8"', insert: 'u\\\n8\\\n"', hasError: false },
      { remove: 'z"', insert: "z", hasError: true },
      { remove: "z\nint", insert: 'z"\nint', hasError: false },
      { remove: "'\\n'", insert: "'n'", hasError: false },
    ],
  },
  {
    name: "editing the pragma name preserves literal boundaries up to the logical newline",
    source: '#pragma vendor("\\q")\nint next;',
    edits: [
      { remove: "vendor", insert: "mes\\\nsage", hasError: false },
      { remove: "\\q", insert: "\\n", hasError: false },
      { remove: "mes\\\nsage", insert: "clang warning", hasError: false },
      { remove: "\\n", insert: "\\x", hasError: false },
      { remove: "clang", insert: "GCC", hasError: false },
      { remove: "warning", insert: "vendor", hasError: false },
    ],
  },
  {
    name: "editing an escape switches the entire enclosing call between C and preprocessing tokens",
    source: 'int i=F(G("a\\n"), y);\nint next;',
    edits: [
      { remove: "\\n", insert: "\\U0010FFFF", hasError: false },
      { remove: "0FFFF", insert: "10000", hasError: false },
      { remove: "10000", insert: "1000", hasError: false },
      { remove: "1000", insert: "10000", hasError: false },
      { remove: "\\U00110000", insert: "\\q", hasError: false },
      { remove: "G(", insert: "int, G(", hasError: false },
      { remove: "\\q", insert: "\\x41", hasError: false },
      { remove: "int, G(", insert: "G(", hasError: false },
    ],
  },
  {
    name: "moving a quoted operand between direct and unexpanded directives restores its lexical context",
    source: '#line F("\\q")\nint next;',
    edits: [
      { remove: 'F("\\q")', insert: '3 "\\q"', hasError: true },
      { remove: '3 "\\q"', insert: '3 F("\\q")', hasError: false },
      {
        remove: 'line 3 F("\\q")',
        insert: "if F('\\q')\n#endif",
        hasError: false,
      },
      { remove: "F('\\q')", insert: "'\\q'", hasError: true },
      { remove: "'\\q'", insert: "F('\\q')", hasError: false },
    ],
  },
  {
    name: "moving a literal between a replacement and an initializer changes escape validation",
    source: '#define M "\\q";\nint next;',
    edits: [
      { remove: "#define M", insert: "char *p =", hasError: true },
      { remove: "\\q", insert: "\\n", hasError: false },
      { remove: "char *p =", insert: "#define M", hasError: false },
      { remove: "\\n", insert: "\\q", hasError: false },
    ],
  },
  {
    name: "edits to a later branch switch between identifier and parameter type lists",
    source: "int f(a,\n#if A\nb\n#else\nc\n#endif\n);",
    edits: [
      { remove: "c\n#endif", insert: "int c\n#endif", hasError: false },
      { remove: "int c\n#endif", insert: "c\n#endif", hasError: false },
      { remove: "a,\n", insert: "a,,\n", hasError: true },
      { remove: "a,,\n", insert: "a,\n", hasError: false },
    ],
  },
  {
    name: "an edit beyond the first nested openers changes the ownership of the entire section",
    source: `void f(){if(x)\n${nestedBranches};\n${"#endif\n".repeat(70)}g();}`,
    edits: [
      { remove: ";\n#endif", insert: "#pragma tail\n#endif", hasError: false },
      { remove: "#pragma tail", insert: "h();", hasError: false },
      { remove: "#pragma n", insert: "k();", hasError: true },
      { remove: "h();", insert: "#pragma tail", hasError: false },
    ],
  },
  {
    name: "adding and removing a statement in a nested branch changes the containing if field",
    source:
      "void f(){if(x)\n#if A\n#if B\n#pragma p\n#endif\n#else\n#pragma q\n#endif\ng();}",
    edits: [
      { remove: "#pragma q", insert: ";", hasError: false },
      {
        remove: ";\n#endif\ng",
        insert: "#pragma q\n#endif\ng",
        hasError: false,
      },
      { remove: "#pragma p", insert: "h();", hasError: false },
      { remove: "h();", insert: "#pragma p", hasError: false },
    ],
  },
  {
    name: "adding and removing separators at branch boundaries keeps the list intact",
    source: "int a[] = {1\n#if A\n2\n#else\n,3\n#endif\n};",
    edits: [
      { remove: ",3", insert: "3", hasError: false },
      { remove: "1\n", insert: "1,\n", hasError: false },
      { remove: "2\n", insert: ",2\n", hasError: false },
      { remove: "3\n", insert: ",3\n", hasError: false },
      { remove: "1,\n", insert: "1\n", hasError: false },
    ],
  },
  {
    name: "paired and repeated line endings change whether a splice joins a macro name to its parameters",
    source: "#define F\\\n\r(x) x\nint n;\n",
    edits: [
      { remove: "\n\r(", insert: " \t\n\r(", hasError: false },
      { remove: "\t\n\r(", insert: "\t;\n\r(", hasError: true },
      { remove: " \t;\n\r(", insert: "\n\r(", hasError: false },
      { remove: "\n\r(", insert: "\n\n(", hasError: true },
      { remove: "\n\n(", insert: "\r\n(", hasError: false },
      { remove: "\r\n(", insert: "\n\r(", hasError: false },
    ],
  },
  {
    name: "the same conditional range switches between a return value and complete statements",
    source: "int f(void){return\n#if V\n1\n#else\n2\n#endif\n;}",
    edits: [
      {
        remove: "return\n#if V\n1\n#else\n2",
        insert: "\n#if V\nreturn 1;\n#else\nreturn 2;",
        hasError: false,
      },
      {
        remove: "\n#if V\nreturn 1;\n#else\nreturn 2;",
        insert: "return\n#if V\n1\n#else\n2",
        hasError: false,
      },
    ],
  },
  {
    name: "adding and removing a star preserves the section in a split declaration",
    source: "int\n#if V\nconst\n#endif\na;",
    edits: [
      { remove: "int\n", insert: "int *\n", hasError: false },
      { remove: "int *\n", insert: "int\n", hasError: false },
    ],
  },
  {
    name: "moving an ellipsis across the end of a conditional changes its owner",
    source: "int f(int n\n#if V\n, ...\n#endif\n);",
    edits: [
      { remove: ", ...\n#endif\n", insert: ",\n#endif\n...", hasError: false },
      { remove: ",\n#endif\n...", insert: ", ...\n#endif\n", hasError: false },
    ],
  },
  {
    name: "editing an else moves the intervening control line between its owners",
    source: "void f(){if(a) f();\n#pragma note\nelse g();}",
    edits: [
      { remove: "else g()", insert: "g()", hasError: false },
      { remove: "note\ng()", insert: "note\nelse g()", hasError: false },
    ],
  },
  {
    name: "spacing before a nonparenthesized replacement preserves the object-like definition",
    source: "#define N +1\nint n;\n",
    edits: [
      { remove: "N +", insert: "N+", hasError: false },
      { remove: "N+", insert: "N/**/+", hasError: false },
    ],
  },
  {
    name: "editing the tail of an include switches between a header name and a token list",
    source: "#include <a.h>\nint n;\n",
    edits: [
      { remove: "<a.h>", insert: "<a.h> EMPTY", hasError: false },
      { remove: "<a.h> EMPTY", insert: "<a.h>", hasError: false },
    ],
  },
  {
    name: "macro adjacency and directive termination change after edits",
    source: "#define F(x) x\nint y;\n",
    edits: [
      { remove: "F(", insert: "F (", hasError: false },
      { remove: "F (", insert: "F(", hasError: false },
      { remove: "x\nint", insert: "x int", hasError: false },
      { remove: "x int", insert: "x\nint", hasError: false },
    ],
  },
  {
    name: "a conditional section regains its closing directive after repair",
    source: "#if A\nint x;\n#else\nint y;\n#endif\n",
    edits: [
      { remove: "#endif", insert: "", hasError: true },
      { remove: "y;\n\n", insert: "y;\n#endif\n", hasError: false },
    ],
  },
  {
    name: "deleting and restoring a declarator parenthesis repairs the pointer binding",
    source: "int (*f)(int);\n",
    edits: [
      { remove: "f)", insert: "f", hasError: true },
      { remove: "f(", insert: "f)(", hasError: false },
    ],
  },
  {
    name: "an edit across a comment switches the atomic keyword to a type specifier",
    source: "_Atomic /* gap */ int x;\n",
    edits: [
      { remove: "int x", insert: "(int) x", hasError: false },
      { remove: "(int) x", insert: "int x", hasError: false },
    ],
  },
  {
    name: "editing before an old-style definition keeps the reading of its parameters",
    source:
      "int f(a) int a; {}\nint *g(void) { T\n#if A\n#endif\n; b(c); b(c); b(c); }\n",
    edits: [
      { remove: "int f", insert: "long f", hasError: false },
      { remove: "long f(a) int a;", insert: "static f(a)", hasError: false },
      { remove: "static", insert: "extern", hasError: false },
    ],
  },
  {
    name: "editing before conditional parameters keeps the type name ahead of them",
    source:
      "void f(const T\n#if defined(A) && B > 1\n, int x, int y\n#elif defined(C) || D < 2\n, long x, long y\n#elif E\n, char z\n#endif\n);\n",
    edits: [
      { remove: "const", insert: "register", hasError: false },
      { remove: "register T", insert: "int T", hasError: false },
      { remove: "int T", insert: "const T", hasError: false },
    ],
  },
  {
    name: "editing a directive-only initializer updates the list and compound literal",
    source: 'int n = (T){\n#if A\n#include "values.h"\n#endif\n}; int after;',
    edits: [
      { remove: '#include "values.h"', insert: "1,", hasError: false },
      { remove: "1,", insert: ",", hasError: false },
      { remove: ",", insert: "/* empty */", hasError: false },
      {
        remove: "#if A\n/* empty */\n#endif",
        insert: "/* empty */",
        hasError: true,
      },
      { remove: "/* empty */", insert: '#include "values.h"', hasError: false },
    ],
  },
  {
    name: "directives and comments added after a branch's last token belong to the branch",
    source:
      "struct S {\n#if A\n#else\nenum { E\n#if B\n, F\n#endif\n} m;\n#endif\nint n; };\n" +
      "void f(T a\n#if C\n, int x\n#else\n\n#endif\n);\n",
    edits: [
      {
        remove: "endif\n} m;",
        insert: "pragma p\n#endif\n} m;",
        hasError: false,
      },
      { remove: "pragma p\n", insert: "else\n", hasError: false },
      { remove: "#endif\n);", insert: "/* c */\n#endif\n);", hasError: false },
      { remove: "/* c */\n", insert: "", hasError: false },
    ],
  },
  {
    name: "a directive after a name can separate members or interrupt a pointer declaration",
    source: "struct S { T\n#pragma p\n*x; };",
    edits: [
      { remove: "*x;", insert: "", hasError: false },
      { remove: "pragma p", insert: "undef M", hasError: false },
      { remove: "};", insert: "*y; };", hasError: false },
    ],
  },
  {
    name: "a star added or removed after a directive changes the reading of the preceding type name",
    source:
      'void f(void) {\nT\n#pragma p\nx;\nT/* c */\n#define M 1\ny;\nT _Pragma("p") z;\n}',
    edits: [
      { remove: "x;", insert: "*x;", hasError: false },
      { remove: "y;", insert: "*y;", hasError: false },
      { remove: "z;", insert: "*z;", hasError: false },
      { remove: "*x;", insert: "x;", hasError: false },
      { remove: "*y;", insert: "y;", hasError: false },
      { remove: "*z;", insert: "z;", hasError: false },
    ],
  },
  {
    name: "editing a parameter switches between an atomic pointer qualifier and an atomic type",
    source: "typedef int T; void f(int * _Atomic (T));",
    edits: [
      { remove: "int * ", insert: "", hasError: false },
      { remove: "f(", insert: "f(int * ", hasError: false },
    ],
  },
  {
    name: "edits after a directive and pragma switch the atomic type and qualifier",
    source: '_Atomic\n#define N 1\n_Pragma("note") (int) x;',
    edits: [
      { remove: "(int)", insert: "int", hasError: false },
      {
        remove: '1\n_Pragma("note") int',
        insert: '2\n_Pragma("note") (int)',
        hasError: false,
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
    for (const { remove, insert, hasError } of history.edits) {
      const startIndex = source.indexOf(remove);
      assert.notEqual(startIndex, -1, remove);
      source = editTree(tree, source, startIndex, remove.length, insert);
      tree = parser.parse(source, tree);
      const fresh = reference.parse(source);
      assert.equal(fresh.rootNode.hasError, hasError, source);
      assert.equal(tree.rootNode.hasError, hasError, source);
      const expected = snapshot(fresh.rootNode);
      assert.deepEqual(
        snapshot(reference.parse(source).rootNode),
        expected,
        source,
      );
      if (!hasError)
        assert.deepEqual(snapshot(tree.rootNode), expected, source);
    }
  });
}

test("edits to adjacent macro names preserve definition kinds and match fresh parses", () => {
  const macroCount = 12;
  const editCount = 48;
  const seed = 17;
  const gaps = ["", " ", "/**/", "\\\n", "　", "\\u3000"];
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
