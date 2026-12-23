import tokens from "./src/tokens.json" with { type: "json" };

const { categories, directives, keywords, punctuators } = tokens;
const externals = [
  ...categories,
  ...directives.map((word) => `_pp_${word}`),
  ...keywords.map((word) => `_kw_${word}`),
  ...Object.keys(punctuators).map((name) => `_p_${name}`),
];

const incrementOperators = ["++", "--"];
const punctuationNames = new Map(
  Object.entries(punctuators).map(([name, text]) => [text, name]),
);
const punctuator = ($, text) =>
  alias($[`_p_${punctuationNames.get(text)}`], text);
const p = ($, text) =>
  text === "("
    ? choice(punctuator($, "("), alias($._identifier_list_open, "("))
    : punctuator($, text);
const kw = ($, text) => alias($[`_kw_${text}`], text);
const pp = ($, text) => alias($[`_pp_${text}`], text);
const branchHash = ($) => alias($._branch_hash, "#");
const separated = (item, separator) => seq(item, repeat(seq(separator, item)));

const oneOf = ($, spellings) => choice(...spellings.map((text) => p($, text)));
const binary = (left, operator, right) =>
  seq(field("left", left), field("operator", operator), field("right", right));
const taggedSpecifier = ($, keyword, ...body) =>
  seq(
    keyword,
    choice(
      field("tag", $.identifier),
      seq(optional(field("tag", $.identifier)), ...body),
    ),
  );

const groupRef = ($, context, name) =>
  context ? alias($[`_${context}_${name}`], $[name]) : $[name];
const controlDirective = ($) =>
  choice(
    alias($._structural_control_line, $.control_line),
    alias($._structural_non_directive, $.non_directive),
  );
const listDirective = ($) =>
  choice(controlDirective($), alias($._directive_group, $.if_section));

const branchList = (context) =>
  context ? `_${context}_branches` : "_directive_branches";

function sectionBody($, context) {
  return seq(
    $[branchList(context)],
    optional(groupRef($, context, "else_group")),
    $.endif_line,
  );
}

function conditionalRules(context, branch) {
  return {
    [`_${context}_if_section`]: ($) =>
      seq($._structural_start, sectionBody($, context)),
    ...branchRules(context, branch),
  };
}

function branchRules(context, branch) {
  const list = branchList(context);
  const name = (base) => (context ? `_${context}_${base}` : base);
  const body = ($) => seq(branch($), optional($._branch_trivia_end));
  return {
    [name("if_group")]: ($) => seq($._if_header, $._directive_end, body($)),
    [name("elif_group")]: ($) => seq($._elif_header, $._directive_end, body($)),
    [name("else_group")]: ($) => seq($._else_header, $._directive_end, body($)),
    [list]: ($) =>
      choice(
        groupRef($, context, "if_group"),
        seq($[list], groupRef($, context, "elif_group")),
      ),
  };
}

const ownedSection = ($, context) =>
  prec.dynamic(-1, groupRef($, context, "if_section"));
const decisive = 4;

const hasType = 1;
const hasTypedef = 2;
const extraName = 4;

function specifierGrammar(base, items) {
  const states = [0, hasType, hasType | extraName].flatMap((state) =>
    hasTypedef in items ? [state, state | hasTypedef] : [state],
  );
  const span = ($, state) => $[`_${base}_${state}`];
  const first = { ...items, [hasType]: ($) => $.type_specifier };
  const next = {
    ...items,
    [hasType]: ($) => alias($._keyword_type_specifier, $.type_specifier),
    [extraName]: ($) => alias($._named_type_specifier, $.type_specifier),
  };
  const extensions = ($, left, state) =>
    Object.entries(left & hasType ? next : first)
      .filter(([kind]) => ((left & ~extraName) | Number(kind)) === state)
      .map(([, item]) => item($));
  const rules = Object.fromEntries(
    states.map((state) => [
      `_${base}_${state}`,
      ($) =>
        choice(
          ...extensions($, 0, state),
          ...states.flatMap((left) =>
            extensions($, left, state).map((item) => seq(span($, left), item)),
          ),
        ),
    ]),
  );
  return {
    rules,
    list: (
      $,
      wrap = (x) => x,
      { typedef = undefined, typed = undefined, extra = undefined } = {},
    ) =>
      choice(
        ...states
          .filter(
            (state) =>
              (typedef === undefined || !!(state & hasTypedef) === typedef) &&
              (typed === undefined || !!(state & hasType) === typed) &&
              (extra === undefined || !!(state & extraName) === extra),
          )
          .map((state) => {
            const rule = wrap(span($, state));
            if (!(state & hasType)) return prec.dynamic(-decisive, rule);
            return state & extraName ? prec.dynamic(-1, rule) : rule;
          }),
      ),
  };
}

const specifiers = specifierGrammar("specifiers", {
  0: ($) => $._specifiers_modifier,
  [hasTypedef]: ($) => alias($._typedef_storage, $.storage_class_specifier),
});
const specifierQualifiers = specifierGrammar("specifier_qualifiers", {
  0: ($) => choice($.type_qualifier, $.alignment_specifier),
});

const initRoles = ["parameter", "type_definition"];
const roleList = (role) => `${role}_declarators`;
const roleDeclarators = ($, role) =>
  alias($[`_${roleList(role)}`], $.init_declarator_list);
const roleNode = ($, role, type) => alias($[`_${role}_${type}`], $[type]);
function declaratorRoleRules(role) {
  const direct = ($) => roleNode($, role, "direct_declarator");
  return {
    [`_${role}_declarator`]: ($) => seq(optional($.pointer), direct($)),
    [`_${role}_direct_declarator`]: ($) =>
      choice(
        field(role, $.identifier),
        parens($, roleNode($, role, "declarator")),
        seq(direct($), $._declarator_suffix),
      ),
  };
}

