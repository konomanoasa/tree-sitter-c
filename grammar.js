import tokens from "./src/tokens.json" with { type: "json" };

const { categories, directives, keywords, punctuators, typeArgumentMacros } =
  tokens;
const externals = [
  ...categories,
  ...typeArgumentMacros.map((word) => `_lib_${word}`),
  ...directives.map((word) => `_pp_${word}`),
  ...keywords.map((word) => `_kw_${word}`),
  ...Object.keys(punctuators).map((name) => `_p_${name}`),
];

const delimiters = [
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
];
const brackets = new Set(delimiters.flat());
const argumentDelimiters = ["(", ")", ","];
const macroArgumentPunctuators = Object.values(punctuators).filter(
  (text) => !argumentDelimiters.includes(text),
);
const punctuationNames = new Map(
  Object.entries(punctuators).map(([name, text]) => [text, name]),
);
const punctuator = ($, text) =>
  alias($[`_p_${punctuationNames.get(text)}`], text);
const p = ($, text) => {
  const token = punctuator($, text);
  if (text === ",") return choice(token, $.macro_argument_separator);
  return text === "("
    ? choice(token, alias($._identifier_list_open, "("))
    : token;
};
const kw = ($, text) => alias($[`_kw_${text}`], text);
const pp = ($, text) => alias($[`_pp_${text}`], text);
const pragmaOperator = ($, start) =>
  seq(
    alias(start, "_Pragma"),
    alias($._p_lparen, "("),
    $.string_literal,
    alias($._pragma_close, ")"),
  );
const branchHash = ($) => alias($._branch_hash, "#");
const separated = (item, separator) => seq(item, repeat(seq(separator, item)));

const oneOf = ($, spellings) => choice(...spellings.map((text) => p($, text)));
const binary = (left, operator, right) =>
  seq(field("left", left), field("operator", operator), field("right", right));

const groupRef = ($, context, name) =>
  context ? alias($[`_${context}_${name}`], $[name]) : $[name];
const controlDirective = ($) =>
  choice(
    alias($._structural_control_line, $.control_line),
    alias($._structural_non_directive, $.non_directive),
  );

