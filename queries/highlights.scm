(translation_unit
  (line_continuation) @punctuation.special)

(_
  (_
    !continuation
    (line_continuation) @punctuation.special))

(comment
  [
    (comment_start)
    (line_continuation)
    (comment_text)
    "*/"
  ] @comment)

(pp_number
  !constant) @number

(integer_constant
  [
    (base_prefix)
    (integer_digits)
    (integer_suffix)
    (line_continuation)
  ] @number)

(floating_constant
  [
    (base_prefix)
    (floating_suffix)
    (line_continuation)
  ] @number.float)

(significand
  [
    (significand_digits)
    (decimal_point)
    (line_continuation)
  ] @number.float)

(exponent
  [
    (exponent_marker)
    (exponent_sign)
    (exponent_digits)
    (line_continuation)
  ] @number.float)

(character_constant
  [
    (encoding_prefix)
    (character_content)
    (line_continuation)
  ] @character)

(string_literal
  [
    (encoding_prefix)
    (string_content)
    (line_continuation)
  ] @string)

(escape_sequence
  !digits) @string.escape

(escape_sequence
  [
    (escape_prefix)
    (line_continuation)
    (escape_digits)
  ] @string.escape)

(character_constant
  "'" @punctuation.delimiter)

(string_literal
  "\"" @punctuation.delimiter)

(header_name
  _ @string)

(identifier
  [
    (escape_prefix)
    (escape_digits)
  ] @string.escape)

(defined_expression
  "defined" @keyword.operator
  name: [
    (identifier
      !part) @constant.macro
    (identifier
      (identifier_text) @constant.macro)
  ])

(stdc_pragma
  "STDC" @keyword.directive
  name: [
    (identifier
      !part) @keyword.directive
    (identifier
      (identifier_text) @keyword.directive)
  ]
  setting: [
    (identifier
      !part) @constant
    (identifier
      (identifier_text) @constant)
  ])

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
  operator: [
    "+"
    "-"
    "*"
    "/"
    "%"
    "++"
    "--"
    "!"
    "~"
    "<<"
    ">>"
    "<"
    ">"
    "<="
    ">="
    "=="
    "!="
    "&"
    "^"
    "|"
    "&&"
    "||"
    "="
    "+="
    "-="
    "*="
    "/="
    "%="
    "<<="
    ">>="
    "&="
    "^="
    "|="
    "."
    "->"
    ","
  ] @operator)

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

[
  (primary_expression
    [
      (identifier
        !part) @variable
      (identifier
        (identifier_text) @variable)
    ])
  (direct_declarator
    name: [
      (identifier
        !part) @variable
      (identifier
        (identifier_text) @variable)
    ])
]

(typedef_name
  [
    (identifier
      !part) @type
    (identifier
      (identifier_text) @type)
  ])

(_
  tag: [
    (identifier
      !part) @type
    (identifier
      (identifier_text) @type)
  ])

(_
  tag: [
    (identifier
      !part) @type.definition
    (identifier
      (identifier_text) @type.definition)
  ]
  [
    (struct_declaration_list)
    (enumerator_list)
  ])

(enumerator
  name: [
    (identifier
      !part) @constant
    (identifier
      (identifier_text) @constant)
  ])

(_
  label: [
    (identifier
      !part) @label
    (identifier
      (identifier_text) @label)
  ])

(if_group
  condition: (_)
  [
    (identifier
      !part) @label
    (identifier
      (identifier_text) @label)
  ])

(elif_group
  condition: (_)
  [
    (identifier
      !part) @label
    (identifier
      (identifier_text) @label)
  ])

(else_group
  [
    (identifier
      !part) @label
    (identifier
      (identifier_text) @label)
  ])

(_
  member: [
    (identifier
      !part) @variable.member
    (identifier
      (identifier_text) @variable.member)
  ])

(designator
  [
    (identifier
      !part) @variable.member
    (identifier
      (identifier_text) @variable.member)
  ])

(direct_declarator
  type_definition: [
    (identifier
      !part) @type.definition
    (identifier
      (identifier_text) @type.definition)
  ])

[
  (direct_declarator
    parameter: [
      (identifier
        !part) @variable.parameter
      (identifier
        (identifier_text) @variable.parameter)
    ])
  (parameter_identifiers
    parameter: [
      (identifier
        !part) @variable.parameter
      (identifier
        (identifier_text) @variable.parameter)
    ])
]

(direct_declarator
  function: [
    (identifier
      !part) @function
    (identifier
      (identifier_text) @function)
  ])

(postfix_expression
  base: (primary_expression
    [
      (identifier
        !part) @function.call
      (identifier
        (identifier_text) @function.call)
    ])
  "(")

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
] @keyword.directive

(pragma_operator
  "_Pragma" @keyword.directive)

[
  "define"
  "undef"
] @keyword.directive.define

"include" @keyword.import

(control_line
  name: [
    (identifier
      !part) @constant.macro
    (identifier
      (identifier_text) @constant.macro)
  ])

(if_group
  condition: [
    (identifier
      !part) @constant.macro
    (identifier
      (identifier_text) @constant.macro)
  ])

(control_line
  name: [
    (identifier
      !part) @function.macro
    (identifier
      (identifier_text) @function.macro)
  ]
  parameters: (macro_parameters))

(macro_parameters
  [
    (identifier
      !part) @variable.parameter
    (identifier
      (identifier_text) @variable.parameter)
  ])