function identifierListRules(list, item) {
  return {
    ...conditionalRules(list, ($) => optional($[`_${list}_body`])),
    [`_${list}_body`]: ($) => {
      const comma = p($, ",");
      const span = alias($[`_${list}`], $.parameter_identifiers);
      return choice(comma, seq(optional(comma), span, optional(comma)));
    },
    [`_${list}`]: ($) => {
      const unit = choice(item($), groupRef($, list, "if_section"));
      return choice(unit, seq($[`_${list}`], optional(p($, ",")), unit));
    },
  };
}

function listGrammar(
  name,
  { node, item, root = node, braced = false, variadic = false },
) {
  const group = ($) => ownedSection($, name);
  const span = `_${name}_span`;
  const directives = ($) => (braced ? [$._list_directives] : []);
  const leadingDirectives = ($) => directives($).map((rule) => optional(rule));
  const start = ($) =>
    seq(
      optional(choice(seq($[span], optional(p($, ","))), ...directives($))),
      repeat(seq(item($), p($, ","))),
    );
  const leadingComma = ($) => seq(...leadingDirectives($), p($, ","));
  const ellipsis = ($) =>
    seq(p($, "..."), optional($._ellipsis_trivia_end), repeat(group($)));
  const variadicParameters = ($) =>
    seq(
      choice(
        seq($.parameter_list, p($, ",")),
        alias($[span], $.parameter_list),
      ),
      ellipsis($),
    );
  const rules = {
    [span]: ($) => seq(start($), optional(item($)), group($)),
    [root]: ($) => choice(seq(start($), item($)), $[span]),
    ...conditionalRules(name, ($) =>
      optional(
        choice(
          seq(leadingComma($), ...leadingDirectives($)),
          ...directives($),
          seq(
            optional(leadingComma($)),
            choice(
              seq(
                root === node ? $[node] : alias($[root], $[node]),
                optional(p($, ",")),
              ),
              ...(variadic ? [variadicParameters($), ellipsis($)] : []),
            ),
          ),
        ),
      ),
    ),
  };
  if (variadic)
    rules.parameter_type_list = ($) =>
      choice($.parameter_list, variadicParameters($));
  return {
    rules,
    conflicts: ($) => [[$[root]], [$[span], $[root]]],
    braces: ($, label) =>
      seq(
        p($, "{"),
        choice(
          seq(label ? field(label, $[node]) : $[node], optional(p($, ","))),
          label
            ? field(label, alias($._list_directives, $[node]))
            : alias($._list_directives, $[node]),
        ),
        p($, "}"),
      ),
  };
}

const lists = Object.fromEntries(
  Object.entries({
    parameters: {
      node: "parameter_list",
      item: ($) => $.parameter_declaration,
      variadic: true,
    },
    arguments: {
      node: "argument_expression_list",
      item: ($) => $._assignment,
    },
    declarators: {
      node: "init_declarator_list",
      item: ($) => $.init_declarator,
    },
    ...Object.fromEntries(
      initRoles.map((role) => [
        roleList(role),
        {
          node: "init_declarator_list",
          item: ($) => roleNode($, role, "init_declarator"),
          root: `_${roleList(role)}`,
        },
      ]),
    ),
    struct_declarators: {
      node: "struct_declarator_list",
      item: ($) => $.struct_declarator,
    },
    associations: {
      node: "generic_assoc_list",
      item: ($) => $.generic_association,
    },
    initializers: {
      node: "initializer_list",
      item: ($) => $._initializer_entry,
      braced: true,
    },
    enumerators: {
      node: "enumerator_list",
      item: ($) => $.enumerator,
      braced: true,
    },
  }).map(([name, options]) => [name, listGrammar(name, options)]),
);

const keywordChoice = ($, ...words) =>
  choice(...words.map((word) => kw($, word)));
const typeQualifier = ($, atomic) =>
  choice(
    ...tokens.typeQualifiers.map((word) =>
      word === "_Atomic" ? alias(atomic, word) : kw($, word),
    ),
  );
const declarationSpecifiers = ($, options) =>
  specifiers.list(
    $,
    (list) => field("specifiers", alias(list, $.declaration_specifiers)),
    options,
  );
const initDeclarator = ($, name) =>
  seq(
    field("declarator", name),
    optional(seq(p($, "="), field("initializer", $.initializer))),
  );
const parens = ($, item) => seq(p($, "("), item, p($, ")"));
const parenthesizedType = ($) =>
  seq(alias($._type_open, "("), field("type", typeName($)), p($, ")"));
const sharedParens = ($, item) =>
  seq(alias($._shared_open, "("), item, p($, ")"));

