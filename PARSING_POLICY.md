# Parsing Policy

The parser reads [C17](https://www.iso.org/standard/74528.html) source before
preprocessing. Macro definitions, conditional branches and identifiers retain
their source locations.

| Source             | Effects not applied                 |
| ------------------ | ----------------------------------- |
| Macro definitions  | Macro expansion.                    |
| Conditional groups | Branch selection.                   |
| Declarations       | Name lookup and typedef resolution. |

## Type-Dependent Syntax

When a name can denote either a type or a value, the tree retains the
readings allowed by the surrounding syntax.

| Source                      | Node                                     |
| --------------------------- | ---------------------------------------- |
| `sizeof(T)`, `_Alignas(T)`  | `type_or_expression` for `T`             |
| `T *p;` in a block or `for` | `declaration_or_expression`              |
| `(T) *p`, `(T)(x)`          | `cast_or_expression`                     |
| `int f(T, U)`               | `parameter_identifiers` for `T, U`       |
| `int f(int (T))`            | `named_or_abstract_declarator` for `(T)` |

A cast candidate retains the operand whose grouping depends on the meaning of
`T`. Where the surrounding syntax determines the reading, `T x;` is a
declaration, `(T)x` is a cast and `_Alignof(T)` takes a type name.

## Macro Invocations

Direct calls to `va_arg`, `alignof` and `offsetof` accept a type name in the
argument position specified by C17.

```c
va_arg(ap, int)
alignof(int)
offsetof(struct S, x)
```

In those positions, an identifier such as `T` retains both readings as
`type_or_expression`. In `offsetof(T, a[i].x)`, the second argument retains
the member-designator and expression readings as `member_designator_or_expression`.

An ordinary call such as `F(x + y)` retains its expression tree. A direct name
can also introduce a `macro_invocation_candidate` in an expression or at file
scope. The argument list preserves empty arguments and complete expressions.
Only nested parentheses protect a comma. An unclosed invocation uses normal
error recovery.

```c
F(,)
F(x + 1, int)
```

## Macro Definitions

A replacement list retains the C constructs that can be read directly from
its spelling. In `#define RUN(x) do { x; } while (0)` the loop fragment owns
its body and condition. Its caller may supply the semicolon. Unmatched
delimiters retain their own ranges, and later tokens can start another
construct. Type-dependent readings follow the same policy as ordinary C.
A replacement such as `T : 3;` can form a labeled statement or an unnamed
bit-field with type `T`. Its `label_or_bit_field` node retains the identifier,
colon, expression and semicolon.

Stringification uses the parameters of the current definition, including
`__VA_ARGS__` in a variadic macro. In `#define F(x) #x #y #x` the first and
last pairs are stringifications. The middle pair retains its original tokens.
Token-paste operators retain their source order in a chain. When the full
set of parameter names exceeds the scanner's saved-state capacity, the
scanner records matches for this definition. If a mixture of matching and
nonmatching hashes also exceeds that capacity, the remaining hashes retain
their original tokens.

## Conditional Groups

When a conditional group supplies an operand, each branch retains its own
reading. A `sizeof` operand can be `int` in one branch and `n + 1` in another.

The controlling condition preserves both spellings of `defined`, operator
precedence and unexpanded tokens. Line-control directives expose directly
written line numbers and file names. Standard STDC pragmas expose their
option and switch.

In a parameter list, a group belongs to the list when placing it among the
declaration specifiers would require the same assumptions about type names.
A group following a branch's `...` belongs to that branch.

## Numeric Constants

An integer or floating constant spans its entire spelling. In the example
below, the floating constant retains the prefix `0x`, significand `1.f`,
exponent `p+2` and suffix `L`. The significand contains separate leaves for
`1`, `.` and `f`. The exponent retains its marker, sign and digits.
The macro replacement list retains one preprocessing number. Its `constant`
field contains the floating constant with the same components. A spelling
such as `1e+` remains a single preprocessing-number leaf.

```c
long double x = 0x1.fp+2L;
#define VALUE 0x1.fp+2L
```
