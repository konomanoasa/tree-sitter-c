import tokens from "./src/tokens.json" with { type: "json" };

const { categories, directives, keywords, punctuators } = tokens;
const externals = [
  ...categories,
  ...directives.map((word) => `_pp_${word}`),
  ...keywords.map((word) => `_kw_${word}`),
  ...Object.keys(punctuators).map((name) => `_p_${name}`),
];

function nameParts($, head, prefix) {
  return seq(
    choice(
      field("part", alias(head, $.identifier_text)),
      field("part", alias(prefix, $.escape_prefix)),
    ),
    repeat(
      choice(
        field("part", $.identifier_text),
        field("part", $.escape_prefix),
        field("part", $.escape_digits),
        $.line_splice,
      ),
    ),
  );
}
const escapedName = ($, head, prefix) =>
  seq(nameParts($, head, prefix), $._name_end);

const delimiters = [
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
];
const brackets = new Set(delimiters.flat());
const punctuationNames = new Map(
  Object.entries(punctuators).map(([name, text]) => [text, name]),
);
const punctuator = ($, text) =>
  alias($[`_p_${punctuationNames.get(text)}`], text);
const p = ($, text) => {
  const token = punctuator($, text);
  return text === "("
    ? choice(token, alias($._identifier_list_open, "("))
    : token;
};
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
    seq(alias($._structural_control_line, $.control_line), $._atom_end),
    seq(alias($._structural_non_directive, $.non_directive), $._atom_end),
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
    $._atom_end,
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

const repeatedRules = (context, item) =>
  conditionalRules(context, ($) =>
    repeat(choice(item($), groupRef($, context, "if_section"))),
  );

// The penalty favors the outermost owner of each group.
const ownedSection = ($, context) =>
  prec.dynamic(-1, groupRef($, context, "if_section"));
const decisive = 100;
const extraTypeName = 10 * decisive;
const preprocessingFallback = 10 * extraTypeName;

const hasType = 1;
const hasTypedef = 2;

function specifierGrammar(base, items) {
  const kinds = Object.keys(items).map(Number);
  const states =
    hasTypedef in items
      ? [0, hasType, hasTypedef, hasType | hasTypedef]
      : [0, hasType];
  const span = ($, state) => $[`_${base}_${state}`];
  const rules = {};
  for (const state of states)
    rules[`_${base}_${state}`] = ($) =>
      choice(
        ...(items[state] ? [items[state]($, false)] : []),
        ...states.flatMap((left) =>
          kinds
            .filter((right) => (left | right) === state)
            .map((right) =>
              seq(span($, left), items[right]($, !!(left & hasType))),
            ),
        ),
      );
  return {
    rules,
    list: (
      $,
      wrap = (x) => x,
      { typedef = undefined, typed = undefined } = {},
    ) =>
      choice(
        ...states
          .filter(
            (state) =>
              (typedef === undefined || !!(state & hasTypedef) === typedef) &&
              (typed === undefined || !!(state & hasType) === typed),
          )
          .map((state) => {
            const rule = wrap(span($, state));
            return state & hasType ? rule : prec.dynamic(-decisive, rule);
          }),
      ),
  };
}

const typeSpecifier = ($, typed) =>
  typed
    ? choice(
        alias($._keyword_type_specifier, $.type_specifier),
        prec.dynamic(
          -extraTypeName,
          alias($._named_type_specifier, $.type_specifier),
        ),
      )
    : $.type_specifier;