function typeDependentRules() {
  const castOperator = ($) => field("operator", oneOf($, ["+", "-", "*", "&"]));
  const star = ($) => field("operator", p($, "*"));
  const stars = ($) => repeat(star($));
  const group = ($, rule) => alias(rule, $.parenthesized_group);
  const namedGroup = ($) => group($, $._shared_named_group);
  const suffixes = ($) => repeat($._shared_declarator_suffix);
  const initializer = ($) =>
    optional(seq(field("operator", p($, "=")), $._assignment));
  return {
    _shared_named_group: ($) => parens($, $.declarator_or_expression),
    _shared_array: ($) => seq(p($, "["), $._assignment, p($, "]")),
    _shared_parameters: ($) =>
      separated(
        choice($.type_or_expression, $._shared_named_parameter),
        p($, ","),
      ),
    _shared_function: ($) => parens($, optional($._shared_parameters)),
    _shared_declarator_suffix: ($) =>
      choice(
        alias($._shared_array, $.bracketed_group),
        group($, $._shared_function),
      ),
    declarator_or_expression: ($) =>
      prec.dynamic(
        1,
        seq(stars($), choice($.identifier, namedGroup($)), suffixes($)),
      ),
    _shared_named_tail: ($) =>
      choice(
        seq(star($), $.declarator_or_expression),
        seq(namedGroup($), suffixes($)),
      ),
    _shared_named_parameter: ($) => seq($.identifier, $._shared_named_tail),
    _shared_abstract_group: ($) =>
      parens($, choice($._shared_parameters, $._shared_abstract_operand)),
    _shared_empty_group: ($) => seq(p($, "("), p($, ")")),
    _shared_abstract_operand: ($) =>
      seq(stars($), group($, $._shared_abstract_group), suffixes($)),
    type_or_expression: ($) =>
      prec.dynamic(
        1,
        seq(
          $.identifier,
          optional(
            choice(
              seq(
                choice(
                  alias($._shared_array, $.bracketed_group),
                  group($, $._shared_empty_group),
                  group($, $._shared_abstract_group),
                ),
                suffixes($),
              ),
              seq(star($), $._shared_abstract_operand),
            ),
          ),
        ),
      ),
    declaration_or_expression: ($) =>
      prec.dynamic(
        1,
        seq(
          $.identifier,
          optional(
            seq(
              choice(
                seq(star($), $.declarator_or_expression),
                seq(namedGroup($), suffixes($), initializer($)),
              ),
              repeat(
                seq(p($, ","), $.declarator_or_expression, initializer($)),
              ),
            ),
          ),
        ),
      ),
    declaration_or_expression_statement: ($) =>
      seq($.declaration_or_expression, p($, ";")),
    _cast_operand_group: ($) => parens($, separated($._assignment, p($, ","))),
    _parenthesized_cast_operand: ($) =>
      choice(
        group($, $._cast_operand_group),
        alias($._postfix_cast_operand, $.postfix_expression),
      ),
    _postfix_cast_operand: ($) =>
      seq(field("base", $._parenthesized_cast_operand), $._postfix_suffix),
    _cast_head: ($) =>
      seq(
        repeat(sharedParens($, $.type_or_expression)),
        sharedParens($, $.type_or_expression),
        repeat(field("operator", oneOf($, incrementOperators))),
      ),
    _cast_heads: ($) =>
      choice(
        $._cast_head,
        prec(1, seq($._cast_heads, castOperator($), $._cast_head)),
      ),
    cast_or_expression: ($) =>
      choice(
        seq($._cast_head, field("operand", $._parenthesized_cast_operand)),
        seq($._cast_heads, castOperator($), field("operand", $._cast)),
      ),
    named_or_abstract_declarator: ($) =>
      seq(
        optional($.pointer),
        group($, $._parameter_declarator_group),
        repeat($._named_or_abstract_suffix),
      ),
    _parameter_declarator_group: ($) =>
      parens(
        $,
        choice(
          seq($.identifier, optional($._parameter_suffixes)),
          $.named_or_abstract_declarator,
        ),
      ),
    _parameter_suffixes: ($) =>
      choice(
        repeat1($._named_or_abstract_suffix),
        seq(group($, $._nested_name_group), repeat($._declarator_suffix)),
      ),
    _nested_name_group: ($) =>
      choice(
        prec(
          1,
          seq(alias($._identifier_list_open, "("), $.identifier, p($, ")")),
        ),
        parens($, seq($.identifier, $._parameter_suffixes)),
      ),
  };
}

function conditionalOperandRules(context, expression) {
  return conditionalRules(context, ($) =>
    optional(
      choice(
        typeName($),
        $.type_or_expression,
        $[expression],
        groupRef($, context, "if_section"),
      ),
    ),
  );
}

const literalPrefix = ($) => seq($.encoding_prefix, repeat($.line_splice));
const quotedString = ($) =>
  seq(
    alias($._string_open, '"'),
    repeat(choice($.string_content, $.escape_sequence, $.line_splice)),
    alias($._literal_close, '"'),
  );

const conditionalValue = ($, name, value) =>
  choice(value, ownedSection($, name));
const typeName = ($) => conditionalValue($, "type", $.type_name);

function numberRules() {
  const following = ($, part) =>
    seq(repeat(alias($._number_splice, $.line_splice)), part);
  const integer = ($, digits, end) =>
    choice(digits, seq($._integer_parts, end));
  return {
    integer_constant: ($) => integer($, $.integer_digits, $._number_end),
    _pp_integer: ($) =>
      integer(
        $,
        alias($._pp_integer_digits, $.integer_digits),
        $._pp_number_end,
      ),
    floating_constant: ($) => seq($._floating_parts, $._number_end),
    _pp_float: ($) => seq($._floating_parts, $._pp_number_end),
    _pp_constant: ($) =>
      field(
        "constant",
        choice(
          alias($._pp_integer, $.integer_constant),
          alias($._pp_float, $.floating_constant),
        ),
      ),
    _invalid_pp_number: ($) => seq($._raw_number_head, $._raw_number_tail),
    _integer_parts: ($) => {
      const suffix = following($, $.integer_suffix);
      return choice(
        seq($.integer_digits, suffix),
        seq($._hex_prefix, $.integer_digits, optional(suffix)),
      );
    },
    _hex_prefix: ($) =>
      seq($.base_prefix, repeat(alias($._number_splice, $.line_splice))),
    _floating_parts: ($) =>
      seq(
        optional($._hex_prefix),
        $.significand,
        optional(following($, $.exponent)),
        optional(following($, $.floating_suffix)),
      ),
    significand: ($) => {
      const splices = repeat(alias($._significand_splice, $.line_splice));
      const fraction = seq(
        splices,
        alias($._fraction_digits, $.significand_digits),
      );
      return choice(
        seq(
          $.significand_digits,
          optional(seq(splices, $.decimal_point, optional(fraction))),
        ),
        seq($.decimal_point, fraction),
      );
    },
    exponent: ($) =>
      seq(
        $.exponent_marker,
        optional(following($, $.exponent_sign)),
        following($, $.exponent_digits),
      ),
  };
}

function arrayBound($, abstract) {
  const star = p($, "*");
  const size = conditionalValue(
    $,
    abstract ? "abstract_bound" : "bound",
    $._assignment,
  );
  return optional(
    choice(
      size,
      seq($.type_qualifier_list, optional(size)),
      seq(kw($, "static"), optional($.type_qualifier_list), size),
      seq($.type_qualifier_list, kw($, "static"), size),
      abstract ? star : seq(optional($.type_qualifier_list), star),
    ),
  );
}
const arraySuffix = ($, abstract) =>
  seq(p($, "["), arrayBound($, abstract), p($, "]"));

