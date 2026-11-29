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

const identifierSpelling = ($) =>
  choice($._identifier, ...typeArgumentMacros.map((name) => $[`_lib_${name}`]));

const punctuationNames = new Map(
  Object.entries(punctuators).map(([name, text]) => [text, name]),
);
const p = ($, text) => {
  const token = alias($[`_p_${punctuationNames.get(text)}`], text);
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

const groupRef = ($, context, name) =>
  context ? alias($[`_${context}_${name}`], $[name]) : $[name];
const controlDirective = ($) =>
  choice(
    alias($._structural_control_line, $.control_line),
    alias($._structural_non_directive, $.non_directive),
  );
const directive = ($, context) =>
  choice(groupRef($, context, "if_section"), controlDirective($));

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
  // A terminal after trailing extras keeps them inside their source branch.
  const body = ($) => seq(branch($), optional($._branch_trivia_end));
  return {
    [name("if_group")]: ($) => seq($._if_header, body($)),
    [name("elif_group")]: ($) => seq($._elif_header, body($)),
    [name("else_group")]: ($) => seq($._else_header, body($)),
  };
}

const singleValue = ($, value) => {
  const surrounding = repeat(controlDirective($));
  return seq(surrounding, optional(seq(value, surrounding)));
};

const specifiers = ($, context, item) =>
  repeat1(choice(item, prec.dynamic(-1, groupRef($, context, "if_section"))));

function declarationSpecifiers($, context, modifier, item) {
  // C17 6.7.2 requires a type specifier when both readings fit the source.
  const section = prec.dynamic(-1, groupRef($, context, "if_section"));
  return choice(
    seq(
      repeat(modifier),
      choice($.type_specifier, section),
      repeat(choice(item, section)),
    ),
    prec.dynamic(-2, repeat1(modifier)),
  );
}

const listItems = {
  init_declarator_list: "init_declarator",
  initializer_list: "_initializer_entry",
  enumerator_list: "enumerator",
  struct_declarator_list: "struct_declarator",
  generic_assoc_list: "generic_association",
};

const braceLists = new Set(["initializer_list", "enumerator_list"]);
const listStates = ["start", "item", "comma"];

// States name the last token on one path through the list. An empty branch
// preserves its incoming state.
const reachable = (from, to) => from === to || to !== "start";
const listName = (list, from, to) => `_${list}_${from}_${to}`;
const listNode = ($, list, from, to) =>
  alias($[listName(list, from, to)], $[list]);
const uncheckedGroup = ($, list, kind) => groupRef($, `any_${list}`, kind);

function uncheckedListRules(list, item) {
  const name = `_any_${list}`;
  return {
    ...conditionalRules(`any_${list}`, ($) => optional($[`${name}_body`])),
    [`${name}_body`]: ($) => {
      const commas = repeat1(p($, ","));
      return choice(
        commas,
        seq(optional(commas), alias($[name], $[list]), optional(commas)),
      );
    },
    [name]: ($) => {
      const unit = choice($[item], uncheckedGroup($, list, "if_section"));
      return choice(
        unit,
        seq($[name], repeat1(p($, ",")), unit),
        list === "parameter_identifiers"
          ? seq($[name], unit)
          : prec.dynamic(-2, seq($[name], unit)),
      );
    },
  };
}

function listSequence($, list, states, from, to) {
  const prefix = (start, end) => $[listName(list, start, end)];
  const unit = (start, end) => $[`${listName(list, start, end)}_unit`];
  const paths = [unit(from, to)];
  for (const middle of states) {
    if (reachable(from, middle) && reachable(middle, to))
      paths.push(seq(prefix(from, middle), unit(middle, to)));
  }
  if (reachable(from, "item") && reachable("comma", to))
    paths.push(seq(prefix(from, "item"), p($, ","), unit("comma", to)));
  return choice(...paths);
}