const specifiers = specifierGrammar("specifiers", {
  0: ($) => $._specifiers_modifier,
  [hasType]: typeSpecifier,
  [hasTypedef]: ($) => alias($._typedef_storage, $.storage_class_specifier),
});
const specifierQualifiers = specifierGrammar("specifier_qualifiers", {
  0: ($) => choice($.type_qualifier, $.alignment_specifier),
  [hasType]: typeSpecifier,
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
  const group = ($) => groupRef($, name, "if_section");
  const span = `_${name}_span`;
  const elements = `_${name}_entries`;
  const run = ($) =>
    braced
      ? seq(optional($._list_directives), separated(item($), p($, ",")))
      : separated(item($), p($, ","));
  const leadingComma = ($) =>
    braced ? seq(optional($._list_directives), p($, ",")) : p($, ",");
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
    [elements]: ($) =>
      choice(run($), seq($[span], optional(p($, ",")), run($))),
    [span]: ($) =>
      seq(
        optional(seq(choice($[elements], $[span]), optional(p($, ",")))),
        group($),
      ),
    [root]: ($) => choice($[elements], $[span]),
    ...conditionalRules(name, ($) =>
      optional(
        choice(
          leadingComma($),
          prec.dynamic(-3 * preprocessingFallback, fragmentTokens($)),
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
    conflicts: ($) => [
      [$[elements]],
      [$[span], $[root]],
      [$[elements], $[span], $[root]],
    ],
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
      item: ($) => choice($.parameter_declaration, unresolvedOperand($)),
      variadic: true,
    },
    arguments: {
      node: "argument_expression_list",
      item: ($) =>
        choice(
          seq(optional($._before_section), $._assignment),
          alias($._split_value, $.pp_tokens),
        ),
    },
    declarators: {
      node: "init_declarator_list",
      item: ($) =>
        choice($.init_declarator, alias($._name_sequence, $.pp_tokens)),
    },
    ...Object.fromEntries(
      initRoles.map((role) => [
        roleList(role),
        {
          node: "init_declarator_list",
          item: ($) =>
            choice(
              roleNode($, role, "init_declarator"),
              alias($._name_sequence, $.pp_tokens),
            ),
          root: `_${roleList(role)}`,
        },
      ]),
    ),
    struct_declarators: {
      node: "struct_declarator_list",
      item: ($) =>
        choice($.struct_declarator, alias($._name_sequence, $.pp_tokens)),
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
      item: ($) =>
        choice($.enumerator, $._unresolved_series, unresolvedOperand($)),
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
const declaratorQualifier = ($) =>
  alias($._declarator_qualifier, $.type_qualifier);
const specifierNode = ($, rule) =>
  field("specifiers", alias(rule, $.declaration_specifiers));
const declarationSpecifiers = ($, options) =>
  specifiers.list($, (list) => specifierNode($, list), options);
const initialValue = ($) => field("initializer", $.initializer);
const initDeclarator = ($, name) =>
  seq(field("declarator", name), optional(seq(p($, "="), initialValue($))));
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
        repeat(field("operator", oneOf($, ["++", "--"]))),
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
const quotedString = ($, body) =>
  seq(alias($._string_open, '"'), body, alias($._literal_close, '"'));
const quotedCharacter = ($, body) =>
  seq(
    optional(literalPrefix($)),
    alias($._character_open, "'"),
    body,
    alias($._literal_close, "'"),
  );
const characterBody = ($, content) => {
  const unit = choice(content, $.escape_sequence);
  return seq(repeat($.line_splice), unit, repeat(choice(unit, $.line_splice)));
};
const stringPart = ($, content) =>
  choice(content, $.escape_sequence, $.line_splice);

const sourceAtom = ($, atom) =>
  seq(atom, choice($._atom_end, $._after_directive));
const unresolvedOperand = ($) => alias($._unresolved_operand, $.pp_tokens);
const conditionalValue = ($, name, value) =>
  choice(
    seq(optional($._before_section), value),
    ownedSection($, name),
    alias($._split_value, $.pp_tokens),
  );
const typeName = ($) =>
  conditionalValue($, "type", choice($.type_name, unresolvedOperand($)));
const unresolvedItem = ($) => {
  const part = seq(
    alias($._unresolved_block_item, $.pp_tokens),
    optional($._list_directives),
  );
  return prec.right(
    choice(seq(part, p($, ";")), prec.dynamic(-2 * decisive, part)),
  );
};

const ppAtom = ($, rule) => alias(rule, $.preprocessing_token);
const ppParens = ($, start) =>
  seq(p($, "("), start, repeat($._pp_part), alias($._pp_close, ")"));
const groupedName = ($, name, group) =>
  seq(
    ppAtom($, name),
    optional(seq($._before_pragma, repeat1($._pp_pragma_tokens))),
    alias(group, $.pp_group),
  );

// Keep the C reading when it is complete. Otherwise favor one run over
// a shorter prefix followed by another item or an expression statement.
const unresolvedOrSingle = ($, single) =>
  choice(
    $._unresolved_sequence,
    prec.dynamic(-preprocessingFallback - extraTypeName, single),
  );

function preprocessingFallbackRules() {
  return {
    _expression_pp_tokens: ($) =>
      prec.dynamic(
        -preprocessingFallback,
        groupedName($, $._named_value, $._expression_pp_group),
      ),
    _expression_pp_group: ($) => ppParens($, $._pp_start),
    _external_pp_tokens: ($) =>
      groupedName($, $._unresolved_name, $._external_pp_group),
    _external_pp_group: ($) => ppParens($, $._external_pp_start),

    _unresolved_name: ($) => $.identifier,
    _unresolved_number: ($) =>
      field("constant", choice($.integer_constant, $.floating_constant)),
    _unresolved_literal: ($) =>
      choice(
        alias($._unresolved_number, $.pp_number),
        $.character_constant,
        $.string_literal,
      ),
    _unresolved_word: ($) =>
      prec.right(choice(ppAtom($, $._unresolved_name), $._external_pp_tokens)),
    // Only the first token of a run may carry the marker after a directive.
    _adjacent_name: ($) =>
      seq(
        alias($._source_identifier, $.identifier),
        $._atom_end,
        optional($._before_pragma),
      ),
    _adjacent_word: ($) =>
      prec.right(
        choice(
          ppAtom($, $._adjacent_name),
          seq(
            groupedName($, $._adjacent_name, $._external_pp_group),
            $._atom_end,
          ),
        ),
      ),
    _adjacent_number: ($) =>
      field(
        "constant",
        choice(
          alias($._source_integer, $.integer_constant),
          alias($._source_float, $.floating_constant),
        ),
      ),
    _adjacent_literal: ($) =>
      choice(
        seq(alias($._adjacent_number, $.pp_number), $._atom_end),
        seq(alias($._source_string, $.string_literal), $._atom_end),
        seq(alias($._source_char, $.character_constant), $._atom_end),
      ),
    _unresolved_part: ($) =>
      choice($._adjacent_word, ppAtom($, $._adjacent_literal)),

    // Left recursion keeps a long run together when its last name starts a label.
    _adjacent_parts: ($) =>
      seq(optional($._adjacent_parts), $._unresolved_part),
    _name_sequence: ($) =>
      prec.dynamic(
        -preprocessingFallback,
        seq($._unresolved_word, $._adjacent_parts),
      ),
    _unresolved_sequence: ($) =>
      choice(
        $._name_sequence,
        prec.dynamic(
          -preprocessingFallback,
          seq(
            ppAtom($, $._unresolved_literal),
            $._adjacent_word,
            optional($._adjacent_parts),
          ),
        ),
      ),
    _unresolved_block_item: ($) => unresolvedOrSingle($, $._unresolved_word),
    _unresolved_operand: ($) => unresolvedOrSingle($, $._external_pp_tokens),
    _unresolved_prefix: ($) =>
      repeat1(seq(unresolvedOperand($), $._list_directives)),
    _unresolved_series: ($) =>
      seq(
        $._unresolved_prefix,
        unresolvedOperand($),
        optional($._list_directives),
      ),
  };
}

function numberRules() {
  const following = ($, part) =>
    seq(repeat(alias($._number_splice, $.line_splice)), part);
  const integer = ($, digits, end) =>
    choice(digits, seq($._integer_parts, end));
  return {
    integer_constant: ($) => sourceAtom($, $._source_integer),
    _source_integer: ($) => integer($, $.integer_digits, $._number_end),
    _pp_integer: ($) =>
      integer(
        $,
        alias($._pp_integer_digits, $.integer_digits),
        $._pp_number_end,
      ),
    floating_constant: ($) => sourceAtom($, $._source_float),
    _source_float: ($) => seq($._floating_parts, $._number_end),
    _pp_float: ($) => seq($._floating_parts, $._pp_number_end),
    _pp_constant: ($) =>
      field(
        "constant",
        choice(
          alias($._pp_integer, $.integer_constant),
          alias($._pp_float, $.floating_constant),
        ),
      ),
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
function arraySuffix($, abstract) {
  return seq(
    p($, "["),
    choice(
      seq(
        optional($.type_qualifier_list),
        optional(conditionalValue($, "assignment", $._assignment)),
      ),
      seq(kw($, "static"), optional($.type_qualifier_list), $._assignment),
      seq($.type_qualifier_list, kw($, "static"), $._assignment),
      abstract ? p($, "*") : seq(optional($.type_qualifier_list), p($, "*")),
    ),
    p($, "]"),
  );
}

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

const fragmentTokens = ($) =>
  prec.dynamic(-extraTypeName, alias($._fragment, $.pp_tokens));
const declaratorTail = ($) =>
  seq(alias($._declarator_tail, $.pp_tokens), p($, ";"));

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
      return choice(loop, seq($._do_while, p($, ";")));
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
    [$._adjacent_name],
    [$.identifier],
    ...[
      $._parameters_else_group,
      $._parameters_elif_group,
      $._parameters_if_group,
      $.struct_declarator,
      $.enumerator,
      $._variable_name_direct,
      $.pointer,
      $.designator,
      $.unary_expression,
      $._unresolved_name,
    ].map((rule) => [$._fragment_token, rule]),
    ...[
      $._initializer_if_group,
      $._statement_if_group,
      $._block_if_group,
      $._member_if_group,
      $._external_if_group,
      $._associations_if_group,
      $._arguments_if_group,
      $._initializers_if_group,
    ].map((rule) => [$._split_parts, rule]),
    ...[
      $._member_direct_declarator,
      $._parameter_direct_declarator,
      $._function_name_direct,
      $._type_definition_direct_declarator,
      $.typedef_name,
      $._label,
      $._named_value,
    ].flatMap((rule) => [
      [$._fragment_token, rule],
      [$._fragment_token, rule, $._unresolved_name],
    ]),
    [$._fragment_token, $._variable_name_direct, $._function_name_direct],
    [$._fragment, $._detached_part],
    [$._fragment_number, $._unresolved_literal],
    ...[
      $.atomic_type_specifier,
      $._else_token,
      $.generic_selection,
      $._static_assertion,
      $.alignment_specifier,
      $.generic_association,
      $.unary_expression,
      $._if_header_c,
      $._jump,
      $._iteration_header,
      $._do_while,
      $._label,
      $._typedef_storage,
      $.struct_or_union_specifier,
      $.function_specifier,
      $.enum_specifier,
      $.type_qualifier,
      $._keyword_type_specifier,
      $.storage_class_specifier,
    ].map((rule) => [$._fragment_word, rule]),
    [$._fragment_string, $._source_string],
    [$._fragment_char, $._character_body],
    [$._fragment_content, $.character_content],
    [$._fragment_separator, $._split_parts],
    ...Object.values(lists).flatMap((list) => list.conflicts($)),
    ...[
      $._member_if_group,
      $._assignment_if_group,
      $._constant_if_group,
      $._type_if_group,
      $._external_if_group,
      $._arguments_if_group,
      $._initializers_if_group,
      $._initializer_if_group,
      $._expression_if_group,
    ].map((rule) => [$._split_if_group, rule]),
    [$._split_if_group, $._detached_if_group, $._constant_if_group],
    [$._type_if_group, $._sizeof_operand_if_group],
    [$._expression, $._type_if_group, $._sizeof_operand_if_group],
    [
      $._split_if_group,
      $._type_if_group,
      $._expression_if_group,
      $._sizeof_operand_if_group,
    ],
    [$._split_if_group, $._type_if_group, $._associations_if_group],
    [$._constant_if_group, $._alignment_operand_if_group],
    [$._type_if_group, $._alignment_operand_if_group],
    [$.constant_expression, $._type_if_group, $._alignment_operand_if_group],
    [
      $._split_if_group,
      $._type_if_group,
      $._constant_if_group,
      $._alignment_operand_if_group,
    ],
    [$._split_if_group, $._detached_if_group, $._expression_if_group],
    [$._external_if_group, $._bodies_if_group],
    [$._fragment_token, $.typedef_name, $._named_value],
    [$._fragment_token, $.typedef_name, $._named_value, $._unresolved_name],
    [$._label, $._unresolved_name],
    [$._expression],
    [$._block_item],
    [$._expression, $._sizeof_operand_else_group],
    [$._expression, $._sizeof_operand_elif_group],
    [$._split_value, $._split_only],
    [$._expression, $._sizeof_operand_if_group],
    [$.constant_expression, $._alignment_operand_else_group],
    [$.constant_expression, $._alignment_operand_elif_group],
    [$.constant_expression, $._alignment_operand_if_group],
    [$._fragment_token, $.type_or_expression, $.typedef_name, $._named_value],
    [
      $._fragment_token,
      $.type_or_expression,
      $.typedef_name,
      $._named_value,
      $._unresolved_name,
    ],
    [$._fragment],
    [$._split_if_group, $._statement_if_group, $._expression_if_group],
    [$._split_value],
    [$._body, $.selection_statement, $._open_selection_statement],
    [$._split_if_group, $._expression_if_group, $._block_if_group],
    [
      $._fragment_token,
      $.declaration_or_expression,
      $.typedef_name,
      $._named_value,
      $._unresolved_name,
    ],
    [$._fragment_word, $.selection_statement, $._open_selection_statement],
    [$._external_item],
    [$.specifier_qualifier_list, $._specifier_qualifiers_1],
    [$._unresolved_sequence],
    [$._adjacent_parts, $._unresolved_sequence],
    [$._adjacent_parts, $._name_sequence],
    [$.typedef_name, $._unresolved_name],
    [$._member_direct_declarator, $._unresolved_name],
    [$._nested_name_group, $.typedef_name, $._unresolved_name],
    [
      $._parameter_declarator_group,
      $.typedef_name,
      $._parameter_direct_declarator,
      $._unresolved_name,
    ],
    [$._parameter_direct_declarator, $._unresolved_name],
    [$.typedef_name, $._parameter_direct_declarator, $._unresolved_name],
    [$._type_definition_direct_declarator, $._unresolved_name],
    [$.typedef_name, $._type_definition_direct_declarator, $._unresolved_name],
    [$.typedef_name, $._variable_name_direct, $._unresolved_name],
    [$._function_name_direct, $._unresolved_name],
    [$.typedef_name, $._function_name_direct, $._unresolved_name],
    [$._named_value, $._unresolved_name],
    [$.type_or_expression, $.typedef_name, $._named_value, $._unresolved_name],
    [
      $.declaration_or_expression,
      $.typedef_name,
      $._named_value,
      $._unresolved_name,
    ],
    [$._unresolved_number, $.primary_expression],
    [$.function_definition, $._unresolved_block_item],
    [$._postfix, $._unresolved_block_item],
    [$._name_sequence, $._unresolved_block_item],
    [$.enumerator, $._postfix],
    [$._initializer_entry, $._postfix],
    [$._postfix, $._unresolved_operand],
    [$._expression_if_group, $._sizeof_operand_if_group],
    [$.init_declarator, $._definition_head],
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
      $._variable_name_direct,
    ],
    [
      $.typedef_name,
      $._type_definition_direct_declarator,
      $._function_name_direct,
      $._unresolved_name,
    ],
    [$.typedef_name, $._variable_name_direct],
    [$._variable_name_direct, $._function_name_direct],
    [$._old_parameters, $._identifiers],
    [$._old_parameters_body, $._identifiers_body],
    [$._old_parameters_if_group, $._identifiers_if_group],
    [$.defined_expression, $._pp_atom],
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
    [$.declaration_or_expression, $.typedef_name, $._named_value],
    [$.type_or_expression, $.typedef_name, $._named_value],
    [$.typedef_name, $._named_value],
  ],

  rules: {
    translation_unit: ($) => repeat($._external_item),
    // These tokens use the source scanner outside directive bodies.
    _fragment_word: ($) =>
      choice(
        ...keywords
          .filter((word) => word !== "_Pragma")
          .map((word) => $[`_kw_${word}`]),
      ),
    _fragment_token: ($) =>
      choice(
        $.identifier,
        alias($._fragment_word, $.identifier),
        $.other_preprocessing_token,
        alias($._fragment_string, $.string_literal),
        alias($._fragment_char, $.character_constant),
        ...Object.values(punctuators)
          .filter((text) => !brackets.has(text) && text !== ";" && text !== ",")
          .map((text) => p($, text)),
      ),
    _fragment_number: ($) =>
      choice(
        alias($._unresolved_number, $.pp_number),
        alias($._invalid_pp_number, $.pp_number),
        $.pp_number,
      ),
    _fragment_string: ($) => {
      const content = alias($._fragment_content, $.string_content);
      return sourceAtom(
        $,
        seq(
          optional(literalPrefix($)),
          quotedString($, repeat(stringPart($, content))),
        ),
      );
    },
    _fragment_char: ($) => {
      const content = alias($._fragment_content, $.character_content);
      return sourceAtom($, quotedCharacter($, characterBody($, content)));
    },
    _fragment_content: ($) =>
      prec.right(repeat1(choice($._literal_text, $._invalid_token))),
    _fragment_group: ($) =>
      choice(
        seq(
          choice(p($, "("), alias($._atomic_open, "(")),
          repeat($._detached_part),
          p($, ")"),
        ),
        seq(p($, "["), repeat($._detached_part), p($, "]")),
      ),
    _declarator_tail: ($) => repeat1(seq(ppAtom($, $._p_comma), $._fragment)),
    _fragment_separator: ($) => oneOf($, [";", ","]),
    _fragment_part: ($) =>
      choice(
        ppAtom($, $._fragment_token),
        seq(alias($._fragment_group, $.pp_group), $._atom_end),
      ),
    // Adjacent numbers still need a separator within the same branch.
    _fragment: ($) => {
      const number = ppAtom($, $._fragment_number);
      const part = choice($._fragment_part, ppAtom($, $._pp_pragma_name));
      return seq(
        choice(number, seq($._fragment_part, optional(number))),
        repeat(seq(part, optional(number))),
      );
    },
    _split_value: ($) => {
      const section = groupRef($, "split", "if_section");
      const tail = seq(section, optional($._fragment));
      return prec.dynamic(
        -2 * preprocessingFallback,
        choice(
          seq($._before_section, $._fragment, repeat1(tail)),
          seq(section, $._fragment, repeat(tail)),
          seq(section, repeat1(tail)),
        ),
      );
    },
    ...conditionalRules("split", ($) =>
      optional(alias($._split_parts, $.pp_tokens)),
    ),
    _split_parts: ($) => {
      const nested = groupRef($, "split", "if_section");
      const run = choice(
        $._fragment,
        seq(optional($._fragment), repeat1(seq(nested, optional($._fragment)))),
      );
      const comma = ppAtom($, $._p_comma);
      return choice(
        comma,
        seq(optional(comma), separated(run, comma), optional(comma)),
      );
    },
    _detached_body: ($) => alias($._fragment_braces, $.pp_group),
    _detached_part: ($) =>
      choice(
        alias($._fragment_braces, $.pp_group),
        groupRef($, "detached", "if_section"),
        $._fragment_part,
        ppAtom($, $._fragment_number),
        ppAtom($, $._fragment_separator),
        ppAtom($, $._pp_pragma_name),
      ),
    ...conditionalRules("detached", ($) =>
      optional(alias($._detached_parts, $.pp_tokens)),
    ),
    _detached_parts: ($) => repeat1($._detached_part),
    _fragment_braces: ($) =>
      seq(p($, "{"), repeat($._detached_part), p($, "}")),

    identifier: ($) =>
      seq(sourceAtom($, $._source_identifier), optional($._before_pragma)),
    _escaped_name: ($) => nameParts($, $._identifier_head, $._identifier_ucn),
    _source_identifier: ($) =>
      choice($._identifier, seq($._escaped_name, $._name_end)),
    _parameter_reference: ($) =>
      choice(
        $.macro_parameter_reference,
        alias($._escaped_parameter, $.macro_parameter_reference),
      ),
    _escaped_parameter: ($) =>
      escapedName($, $._parameter_head, $._parameter_ucn),
    _escaped_stringified: ($) =>
      escapedName($, $._stringified_head, $._stringified_ucn),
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
      choice(
        seq(
          optional($._before_section),
          choice($.external_declaration, unresolvedItem($)),
        ),
        seq(
          groupRef($, "external", "if_section"),
          optional(
            choice(
              seq(alias($._detached_body, $.pp_tokens), optional(p($, ";"))),
              p($, ";"),
              declaratorTail($),
            ),
          ),
        ),
        prec.dynamic(
          -3 * preprocessingFallback,
          seq(
            alias($._split_value, $.pp_tokens),
            choice(
              p($, ";"),
              seq(alias($._detached_body, $.pp_tokens), optional(p($, ";"))),
            ),
          ),
        ),
        prec.dynamic(
          -3 * preprocessingFallback,
          seq(
            $._before_section,
            fragmentTokens($),
            choice(
              groupRef($, "bodies", "if_section"),
              groupRef($, "external", "if_section"),
            ),
          ),
        ),
        prec.dynamic(
          -3 * preprocessingFallback,
          choice(
            seq(
              groupRef($, "headers", "if_section"),
              alias($._detached_body, $.pp_tokens),
            ),
            seq(
              groupRef($, "split", "if_section"),
              repeat1($.declaration),
              alias($._detached_body, $.pp_tokens),
            ),
          ),
        ),
      ),
    external_declaration: ($) => choice($.declaration, $.function_definition),
    declaration: ($) =>
      choice(
        prec.dynamic(-decisive / 2, seq($._declaration_body, p($, ";"))),
        $.static_assert_declaration,
      ),
    _declaration_body: ($) =>
      choice($._declaration_with_declarators, declarationSpecifiers($)),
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
    _named_type_specifier: ($) => $.typedef_name,
    _keyword_type_specifier: ($) =>
      choice(
        keywordChoice($, ...tokens.simpleTypeSpecifiers),
        $.struct_or_union_specifier,
        $.enum_specifier,
        $.atomic_type_specifier,
      ),
    typedef_name: ($) => prec.dynamic(-1, $.identifier),
    type_qualifier: ($) => typeQualifier($, $._kw__Atomic),
    _declarator_qualifier: ($) => typeQualifier($, $._atomic_qualifier),
    type_qualifier_list: ($) =>
      repeat1(prec.dynamic(1, declaratorQualifier($))),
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
    _list_directives: ($) => repeat1(listDirective($)),
    struct_declaration_list: ($) =>
      repeat1(choice($._member_item, listDirective($))),
    _member_item: ($) =>
      choice(
        seq(
          optional($._before_section),
          choice($.struct_declaration, unresolvedItem($)),
        ),
        seq(
          groupRef($, "member", "if_section"),
          optional(choice(p($, ";"), declaratorTail($))),
        ),
        prec.dynamic(
          -3 * preprocessingFallback,
          seq(
            $._before_section,
            fragmentTokens($),
            groupRef($, "member", "if_section"),
          ),
        ),
        prec.dynamic(
          -3 * preprocessingFallback,
          seq(alias($._split_value, $.pp_tokens), p($, ";")),
        ),
      ),
    struct_declaration: ($) =>
      choice(
        $.static_assert_declaration,
        seq(
          $.specifier_qualifier_list,
          optional($.struct_declarator_list),
          p($, ";"),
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
        optional(
          seq(
            p($, "="),
            field(
              "value",
              choice(
                $.constant_expression,
                alias($._unresolved_sequence, $.pp_tokens),
              ),
            ),
          ),
        ),
      ),
    _static_assertion: ($) =>
      seq(
        kw($, "_Static_assert"),
        parens(
          $,
          seq($.constant_expression, p($, ","), repeat1($.string_literal)),
        ),
      ),
    static_assert_declaration: ($) => seq($._static_assertion, p($, ";")),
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
                  prec.dynamic(
                    -1,
                    typed
                      ? roleNode($, "parameter", "declarator")
                      : alias($._untyped_parameter_declarator, $.declarator),
                  ),
                  prec.dynamic(-1, $.abstract_declarator),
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
        alias($._split_value, $.pp_tokens),
        seq(
          optional($._before_section),
          choice($._unresolved_series, $._assignment),
        ),
        $._braced_initializer,
        groupRef($, "initializer", "if_section"),
      ),
    _braced_initializer: ($) => lists.initializers.braces($),
    _listed_initializer: ($) => choice($._assignment, $._braced_initializer),
    _initializer_entry: ($) =>
      choice(
        $._unresolved_series,
        alias($._unresolved_sequence, $.pp_tokens),
        seq(optional($._unresolved_prefix), $.designation, $.initializer),
        seq(
          optional($._before_section),
          alias($._listed_initializer, $.initializer),
        ),
        alias($._split_value, $.pp_tokens),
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
          alias($._unresolved_sequence, $.pp_tokens),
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
        prec.dynamic(-preprocessingFallback, $._definition_head),
        seq(
          declarationSpecifiers($),
          field("declarator", alias($._old_function_declarator, $.declarator)),
        ),
      ),
    declaration_list: ($) =>
      repeat1(
        choice(
          alias($._old_declaration, $.declaration),
          groupRef($, "old_declarations", "if_section"),
        ),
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
        seq(
          optional($._before_section),
          choice(
            unresolvedItem($),
            $.declaration,
            $.declaration_or_expression_statement,
            $._statement,
          ),
        ),
        seq(groupRef($, "block", "if_section"), optional(declaratorTail($))),
        prec.dynamic(
          -3 * preprocessingFallback,
          seq(
            $._before_section,
            fragmentTokens($),
            alias($._detached_body, $.pp_tokens),
            groupRef($, "block", "if_section"),
          ),
        ),
        prec.dynamic(
          -3 * preprocessingFallback,
          seq(
            groupRef($, "block", "if_section"),
            $._statement,
            alias($._else_fragment, $.pp_tokens),
          ),
        ),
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
      choice(
        $._closed_statement,
        unresolvedItem($),
        groupRef($, "statement", "if_section"),
      ),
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
                  field("initializer", $.declaration_or_expression),
                  p($, ";"),
                ),
                seq(optional(field("initializer", $._expression)), p($, ";")),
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
      ),
    _if_header_c: ($) => seq(kw($, "if"), $._parenthesized_condition),
    _jump: ($) =>
      choice(
        seq(kw($, "goto"), field("label", $.identifier)),
        kw($, "continue"),
        kw($, "break"),
        seq(kw($, "return"), optional(field("value", $._expression))),
      ),
    jump_statement: ($) => seq($._jump, p($, ";")),
    expression_statement: ($) => seq(optional($._expression), p($, ";")),
    _expression: ($) =>
      choice(
        seq(optional($._before_section), $._assignment),
        $.comma_expression,
        ownedSection($, "expression"),
        alias($._split_value, $.pp_tokens),
        prec.dynamic(
          -3 * preprocessingFallback,
          alias($._split_only, $.pp_tokens),
        ),
      ),
    comma_expression: ($) => binary($._expression, p($, ","), $._assignment),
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
    _split_only: ($) => groupRef($, "split", "if_section"),
    ...binaryRules(),
    _cast: ($) => choice($._unary, $.cast_expression, $.cast_or_expression),
    cast_expression: ($) =>
      seq(parenthesizedType($), field("operand", $._cast)),
    _unary: ($) => choice($._postfix, $.unary_expression),
    unary_expression: ($) =>
      choice(
        seq(
          field("operator", oneOf($, ["++", "--"])),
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
    _postfix: ($) =>
      choice(
        alias($._named_value, $.primary_expression),
        $.primary_expression,
        seq($.postfix_expression, $._atom_end),
        seq(alias($._expression_pp_tokens, $.pp_tokens), $._atom_end),
        prec.dynamic(-decisive, alias($._unresolved_sequence, $.pp_tokens)),
      ),
    _named_value: ($) => $.identifier,
    ...preprocessingFallbackRules(),
    _pp_pragma_tokens: ($) =>
      prec.dynamic(
        1,
        seq(alias($._pp_pragma_name, $.preprocessing_token), $.pp_group),
      ),
    _pp_pragma_name: ($) => alias($._kw__Pragma, $.identifier),
    _invalid_pp_number: ($) => seq($._raw_number_head, $._raw_number_tail),
    _access_suffix: ($) =>
      choice(
        seq(
          field("operator", oneOf($, [".", "->"])),
          field("member", $.identifier),
        ),
        seq(p($, "["), field("index", $._expression), p($, "]")),
      ),
    _call_suffix: ($) =>
      parens(
        $,
        seq(
          $._call_start,
          optional(field("arguments", $.argument_expression_list)),
        ),
      ),
    _postfix_suffix: ($) =>
      choice(
        $._access_suffix,
        $._call_suffix,
        field("operator", oneOf($, ["++", "--"])),
      ),
    postfix_expression: ($) =>
      choice(
        prec(
          1,
          seq(
            field("base", alias($._named_value, $.primary_expression)),
            $._call_suffix,
          ),
        ),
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
        $._simple_escape,
        seq(
          $.escape_prefix,
          repeat($.line_splice),
          field("digits", $.escape_digits),
        ),
      ),
    character_constant: ($) => sourceAtom($, $._source_char),
    _source_char: ($) => quotedCharacter($, $._character_body),
    _character_body: ($) => characterBody($, $.character_content),
    character_content: ($) => prec.right(repeat1($._literal_text)),
    string_literal: ($) => sourceAtom($, $._source_string),
    _source_string: ($) =>
      seq(
        optional(literalPrefix($)),
        quotedString($, optional($._string_body)),
      ),
    _string_body: ($) => repeat1(stringPart($, $.string_content)),
    string_content: ($) => prec.right(repeat1($._literal_text)),
    primary_expression: ($) =>
      choice(
        $.integer_constant,
        $.floating_constant,
        $.character_constant,
        repeat1($.string_literal),
        parens($, $._expression),
        seq($.generic_selection, $._atom_end),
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
              separated($.identifier, punctuator($, ",")),
              optional(seq(punctuator($, ","), p($, "..."))),
            ),
          ),
        ),
        p($, ")"),
      ),
    _file_string: ($) => quotedString($, optional($._string_body)),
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
        alias($._pp_parentheses, $.pp_group),
        $.identifier,
        alias($._pp_constant, $.pp_number),
        $.character_constant,
        alias($._pp_unary_expression, $.unary_expression),
      ),
    _pp_parentheses: ($) => parens($, $._pp_expression),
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
    _pp_condition_tokens: ($) => repeat1($._pp_part),
    stringification: ($) =>
      seq(
        field("operator", p($, "#")),
        field("parameter", alias($._stringified_identifier, $.identifier)),
      ),
    _stringified_identifier: ($) =>
      choice(
        alias($._stringified_parameter, $.macro_parameter_reference),
        alias($._escaped_stringified, $.macro_parameter_reference),
      ),
    replacement_list: ($) => repeat1($._pp_part),
    _pp_part: ($) =>
      choice(
        $.stringification,
        alias($._paste_operator, $.token_paste_operator),
        prec.dynamic(1, $.defined_expression),
        $.pp_group,
        alias($._grouped_token, $.preprocessing_token),
      ),
    pp_group: ($) =>
      choice(
        ...delimiters.map(([open, close]) =>
          seq(punctuator($, open), repeat($._pp_part), punctuator($, close)),
        ),
      ),
    _grouped_token: ($) =>
      choice(
        $._pp_pragma_name,
        $._pp_atom,
        ...Object.entries(punctuators).map(([key, text]) =>
          brackets.has(text)
            ? alias($[`_unpaired_${key}`], text)
            : punctuator($, text),
        ),
      ),

    pp_tokens: ($) => repeat1($.preprocessing_token),
    preprocessing_token: ($) =>
      choice(
        $._pp_atom,
        ...Object.values(punctuators).map((text) => punctuator($, text)),
      ),
    _pp_atom: ($) =>
      choice(
        prec(-1, $.header_name),
        alias($._pp_constant, $.pp_number),
        alias($._invalid_pp_number, $.pp_number),
        alias($._defined, $.identifier),
        $.identifier,
        alias($._parameter_reference, $.identifier),
        $.pp_number,
        $.character_constant,
        $.string_literal,
        $.other_preprocessing_token,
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
    ...conditionalRules("external", ($) =>
      seq(
        repeat($._external_item),
        optional(
          choice(fragmentTokens($), alias($._detached_body, $.pp_tokens)),
        ),
      ),
    ),
    ...conditionalRules("headers", ($) =>
      seq(fragmentTokens($), repeat1($.declaration)),
    ),
    ...conditionalRules("bodies", ($) =>
      choice(p($, ";"), alias($._detached_body, $.pp_tokens)),
    ),
    _else_fragment: ($) => ppAtom($, $._else_token),
    _else_token: ($) => alias($._kw_else, $.identifier),
    if_section: ($) => seq($._transparent_start, sectionBody($, "")),
    _directive_group: ($) => seq($._directive_group_start, sectionBody($, "")),
    ...branchRules("", ($) => repeat(controlDirective($))),
    ...conditionalRules("statement", ($) =>
      optional(
        choice(
          $._body,
          fragmentTokens($),
          prec.dynamic(
            -preprocessingFallback,
            seq($._statement, alias($._else_fragment, $.pp_tokens), $._body),
          ),
        ),
      ),
    ),
    ...conditionalRules("initializer", ($) =>
      optional(choice($.initializer, fragmentTokens($))),
    ),
    ...conditionalRules("type", ($) => optional(typeName($))),
    ...conditionalRules("constant", ($) => optional($.constant_expression)),
    ...conditionalRules("assignment", ($) =>
      optional(conditionalValue($, "assignment", $._assignment)),
    ),
    ...conditionalRules("expression", ($) => optional($._expression)),
    ...conditionalOperandRules("alignment_operand", "constant_expression"),
    ...conditionalOperandRules("sizeof_operand", "_expression"),
    ...repeatedRules("old_declarations", ($) =>
      alias($._old_declaration, $.declaration),
    ),
    ...conditionalRules("block", ($) =>
      seq(
        optional(alias($._else_fragment, $.pp_tokens)),
        repeat($._block_item),
        optional(fragmentTokens($)),
      ),
    ),
    ...conditionalRules("member", ($) =>
      seq(repeat($._member_item), optional(fragmentTokens($))),
    ),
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