function binaryRules(preprocessing = false) {
  const levels = Object.entries({
    multiplicative: ["*", "/", "%"],
    additive: ["+", "-"],
    shift: ["<<", ">>"],
    relational: ["<", ">", "<=", ">="],
    equality: ["==", "!="],
    and: ["&"],
    exclusive_or: ["^"],
    inclusive_or: ["|"],
    logical_and: ["&&"],
    logical_or: ["||"],
  });
  return Object.fromEntries(
    levels.flatMap(([level, operators], index) => {
      const name = `${level}_expression`;
      const prefix = preprocessing ? "_pp_" : "_";
      const hidden = prefix + level;
      const tighter =
        index === 0
          ? preprocessing
            ? "_pp_unary"
            : "_cast"
          : prefix + levels[index - 1][0];
      const production = preprocessing ? prefix + name : name;
      return [
        [
          hidden,
          ($) =>
            choice(
              $[tighter],
              preprocessing ? alias($[production], $[name]) : $[production],
            ),
        ],
        [production, ($) => binary($[hidden], oneOf($, operators), $[tighter])],
      ];
    }),
  );
}

function statementRules(open) {
  const name = (base) => (open ? `_open_${base}` : base);
  const subordinate = ($, role) =>
    field(role, open ? $._open_statement : $._closed_body);
  return {
    [name("labeled_statement")]: ($) => seq($._label, subordinate($, "body")),
    [name("selection_statement")]: ($) => {
      const head = $._if_header_c;
      const paired = seq(
        head,
        field("consequence", $._closed_body),
        kw($, "else"),
        subordinate($, "alternative"),
      );
      const selection = seq(
        kw($, "switch"),
        $._parenthesized_condition,
        subordinate($, "body"),
      );
      return open
        ? choice(paired, selection, seq(head, field("consequence", $._body)))
        : choice(paired, selection);
    },
    [name("iteration_statement")]: ($) => {
      const loop = seq($._iteration_header, subordinate($, "body"));
      if (open) return loop;
      return choice(loop, $._do_while);
    },
  };
}

function controlLine($, marker) {
  return seq(
    alias(marker, "#"),
    optional(
      choice(
        seq(
          pp($, "define"),
          field("name", $.identifier),
          optional(field("parameters", $.macro_parameters)),
          optional(field("replacement", $.replacement_list)),
        ),
        seq(
          pp($, "include"),
          field(
            "argument",
            choice(
              $.header_name,
              $.pp_tokens,
              seq($._include_fallback, $.pp_tokens),
            ),
          ),
        ),
        seq(pp($, "undef"), field("name", $.identifier)),
        seq(
          pp($, "line"),
          choice(
            seq(
              field("line_number", alias($._line_digits, $.pp_number)),
              optional(
                field("file_name", alias($._file_string, $.string_literal)),
              ),
            ),
            $.pp_tokens,
          ),
        ),
        seq(pp($, "pragma"), optional(choice($.stdc_pragma, $.pp_tokens))),
        seq(pp($, "error"), optional($.pp_tokens)),
      ),
    ),
    $._directive_end,
  );
}

const nonDirective = ($, marker) =>
  seq(alias(marker, "#"), $.pp_tokens, $._directive_end);

