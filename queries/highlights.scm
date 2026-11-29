(comment) @comment

(pp_number
  !constant) @number

(integer_constant
  [
    (base_prefix)
    (integer_digits)
    (integer_suffix)
    (line_splice)
  ] @number)

(floating_constant
  [
    (base_prefix)
    (floating_suffix)
    (line_splice)
  ] @number.float)

(significand
  [
    (significand_digits)
    (decimal_point)
    (line_splice)
  ] @number.float)

(exponent
  [
    (exponent_marker)
    (exponent_sign)
    (exponent_digits)
    (line_splice)
  ] @number.float)

(character_constant
  [
    (encoding_prefix)
    "'"
    (character_content)
    (line_splice)
  ] @character)

(string_literal
  [
    (encoding_prefix)
    "\""
    (string_content)
    (line_splice)
  ] @string)

(escape_sequence) @string.escape

(header_name) @string

(defined_expression
  "defined" @keyword.operator
  name: (identifier) @constant.macro)

(stdc_pragma
  "STDC" @keyword.directive
  name: (identifier) @keyword.directive
  setting: (identifier) @constant)

[
  "("
  ")"
  "["
  "]"
  "{"
  "}"
] @punctuation.bracket

[
  ","
  ";"
  ":"
  "..."
  "."
] @punctuation.delimiter

[
  "void"
  "char"
  "short"
  "int"
  "long"
  "float"
  "double"
  "signed"
  "unsigned"
  "_Bool"
  "_Complex"
  "_Imaginary"
] @type.builtin

[
  "struct"
  "union"
  "enum"
  "typedef"
] @keyword.type

(atomic_type_specifier
  "_Atomic" @keyword.type)

[
  "auto"
  "register"
  "static"
  "_Thread_local"
  "extern"
  "const"
  "restrict"
  "volatile"
  "inline"
  "_Noreturn"
  "_Alignas"
] @keyword.modifier

(type_qualifier
  "_Atomic" @keyword.modifier)

[
  "if"
  "else"
  "switch"
  "case"
  "default"
  "_Generic"
] @keyword.conditional

[
  "for"
  "while"
  "do"
] @keyword.repeat

"return" @keyword.return

[
  "goto"
  "continue"
  "break"
  "_Static_assert"
] @keyword

[
  "sizeof"
  "_Alignof"
] @keyword.operator

(_
  operator: _ @operator)

(pointer
  "*" @operator)

(conditional_expression
  [
    "?"
    ":"
  ] @operator)

[
  (init_declarator
    "=" @operator)
  (designation
    "=" @operator)
  (enumerator
    "=" @operator)
]

(token_paste_operator) @operator

(stringification
  parameter: (identifier) @variable.parameter)

[
  (primary_expression
    (identifier) @variable)
  (direct_declarator
    (identifier) @variable)
]

(typedef_name
  (identifier) @type)

(_
  tag: (identifier) @type)

(enumerator
  name: (identifier) @constant)

(_
  label: (identifier) @label)

(_
  member: (identifier) @property)

(designator
  (identifier) @property)

(struct_declarator
  (declarator
    (direct_declarator
      (identifier) @property)))

(parameter_declaration
  declarator: (declarator
    (direct_declarator
      (identifier) @variable.parameter)))

(function_definition
  declarator: (declarator
    (direct_declarator
      (direct_declarator
        (identifier))
      parameters: (parameter_identifiers
        (identifier) @variable.parameter)))
  declarations: (declaration_list))

(direct_declarator
  (direct_declarator
    (identifier) @function)
  "(")

(postfix_expression
  base: (primary_expression
    (identifier) @function.call)
  "(")

(macro_invocation_candidate
  name: (identifier) @function.call)

[
  (control_line
    "#" @keyword.directive)
  (non_directive
    "#" @keyword.directive)
  (if_group
    [
      "#"
      "if"
      "ifdef"
      "ifndef"
    ] @keyword.directive)
  (elif_group
    [
      "#"
      "elif"
    ] @keyword.directive)
  (else_group
    [
      "#"
      "else"
    ] @keyword.directive)
  (endif_line
    [
      "#"
      "endif"
    ] @keyword.directive)
]

[
  "line"
  "error"
  "pragma"
  "_Pragma"
] @keyword.directive

[
  "define"
  "undef"
] @keyword.directive.define

"include" @keyword.import

(control_line
  name: (identifier) @constant.macro)

(if_group
  condition: (identifier) @constant.macro)

(control_line
  name: (identifier) @function.macro
  parameters: (macro_parameters))

(macro_parameters
  (identifier) @variable.parameter)