function listBranch($, list, from, to) {
  const comma = p($, ",");
  const node = (start, end) => listNode($, list, start, end);
  const paths = [];
  paths.push(node(from, to));
  if (from === "item") paths.push(seq(comma, node("comma", to)));
  if (to === "comma") {
    paths.push(seq(node(from, "item"), comma));
    if (from === "item")
      paths.push(comma, seq(comma, node("comma", "item"), comma));
  }
  return choice(...paths);
}

function listSection($, list, context, canSkip) {
  const first = uncheckedGroup($, list, "if_group");
  const elif = uncheckedGroup($, list, "elif_group");
  const last = uncheckedGroup($, list, "else_group");
  const selected = (kind) => groupRef($, context, kind);
  const otherElse = canSkip ? last : optional(last);
  const paths = [
    seq(selected("if_group"), repeat(elif), otherElse),
    seq(first, repeat(elif), selected("elif_group"), repeat(elif), otherElse),
    seq(first, repeat(elif), selected("else_group")),
  ];
  if (canSkip) paths.push(seq(first, repeat(elif)));
  return seq($._structural_start, choice(...paths), $.endif_line);
}

function listRules(list, item) {
  const states = listStates;
  const rules = {
    ...uncheckedListRules(list, item),
    [list]: ($) => {
      const paths = [$[listName(list, "start", "item")]];
      if (!braceLists.has(list) && list !== "generic_assoc_list")
        paths.push($[listName(list, "start", "start")]);
      return choice(...paths);
    },
  };
  for (const from of states) {
    for (const to of states) {
      if (!reachable(from, to)) continue;
      const context = `${list}_${from}_${to}`;
      Object.assign(
        rules,
        branchRules(context, ($) =>
          from === to ? optional($[`_${context}_body`]) : $[`_${context}_body`],
        ),
        {
          [`_${context}_body`]: ($) => listBranch($, list, from, to),
          [`_${context}_unit`]: ($) => {
            const section = groupRef($, context, "if_section");
            return to === "item" && (from === "start" || from === "comma")
              ? choice($[item], section)
              : section;
          },
          [`_${context}`]: ($) => listSequence($, list, states, from, to),
          [`_${context}_if_section`]: ($) =>
            listSection($, list, context, from === to),
        },
      );
    }
  }
  return rules;
}

function listConflicts($, list) {
  const unchecked = $[`_any_${list}`];
  const states = listStates;
  const conflicts = ["start", "comma"].map((from) => [
    unchecked,
    $[`_${list}_${from}_item_unit`],
  ]);
  if (braceLists.has(list))
    conflicts.push([
      $[list],
      $[listName(list, "start", "item")],
      $[listName(list, "start", "comma")],
    ]);
  const specifier = {
    generic_assoc_list: $._specifier_qualifiers_if_group,
    initializer_list: $._initializer_if_group,
  }[list];
  for (const kind of ["if_group", "elif_group", "else_group", "if_section"]) {
    const any = $[`_any_${list}_${kind}`];
    const branch = (from, to) => $[`${listName(list, from, to)}_${kind}`];
    // Both parses may still be viable when the checked and unchecked branches end.
    for (const state of states) {
      const same = branch(state, state);
      if (kind === "if_group" && specifier) {
        conflicts.push([specifier, any, same]);
        if (state === "item") conflicts.push([any, same]);
      } else conflicts.push([any, same]);
    }
  }
  const body = $[`_any_${list}_body`];
  const checked = (from, to) => $[`${listName(list, from, to)}_body`];
  const afterItem = [body, checked("item", "item"), checked("item", "comma")];
  conflicts.push([body, checked("item", "comma")]);
  conflicts.push(afterItem);
  return conflicts;
}