export default grammar({
  name: "c",
  externals: ($) => externals.map((id) => $[id]),
  extras: ($) => [
    $._layout,
    $.comment,
    $.pragma_operator,
    $.control_line,
    $.non_directive,
    $.if_section,
    $._unmatchable,
  ],
  conflicts: ($) => [
    [$.direct_declarator, $._derived_declarator],
    [
      $.typedef_name,
      $._type_definition_direct_declarator,
      $._variable_name_direct,
    ],
    [$.init_declarator, $._definition_head_before_declarations],
    ...Object.values(lists).flatMap((list) => list.conflicts($)),
    [$._type_if_group, $._sizeof_operand_if_group],
    [$._type_if_group, $._expression_if_group, $._sizeof_operand_if_group],
    [$._type_if_group, $._associations_if_group],
    [$._constant_if_group, $._alignment_operand_if_group],
    [$._type_if_group, $._alignment_operand_if_group],
    [$._type_if_group, $._constant_if_group, $._alignment_operand_if_group],
    [$._statement_if_group, $._expression_if_group],
    [$._expression_if_group, $._block_if_group],
    [$.specifier_qualifier_list, $._specifier_qualifiers_1],
    [$.specifier_qualifier_list, $._specifier_qualifiers_5],
    [$._expression_if_group, $._sizeof_operand_if_group],
    [$.typedef_name, $._parameter_direct_declarator],
    [$.typedef_name, $._type_definition_direct_declarator],
    [$._type_definition_direct_declarator, $._variable_name_direct],
    [$._type_definition_direct_declarator, $._function_name_direct],
    [
      $._type_definition_direct_declarator,
      $._variable_name_direct,
      $._function_name_direct,
    ],
    [
      $.typedef_name,
      $._type_definition_direct_declarator,
      $._function_name_direct,
    ],
    [$.typedef_name, $._function_name_direct],
    [$.typedef_name, $._variable_name_direct],
    [$._variable_name_direct, $._function_name_direct],
    [$._old_parameters, $._identifiers],
    [$._old_parameters_body, $._identifiers_body],
    [$._old_parameters_if_group, $._identifiers_if_group],
    [$.defined_expression, $.preprocessing_token],
    [
      $._parameter_declarator_group,
      $.typedef_name,
      $._parameter_direct_declarator,
    ],
    [$._nested_name_group, $.typedef_name],
    [$._shared_function, $._shared_abstract_group],
    [$._shared_function, $._shared_empty_group],
    [$._shared_declarator_suffix, $.type_or_expression],
    [$.declarator_or_expression, $.type_or_expression],
    [$.declaration_or_expression, $.typedef_name, $.primary_expression],
    [$.type_or_expression, $.typedef_name, $.primary_expression],
  ],

  rules: {
    translation_unit: ($) => repeat($._external_item),
    identifier: ($) =>
      choice(
        $._identifier,
        seq(
          choice(
            field("part", alias($._identifier_head, $.identifier_text)),
            field("part", alias($._identifier_ucn, $.escape_prefix)),
          ),
          repeat(
            choice(
              field("part", $.identifier_text),
              field("part", $.escape_prefix),
              field("part", $.escape_digits),
              $.line_splice,
            ),
          ),
          $._name_end,
        ),
      ),
    header_name: ($) =>
      seq(
        $._header_name,
        choice(
          seq(
            alias($._header_angle, "<"),
            $.header_text,
            alias($._header_end, ">"),
          ),
          seq(
            alias($._header_quote, '"'),
            $.header_text,
            alias($._header_end, '"'),
          ),
        ),
      ),
    ...typeDependentRules(),
    ...numberRules(),
    _unmatchable: () => token(seq(/[\s\S]/, /[^\s\S]/)),
    _external_item: ($) =>
      choice($.external_declaration, groupRef($, "external", "if_section")),
    external_declaration: ($) => choice($.declaration, $.function_definition),
    declaration: ($) =>
      choice(
        prec.dynamic(-decisive / 2, seq($._declaration_body, p($, ";"))),
        $.static_assert_declaration,
      ),
    _declaration_body: ($) =>
      choice(
        $._declaration_with_declarators,
        declarationSpecifiers($, { extra: false }),
      ),
    _declaration_with_declarators: ($) =>
      choice(
        seq(
          declarationSpecifiers($, { typedef: false }),
          field("declarators", $.init_declarator_list),
        ),
        seq(
          declarationSpecifiers($, { typedef: true }),
          field("declarators", roleDeclarators($, "type_definition")),
        ),
      ),
    ...specifiers.rules,
    _specifiers_modifier: ($) =>
      choice(
        $.type_qualifier,
        $.storage_class_specifier,
        $.function_specifier,
        $.alignment_specifier,
      ),
    storage_class_specifier: ($) =>
      keywordChoice($, "extern", "static", "_Thread_local", "auto", "register"),
    _typedef_storage: ($) => kw($, "typedef"),
    type_specifier: ($) =>
      choice($._keyword_type_specifier, $._named_type_specifier),
    _keyword_type_specifier: ($) =>
      choice(
        keywordChoice($, ...tokens.simpleTypeSpecifiers),
        $.struct_or_union_specifier,
        $.enum_specifier,
        $.atomic_type_specifier,
      ),
    _named_type_specifier: ($) => $.typedef_name,
    typedef_name: ($) => prec.dynamic(-1, $.identifier),
    type_qualifier: ($) => typeQualifier($, $._kw__Atomic),
    _declarator_qualifier: ($) => typeQualifier($, $._atomic_qualifier),
    type_qualifier_list: ($) =>
      repeat1(
        prec.dynamic(1, alias($._declarator_qualifier, $.type_qualifier)),
      ),
    function_specifier: ($) => keywordChoice($, "inline", "_Noreturn"),
    alignment_specifier: ($) =>
      seq(
        kw($, "_Alignas"),
        choice(
          seq(alias($._type_open, "("), typeName($), p($, ")")),
          parens($, $.constant_expression),
          sharedParens(
            $,
            choice(
              $.type_or_expression,
              groupRef($, "alignment_operand", "if_section"),
            ),
          ),
        ),
      ),
    atomic_type_specifier: ($) =>
      seq(kw($, "_Atomic"), alias($._atomic_open, "("), typeName($), p($, ")")),
    struct_or_union_specifier: ($) =>
      taggedSpecifier(
        $,
        keywordChoice($, "struct", "union"),
        p($, "{"),
        $.struct_declaration_list,
        p($, "}"),
      ),
    _list_directives: ($) => prec.right(repeat1(listDirective($))),
    struct_declaration_list: ($) =>
      repeat1(choice($._member_item, listDirective($))),
    _member_item: ($) =>
      choice($.struct_declaration, groupRef($, "member", "if_section")),
    struct_declaration: ($) =>
      choice(
        $.static_assert_declaration,
        prec.dynamic(
          -decisive / 2,
          seq(
            $.specifier_qualifier_list,
            optional($.struct_declarator_list),
            p($, ";"),
          ),
        ),
      ),
    struct_declarator: ($) =>
      choice(
        roleNode($, "member", "declarator"),
        seq(
          optional(roleNode($, "member", "declarator")),
          p($, ":"),
          field("width", $.constant_expression),
        ),
      ),
    enum_specifier: ($) =>
      taggedSpecifier($, kw($, "enum"), lists.enumerators.braces($)),
    enumerator: ($) =>
      seq(
        field("name", $.identifier),
        optional(seq(p($, "="), field("value", $.constant_expression))),
      ),
    static_assert_declaration: ($) =>
      seq(
        kw($, "_Static_assert"),
        parens(
          $,
          seq($.constant_expression, p($, ","), repeat1($.string_literal)),
        ),
        p($, ";"),
      ),
    init_declarator: ($) => initDeclarator($, $.declarator),
    ...Object.assign({}, ...["member", ...initRoles].map(declaratorRoleRules)),
    ...Object.fromEntries(
      initRoles.map((role) => [
        `_${role}_init_declarator`,
        ($) => initDeclarator($, roleNode($, role, "declarator")),
      ]),
    ),
    declarator: ($) => seq(optional($.pointer), $.direct_declarator),
    pointer: ($) =>
      seq(p($, "*"), optional($.type_qualifier_list), optional($.pointer)),
    direct_declarator: ($) =>
      choice($._variable_name_direct, $._derived_direct),
    _derived_direct: ($) =>
      choice(
        parens($, alias($._derived_declarator, $.declarator)),
        seq(
          alias($._variable_name_direct, $.direct_declarator),
          $._array_suffix,
        ),
        seq(
          alias($._function_name_direct, $.direct_declarator),
          $._function_suffix,
        ),
        seq(
          alias($._derived_direct, $.direct_declarator),
          $._declarator_suffix,
        ),
      ),
    _derived_declarator: ($) =>
      choice(
        seq($.pointer, alias($._variable_name_direct, $.direct_declarator)),
        seq(optional($.pointer), alias($._derived_direct, $.direct_declarator)),
      ),
    ...Object.assign(
      {},
      ...["name", "function"].map((role) => {
        const prefix = role === "name" ? "_variable_name" : "_function_name";
        return {
          [`${prefix}_direct`]: ($) =>
            choice(
              field(role, $.identifier),
              parens($, alias($[`${prefix}_declarator`], $.declarator)),
            ),
          [`${prefix}_declarator`]: ($) =>
            alias($[`${prefix}_direct`], $.direct_declarator),
        };
      }),
    ),
    _old_function_declarator: ($) =>
      seq(
        optional($.pointer),
        alias($._old_function_direct, $.direct_declarator),
      ),
    _old_function_direct: ($) =>
      choice(
        seq(
          alias($._function_name_direct, $.direct_declarator),
          alias($._identifier_list_open, "("),
          field(
            "parameters",
            alias($._old_parameters, $.parameter_identifiers),
          ),
          p($, ")"),
        ),
        parens($, alias($._old_function_declarator, $.declarator)),
        seq(
          alias($._old_function_direct, $.direct_declarator),
          $._declarator_suffix,
        ),
      ),
    ...identifierListRules("old_parameters", ($) =>
      field("parameter", $.identifier),
    ),
    _declarator_suffix: ($) => choice($._array_suffix, $._function_suffix),
    _array_suffix: ($) => arraySuffix($, false),
    _abstract_array_suffix: ($) => arraySuffix($, true),
    _named_or_abstract_suffix: ($) =>
      choice($._abstract_array_suffix, $._function_suffix),
    _function_suffix: ($) =>
      seq(
        choice(
          seq(
            alias($._p_lparen, "("),
            optional(field("parameters", $.parameter_type_list)),
          ),
          seq(
            alias($._identifier_list_open, "("),
            field("parameters", $.parameter_identifiers),
          ),
        ),
        p($, ")"),
      ),
    ...identifierListRules("identifiers", ($) => $.identifier),
    parameter_identifiers: ($) => $._identifiers,
    parameter_declaration: ($) =>
      choice(
        ...[false, true].map((typed) =>
          seq(
            declarationSpecifiers($, { typed }),
            optional(
              field(
                "declarator",
                choice(
                  typed
                    ? roleNode($, "parameter", "declarator")
                    : alias($._untyped_parameter_declarator, $.declarator),
                  $.abstract_declarator,
                  prec.dynamic(1, $.named_or_abstract_declarator),
                ),
              ),
            ),
          ),
        ),
      ),
    _untyped_parameter_declarator: ($) =>
      choice(
        seq($.pointer, roleNode($, "parameter", "direct_declarator")),
        alias($._untyped_parameter_direct, $.direct_declarator),
      ),
    _untyped_parameter_direct: ($) =>
      choice(
        parens($, roleNode($, "parameter", "declarator")),
        seq(
          alias($._untyped_parameter_direct, $.direct_declarator),
          $._declarator_suffix,
        ),
      ),
    abstract_declarator: ($) =>
      choice($.pointer, seq(optional($.pointer), $.direct_abstract_declarator)),
    direct_abstract_declarator: ($) =>
      choice(
        parens($, $.abstract_declarator),
        seq(
          optional($.direct_abstract_declarator),
          choice(
            $._abstract_array_suffix,
            parens($, optional(field("parameters", $.parameter_type_list))),
          ),
        ),
      ),
    type_name: ($) =>
      seq($.specifier_qualifier_list, optional($.abstract_declarator)),
    specifier_qualifier_list: ($) => specifierQualifiers.list($),
    ...specifierQualifiers.rules,
    initializer: ($) =>
      choice(
        $._assignment,
        $._braced_initializer,
        groupRef($, "initializer", "if_section"),
      ),
    _braced_initializer: ($) => lists.initializers.braces($),
    _listed_initializer: ($) => choice($._assignment, $._braced_initializer),
    _initializer_entry: ($) =>
      choice(
        seq($.designation, $.initializer),
        alias($._listed_initializer, $.initializer),
      ),
    designation: ($) => seq($.designator_list, p($, "=")),
    designator_list: ($) => repeat1($.designator),
    designator: ($) =>
      choice(
        seq(p($, "["), $.constant_expression, p($, "]")),
        seq(p($, "."), $.identifier),
      ),
    function_definition: ($) =>
      seq(
        choice(
          $._definition_head,
          seq(
            $._definition_head_before_declarations,
            field("declarations", $.declaration_list),
          ),
        ),
        field("body", $.compound_statement),
      ),
    _definition_head: ($) =>
      seq(declarationSpecifiers($), field("declarator", $.declarator)),
    _definition_head_before_declarations: ($) =>
      choice(
        prec.dynamic(
          -decisive,
          choice(
            seq(
              declarationSpecifiers($, { extra: false }),
              field("declarator", $.declarator),
            ),
            seq(
              declarationSpecifiers($, { extra: true }),
              field("declarator", alias($._derived_declarator, $.declarator)),
            ),
          ),
        ),
        seq(
          declarationSpecifiers($),
          field("declarator", alias($._old_function_declarator, $.declarator)),
        ),
      ),
    declaration_list: ($) => repeat1($._old_declaration_item),
    _old_declaration_item: ($) =>
      choice(
        alias($._old_declaration, $.declaration),
        groupRef($, "old_declarations", "if_section"),
      ),
    _old_declaration: ($) =>
      choice(
        $.static_assert_declaration,
        seq(
          declarationSpecifiers($),
          optional(field("declarators", roleDeclarators($, "parameter"))),
          p($, ";"),
        ),
      ),
    compound_statement: ($) => seq(p($, "{"), repeat($._block_item), p($, "}")),
    _block_item: ($) =>
      choice(
        $.declaration,
        $.declaration_or_expression_statement,
        $._statement,
        groupRef($, "block", "if_section"),
      ),
    _statement: ($) => choice($._closed_statement, $._open_statement),
    _closed_statement: ($) =>
      choice(
        $.labeled_statement,
        $.compound_statement,
        $.expression_statement,
        $.selection_statement,
        $.iteration_statement,
        $.jump_statement,
      ),
    _open_statement: ($) =>
      choice(
        alias($._open_labeled_statement, $.labeled_statement),
        alias($._open_selection_statement, $.selection_statement),
        alias($._open_iteration_statement, $.iteration_statement),
      ),
    _closed_body: ($) =>
      choice($._closed_statement, groupRef($, "statement", "if_section")),
    _body: ($) => choice($._closed_body, $._open_statement),
    _parenthesized_condition: ($) =>
      parens($, field("condition", $._expression)),
    _iteration_header: ($) =>
      choice(
        seq(kw($, "while"), $._parenthesized_condition),
        seq(
          kw($, "for"),
          parens(
            $,
            seq(
              choice(
                field("initializer", $.declaration),
                seq(
                  optional(
                    field(
                      "initializer",
                      choice($.declaration_or_expression, $._expression),
                    ),
                  ),
                  p($, ";"),
                ),
              ),
              optional(field("condition", $._expression)),
              p($, ";"),
              optional(field("update", $._expression)),
            ),
          ),
        ),
      ),
    ...statementRules(false),
    ...statementRules(true),
    _label: ($) =>
      seq(
        choice(
          field("label", $.identifier),
          seq(kw($, "case"), field("label", $.constant_expression)),
          kw($, "default"),
        ),
        p($, ":"),
      ),
    _do_while: ($) =>
      seq(
        kw($, "do"),
        field("body", $._body),
        kw($, "while"),
        $._parenthesized_condition,
        p($, ";"),
      ),
    _if_header_c: ($) => seq(kw($, "if"), $._parenthesized_condition),
    jump_statement: ($) =>
      seq(
        choice(
          seq(kw($, "goto"), field("label", $.identifier)),
          kw($, "continue"),
          kw($, "break"),
          seq(kw($, "return"), optional(field("value", $._expression))),
        ),
        p($, ";"),
      ),
    expression_statement: ($) => seq(optional($._expression), p($, ";")),
    _expression: ($) =>
      choice(
        conditionalValue($, "expression", $._assignment),
        $.comma_expression,
      ),
    comma_expression: ($) =>
      binary(
        $._expression,
        p($, ","),
        conditionalValue($, "assignment", $._assignment),
      ),
    _assignment: ($) => choice($._conditional, $.assignment_expression),
    assignment_expression: ($) =>
      binary(
        $._unary,
        oneOf($, [
          "=",
          "*=",
          "/=",
          "%=",
          "+=",
          "-=",
          "<<=",
          ">>=",
          "&=",
          "^=",
          "|=",
        ]),
        $._assignment,
      ),
    _conditional: ($) => choice($._logical_or, $.conditional_expression),
    conditional_expression: ($) =>
      seq(
        field("condition", $._logical_or),
        p($, "?"),
        field("consequence", $._expression),
        p($, ":"),
        field("alternative", $._conditional),
      ),
    constant_expression: ($) => conditionalValue($, "constant", $._conditional),
    ...binaryRules(),
    _cast: ($) => choice($._unary, $.cast_expression, $.cast_or_expression),
    cast_expression: ($) =>
      seq(parenthesizedType($), field("operand", $._cast)),
    _unary: ($) => choice($._postfix, $.unary_expression),
    unary_expression: ($) =>
      choice(
        seq(
          field("operator", oneOf($, incrementOperators)),
          field("operand", $._unary),
        ),
        seq(
          field("operator", oneOf($, ["&", "*", "+", "-", "~", "!"])),
          field("operand", $._cast),
        ),
        seq(kw($, "sizeof"), field("operand", $._unary)),
        seq(
          kw($, "sizeof"),
          sharedParens(
            $,
            field(
              "argument",
              choice(
                $.type_or_expression,
                groupRef($, "sizeof_operand", "if_section"),
              ),
            ),
          ),
        ),
        seq(keywordChoice($, "sizeof", "_Alignof"), parenthesizedType($)),
      ),
    _postfix: ($) => choice($.primary_expression, $.postfix_expression),
    _postfix_suffix: ($) =>
      choice(
        seq(
          field("operator", oneOf($, [".", "->"])),
          field("member", $.identifier),
        ),
        seq(p($, "["), field("index", $._expression), p($, "]")),
        parens($, optional(field("arguments", $.argument_expression_list))),
        field("operator", oneOf($, incrementOperators)),
      ),
    postfix_expression: ($) =>
      choice(
        seq(field("base", $._postfix), $._postfix_suffix),
        seq(parenthesizedType($), lists.initializers.braces($, "initializer")),
      ),
    comment: ($) =>
      seq(
        $.comment_start,
        optional($.comment_text),
        choice(alias($._block_comment_end, "*/"), $._line_comment_end),
      ),
    escape_sequence: ($) =>
      choice(
        seq(optional($._escape_start), $._simple_escape),
        seq(
          $.escape_prefix,
          repeat($.line_splice),
          field("digits", $.escape_digits),
        ),
      ),
    character_constant: ($) => {
      const unit = choice($.character_content, $.escape_sequence);
      return seq(
        optional(literalPrefix($)),
        alias($._character_open, "'"),
        repeat($.line_splice),
        unit,
        repeat(choice(unit, $.line_splice)),
        alias($._literal_close, "'"),
      );
    },
    character_content: ($) => prec.right(repeat1($._literal_text)),
    string_literal: ($) => seq(optional(literalPrefix($)), quotedString($)),
    string_content: ($) => prec.right(repeat1($._literal_text)),
    primary_expression: ($) =>
      choice(
        $.identifier,
        $.integer_constant,
        $.floating_constant,
        $.character_constant,
        repeat1($.string_literal),
        parens($, $._expression),
        $.generic_selection,
      ),
    generic_selection: ($) =>
      seq(
        kw($, "_Generic"),
        parens(
          $,
          seq(
            field("control", conditionalValue($, "assignment", $._assignment)),
            p($, ","),
            $.generic_assoc_list,
          ),
        ),
      ),
    generic_association: ($) =>
      seq(
        choice(field("type", typeName($)), kw($, "default")),
        p($, ":"),
        field("value", conditionalValue($, "assignment", $._assignment)),
      ),

    control_line: ($) => controlLine($, $._extra_directive_hash),
    non_directive: ($) => nonDirective($, $._extra_directive_hash),
    _structural_control_line: ($) => controlLine($, $._directive_hash),
    _structural_non_directive: ($) => nonDirective($, $._directive_hash),
    macro_parameters: ($) =>
      seq(
        alias($._macro_open, "("),
        optional(
          choice(
            p($, "..."),
            seq(
              separated($.identifier, p($, ",")),
              optional(seq(p($, ","), p($, "..."))),
            ),
          ),
        ),
        p($, ")"),
      ),
    _file_string: quotedString,
    stdc_pragma: ($) =>
      seq(
        alias($._stdc, "STDC"),
        field("name", alias($._stdc_option, $.identifier)),
        field("setting", alias($._stdc_switch, $.identifier)),
      ),
    defined_expression: ($) =>
      seq(
        alias($._defined, "defined"),
        choice(
          field("name", $._defined_name),
          parens($, field("name", $._defined_name)),
        ),
      ),
    _defined_name: ($) => choice($.identifier, alias($._defined, $.identifier)),
    ...binaryRules(true),
    _pp_unary_expression: ($) =>
      seq(
        field("operator", oneOf($, ["+", "-", "!", "~"])),
        field("operand", $._pp_unary),
      ),
    _pp_conditional_expression: ($) =>
      seq(
        field("condition", $._pp_logical_or),
        p($, "?"),
        field("consequence", $._pp_expression),
        p($, ":"),
        field("alternative", $._pp_expression),
      ),
    _pp_unary: ($) =>
      choice(
        $.defined_expression,
        $.pp_group,
        $.identifier,
        alias($._pp_constant, $.pp_number),
        $.character_constant,
        alias($._pp_unary_expression, $.unary_expression),
      ),
    pp_group: ($) => parens($, $._pp_expression),
    _pp_expression: ($) =>
      choice(
        $._pp_logical_or,
        alias($._pp_conditional_expression, $.conditional_expression),
      ),
    _condition: ($) => {
      const condition = (contents) =>
        field("condition", alias(contents, $.pp_tokens));
      return choice(
        seq($._expression_start, condition($._pp_expression)),
        seq($._preprocessing_only_start, condition($._pp_condition_tokens)),
      );
    },
    _pp_condition_tokens: ($) =>
      repeat1(
        choice(prec.dynamic(1, $.defined_expression), $.preprocessing_token),
      ),
    replacement_list: ($) => repeat1($.preprocessing_token),
    pp_tokens: ($) => repeat1($.preprocessing_token),
    preprocessing_token: ($) =>
      choice(
        prec(-1, $.header_name),
        alias($._pp_constant, $.pp_number),
        alias($._invalid_pp_number, $.pp_number),
        $.pp_number,
        alias($._defined, $.identifier),
        $.identifier,
        $.character_constant,
        $.string_literal,
        $.other_preprocessing_token,
        ...Object.values(punctuators).map((text) => punctuator($, text)),
      ),
    _if_header: ($) =>
      seq(
        alias($._if_hash, "#"),
        choice(
          seq(pp($, "if"), $._condition),
          seq(
            choice(pp($, "ifdef"), pp($, "ifndef")),
            field("condition", $.identifier),
          ),
        ),
      ),
    _elif_header: ($) => seq(branchHash($), pp($, "elif"), $._condition),
    _else_header: ($) => seq(branchHash($), pp($, "else")),
    ...conditionalRules("external", ($) => repeat($._external_item)),
    ...conditionalRules("member", ($) => repeat($._member_item)),
    ...conditionalRules("old_declarations", ($) =>
      repeat($._old_declaration_item),
    ),
    ...conditionalRules("block", ($) => repeat($._block_item)),
    if_section: ($) => seq($._transparent_start, sectionBody($, "")),
    _directive_group: ($) => seq($._directive_group_start, sectionBody($, "")),
    ...branchRules("", ($) => repeat(controlDirective($))),
    ...conditionalRules("statement", ($) => optional($._body)),
    ...conditionalRules("initializer", ($) => optional($.initializer)),
    ...conditionalRules("type", ($) => optional(typeName($))),
    ...conditionalRules("constant", ($) => optional($.constant_expression)),
    ...conditionalRules("assignment", ($) =>
      optional(conditionalValue($, "assignment", $._assignment)),
    ),
    ...conditionalRules("expression", ($) => optional($._expression)),
    ...conditionalRules("bound", ($) => arrayBound($, false)),
    ...conditionalRules("abstract_bound", ($) => arrayBound($, true)),
    ...conditionalOperandRules("alignment_operand", "constant_expression"),
    ...conditionalOperandRules("sizeof_operand", "_expression"),
    ...Object.assign({}, ...Object.values(lists).map(({ rules }) => rules)),
    endif_line: ($) => seq(branchHash($), pp($, "endif"), $._directive_end),
    pragma_operator: ($) =>
      seq(
        kw($, "_Pragma"),
        punctuator($, "("),
        $.string_literal,
        alias($._pragma_close, ")"),
      ),
  },
});
