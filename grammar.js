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
const continuation = ($, token) =>
  field("continuation", alias(token, $.line_continuation));
const betweenParts = ($) => continuation($, $._part_join);
const spelling = ($, head) => seq(head, optional($._source_tail));
const splitTokens = new Set([
  ...keywords.map((word) => `_kw_${word}`),
  ...directives.map((word) => `_pp_${word}`),
  ...Object.entries(punctuators)
    .filter(([, text]) => text.length > 1 || "[]{}#".includes(text))
    .map(([name]) => `_p_${name}`),
  "_atomic_qualifier",
  "_branch_hash",
  "_if_hash",
  "_directive_hash",
  "_extra_directive_hash",
  "_comment_start",
  "_block_comment_end",
  "_defined",
  "_stdc",
  "_stdc_option",
  "_stdc_switch",
  "_line_digits",
  "_identifier_head",
  "_identifier_ucn",
  "_pp_integer_digits",
  "_fraction_digits",
]);
const tokenRules = Object.fromEntries(
  [...splitTokens].map((name) => [
    `source${name}`,
    ($) => spelling($, $[name]),
  ]),
);
const visible = ($, token, name) =>
  alias(splitTokens.has(token.name) ? $[`source${token.name}`] : token, name);
// A nonterminal extra must start with a terminal.
const extraOpener = ($, head, node) =>
  choice(alias(head, node), seq($._extra_begin, visible($, head, node)));
const hash = ($, marker) =>
  marker.name === "_extra_directive_hash"
    ? extraOpener($, marker, "#")
    : visible($, marker, "#");
const punctuator = ($, text) =>
  visible($, $[`_p_${punctuationNames.get(text)}`], text);
const p = ($, text) =>
  text === "("
    ? choice(punctuator($, "("), alias($._identifier_list_open, "("))
    : punctuator($, text);
const kw = ($, text) => visible($, $[`_kw_${text}`], text);
const pp = ($, text) => visible($, $[`_pp_${text}`], text);
const branchHash = ($) => visible($, $._branch_hash, "#");
const trailingComma = ($) => optional(alias($._trailing_comma, ","));
const separated = (item, separator) => seq(item, repeat(seq(separator, item)));

const contentsOf = (name) => `${name.replace(/^_?/, "_")}_contents`;
const closing = ($, text) => {
  if (text === "\n") return $._directive_end;
  return text === "'" || text === '"'
    ? alias($._literal_close, text)
    : p($, text);
};
const closed = (name, end, contents) => ({
  [contentsOf(name)]: contents,
  [name]: ($) => seq($[contentsOf(name)], closing($, end)),
});

const oneOf = ($, spellings) => choice(...spellings.map((text) => p($, text)));
const binary = (left, operator, right) =>
  seq(field("left", left), field("operator", operator), field("right", right));
const taggedSpecifier = (name, keyword, body) => ({
  [contentsOf(name)]: ($) =>
    seq(keyword($), optional(field("tag", $.identifier)), body($)),
  [name]: ($) =>
    choice(
      seq(keyword($), field("tag", $.identifier)),
      seq($[contentsOf(name)], p($, "}")),
    ),
});

const groupRef = ($, context, name) =>
  context ? alias($[`${context}_${name}`], $[name]) : $[name];
const controlDirective = ($) =>
  choice(
    alias($.structural_control_line, $.control_line),
    alias($.structural_non_directive, $.non_directive),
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
    [`${context}_if_section`]: ($) =>
      seq($._structural_start, sectionBody($, context)),
    ...branchRules(context, branch),
  };
}

function branchRules(context, branch) {
  const list = branchList(context);
  const name = (base) => (context ? `${context}_${base}` : base);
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

// Repeated weights must never override the role of a name.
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
            extensions($, left, state).map((item) =>
              state & extraName
                ? prec.dynamic(-decisive, seq(span($, left), item))
                : seq(span($, left), item),
            ),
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
            return typed === undefined && !(state & hasType)
              ? prec.dynamic(-decisive, rule)
              : rule;
          }),
      ),
  };
}

const specifiers = specifierGrammar("specifiers", {
  0: ($) => $._specifiers_modifier,
  [hasTypedef]: ($) => alias($._typedef_storage, $.storage_class_specifier),
});
const memberSpecifiers = specifierGrammar("member_specifiers", {
  0: ($) => choice($.type_qualifier, $.alignment_specifier),
});

const nameFields = {
  member: "member",
  old_parameter: "parameter",
  parameter: "parameter",
  type_definition: "type_definition",
};
const initRoles = ["old_parameter", "type_definition"];
const roleList = (role) => `${role}_declarators`;
const roleDeclarators = ($, role) =>
  alias($[`_${roleList(role)}`], $.init_declarator_list);