// A branch returns all legal next tokens on its projections. Joining the
// branches before continuing lets the parser reuse a completed if_section.
// Zero retains a branch whose separators cannot extend the current prefix.
function callListGrammar(parameters) {
  const item = 1;
  const comma = 2;
  const end = 4;
  const ellipsis = parameters ? 8 : 0;
  const initial = item | end;
  const afterItem = comma | end;
  const afterComma = item | ellipsis;
  const listName = parameters ? "parameter_list" : "argument_expression_list";
  const itemName = parameters ? "parameter_declaration" : "_assignment";
  const reachableSets = (from) => {
    const states = new Set([from]);
    for (const state of states) {
      states.add(state & item ? afterItem : 0);
      states.add(state & comma ? afterComma : 0);
      if (parameters) states.add(state & ellipsis ? end : 0);
      for (const other of states) states.add(state | other);
    }
    return [...states];
  };
  const states = reachableSets(initial);
  const transitions = Object.fromEntries(
    states.map((state) => [state, reachableSets(state)]),
  );
  const context = (from, to) =>
    `${parameters ? "parameters" : "arguments"}_${from}_${to}`;
  const span = ($, from, to) => $[`_${context(from, to)}`];
  const group = ($, kind, from, to) => groupRef($, context(from, to), kind);
  const branches = ($, from, to) => $[`_${context(from, to)}_branches`];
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
      adjacent && !to ? prec.dynamic(-2, $[itemName]) : $[itemName],
    );
  };
  const fragment = ($, from, to) => {
    const paths = [];
    for (const left of gaps($, from)) {
      if (left.tokens.length && left.state === to) paths.push(...left.tokens);
      for (const middle of transitions[left.state]) {
        const list = alias(span($, left.state, middle), $[listName]);
        for (const right of gaps($, middle))
          if (right.state === to)
            paths.push(seq(...left.tokens, list, ...right.tokens));
      }
    }
    return choice(...paths);
  };
  // After an explicit ellipsis a path can only remain complete or become
  // invalid. Keep every following section directly in the branch that wrote it.
  const variadicTail = ($, from, to) => {
    const staying = (state) =>
      choice(controlDirective($), group($, "if_section", state, state));
    const invalidItem = choice($.parameter_declaration, p($, ","), p($, "..."));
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
  const accepted = states.filter((state) => state & end);
  const rules = parameters
    ? {
        parameter_type_list: ($) =>
          choice(...accepted.map((to) => $[`_${context(initial, to)}_body`])),
      }
    : {
        argument_expression_list: ($) =>
          choice(...accepted.map((to) => span($, initial, to))),
      };
  if (parameters) {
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
      const name = context(from, to);
      if (parameters) {
        rules[`_${name}_fragment`] = ($) => fragment($, from, to);
        rules[`_${name}_body`] = ($) => body($, from, to);
      }
      rules[`_${name}`] = ($) => {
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
        branchRules(name, ($) => {
          const contents = parameters
            ? $[`_${name}_body`]
            : fragment($, from, to);
          return from === to ? optional(contents) : contents;
        }),
      );
      const joined = ($, kind) =>
        ends.flatMap((left) =>
          ends
            .filter((right) => (left | right) === to)
            .map((right) =>
              seq(branches($, from, left), group($, kind, from, right)),
            ),
        );
      rules[`_${name}_branches`] = ($) =>
        choice(group($, "if_group", from, to), ...joined($, "elif_group"));
      rules[`_${name}_if_section`] = ($) =>
        seq(
          $._structural_start,
          choice(
            ...ends
              .filter((left) => (left | from) === to)
              .map((left) => branches($, from, left)),
            ...joined($, "else_group"),
          ),
          $.endif_line,
        );
    }
  }
  return {
    rules,
    specifierConflicts: ($) =>
      states.map((state) => [
        $._specifiers_if_group,
        $[`_${context(state, state)}_if_group`],
      ]),
  };
}

const parameterGrammar = callListGrammar(true);

const keywordChoice = ($, words) =>
  choice(...words.split(" ").map((word) => kw($, word)));
const parens = ($, item) => seq(p($, "("), item, p($, ")"));