function sectionBody($, context) {
  return seq(
    groupRef($, context, "if_group"),
    repeat(groupRef($, context, "elif_group")),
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
  const name = (base) => (context ? `_${context}_${base}` : base);
  const body = ($) => seq(branch($), optional($._branch_trivia_end));
  return {
    [name("if_group")]: ($) => seq($._if_header, body($)),
    [name("elif_group")]: ($) => seq($._elif_header, body($)),
    [name("else_group")]: ($) => seq($._else_header, body($)),
  };
}

function pathGroupRules(state, content, { states, skipped, context }) {
  const name = context(state);
  const group = ($, part, kind) => groupRef($, context(part), kind);
  const branches = ($, part) => $[`_${context(part)}_branches`];
  const joined = ($, kind) =>
    states.flatMap((left) =>
      states
        .filter((right) => (left | right) === state)
        .map((right) => seq(branches($, left), group($, right, kind))),
    );
  return {
    ...branchRules(name, ($) =>
      state === skipped ? optional(content($)) : content($),
    ),
    [`_${name}_branches`]: ($) =>
      choice(group($, state, "if_group"), ...joined($, "elif_group")),
    [`_${name}_if_section`]: ($) =>
      seq(
        $._structural_start,
        choice(
          ...states
            .filter((left) => (left | skipped) === state)
            .map((left) => branches($, left)),
          ...joined($, "else_group"),
        ),
        $.endif_line,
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
const macroInvocation = 10 * extraTypeName;

const typedefPaths = { none: 1, all: 2, mixed: 3 };
const typePaths = { none: 4, all: 8, mixed: 12 };
const plainPaths = typedefPaths.none | typePaths.none;

function specifierGrammar(base, items, itemPrecedence = 0) {
  const followedBy = (left, right) =>
    (left & right & plainPaths) | ((left | right) & ~plainPaths);
  const reached = new Set(Object.keys(items).map(Number));
  for (const left of reached)
    for (const right of reached)
      reached.add(left | right).add(followedBy(left, right));
  const states = [...reached];
  const context = (state) => `${base}_${state}`;
  const span = ($, state) => $[`_${context(state)}`];
  const section = ($, state) => ownedSection($, context(state));
  const unit = ($, state, left = 0) => {
    const before = left ? [span($, left)] : [];
    const typed = (left & typePaths.mixed) === typePaths.all;
    const item = items[state]?.($, typed);
    return choice(
      ...(item ? [prec(itemPrecedence, seq(...before, item))] : []),
      seq(...before, section($, state)),
    );
  };
  const emptyGroup = ($) => $[`_${context(plainPaths)}_if_group`];
  const rules = {};
  for (const state of states) {
    rules[`_${context(state)}`] = ($) =>
      choice(
        unit($, state),
        ...states.flatMap((left) =>
          states
            .filter((right) => followedBy(left, right) === state)
            .map((right) => unit($, right, left)),
        ),
      );
    Object.assign(
      rules,
      pathGroupRules(state, ($) => span($, state), {
        states,
        skipped: plainPaths,
        context,
      }),
    );
  }
  return {
    rules,
    span,
    section,
    emptyGroup,
    list: ($, wrap = (list) => list, { typedef = 0, type = 0 } = {}) =>
      choice(
        ...states
          .filter(
            (state) =>
              (!typedef || (state & typedefPaths.mixed) === typedef) &&
              (!type || (state & typePaths.mixed) === type),
          )
          .map((state) => {
            const list = wrap(span($, state));
            return state & typePaths.all ? list : prec.dynamic(-decisive, list);
          }),
      ),
    ends: ($, node, ...alternatives) =>
      states.flatMap((left) => [
        [
          node,
          ...(left === plainPaths ? alternatives : []),
          ...Array.from(
            new Set(states.map((right) => followedBy(left, right))),
            (state) => span($, state),
          ),
        ],
        [node, $[`_${context(left)}_if_group`]],
      ]),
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
const specifierPaths = specifierGrammar(
  "specifiers",
  {
    [plainPaths]: ($) => $._specifiers_modifier,
    [typedefPaths.none | typePaths.all]: typeSpecifier,
    [typedefPaths.all | typePaths.none]: ($) =>
      alias($._typedef_storage, $.storage_class_specifier),
  },
  1,
);
const qualifierPaths = specifierGrammar("specifier_qualifiers", {
  [plainPaths]: ($) => choice($.type_qualifier, $.alignment_specifier),
  [typedefPaths.none | typePaths.all]: typeSpecifier,
});
const partlyTyped = typedefPaths.none | typePaths.mixed;

const typedefRoles = {
  all: "type_definition",
  mixed: "name_or_type_definition",
};
const initRoles = ["parameter", ...Object.values(typedefRoles)];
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
      const commas = repeat1(p($, ","));
      const span = alias($[`_${list}`], $.parameter_identifiers);
      return choice(commas, seq(optional(commas), span, optional(commas)));
    },
    [`_${list}`]: ($) => {
      const unit = choice(item($), groupRef($, list, "if_section"));
      return choice(unit, seq($[`_${list}`], repeat(p($, ",")), unit));
    },
  };
}

function listGrammar(name, options) {
  const {
    node: output,
    item: entry,
    root = output,
    braced = false,
    required = braced,
    variadic = false,
  } = options;
  const item = 1;
  const comma = 2;
  const end = 4;
  const ellipsis = variadic ? 8 : 0;
  const initial = item | (required ? 0 : end);
  const afterItem = comma | end;
  const afterComma = item | ellipsis | (braced ? end : 0);
  const reachableSets = (from) => {
    const states = new Set([from]);
    for (const state of states) {
      states.add(state & item ? afterItem : 0);
      states.add(state & comma ? afterComma : 0);
      if (variadic) states.add(state & ellipsis ? end : 0);
      for (const other of states) states.add(state | other);
    }
    return [...states];
  };
  const states = reachableSets(initial);
  const transitions = Object.fromEntries(
    states.map((state) => [state, reachableSets(state)]),
  );
  const context = (from, to) => `${name}_${from}_${to}`;
  const span = ($, from, to) => $[`_${context(from, to)}`];
  const node = ($, from, to) => alias(span($, from, to), $[output]);
  const group = ($, kind, from, to) => groupRef($, context(from, to), kind);
  const gaps = ($, from) => [
    { tokens: [], state: from },
    { tokens: [p($, ",")], state: from & comma ? afterComma : 0 },
    { tokens: [$._repeated_list_commas], state: 0 },
  ];
  const unit = ($, from, to, adjacent = false) => {
    const section = group($, "if_section", from, to);
    if ((from & item ? afterItem : 0) !== to) return section;
    return choice(
      section,
      adjacent && !to ? prec.dynamic(-decisive, entry($)) : entry($),
    );
  };
  const fragment = ($, from, to) => {
    const paths = [];
    for (const left of gaps($, from)) {
      if (left.tokens.length && left.state === to) paths.push(...left.tokens);
      for (const middle of transitions[left.state]) {
        const list = node($, left.state, middle);
        for (const right of gaps($, middle))
          if (right.state === to)
            paths.push(seq(...left.tokens, list, ...right.tokens));
      }
    }
    return choice(...paths);
  };
  const variadicTail = ($, from, to) => {
    const staying = (state) => group($, "if_section", state, state);
    const invalidItem = choice(entry($), p($, ","), p($, "..."));
    const dead = repeat(choice(staying(0), invalidItem));
    if (!from) return dead;
    const complete = repeat(staying(end));
    return to === end
      ? complete
      : seq(
          complete,
          choice(group($, "if_section", end, 0), invalidItem),
          dead,
        );
  };
  const body = ($, from, to) => {
    const part = (middle) => $[`_${context(from, middle)}_fragment`];
    const paths = [part(to)];
    if (to === end || !to) {
      for (const middle of transitions[from]) {
        const post = middle & ellipsis ? end : 0;
        if (to && !post) continue;
        const prefix = part(middle);
        paths.push(
          seq(
            from === middle ? optional(prefix) : prefix,
            $[`_variadic_${post}_${to}`],
          ),
        );
      }
    }
    return choice(...paths);
  };
  const rules = {};
  if (!braced)
    rules[root] = ($) =>
      choice(
        ...states
          .filter((to) => to & end)
          .map((to) =>
            variadic
              ? $[`_${context(initial, to)}_body`]
              : span($, initial, to),
          ),
      );
  if (variadic) {
    for (const [from, to] of [
      [end, end],
      [end, 0],
      [0, 0],
    ])
      rules[`_variadic_${from}_${to}`] = ($) =>
        seq(
          p($, "..."),
          variadicTail($, from, to),
          optional($._ellipsis_trivia_end),
        );
  }
  for (const from of states) {
    const ends = transitions[from];
    for (const to of ends) {
      const path = context(from, to);
      if (variadic) rules[`_${path}_fragment`] = ($) => fragment($, from, to);
      rules[`_${path}_body`] = ($) =>
        variadic ? body($, from, to) : fragment($, from, to);
      rules[`_${path}`] = ($) => {
        const paths = [];
        for (const middle of ends)
          for (const gap of gaps($, middle)) {
            if (transitions[gap.state].includes(to))
              paths.push(
                seq(
                  span($, from, middle),
                  ...gap.tokens,
                  unit($, gap.state, to, !gap.tokens.length),
                ),
              );
          }
        return choice(unit($, from, to), ...paths);
      };
      Object.assign(
        rules,
        pathGroupRules(to, ($) => $[`_${path}_body`], {
          states: ends,
          skipped: from,
          context: (end) => context(from, end),
        }),
      );
    }
  }
  return {
    rules,
    emptyGroups: ($) =>
      states.map((state) => $[`_${context(state, state)}_if_group`]),
    braces: ($, label) =>
      seq(
        p($, "{"),
        choice(
          ...states
            .filter((to) => to & (comma | end))
            .map((to) => {
              const list = node($, initial, to);
              return seq(
                label ? field(label, list) : list,
                ...(to & comma ? [optional(p($, ","))] : []),
              );
            }),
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
      root: "parameter_type_list",
      variadic: true,
    },
    arguments: { node: "argument_expression_list", item: ($) => $._assignment },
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
      required: true,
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
const declaratorQualifier = ($) =>
  alias($._declarator_qualifier, $.type_qualifier);
const specifierNode = ($, rule) =>
  field("specifiers", alias(rule, $.declaration_specifiers));
const declarationSpecifiers = ($, paths) =>
  specifierPaths.list($, (list) => specifierNode($, list), paths);
const initDeclarator = ($, name) =>
  seq(
    field("declarator", name),
    optional(seq(p($, "="), field("initializer", $.initializer))),
  );
const parens = ($, item) => seq(p($, "("), item, p($, ")"));
const parenthesizedType = ($) =>
  seq(alias($._type_open, "("), field("type", $.type_name), p($, ")"));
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
        $.type_name,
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
    optional($._string_body),
    alias($._literal_close, '"'),
  );

const preprocessingCall = ($) =>
  seq(
    field("name", $.identifier),
    punctuator($, "("),
    optional(field("arguments", $.macro_argument_list)),
    punctuator($, ")"),
  );

function macroCandidate($, start) {
  return prec.dynamic(
    -macroInvocation,
    seq(
      field("name", $._named_value),
      p($, "("),
      start,
      optional(field("arguments", $.macro_argument_list)),
      alias($._candidate_close, ")"),
    ),
  );
}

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
      seq(optional($.type_qualifier_list), optional($._assignment)),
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
          field("argument", choice($.header_name, $.pp_tokens)),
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
    ...specifierPaths.ends(
      $,
      $.parameter_declaration,
      $._conditional_type_specifiers,
    ),
    [specifierPaths.span($, partlyTyped), $._conditional_type_specifiers],
    [$.init_declarator, $._definition_head],
    ...["declarators", ...initRoles.map(roleList)].map((name) => [
      specifierPaths.emptyGroup($),
      lists[name].emptyGroups($)[0],
    ]),
    ...["member", ...initRoles].map((role) => [
      $[`_${role}_declarator`],
      $[`_${role}_direct_declarator`],
    ]),
    ...initRoles.map((role) => [
      $.typedef_name,
      $[`_${role}_direct_declarator`],
    ]),
    ...Object.values(typedefRoles).flatMap((role) => {
      const direct = $[`_${role}_direct_declarator`];
      return [
        [direct, $._variable_name_direct],
        [direct, $._function_name_direct],
        [direct, $._variable_name_direct, $._function_name_direct],
        [$.typedef_name, direct, $._variable_name_direct],
        [$.typedef_name, direct, $._function_name_direct],
      ];
    }),
    [$.direct_declarator, $._derived_direct],
    [$.typedef_name, $._variable_name_direct],
    [$.typedef_name, $._function_name_direct],
    [$._variable_name_direct, $._function_name_direct],
    [$._parameter_declarator, $.abstract_declarator],
    [$._untyped_parameter_declarator, $.abstract_declarator],
    ...["", "_body", "_if_group"].map((part) => [
      $[`_old_parameters${part}`],
      $[`_identifiers${part}`],
    ]),
    [$._pp_call, $._pp_atom],
    [$.defined_expression, $._pp_atom],
    [$.stdc_pragma, $._pp_atom],
    [$.macro_parenthesized_tokens, $._pp_condition_delimiter],
    [$.unary_expression, $.postfix_expression],
    ...lists.parameters
      .emptyGroups($)
      .map((group) => [specifierPaths.emptyGroup($), group]),
    ...lists.associations
      .emptyGroups($)
      .map((group) => [qualifierPaths.emptyGroup($), group]),
    [$.and_expression, $.exclusive_or_expression],
    [$.additive_expression, $.shift_expression],
    [$.multiplicative_expression, $.additive_expression],
    [$.primary_expression],
    [$.and_expression, $._exclusive_or],
    [$.additive_expression, $._shift],
    [$._unary, $.postfix_expression],
    [$.multiplicative_expression, $._additive],
    [$.struct_declarator],
    ...typeArgumentMacros.map((name) => [$.identifier, $[`_${name}_callee`]]),
    [$._postfix_cast_operand, $.cast_or_expression],
    [$._expression_if_group, $._sizeof_operand_if_group],
    [$._type_argument_if_group, qualifierPaths.emptyGroup($)],
    [
      $._expression_if_group,
      $._sizeof_operand_if_group,
      qualifierPaths.emptyGroup($),
    ],
    [$._alignment_operand_if_group, qualifierPaths.emptyGroup($)],
    [
      $._parameter_declarator_group,
      $.typedef_name,
      $._parameter_direct_declarator,
    ],
    [$._nested_name_group, $.typedef_name],
    [$._shared_function, $._shared_abstract_group],
    [$._shared_function, $._shared_empty_group],
    [$._shared_declarator_suffix, $.type_or_expression],
    [$.type_or_expression, $.typedef_name],
    [$.declarator_or_expression, $.type_or_expression],
    [$.declaration_or_expression, $.typedef_name, $._named_value],
    [$.type_or_expression, $.typedef_name, $._named_value],
    [$.typedef_name, $._named_value],
    ...qualifierPaths.ends($, $.specifier_qualifier_list),
    [$.type_qualifier_list],
    [$.pointer],
    [$._external_if_group, specifierPaths.emptyGroup($)],
    [specifierPaths.emptyGroup($), $._old_declarations_if_group],
    [qualifierPaths.emptyGroup($), $._member_if_group],
    [$._statement_if_group, $._expression_if_group],
    [$._expression_if_group, specifierPaths.emptyGroup($)],
    [$._expression_if_group, specifierPaths.emptyGroup($), $._block_if_group],
  ],

  rules: {
    translation_unit: ($) => repeat($._external_item),
    identifier: ($) =>
      choice(
        $._identifier,
        $.macro_parameter_reference,
        ...typeArgumentMacros.map((name) => $[`_lib_${name}`]),
      ),
    ...typeDependentRules(),
    ...numberRules(),
    _unmatchable: () => token(seq(/[\s\S]/, /[^\s\S]/)),
    _external_item: ($) =>
      choice(
        $.external_declaration,
        seq(
          alias($._external_candidate, $.macro_invocation_candidate),
          optional(p($, ";")),
        ),
        groupRef($, "external", "if_section"),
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
          declarationSpecifiers($, { typedef: typedefPaths.none }),
          field("declarators", $.init_declarator_list),
        ),
        ...Object.entries(typedefRoles).map(([paths, role]) =>
          seq(
            declarationSpecifiers($, { typedef: typedefPaths[paths] }),
            field("declarators", roleDeclarators($, role)),
          ),
        ),
      ),
    ...specifierPaths.rules,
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
      repeat1(
        choice(
          prec.dynamic(1, declaratorQualifier($)),
          ownedSection($, "qualifiers"),
        ),
      ),
    function_specifier: ($) => keywordChoice($, "inline", "_Noreturn"),
    alignment_specifier: ($) =>
      seq(
        kw($, "_Alignas"),
        choice(
          seq(alias($._type_open, "("), $.type_name, p($, ")")),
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
      seq(kw($, "_Atomic"), alias($._atomic_open, "("), $.type_name, p($, ")")),
    struct_or_union_specifier: ($) =>
      seq(
        keywordChoice($, "struct", "union"),
        choice(
          field("tag", $.identifier),
          seq(
            optional(field("tag", $.identifier)),
            p($, "{"),
            $.struct_declaration_list,
            p($, "}"),
          ),
        ),
      ),
    struct_declaration_list: ($) =>
      repeat1(
        choice(
          $.struct_declaration,
          groupRef($, "member", "if_section"),
          alias($._directive_group, $.if_section),
          controlDirective($),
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
      seq(
        kw($, "enum"),
        choice(
          field("tag", $.identifier),
          seq(
            optional(field("tag", $.identifier)),
            lists.enumerators.braces($),
          ),
        ),
      ),
    enumerator: ($) =>
      seq(
        field("name", $.identifier),
        optional(seq(p($, "="), field("value", $.constant_expression))),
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
          arraySuffix($, false),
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
    _declarator_suffix: ($) =>
      choice(arraySuffix($, false), $._function_suffix),
    _named_or_abstract_suffix: ($) =>
      choice(arraySuffix($, true), $._function_suffix),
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
        seq(
          specifierNode($, $._conditional_type_specifiers),
          $.parameter_name_or_typedef,
        ),
        ...Object.values(typePaths).map((type) =>
          seq(
            declarationSpecifiers($, { type }),
            optional(
              field(
                "declarator",
                choice(
                  prec.dynamic(
                    -1,
                    type === typePaths.none
                      ? alias($._untyped_parameter_declarator, $.declarator)
                      : roleNode($, "parameter", "declarator"),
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
    _conditional_type_specifiers: ($) => {
      const { span, section } = specifierPaths;
      const type = prec.dynamic(2, section($, partlyTyped));
      return choice(
        seq(optional(span($, plainPaths)), type),
        seq(
          $._conditional_type_specifiers,
          choice($._specifiers_modifier, section($, plainPaths), type),
        ),
      );
    },
    parameter_name_or_typedef: ($) =>
      seq($.identifier, optional($._parameter_suffixes)),
    abstract_declarator: ($) =>
      choice($.pointer, seq(optional($.pointer), $.direct_abstract_declarator)),
    direct_abstract_declarator: ($) =>
      choice(
        parens($, $.abstract_declarator),
        seq(
          optional($.direct_abstract_declarator),
          choice(
            arraySuffix($, true),
            parens($, optional(field("parameters", $.parameter_type_list))),
          ),
        ),
      ),
    type_name: ($) =>
      seq($.specifier_qualifier_list, optional($.abstract_declarator)),
    specifier_qualifier_list: ($) => qualifierPaths.list($),
    ...qualifierPaths.rules,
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
        prec.dynamic(-macroInvocation, $._definition_head),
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
      choice($._assignment, $.comma_expression, ownedSection($, "expression")),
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
    constant_expression: ($) => $._conditional,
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
        $.postfix_expression,
        $.macro_invocation_candidate,
      ),
    _named_value: ($) => $.identifier,
    macro_invocation_candidate: ($) => macroCandidate($, $._candidate_start),
    _external_candidate: ($) => macroCandidate($, $._external_candidate_start),
    macro_argument_list: ($) =>
      choice(
        $.macro_argument,
        seq(
          optional($.macro_argument),
          repeat1(seq(punctuator($, ","), optional($.macro_argument))),
        ),
      ),
    macro_argument: ($) => repeat1($._macro_argument_part),
    _macro_argument_part: ($) =>
      choice($._macro_structure, $._pp_argument_part),
    _pp_argument_part: ($) =>
      choice(
        prec.dynamic(1, $.defined_expression),
        $.macro_parenthesized_tokens,
        alias($._macro_argument_token, $.preprocessing_token),
      ),
    _macro_argument_token: ($) =>
      choice($._pp_atom, oneOf($, macroArgumentPunctuators)),
    macro_parenthesized_tokens: ($) =>
      seq(
        punctuator($, "("),
        repeat(
          choice(
            $._macro_argument_part,
            alias($._nested_comma, $.preprocessing_token),
          ),
        ),
        punctuator($, ")"),
      ),
    _nested_comma: ($) => punctuator($, ","),
    _macro_call: ($) => prec(1, preprocessingCall($)),
    _macro_structure: ($) =>
      choice(
        alias($._macro_call, $.macro_invocation_candidate),
        $.stringification,
        alias($._paste_operator, $.token_paste_operator),
        alias($._macro_pragma, $.pragma_operator),
      ),
    _invalid_macro_number: ($) => seq($._raw_number_head, $._raw_number_tail),
    ...Object.fromEntries(
      typeArgumentMacros.map((name) => [
        `_${name}_callee`,
        ($) => prec.dynamic(decisive, alias($[`_lib_${name}`], $.identifier)),
      ]),
    ),
    _type_argument: ($) =>
      choice(
        $.type_name,
        $.type_or_expression,
        groupRef($, "type_argument", "if_section"),
      ),
    _alignof_arguments: ($) => $._type_argument,
    _va_arg_arguments: ($) => seq($._assignment, p($, ","), $._type_argument),
    _offsetof_arguments: ($) =>
      choice(
        seq($.type_name, p($, ","), $.member_designator),
        seq(
          choice(
            $.type_or_expression,
            groupRef($, "type_argument", "if_section"),
          ),
          p($, ","),
          $.member_designator_or_expression,
        ),
      ),
    member_designator: ($) =>
      seq(field("member", $.identifier), repeat($._member_designator_suffix)),
    member_designator_or_expression: ($) =>
      seq($.identifier, repeat($._member_designator_suffix)),
    _member_designator_suffix: ($) =>
      choice(
        seq(
          field("operator", oneOf($, [".", "->"])),
          field("member", $.identifier),
        ),
        seq(p($, "["), field("index", $._expression), p($, "]")),
      ),
    macro_argument_separator: ($) => alias($._split_comma, ","),
    _split_call: ($) => seq(p($, "("), $._split_call_start, $._split_call_body),
    _split_call_body: ($) =>
      choice(
        seq(
          $._split_arguments,
          field(
            "arguments",
            alias($.argument_expression_list, $.call_or_macro_argument_list),
          ),
          p($, ")"),
        ),
        ...[0, 1].map((bit) =>
          seq(
            $[`_save_scope_${bit}`],
            $._split_call_body,
            $[`_restore_scope_${bit}`],
          ),
        ),
      ),
    _call_suffix: ($) =>
      choice(
        $._split_call,
        parens(
          $,
          seq(
            $._call_start,
            optional(field("arguments", $.argument_expression_list)),
          ),
        ),
      ),
    _postfix_suffix: ($) =>
      choice(
        $._member_designator_suffix,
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
        ...typeArgumentMacros.map((name) =>
          seq(
            field("base", alias($[`_${name}_callee`], $.primary_expression)),
            parens(
              $,
              field(
                "arguments",
                alias($[`_${name}_arguments`], $.argument_expression_list),
              ),
            ),
          ),
        ),
        seq(parenthesizedType($), lists.initializers.braces($, "initializer")),
      ),
    character_constant: ($) =>
      seq(
        optional(literalPrefix($)),
        alias($._character_open, "'"),
        $._character_body,
        alias($._literal_close, "'"),
      ),
    _character_body: ($) => {
      const unit = choice($.character_content, $.escape_sequence);
      return seq(
        repeat($.line_splice),
        unit,
        repeat(choice(unit, $.line_splice)),
      );
    },
    character_content: ($) => prec.right(repeat1($._literal_text)),
    string_literal: ($) => seq(optional(literalPrefix($)), quotedString($)),
    _string_body: ($) =>
      repeat1(choice($.string_content, $.escape_sequence, $.line_splice)),
    string_content: ($) => prec.right(repeat1($._literal_text)),
    primary_expression: ($) =>
      choice(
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
          seq(field("control", $._assignment), p($, ","), $.generic_assoc_list),
        ),
      ),
    generic_association: ($) =>
      seq(
        choice(field("type", $.type_name), kw($, "default")),
        p($, ":"),
        field("value", $._assignment),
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
    _file_string: quotedString,
    stdc_pragma: ($) =>
      prec.dynamic(
        1,
        seq(
          alias($._stdc, "STDC"),
          field("name", alias($._stdc_option, $.identifier)),
          field("setting", alias($._stdc_switch, $.identifier)),
        ),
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
    _pp_call: preprocessingCall,
    _pp_unary: ($) =>
      choice(
        $.defined_expression,
        alias($._pp_call, $.macro_invocation_candidate),
        alias($._pp_parentheses, $.primary_expression),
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
    _pp_condition_tokens: ($) =>
      repeat1(
        choice(
          $._pp_argument_part,
          prec.dynamic(1, alias($._pp_call, $.macro_invocation_candidate)),
          alias($._pp_condition_delimiter, $.preprocessing_token),
        ),
      ),
    _pp_condition_delimiter: ($) =>
      prec.dynamic(
        -1,
        choice(...argumentDelimiters.map((text) => punctuator($, text))),
      ),
    stringification: ($) =>
      seq(
        field("operator", p($, "#")),
        field("parameter", alias($._stringified_identifier, $.identifier)),
      ),
    _stringified_identifier: ($) =>
      alias($._stringified_parameter, $.macro_parameter_reference),
    replacement_list: ($) => repeat1($._replacement_part),
    _replacement_part: ($) =>
      choice(
        $._macro_structure,
        $.replacement_group,
        alias($._replacement_token, $.preprocessing_token),
      ),
    replacement_group: ($) =>
      choice(
        ...delimiters.map(([open, close]) =>
          seq(
            punctuator($, open),
            repeat($._replacement_part),
            punctuator($, close),
          ),
        ),
      ),
    _replacement_token: ($) =>
      choice(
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
        alias($._invalid_macro_number, $.pp_number),
        ...[$._defined, $._stdc, $._stdc_option, $._stdc_switch].map((token) =>
          alias(token, $.identifier),
        ),
        $.identifier,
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
        $._directive_end,
      ),
    _elif_header: ($) =>
      seq(branchHash($), pp($, "elif"), $._condition, $._directive_end),
    _else_header: ($) => seq(branchHash($), pp($, "else"), $._directive_end),
    ...conditionalRules("external", ($) => repeat($._external_item)),
    if_section: ($) => seq($._transparent_start, sectionBody($, "")),
    _directive_group: ($) => seq($._directive_group_start, sectionBody($, "")),
    ...branchRules("", ($) => repeat(controlDirective($))),
    ...conditionalRules("statement", ($) => optional($._body)),
    ...conditionalRules("initializer", ($) => optional($.initializer)),
    ...conditionalRules("expression", ($) => optional($._expression)),
    ...conditionalOperandRules("alignment_operand", "constant_expression"),
    ...conditionalOperandRules("sizeof_operand", "_expression"),
    ...conditionalOperandRules("type_argument", "_assignment"),
    ...repeatedRules("qualifiers", declaratorQualifier),
    ...repeatedRules("old_declarations", ($) =>
      alias($._old_declaration, $.declaration),
    ),
    ...conditionalRules("block", ($) => repeat($._block_item)),
    ...repeatedRules("member", ($) => $.struct_declaration),
    _repeated_list_commas: ($) => seq(p($, ","), repeat1(p($, ","))),
    ...Object.assign({}, ...Object.values(lists).map(({ rules }) => rules)),
    endif_line: ($) => seq(branchHash($), pp($, "endif"), $._directive_end),
    pragma_operator: ($) => pragmaOperator($, $._kw__Pragma),
    _macro_pragma: ($) => pragmaOperator($, $._macro_pragma_keyword),
  },
});