const roleNode = ($, role, type) => alias($[`${role}_${type}`], $[type]);
const directNode = ($, kind) => alias($[`${kind}_direct`], $.direct_declarator);
function declaratorRoleRules([role, name]) {
  const direct = ($) => roleNode($, role, "direct_declarator");
  return {
    [`${role}_declarator`]: ($) => seq(optional($.pointer), direct($)),
    [`${role}_direct_declarator`]: ($) =>
      choice(
        field(name, $.identifier),
        parens(
          $,
          role === "parameter"
            ? roleNode($, role, "declarator")
            : conditionalValue(
                $,
                `${role}_name`,
                roleNode($, role, "declarator"),
              ),
        ),
        seq(direct($), $._declarator_suffix),
      ),
  };
}

function identifierListRules(list, node, item) {
  return {
    ...conditionalRules(list, ($) => optional($[`_${list}_body`])),
    [node]: ($) => $[`_${list}`],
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
  const group = ($) => groupRef($, name, "if_section");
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
        seq($.parameter_list, alias($._trailing_comma, ",")),
        alias($[span], $.parameter_list),
      ),
      ellipsis($),
    );
  const rules = {
    [span]: ($) => seq(start($), optional(item($)), group($)),
    [root]: ($) => choice(seq(start($), item($)), $[span]),
    ...conditionalRules(name, ($) => optional($[`_${name}_body`])),
    [`_${name}_body`]: ($) =>
      choice(
        seq(leadingComma($), ...leadingDirectives($)),
        ...directives($),
        seq(
          optional(leadingComma($)),
          choice(
            seq(
              root === node ? $[node] : alias($[root], $[node]),
              trailingComma($),
            ),
            ...(variadic ? [variadicParameters($), ellipsis($)] : []),
          ),
        ),
      ),
  };
  if (variadic)
    rules.parameter_type_list = ($) =>
      choice($.parameter_list, variadicParameters($));
  return {
    rules,
    braced: ($, label) =>
      seq(
        p($, "{"),
        choice(
          seq(label ? field(label, $[node]) : $[node], trailingComma($)),
          label
            ? field(label, alias($._list_directives, $[node]))
            : alias($._list_directives, $[node]),
        ),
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
      word === "_Atomic" ? visible($, atomic, word) : kw($, word),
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
const sharedParens = ($, item) =>
  seq(alias($._shared_open, "("), item, p($, ")"));

function typeDependentRules() {
  const castOperator = ($) => field("operator", oneOf($, ["+", "-", "*", "&"]));
  const star = ($) => field("operator", p($, "*"));
  const stars = ($) => repeat(star($));
  const group = ($, rule) => alias(rule, $.parenthesized_group);
  const namedGroup = ($) => group($, $.shared_named_group);
  const suffixes = ($) => repeat($._shared_declarator_suffix);
  const initializer = ($) =>
    optional(seq(field("operator", p($, "=")), $._assignment));
  return {
    shared_named_group: ($) => parens($, $.declarator_or_expression),
    shared_array: ($) => seq(p($, "["), $._assignment, p($, "]")),
    _shared_parameters: ($) =>
      separated(
        choice(
          prec.dynamic(1, $.type_or_expression),
          $._shared_named_parameter,
        ),
        p($, ","),
      ),
    shared_function: ($) => parens($, optional($._shared_parameters)),
    _shared_declarator_suffix: ($) =>
      choice(
        alias($.shared_array, $.bracketed_group),
        group($, $.shared_function),
      ),
    declarator_or_expression: ($) =>
      seq(stars($), choice($.identifier, namedGroup($)), suffixes($)),
    _shared_named_tail: ($) =>
      choice(
        seq(star($), $.declarator_or_expression),
        seq(namedGroup($), suffixes($)),
      ),
    _shared_named_parameter: ($) => seq($.identifier, $._shared_named_tail),
    shared_abstract_group: ($) =>
      parens($, choice($._shared_parameters, $._shared_abstract_operand)),
    shared_empty_group: ($) => seq(p($, "("), p($, ")")),
    _shared_abstract_operand: ($) =>
      seq(stars($), group($, $.shared_abstract_group), suffixes($)),
    type_or_expression: ($) =>
      seq(
        $.identifier,
        optional(
          choice(
            seq(
              choice(
                alias($.shared_array, $.bracketed_group),
                group($, $.shared_empty_group),
                group($, $.shared_abstract_group),
              ),
              suffixes($),
            ),
            seq(star($), $._shared_abstract_operand),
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
    ...closed("cast_operand_group", ")", ($) =>
      seq(p($, "("), separated($._assignment, p($, ","))),
    ),
    _parenthesized_cast_operand: ($) =>
      choice(
        group($, $.cast_operand_group),
        alias($.postfix_cast_operand, $.postfix_expression),
      ),
    postfix_cast_operand: ($) =>
      seq(field("base", $._parenthesized_cast_operand), $._postfix_suffix),
    _cast_head: ($) =>
      seq(
        repeat(sharedParens($, $.type_or_expression)),
        sharedParens($, $.type_or_expression),
        repeat(field("operator", oneOf($, incrementOperators))),
      ),
    _cast_prefix: ($) =>
      choice(
        seq($._cast_head, castOperator($)),
        prec(1, seq($._cast_prefix, $._cast_head, castOperator($))),
      ),
    cast_or_expression: ($) =>
      choice(
        seq($._cast_head, field("operand", $._parenthesized_cast_operand)),
        seq($._cast_prefix, field("operand", $._cast)),
      ),
    named_or_abstract_declarator: ($) =>
      seq(
        optional($.pointer),
        group($, $.parameter_declarator_group),
        repeat($._declarator_suffix),
      ),
    parameter_declarator_group: ($) =>
      parens(
        $,
        choice(
          seq($.identifier, optional($._parameter_suffixes)),
          $.named_or_abstract_declarator,
        ),
      ),
    _parameter_suffixes: ($) =>
      choice(
        prec.dynamic(-1, repeat1($._declarator_suffix)),
        seq(group($, $.nested_name_group), repeat($._declarator_suffix)),
      ),
    nested_name_group: ($) =>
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
        prec.dynamic(-1, $.type_name),
        $[expression],
        prec.dynamic(
          1,
          choice($.type_or_expression, groupRef($, context, "if_section")),
        ),
      ),
    ),
  );
}

const literalPrefix = ($) => seq($.encoding_prefix, repeat(betweenParts($)));
const stringBody = ($) =>
  seq(
    alias($._string_open, '"'),
    repeat(choice($.string_content, $.escape_sequence, betweenParts($))),
  );

const conditionalValue = ($, name, value) =>
  choice(value, groupRef($, name, "if_section"));
const valueRules = (context, value) =>
  conditionalRules(context, ($) =>
    optional(conditionalValue($, context, value($))),
  );
const typeName = ($) => conditionalValue($, "type", $.type_name);

function numberRules() {
  const following = ($, part) => seq(repeat(betweenParts($)), part);
  const integer = ($, digits, end) =>
    choice(digits, seq($._integer_parts, end));
  return {
    integer_constant: ($) => integer($, $.integer_digits, $._number_end),
    _pp_integer: ($) =>
      integer(
        $,
        visible($, $._pp_integer_digits, $.integer_digits),
        $._pp_number_end,
      ),
    floating_constant: ($) => seq($._floating_parts, $._number_end),
    _pp_float: ($) => seq($._floating_parts, $._pp_number_end),
    pp_constant: ($) =>
      field(
        "constant",
        choice(
          alias($._pp_integer, $.integer_constant),
          alias($._pp_float, $.floating_constant),
        ),
      ),
    invalid_pp_number: ($) =>
      seq(spelling($, $._raw_number_head), spelling($, $._raw_number_tail)),
    _integer_parts: ($) => {
      const suffix = following($, $.integer_suffix);
      return choice(
        seq($.integer_digits, suffix),
        seq($._hex_prefix, $.integer_digits, optional(suffix)),
      );
    },
    _hex_prefix: ($) => seq($.base_prefix, repeat(betweenParts($))),
    _floating_parts: ($) =>
      seq(
        optional($._hex_prefix),
        $.significand,
        optional(following($, $.exponent)),
        optional(following($, $.floating_suffix)),
      ),
    significand: ($) => {
      const splices = repeat(continuation($, $._significand_join));
      const fraction = seq(
        splices,
        visible($, $._fraction_digits, $.significand_digits),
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

function boundRules() {
  const size = ($, context) => conditionalValue($, context, $._assignment);
  const qualified = ($) =>
    seq($.type_qualifier_list, optional($._qualified_bound));
  return {
    ...closed("_array_suffix", "]", ($) => seq(p($, "["), optional($._bound))),
    _bound: ($) =>
      choice(
        size($, "bound"),
        p($, "*"),
        qualified($),
        seq(kw($, "static"), $._static_bound),
      ),
    _qualified_bound: ($) =>
      choice(
        size($, "qualified_bound"),
        p($, "*"),
        seq(kw($, "static"), size($, "assignment")),
      ),
    _static_bound: ($) =>
      seq(optional($.type_qualifier_list), size($, "static_bound")),
    ...conditionalRules("bound", ($) => optional($._bound)),
    ...conditionalRules("qualified_bound", ($) =>
      optional(choice($._qualified_bound, qualified($))),
    ),
    ...conditionalRules("static_bound", ($) => optional($._static_bound)),
  };
}

const binaryLevels = Object.entries({
  multiplicative_expression: ["*", "/", "%"],
  additive_expression: ["+", "-"],
  shift_expression: ["<<", ">>"],
  relational_expression: ["<", ">", "<=", ">="],
  equality_expression: ["==", "!="],
  and_expression: ["&"],
  exclusive_or_expression: ["^"],
  inclusive_or_expression: ["|"],
  logical_and_expression: ["&&"],
  logical_or_expression: ["||"],
});

function binaryGrammar(prefix, operand) {
  const tightest = ($, count) =>
    choice(
      $[operand],
      ...binaryLevels
        .slice(0, count)
        .map(([name]) => (prefix ? alias($[prefix + name], $[name]) : $[name])),
    );
  return {
    rules: Object.fromEntries(
      binaryLevels.map(([name, operators], level) => [
        prefix + name,
        ($) =>
          binary(
            tightest($, level + 1),
            oneOf($, operators),
            tightest($, level),
          ),
      ]),
    ),
    expression: ($) => tightest($, binaryLevels.length),
  };
}
const binaryExpressions = binaryGrammar("", "_cast");
const ppBinaryExpressions = binaryGrammar("pp_", "_pp_unary");

function statementRules(open) {
  const name = (base) => (open ? `open_${base}` : base);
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
    hash($, marker),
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
          choice(
            field("argument", $.header_name),
            seq(optional($._include_fallback), field("argument", $.pp_tokens)),
          ),
        ),
        seq(pp($, "undef"), field("name", $.identifier)),
        seq(
          pp($, "line"),
          choice(
            seq(
              field("line_number", visible($, $._line_digits, $.pp_number)),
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
  );
}

const nonDirective = ($, marker) =>
  seq(hash($, marker), $.pp_tokens, $._directive_end);

export default grammar({
  name: "c",
  externals: ($) => externals.map((id) => $[id]),
  extras: ($) => [
    $._layout,
    $.line_continuation,
    $.comment,
    $.pragma_operator,
    $.control_line,
    $.non_directive,
    $.if_section,
    $._unmatchable,
  ],
  inline: ($) => [
    $._external_item,
    $._member_item,
    $._old_declaration_item,
    $._block_item,
    $._statement,
    $._closed_statement,
    $._body,
    $._specifiers_modifier,
    $._declarator_suffix,
    $._assignment,
    $._unary,
    $._postfix,
    $._pp_unary,
  ],
  conflicts: ($) => [
    [$.type_if_group, $.associations_if_group],
    [$.constant_if_group, $.alignment_operand_if_group],
    [$.statement_if_group, $.expression_if_group],
    [$.expression_if_group, $.block_if_group],
    [$.member_specifiers, $._member_specifiers_1],
    [$.member_specifiers, $._member_specifiers_5],
    [$.expression_if_group, $.sizeof_operand_if_group],
    [$.typedef_name, $.parameter_direct_declarator],
    [$.typedef_name, $.old_parameter_direct_declarator],
    [$.typedef_name, $.type_definition_direct_declarator],
    [$.type_definition_direct_declarator, $.function_name_direct],
    [
      $.typedef_name,
      $.type_definition_direct_declarator,
      $.function_name_direct,
    ],
    [$.typedef_name, $.function_name_direct],
    [$.typedef_name, $.variable_name_direct],
    [$.variable_name_direct, $.function_name_direct],
    [$.variable_name_if_group, $.grouped_function_if_group],
    [$.function_name_if_group, $.grouped_function_if_group],
    [$.function_name_if_group, $.type_definition_name_if_group],
    [
      $.variable_name_if_group,
      $.function_name_if_group,
      $.grouped_function_if_group,
    ],
    [$._old_parameters, $._identifiers],
    [$._old_parameters_body, $._identifiers_body],
    [$.old_parameters_if_group, $.identifiers_if_group],
    [$.defined_expression, $.preprocessing_token],
    [
      $.parameter_declarator_group,
      $.typedef_name,
      $.parameter_direct_declarator,
    ],
    [$.nested_name_group, $.typedef_name],
    [$.shared_function, $.shared_abstract_group],
    [$.shared_function, $.shared_empty_group],
    [$._shared_declarator_suffix, $.type_or_expression],
    [$.declarator_or_expression, $.type_or_expression],
    [$.declaration_or_expression, $.typedef_name, $.primary_expression],
    [$.type_or_expression, $.typedef_name, $.primary_expression],
  ],

  rules: {
    translation_unit: ($) => repeat($._external_item),
    ...tokenRules,
    _source_tail: ($) =>
      repeat1(choice($._source_text, continuation($, $._inner_join))),
    identifier_text: ($) => spelling($, $._identifier_text),
    pp_number: ($) => spelling($, $._pp_number),
    base_prefix: ($) => spelling($, $._base_prefix),
    integer_digits: ($) => spelling($, $._integer_digits),
    significand_digits: ($) => spelling($, $._significand_digits),
    exponent_digits: ($) => spelling($, $._exponent_digits),
    integer_suffix: ($) => spelling($, $._integer_suffix),
    floating_suffix: ($) => spelling($, $._floating_suffix),
    encoding_prefix: ($) => spelling($, $._encoding_prefix),
    escape_prefix: ($) => spelling($, $._escape_prefix),
    escape_digits: ($) => spelling($, $._escape_digits),
    header_text: ($) => spelling($, $._header_text),
    other_preprocessing_token: ($) => spelling($, $._other_preprocessing_token),
    comment_text: ($) => spelling($, $._comment_text),

    _identifier_parts: ($) =>
      seq(
        choice(
          field("part", visible($, $._identifier_head, $.identifier_text)),
          field("part", visible($, $._identifier_ucn, $.escape_prefix)),
        ),
        repeat(
          choice(
            field("part", $.identifier_text),
            field("part", $.escape_prefix),
            field("part", $.escape_digits),
            betweenParts($),
          ),
        ),
      ),
    identifier: ($) =>
      choice(spelling($, $._identifier), seq($._identifier_parts, $._name_end)),
    header_name: ($) =>
      seq(
        $._header_name,
        choice(
          seq(
            alias($._header_angle, "<"),
            repeat(betweenParts($)),
            $.header_text,
            repeat(betweenParts($)),
            alias($._header_end, ">"),
          ),
          seq(
            alias($._header_quote, '"'),
            repeat(betweenParts($)),
            $.header_text,
            repeat(betweenParts($)),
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
        prec.dynamic(-1, seq($._declaration_body, p($, ";"))),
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
    typedef_name: ($) => $.identifier,
    type_qualifier: ($) => typeQualifier($, $._kw__Atomic),
    _declarator_qualifier: ($) => typeQualifier($, $._atomic_qualifier),
    type_qualifier_list: ($) =>
      repeat1(alias($._declarator_qualifier, $.type_qualifier)),
    function_specifier: ($) => keywordChoice($, "inline", "_Noreturn"),
    ...closed("alignment_specifier", ")", ($) =>
      seq(
        kw($, "_Alignas"),
        choice(
          seq(alias($._type_open, "("), typeName($)),
          seq(p($, "("), $.constant_expression),
          seq(
            alias($._shared_open, "("),
            choice(
              $.type_or_expression,
              groupRef($, "alignment_operand", "if_section"),
            ),
          ),
        ),
      ),
    ),
    ...closed("atomic_type_specifier", ")", ($) =>
      seq(kw($, "_Atomic"), alias($._atomic_open, "("), typeName($)),
    ),
    ...taggedSpecifier(
      "struct_or_union_specifier",
      ($) => keywordChoice($, "struct", "union"),
      ($) => seq(p($, "{"), $.struct_declaration_list),
    ),
    _list_directives: ($) => prec.right(repeat1(listDirective($))),
    struct_declaration_list: ($) =>
      repeat1(choice($._member_item, listDirective($))),
    _member_item: ($) =>
      choice($.struct_declaration, groupRef($, "member", "if_section")),
    struct_declaration: ($) =>
      choice(
        $.static_assert_declaration,
        seq(
          alias($.member_specifiers, $.specifier_qualifier_list),
          optional($.struct_declarator_list),
          p($, ";"),
        ),
      ),
    member_specifiers: ($) => memberSpecifiers.list($),
    ...memberSpecifiers.rules,
    struct_declarator: ($) =>
      choice(
        roleNode($, "member", "declarator"),
        seq(
          optional(roleNode($, "member", "declarator")),
          p($, ":"),
          field("width", $.constant_expression),
        ),
      ),
    ...taggedSpecifier(
      "enum_specifier",
      ($) => kw($, "enum"),
      ($) => lists.enumerators.braced($),
    ),
    enumerator: ($) =>
      seq(
        field("name", $.identifier),
        optional(seq(p($, "="), field("value", $.constant_expression))),
      ),
    ...closed("static_assert_declaration", ";", ($) =>
      seq(
        kw($, "_Static_assert"),
        parens(
          $,
          seq(
            $.constant_expression,
            p($, ","),
            conditionalValue($, "message", $._message),
          ),
        ),
      ),
    ),
    _message: ($) => repeat1($.string_literal),
    init_declarator: ($) => initDeclarator($, $.declarator),
    ...Object.assign(
      {},
      ...Object.entries(nameFields).map(declaratorRoleRules),
    ),
    old_parameter_init_declarator: ($) =>
      field("declarator", roleNode($, "old_parameter", "declarator")),
    type_definition_init_declarator: ($) =>
      initDeclarator($, roleNode($, "type_definition", "declarator")),
    pointer: ($) =>
      seq(p($, "*"), optional($.type_qualifier_list), optional($.pointer)),
    _object_derived_declarator: ($) =>
      choice(
        seq($.pointer, directNode($, "variable_name")),
        seq(optional($.pointer), directNode($, "object_derived")),
      ),
    _function_derived_declarator: ($) =>
      seq(optional($.pointer), directNode($, "function_derived")),
    _derived_declarator: ($) =>
      choice($._object_derived_declarator, $._function_derived_declarator),
    declarator: ($) =>
      choice(directNode($, "variable_name"), $._derived_declarator),
    object_derived_direct: ($) =>
      choice(
        parens($, alias($._object_derived_declarator, $.declarator)),
        seq(directNode($, "variable_name"), $._array_suffix),
        seq(directNode($, "grouped_function"), $._function_suffix),
        seq(directNode($, "object_derived"), $._declarator_suffix),
      ),
    function_derived_direct: ($) =>
      choice(
        parens($, alias($._function_derived_declarator, $.declarator)),
        seq(directNode($, "function_name"), $._function_suffix),
        seq(directNode($, "function_derived"), $._declarator_suffix),
      ),
    ...Object.fromEntries(
      Object.entries({
        variable_name: "name",
        function_name: "function",
      }).flatMap(([kind, name]) => [
        [
          `${kind}_direct`,
          ($) =>
            choice(
              field(name, $.identifier),
              parens(
                $,
                conditionalValue(
                  $,
                  kind,
                  alias($[`_${kind}_declarator`], $.declarator),
                ),
              ),
            ),
        ],
        [`_${kind}_declarator`, ($) => directNode($, kind)],
      ]),
    ),
    grouped_function_direct: ($) =>
      parens(
        $,
        choice(
          groupRef($, "grouped_function", "if_section"),
          alias($._grouped_function_declarator, $.declarator),
        ),
      ),
    _grouped_function_declarator: ($) => directNode($, "grouped_function"),
    _old_function_declarator: ($) =>
      seq(optional($.pointer), directNode($, "old_function")),
    old_function_direct: ($) =>
      choice(
        seq(
          directNode($, "function_name"),
          alias($._identifier_list_open, "("),
          field(
            "parameters",
            alias($.old_parameter_identifiers, $.parameter_identifiers),
          ),
          p($, ")"),
        ),
        parens($, alias($._old_function_declarator, $.declarator)),
        seq(directNode($, "old_function"), $._declarator_suffix),
      ),
    ...identifierListRules("old_parameters", "old_parameter_identifiers", ($) =>
      field("parameter", $.identifier),
    ),
    _declarator_suffix: ($) => choice($._array_suffix, $._function_suffix),
    ...boundRules(),
    ...closed("_function_suffix", ")", ($) =>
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
    ),
    ...identifierListRules(
      "identifiers",
      "parameter_identifiers",
      ($) => $.identifier,
    ),
    parameter_declaration: ($) =>
      choice(
        ...[false, true].map((typed) =>
          seq(
            declarationSpecifiers($, { typed }),
            optional(
              field(
                "declarator",
                choice(
                  prec.dynamic(
                    -2,
                    choice(
                      typed
                        ? roleNode($, "parameter", "declarator")
                        : alias($._untyped_parameter_declarator, $.declarator),
                      $.abstract_declarator,
                    ),
                  ),
                  $.named_or_abstract_declarator,
                ),
              ),
            ),
          ),
        ),
      ),
    _untyped_parameter_declarator: ($) =>
      choice(
        seq($.pointer, roleNode($, "parameter", "direct_declarator")),
        directNode($, "untyped_parameter"),
      ),
    untyped_parameter_direct: ($) =>
      choice(
        parens($, roleNode($, "parameter", "declarator")),
        seq(directNode($, "untyped_parameter"), $._declarator_suffix),
      ),
    abstract_declarator: ($) =>
      choice($.pointer, seq(optional($.pointer), $.direct_abstract_declarator)),
    direct_abstract_declarator: ($) =>
      choice(
        parens($, $.abstract_declarator),
        seq(
          optional($.direct_abstract_declarator),
          choice(
            $._array_suffix,
            parens($, optional(field("parameters", $.parameter_type_list))),
          ),
        ),
      ),
    type_name: ($) =>
      seq($.specifier_qualifier_list, optional($.abstract_declarator)),
    specifier_qualifier_list: ($) =>
      repeat1(
        choice($.type_specifier, $.type_qualifier, $.alignment_specifier),
      ),
    initializer: ($) =>
      choice(
        $._assignment,
        $._braced_initializer,
        groupRef($, "initializer", "if_section"),
      ),
    ...closed("_braced_initializer", "}", lists.initializers.braced),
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
      seq(
        declarationSpecifiers($),
        field(
          "declarator",
          alias($._function_derived_declarator, $.declarator),
        ),
      ),
    _definition_head_before_declarations: ($) =>
      seq(
        declarationSpecifiers($),
        field("declarator", alias($._old_function_declarator, $.declarator)),
      ),
    declaration_list: ($) => repeat1($._old_declaration_item),
    _old_declaration_item: ($) =>
      choice(
        alias($.old_declaration, $.declaration),
        groupRef($, "old_declarations", "if_section"),
      ),
    old_declaration: ($) =>
      choice(
        $.static_assert_declaration,
        seq(
          declarationSpecifiers($),
          optional(field("declarators", roleDeclarators($, "old_parameter"))),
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
        alias($.open_labeled_statement, $.labeled_statement),
        alias($.open_selection_statement, $.selection_statement),
        alias($.open_iteration_statement, $.iteration_statement),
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
    ...closed("_do_while", ";", ($) =>
      seq(
        kw($, "do"),
        field("body", $._body),
        kw($, "while"),
        $._parenthesized_condition,
      ),
    ),
    _if_header_c: ($) => seq(kw($, "if"), $._parenthesized_condition),
    ...closed("jump_statement", ";", ($) =>
      choice(
        seq(
          kw($, "goto"),
          field("label", conditionalValue($, "label", $.identifier)),
        ),
        kw($, "continue"),
        kw($, "break"),
        seq(kw($, "return"), optional(field("value", $._expression))),
      ),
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
        conditionalValue($, "assignment", $._assignment),
      ),
    _conditional: ($) =>
      choice(binaryExpressions.expression($), $.conditional_expression),
    conditional_expression: ($) =>
      seq(
        field("condition", binaryExpressions.expression($)),
        p($, "?"),
        field("consequence", $._expression),
        p($, ":"),
        field(
          "alternative",
          conditionalValue($, "conditional", $._conditional),
        ),
      ),
    constant_expression: ($) => conditionalValue($, "constant", $._conditional),
    ...binaryExpressions.rules,
    _cast: ($) => choice($._unary, $.cast_expression, $.cast_or_expression),
    _open_type: ($) =>
      seq(alias($._type_open, "("), field("type", typeName($))),
    cast_expression: ($) =>
      seq($._open_type, p($, ")"), field("operand", $._cast)),
    _unary: ($) => choice($._postfix, $.unary_expression),
    _sizeof_contents: ($) =>
      seq(
        kw($, "sizeof"),
        alias($._shared_open, "("),
        field(
          "argument",
          choice(
            $.type_or_expression,
            groupRef($, "sizeof_operand", "if_section"),
          ),
        ),
      ),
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
        seq($._sizeof_contents, p($, ")")),
        seq(keywordChoice($, "sizeof", "_Alignof"), $._open_type, p($, ")")),
      ),
    _postfix: ($) => choice($.primary_expression, $.postfix_expression),
    _postfix_suffix: ($) =>
      choice(
        seq(
          field("operator", oneOf($, [".", "->"])),
          field("member", $.identifier),
        ),
        seq(p($, "["), field("index", $._expression), p($, "]")),
        seq(
          p($, "("),
          optional(field("arguments", $.argument_expression_list)),
          p($, ")"),
        ),
        field("operator", oneOf($, incrementOperators)),
      ),
    _compound_literal_contents: ($) =>
      seq($._open_type, p($, ")"), lists.initializers.braced($, "initializer")),
    postfix_expression: ($) =>
      choice(
        seq(field("base", $._postfix), $._postfix_suffix),
        seq($._compound_literal_contents, p($, "}")),
      ),
    comment: ($) =>
      seq(
        extraOpener($, $._comment_start, $.comment_start),
        repeat(betweenParts($)),
        optional(seq($.comment_text, repeat(betweenParts($)))),
        optional(visible($, $._block_comment_end, "*/")),
        $._comment_end,
      ),
    escape_sequence: ($) =>
      choice(
        seq(
          optional(seq($._escape_start, repeat(betweenParts($)))),
          spelling($, $._simple_escape),
        ),
        seq(
          $.escape_prefix,
          repeat(betweenParts($)),
          field("digits", $.escape_digits),
        ),
      ),
    ...closed("character_constant", "'", ($) => {
      const unit = choice($.character_content, $.escape_sequence);
      return seq(
        optional(literalPrefix($)),
        alias($._character_open, "'"),
        repeat(betweenParts($)),
        unit,
        repeat(choice(unit, betweenParts($))),
      );
    }),
    character_content: ($) => prec.right(repeat1(spelling($, $._literal_text))),
    ...closed("string_literal", '"', ($) =>
      seq(optional(literalPrefix($)), stringBody($)),
    ),
    string_content: ($) => prec.right(repeat1(spelling($, $._literal_text))),
    _open_expression: ($) => seq(p($, "("), $._expression),
    primary_expression: ($) =>
      choice(
        $.identifier,
        $.integer_constant,
        $.floating_constant,
        $.character_constant,
        repeat1($.string_literal),
        seq($._open_expression, p($, ")")),
        $.generic_selection,
      ),
    ...closed("generic_selection", ")", ($) =>
      seq(
        kw($, "_Generic"),
        p($, "("),
        field("control", conditionalValue($, "assignment", $._assignment)),
        p($, ","),
        $.generic_assoc_list,
      ),
    ),
    generic_association: ($) =>
      seq(
        choice(field("type", typeName($)), kw($, "default")),
        p($, ":"),
        field("value", conditionalValue($, "assignment", $._assignment)),
      ),

    control_line: ($) =>
      seq(controlLine($, $._extra_directive_hash), $._directive_end),
    non_directive: ($) => nonDirective($, $._extra_directive_hash),
    ...closed("structural_control_line", "\n", ($) =>
      controlLine($, $._directive_hash),
    ),
    structural_non_directive: ($) => nonDirective($, $._directive_hash),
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
    ...closed("_file_string", '"', stringBody),
    stdc_pragma: ($) =>
      seq(
        visible($, $._stdc, "STDC"),
        field("name", visible($, $._stdc_option, $.identifier)),
        field("setting", visible($, $._stdc_switch, $.identifier)),
      ),
    defined_expression: ($) => {
      const operator = visible($, $._defined, "defined");
      const name = field("name", $._defined_name);
      return choice(
        prec(1, seq(operator, name)),
        seq(operator, parens($, name)),
      );
    },
    _defined_name: ($) =>
      choice($.identifier, visible($, $._defined, $.identifier)),
    ...ppBinaryExpressions.rules,
    pp_unary_expression: ($) =>
      seq(
        field("operator", oneOf($, ["+", "-", "!", "~"])),
        field("operand", $._pp_unary),
      ),
    pp_conditional_expression: ($) =>
      seq(
        field("condition", ppBinaryExpressions.expression($)),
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
        alias($.pp_constant, $.pp_number),
        $.character_constant,
        alias($.pp_unary_expression, $.unary_expression),
      ),
    pp_group: ($) => parens($, $._pp_expression),
    _pp_expression: ($) =>
      choice(
        ppBinaryExpressions.expression($),
        alias($.pp_conditional_expression, $.conditional_expression),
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
        alias($.pp_constant, $.pp_number),
        alias($.invalid_pp_number, $.pp_number),
        $.pp_number,
        visible($, $._defined, $.identifier),
        $.identifier,
        $.character_constant,
        $.string_literal,
        $.other_preprocessing_token,
        ...Object.values(punctuators).map((text) => punctuator($, text)),
      ),
    _if_header: ($) =>
      seq(
        visible($, $._if_hash, "#"),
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
    if_section: ($) => seq($._extra_begin, sectionBody($, "")),
    _directive_group: ($) => seq($._directive_group_start, sectionBody($, "")),
    ...branchRules("", ($) => repeat(controlDirective($))),
    ...conditionalRules("statement", ($) => optional($._body)),
    ...conditionalRules("initializer", ($) => optional($.initializer)),
    ...valueRules("type", ($) => $.type_name),
    ...conditionalRules("constant", ($) => optional($.constant_expression)),
    ...valueRules("assignment", ($) => $._assignment),
    ...valueRules("conditional", ($) => $._conditional),
    ...valueRules("message", ($) => $._message),
    ...valueRules("label", ($) => $.identifier),
    ...valueRules("function_name", ($) =>
      alias($._function_name_declarator, $.declarator),
    ),
    ...Object.assign(
      {},
      ...Object.entries({
        variable_name: "variable_name",
        grouped_function: "function_name",
      }).map(([context, name]) =>
        valueRules(context, ($) =>
          choice(
            alias($[`_${name}_declarator`], $.declarator),
            alias($._derived_declarator, $.declarator),
          ),
        ),
      ),
      ...["member", ...initRoles].map((role) =>
        valueRules(`${role}_name`, ($) => roleNode($, role, "declarator")),
      ),
    ),
    ...conditionalRules("expression", ($) => optional($._expression)),
    ...conditionalOperandRules("alignment_operand", "constant_expression"),
    ...conditionalOperandRules("sizeof_operand", "_expression"),
    ...Object.assign({}, ...Object.values(lists).map(({ rules }) => rules)),
    ...closed("endif_line", "\n", ($) => seq(branchHash($), pp($, "endif"))),
    pragma_operator: ($) =>
      seq(
        extraOpener($, $._kw__Pragma, "_Pragma"),
        punctuator($, "("),
        $.string_literal,
        alias($._pragma_close, ")"),
      ),
  },
});