function typeDependentRules() {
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
    cast_or_expression: ($) =>
      prec.dynamic(
        1,
        seq(
          parens($, $.type_or_expression),
          repeat(field("operator", oneOf($, ["++", "--"]))),
          choice(
            seq(
              field("operator", oneOf($, ["+", "-", "*", "&"])),
              field("operand", $._cast),
            ),
            field("operand", $._parenthesized_cast_operand),
          ),
        ),
      ),
    named_or_abstract_declarator: ($) =>
      prec.dynamic(
        1,
        seq(
          optional($.pointer),
          group($, $._parameter_declarator_group),
          repeat($._declarator_suffix),
        ),
      ),
    _parameter_declarator_group: ($) =>
      parens(
        $,
        choice(
          seq($.identifier, repeat($._declarator_suffix)),
          $.named_or_abstract_declarator,
        ),
      ),
  };
}

function conditionalOperandRules(context, expression) {
  return conditionalRules(context, ($) =>
    singleValue(
      $,
      choice(
        $.type_name,
        $.type_or_expression,
        $[expression],
        groupRef($, context, "if_section"),
      ),
    ),
  );
}

function quotedLiteral($, quote, opening, content) {
  const unit = choice(content, $.escape_sequence);
  return seq(
    optional(seq($.encoding_prefix, repeat($.line_splice))),
    alias(opening, quote),
    ...(quote === "'" ? [repeat($.line_splice), unit] : []),
    repeat(choice(unit, $.line_splice)),
    alias($._literal_close, quote),
  );
}

function macroCandidate($, start) {
  return seq(
    field("name", $._candidate_base),
    p($, "("),
    start,
    optional(field("arguments", $.macro_argument_list)),
    alias($._candidate_close, ")"),
  );
}

function numberRules() {
  const following = ($, part) =>
    seq(repeat(alias($._number_splice, $.line_splice)), part);
  const body = ($, digits) =>
    choice(digits, seq($.base_prefix, following($, digits)));
  return {
    integer_constant: ($) =>
      seq(body($, $.integer_digits), optional(following($, $.integer_suffix))),
    floating_constant: ($) =>
      seq(
        body($, $.significand),
        optional(following($, $.exponent)),
        optional(following($, $.floating_suffix)),
      ),
    significand: ($) => {
      // A new pp-number can start after whitespace inside a macro argument.
      // Only continuation tokens may extend the current significand.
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
        seq(alias($._leading_decimal_point, $.decimal_point), fraction),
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
const braceList = ($, list, label = "") => {
  const owner = (rule) => (label ? field(label, rule) : rule);
  return seq(
    p($, "{"),
    choice(
      seq(owner($[list]), optional(p($, ","))),
      owner(listNode($, list, "start", "comma")),
    ),
    p($, "}"),
  );
};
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

function binaryRules() {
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
      const hidden = `_${level}`;
      const tighter = index === 0 ? "_cast" : `_${levels[index - 1][0]}`;
      return [
        [hidden, ($) => choice($[tighter], $[name])],
        [name, ($) => binary($[hidden], oneOf($, operators), $[tighter])],
      ];
    }),
  );
}

// An open statement ends in an if that can still take an else (C17 6.8.4.1).
function statementRules(open) {
  const name = (base) => (open ? `_open_${base}` : base);
  const subordinate = ($, role) =>
    field(role, open ? $._open_statement : $._closed_body);
  return {
    [name("labeled_statement")]: ($) =>
      seq(
        choice(
          field("label", $.identifier),
          seq(kw($, "case"), field("label", $.constant_expression)),
          kw($, "default"),
        ),
        p($, ":"),
        subordinate($, "body"),
      ),
    [name("selection_statement")]: ($) => {
      const head = seq(kw($, "if"), $._parenthesized_condition);
      const paired = seq(
        head,
        field("consequence", $._closed_body),
        repeat(controlDirective($)),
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
      return choice(
        loop,
        seq(
          kw($, "do"),
          field("body", $._body),
          repeat(controlDirective($)),
          kw($, "while"),
          $._parenthesized_condition,
          p($, ";"),
        ),
      );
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
        seq(pp($, "line"), $.pp_tokens),
        seq(choice(pp($, "pragma"), pp($, "error")), optional($.pp_tokens)),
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
    ...Object.keys(listItems).flatMap((list) => listConflicts($, list)),
    [$.macro_invocation_candidate, $.postfix_expression],
    [$._candidate_expressions, $.macro_argument],
    [$.unary_expression, $.postfix_expression],
    ...parameterGrammar.specifierConflicts($),
    [$.identifier, $._candidate_name],
    [
      $.type_or_expression,
      $.typedef_name,
      $._macro_argument_token,
      $.primary_expression,
    ],
    [$.typedef_name, $._macro_argument_token],
    [$.struct_or_union_specifier, $._macro_argument_token],
    [$.enum_specifier, $._macro_argument_token],
    [$.atomic_type_specifier, $._macro_argument_token],
    [$.type_qualifier, $._macro_argument_token],
    [$.type_specifier, $._macro_argument_token],
    [$._macro_argument_token, $.primary_expression],
    [$._macro_argument_token, $.generic_selection],
    [$.unary_expression, $._macro_argument_token],
    [$.and_expression, $.exclusive_or_expression],
    [$.additive_expression, $.shift_expression],
    [$.multiplicative_expression, $.additive_expression],
    [$.declarator, $.abstract_declarator],
    [$.primary_expression],
    [$.and_expression, $._exclusive_or],
    [$.additive_expression, $._shift],
    [$._unary, $.postfix_expression],
    [$.multiplicative_expression, $._additive],
    [$.parameter_declaration],
    [$.struct_declarator],
    [$.declarator, $.direct_declarator],
    ...typeArgumentMacros.map((name) => [
      $.identifier,
      $._candidate_name,
      $[`_${name}_callee`],
    ]),
    [$.specifier_qualifier_list, $._specifier_qualifier],
    [$.declaration_specifiers, $._declaration_specifier],
    [$._postfix_cast_operand, $.cast_or_expression],
    [$._expression_if_group, $._sizeof_operand_if_group],
    [$._type_argument_if_group, $._specifier_qualifiers_if_group],
    [
      $._expression_if_group,
      $._sizeof_operand_if_group,
      $._specifier_qualifiers_if_group,
    ],
    [$._alignment_operand_if_group, $._specifier_qualifiers_if_group],
    [$._parameter_declarator_group, $.typedef_name, $.direct_declarator],
    [$._shared_function, $._shared_abstract_group],
    [$._shared_function, $._shared_empty_group],
    [$._shared_declarator_suffix, $.type_or_expression],
    [$.type_or_expression, $.typedef_name],
    [$.declarator_or_expression, $.type_or_expression],
    [$.declaration_or_expression, $.typedef_name, $.primary_expression],
    [$.type_or_expression, $.typedef_name, $.primary_expression],
    [$.typedef_name, $.primary_expression],
    [$.declaration_specifiers],
    [$.specifier_qualifier_list],
    [$.type_qualifier_list],
    [$.pointer],
    [$.init_declarator, $.function_definition],
    [$._body, $.selection_statement, $._open_selection_statement],
    [$._external_if_group, $._specifiers_if_group],
    [$._external_item, $._specifiers_if_group],
    [$.declaration_specifiers, $._specifiers_if_group],
    [$._specifiers_if_group, $._old_declarations_if_group],
    [$.specifier_qualifier_list, $._specifier_qualifiers_if_group],
    [$._specifier_qualifiers_if_group, $._member_if_group],
    [$._specifier_qualifiers_if_group, $._any_generic_assoc_list_if_group],
    [$._initializer_entry, $._initializer_if_group],
    [$._initializer_if_group, $._any_initializer_list_if_group],
    [$._statement_if_group, $._expression_if_group],
    [$._expression_if_group, $._specifier_qualifiers_if_group],
    [$._expression_if_group, $._specifiers_if_group],
    [$._expression_if_group, $._specifiers_if_group, $._block_if_group],
    [$._block_item, $._expression_if_group],
    [$._block_item, $._specifiers_if_group],
    [$._block_item, $._expression_if_group, $._specifiers_if_group],
  ],

  rules: {
    translation_unit: ($) => repeat($._external_item),
    identifier: identifierSpelling,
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
        directive($, "external"),
      ),
    external_declaration: ($) => choice($.declaration, $.function_definition),
    declaration: ($) =>
      choice(
        seq(
          field("specifiers", $.declaration_specifiers),
          optional(field("declarators", $.init_declarator_list)),
          p($, ";"),
        ),
        $.static_assert_declaration,
      ),
    declaration_specifiers: ($) =>
      declarationSpecifiers(
        $,
        "specifiers",
        $._declaration_modifier,
        $._declaration_specifier,
      ),
    _declaration_specifier: ($) =>
      choice($.type_specifier, $._declaration_modifier),
    _declaration_modifier: ($) =>
      choice(
        $.type_qualifier,
        $.storage_class_specifier,
        $.function_specifier,
        $.alignment_specifier,
      ),
    storage_class_specifier: ($) =>
      keywordChoice($, "typedef extern static _Thread_local auto register"),
    type_specifier: ($) =>
      choice(
        keywordChoice(
          $,
          "void char short int long float double signed unsigned _Bool _Complex _Imaginary",
        ),
        $.struct_or_union_specifier,
        $.enum_specifier,
        $.atomic_type_specifier,
        $.typedef_name,
      ),
    typedef_name: ($) => prec.dynamic(-1, $.identifier),
    type_qualifier: ($) => keywordChoice($, "const restrict volatile _Atomic"),
    type_qualifier_list: ($) => specifiers($, "qualifiers", $.type_qualifier),
    function_specifier: ($) => keywordChoice($, "inline _Noreturn"),
    alignment_specifier: ($) =>
      seq(
        kw($, "_Alignas"),
        parens(
          $,
          choice(
            $.type_name,
            $.constant_expression,
            $.type_or_expression,
            groupRef($, "alignment_operand", "if_section"),
          ),
        ),
      ),
    atomic_type_specifier: ($) =>
      seq(kw($, "_Atomic"), alias($._atomic_open, "("), $.type_name, p($, ")")),
    struct_or_union_specifier: ($) =>
      seq(
        keywordChoice($, "struct union"),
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
      repeat1(choice($.struct_declaration, directive($, "member"))),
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
        $.declarator,
        seq(
          optional($.declarator),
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
            braceList($, "enumerator_list"),
          ),
        ),
      ),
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
    init_declarator: ($) =>
      seq(
        field("declarator", $.declarator),
        optional(seq(p($, "="), field("initializer", $.initializer))),
      ),
    declarator: ($) => seq(optional($.pointer), $.direct_declarator),
    pointer: ($) =>
      seq(p($, "*"), optional($.type_qualifier_list), optional($.pointer)),
    direct_declarator: ($) =>
      choice(
        $.identifier,
        parens($, $.declarator),
        seq($.direct_declarator, $._declarator_suffix),
      ),
    _declarator_suffix: ($) =>
      choice(
        arraySuffix($, false),
        seq(
          alias($._p_lparen, "("),
          optional(field("parameters", $.parameter_type_list)),
          p($, ")"),
        ),
        seq(
          alias($._identifier_list_open, "("),
          field("parameters", $.parameter_identifiers),
          p($, ")"),
        ),
      ),
    ...uncheckedListRules("parameter_identifiers", "identifier"),
    parameter_identifiers: ($) => $._any_parameter_identifiers,
    parameter_declaration: ($) =>
      seq(
        field("specifiers", $.declaration_specifiers),
        optional(
          field(
            "declarator",
            choice(
              $.declarator,
              $.abstract_declarator,
              $.named_or_abstract_declarator,
            ),
          ),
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
            arraySuffix($, true),
            parens($, optional(field("parameters", $.parameter_type_list))),
          ),
        ),
      ),
    type_name: ($) =>
      seq($.specifier_qualifier_list, optional($.abstract_declarator)),
    specifier_qualifier_list: ($) =>
      declarationSpecifiers(
        $,
        "specifier_qualifiers",
        $.type_qualifier,
        $._specifier_qualifier,
      ),
    _specifier_qualifier: ($) => choice($.type_specifier, $.type_qualifier),
    initializer: ($) =>
      choice(
        $._assignment,
        braceList($, "initializer_list"),
        prec.dynamic(-1, groupRef($, "initializer", "if_section")),
      ),
    _initializer_entry: ($) => seq(optional($.designation), $.initializer),
    designation: ($) => seq($.designator_list, p($, "=")),
    designator_list: ($) => repeat1($.designator),
    designator: ($) =>
      choice(
        seq(p($, "["), $.constant_expression, p($, "]")),
        seq(p($, "."), $.identifier),
      ),
    function_definition: ($) =>
      seq(
        field("specifiers", $.declaration_specifiers),
        field("declarator", $.declarator),
        optional(field("declarations", $.declaration_list)),
        field("body", $.compound_statement),
      ),
    declaration_list: ($) =>
      repeat1(
        choice($.declaration, groupRef($, "old_declarations", "if_section")),
      ),
    compound_statement: ($) => seq(p($, "{"), repeat($._block_item), p($, "}")),
    _block_item: ($) =>
      choice(
        $.declaration,
        $.declaration_or_expression_statement,
        $._statement,
        directive($, "block"),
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
        $._assignment,
        $.comma_expression,
        prec.dynamic(-1, groupRef($, "expression", "if_section")),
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
    constant_expression: ($) => $._conditional,
    ...binaryRules(),
    _cast: ($) => choice($._unary, $.cast_expression, $.cast_or_expression),
    cast_expression: ($) =>
      seq(parens($, field("type", $.type_name)), field("operand", $._cast)),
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
          parens(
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
        seq(
          keywordChoice($, "sizeof _Alignof"),
          parens($, field("type", $.type_name)),
        ),
      ),
    _postfix: ($) =>
      choice(
        $.primary_expression,
        $.postfix_expression,
        $.macro_invocation_candidate,
      ),
    // Keep the preprocessing reading alive through a shared prefix. A complete
    // expression or a dedicated standard macro has priority at the closing paren.
    _candidate_name: ($) => prec.dynamic(1, identifierSpelling($)),
    macro_invocation_candidate: ($) =>
      prec.dynamic(-4, macroCandidate($, $._candidate_start)),
    _external_candidate: ($) => macroCandidate($, $._external_candidate_start),
    _candidate_base: ($) => alias($._candidate_name, $.identifier),
    _candidate_expressions: ($) =>
      separated($._assignment, alias($._candidate_comma, ",")),
    macro_argument_list: ($) => {
      const comma = alias($._candidate_comma, ",");
      return choice(
        $.macro_argument,
        seq(
          optional($.macro_argument),
          repeat1(seq(comma, optional($.macro_argument))),
        ),
      );
    },
    macro_argument: ($) =>
      choice($._assignment, prec.dynamic(-3, repeat1($._macro_argument_token))),
    _macro_argument_token: ($) =>
      prec.dynamic(
        -2,
        choice(
          $.identifier,
          $.integer_constant,
          $.floating_constant,
          $.pp_number,
          alias($._invalid_macro_number, $.pp_number),
          $.other_preprocessing_token,
          $.string_literal,
          $.character_constant,
          $.macro_parenthesized_tokens,
          ...keywords.map((name) => alias($[`_kw_${name}`], $.identifier)),
          ...Object.values(punctuators)
            .filter((s) => !["(", ")", ","].includes(s))
            .map((s) => p($, s)),
        ),
      ),
    _invalid_macro_number: ($) => seq($._raw_number_head, $._raw_number_tail),
    macro_parenthesized_tokens: ($) =>
      seq(
        choice(p($, "("), alias($._atomic_open, "(")),
        repeat(choice($._macro_argument_token, p($, ","))),
        p($, ")"),
      ),
    ...Object.fromEntries(
      typeArgumentMacros.map((name) => [
        `_${name}_callee`,
        ($) => prec.dynamic(2, alias($[`_lib_${name}`], $.identifier)),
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
    _postfix_suffix: ($) =>
      choice(
        $._member_designator_suffix,
        parens(
          $,
          seq(
            $._call_start,
            optional(field("arguments", $.argument_expression_list)),
          ),
        ),
        field("operator", oneOf($, ["++", "--"])),
      ),
    postfix_expression: ($) =>
      choice(
        prec.dynamic(
          -2,
          seq(
            field("base", alias($._candidate_base, $.primary_expression)),
            p($, "("),
            $._candidate_start,
            optional(
              field(
                "arguments",
                alias($._candidate_expressions, $.argument_expression_list),
              ),
            ),
            alias($._candidate_close, ")"),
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
        seq(
          parens($, field("type", $.type_name)),
          braceList($, "initializer_list", "initializer"),
        ),
      ),
    character_constant: ($) =>
      quotedLiteral($, "'", $._character_open, $.character_content),
    character_content: ($) => prec.right(repeat1($._literal_text)),
    string_literal: ($) =>
      quotedLiteral($, '"', $._string_open, $.string_content),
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
              separated($.identifier, p($, ",")),
              optional(seq(p($, ","), p($, "..."))),
            ),
          ),
        ),
        p($, ")"),
      ),
    replacement_list: ($) => repeat1($.preprocessing_token),
    pp_tokens: ($) => repeat1($.preprocessing_token),
    preprocessing_token: ($) =>
      choice(
        prec(-1, $.header_name),
        $.identifier,
        $.pp_number,
        $.character_constant,
        $.string_literal,
        $.other_preprocessing_token,
        ...Object.values(punctuators).map((text) => p($, text)),
      ),
    _if_header: ($) =>
      seq(
        alias($._if_hash, "#"),
        choice(
          seq(pp($, "if"), field("condition", $.pp_tokens)),
          seq(
            choice(pp($, "ifdef"), pp($, "ifndef")),
            field("condition", $.identifier),
          ),
        ),
        $._directive_end,
      ),
    _elif_header: ($) =>
      seq(
        branchHash($),
        pp($, "elif"),
        field("condition", $.pp_tokens),
        $._directive_end,
      ),
    _else_header: ($) => seq(branchHash($), pp($, "else"), $._directive_end),
    ...conditionalRules("external", ($) => repeat($._external_item)),
    if_section: ($) => seq($._transparent_start, sectionBody($, "")),
    ...branchRules("", ($) => repeat(controlDirective($))),
    ...conditionalRules("statement", ($) => singleValue($, $._body)),
    ...conditionalRules("initializer", ($) => singleValue($, $.initializer)),
    ...conditionalRules("expression", ($) => singleValue($, $._expression)),
    ...conditionalOperandRules("alignment_operand", "constant_expression"),
    ...conditionalOperandRules("sizeof_operand", "_expression"),
    ...conditionalOperandRules("type_argument", "_assignment"),
    ...conditionalRules("specifiers", ($) =>
      repeat(choice($._declaration_specifier, directive($, "specifiers"))),
    ),
    ...conditionalRules("specifier_qualifiers", ($) =>
      repeat(
        choice($._specifier_qualifier, directive($, "specifier_qualifiers")),
      ),
    ),
    ...conditionalRules("qualifiers", ($) =>
      repeat(choice($.type_qualifier, directive($, "qualifiers"))),
    ),
    ...conditionalRules("old_declarations", ($) =>
      repeat(choice($.declaration, directive($, "old_declarations"))),
    ),
    ...conditionalRules("block", ($) => repeat($._block_item)),
    ...conditionalRules("member", ($) =>
      repeat(choice($.struct_declaration, directive($, "member"))),
    ),
    _repeated_list_commas: ($) => seq(p($, ","), repeat1(p($, ","))),
    ...callListGrammar(false).rules,
    ...parameterGrammar.rules,
    ...Object.assign(
      {},
      ...Object.entries(listItems).map(([list, item]) => listRules(list, item)),
    ),
    endif_line: ($) => seq(branchHash($), pp($, "endif"), $._directive_end),
    pragma_operator: ($) =>
      seq(
        kw($, "_Pragma"),
        p($, "("),
        $.string_literal,
        alias($._pragma_close, ")"),
      ),
  },
});
