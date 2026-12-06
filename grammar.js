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
  choice(
    $._identifier,
    $.macro_parameter_reference,
    ...typeArgumentMacros.map((name) => $[`_lib_${name}`]),
  );

const delimiters = [
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
];
const brackets = new Set(delimiters.flat());
const macroArgumentPunctuators = Object.values(punctuators).filter(
  (text) => !["(", ")", ","].includes(text),
);
const replacementFallbackPenalty = 32;
const punctuationNames = new Map(
  Object.entries(punctuators).map(([name, text]) => [text, name]),
);
const p = ($, text) => {
  const token = alias($[`_p_${punctuationNames.get(text)}`], text);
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
const preprocessingKeywords = ($) =>
  keywords.map((name) =>
    alias(name === "_Pragma" ? $._pragma_name : $[`_kw_${name}`], $.identifier),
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

const repeatedRules = (context, item) =>
  conditionalRules(context, ($) =>
    repeat(choice(item($), groupRef($, context, "if_section"))),
  );

const specifiers = ($, context, item) =>
  repeat1(choice(item, prec.dynamic(-1, groupRef($, context, "if_section"))));

function specifierListRules(list, context, modifiers) {
  const modifier = `_${context}_modifier`;
  const item = `_${context}_item`;
  return {
    [list]: ($) => {
      const plain = groupRef($, context, "if_section");
      const typed = groupRef($, `${context}_typed`, "if_section");
      const leading = choice($[modifier], prec.dynamic(-1, plain));
      return choice(
        seq(
          repeat(leading),
          choice($.type_specifier, prec.dynamic(-1, typed)),
          repeat(choice($[item], prec.dynamic(-1, choice(plain, typed)))),
        ),
        prec.dynamic(-2, repeat1(leading)),
      );
    },
    [item]: ($) => choice($.type_specifier, $[modifier]),
    [modifier]: ($) => choice(...modifiers($)),
  };
}

function specifierPathRules(context, ordinary, distinguished, options = {}) {
  const { unmarked, followingType } = options;
  const none = 1,
    all = 2,
    mixed = 3;
  const paths = [none, all, mixed];
  const names = [null, context, `${context}_all`, `${context}_mixed`];
  const span = ($, n) =>
    unmarked && n === none ? unmarked.span($) : $[`_${names[n]}_sequence`];
  const group = ($, n, kind) =>
    unmarked && n === none
      ? unmarked.group($, kind)
      : groupRef($, names[n], kind);
  const branches = ($, n) =>
    unmarked && n === none ? unmarked.branches($) : $[`_${names[n]}_branches`];
  const rules = {};
  for (const n of paths) {
    const name = names[n];
    if (unmarked && n === none) continue;
    rules[`_${name}_sequence`] = ($) => {
      if (n === none)
        return repeat1(choice(ordinary($), group($, none, "if_section")));
      const some = group($, mixed, "if_section");
      const every = choice(distinguished($), group($, all, "if_section"));
      const marked = n === all ? every : some;
      const plain = optional(span($, none));
      if (n === all && followingType) {
        return seq(
          choice(seq(plain, every), seq(span($, mixed), every)),
          repeat(followingType($)),
        );
      }
      // Keep adjacent conditional types from splitting into unnamed parameters.
      const continuation = seq(span($, n), marked, plain);
      const tails = [
        seq(plain, marked, plain),
        followingType ? prec.dynamic(1, continuation) : continuation,
      ];
      if (n === all)
        tails.push(
          seq(span($, mixed), every, plain),
          seq(span($, all), some, plain),
        );
      return choice(...tails);
    };
    Object.assign(
      rules,
      branchRules(name, ($) =>
        n === none ? optional(span($, n)) : span($, n),
      ),
    );
    const joined = ($, kind) =>
      paths.flatMap((left) =>
        paths
          .filter((right) => (left | right) === n)
          .map((right) => seq(branches($, left), group($, right, kind))),
      );
    rules[`_${name}_branches`] = ($) =>
      choice(group($, n, "if_group"), ...joined($, "elif_group"));
    rules[`_${name}_if_section`] = ($) =>
      seq(
        $._structural_start,
        choice(
          ...paths
            .filter((left) => (left | none) === n)
            .map((left) => branches($, left)),
          ...joined($, "else_group"),
        ),
        $.endif_line,
      );
  }
  return rules;
}

function specifierGroupRules(context) {
  const modifier = ($) => $[`_${context}_modifier`];
  const item = ($) => $[`_${context}_item`];
  const typed = `${context}_typed`;
  const plain = ($, kind) => groupRef($, context, kind);
  const withType = ($, kind) => groupRef($, typed, kind);
  const either = ($, kind) => choice(plain($, kind), withType($, kind));
  const modifiers = ($) => choice(modifier($), plain($, "if_section"));

  return {
    ...conditionalRules(context, ($) => repeat(modifiers($))),
    ...branchRules(typed, ($) =>
      seq(
        repeat(modifiers($)),
        choice($.type_specifier, withType($, "if_section")),
        repeat(choice(item($), either($, "if_section"))),
      ),
    ),
    [`_${typed}_if_section`]: ($) =>
      seq(
        $._structural_start,
        choice(
          seq(
            choice(
              withType($, "if_group"),
              seq(
                plain($, "if_group"),
                repeat(plain($, "elif_group")),
                withType($, "elif_group"),
              ),
            ),
            repeat(either($, "elif_group")),
            optional(either($, "else_group")),
          ),
          seq(
            plain($, "if_group"),
            repeat(plain($, "elif_group")),
            withType($, "else_group"),
          ),
        ),
        $.endif_line,
      ),
  };
}

const listItems = {
  init_declarator_list: "init_declarator",
  initializer_list: "_initializer_entry",
  enumerator_list: "enumerator",
  struct_declarator_list: "struct_declarator",
  generic_assoc_list: "generic_association",
};

const typedefRoles = {
  all: "type_definition",
  mixed: "name_or_type_definition",
};
const initRoles = ["parameter", ...Object.values(typedefRoles)];
const roleList = (role) => `${role}_declarators`;
const contextualLists = new Set(initRoles.map(roleList));
const listOutput = (list) =>
  contextualLists.has(list) ? "init_declarator_list" : list;
const listRoot = (list) => (contextualLists.has(list) ? `_${list}` : list);
const roleDeclarators = ($, role) =>
  alias($[listRoot(roleList(role))], $.init_declarator_list);
const listItem = ($, item) => (typeof item === "string" ? $[item] : item($));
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

const braceLists = new Set(["initializer_list", "enumerator_list"]);
const listStates = ["start", "item", "comma"];

const reachable = (from, to) => from === to || to !== "start";
const listName = (list, from, to) => `_${list}_${from}_${to}`;
const listNode = ($, list, from, to) =>
  alias($[listName(list, from, to)], $[listOutput(list)]);
const uncheckedGroup = ($, list, kind) => groupRef($, `any_${list}`, kind);

function uncheckedListRules(list, item, output = listOutput(list)) {
  const name = `_any_${list}`;
  return {
    ...branchRules(`any_${list}`, ($) => optional($[`${name}_body`])),
    [`${name}_branches`]: ($) =>
      choice(
        uncheckedGroup($, list, "if_group"),
        seq($[`${name}_branches`], uncheckedGroup($, list, "elif_group")),
      ),
    [`${name}_if_section`]: ($) =>
      seq(
        $._structural_start,
        $[`${name}_branches`],
        optional(uncheckedGroup($, list, "else_group")),
        $.endif_line,
      ),
    [`${name}_body`]: ($) => {
      const commas = repeat1(p($, ","));
      return choice(
        commas,
        seq(optional(commas), alias($[name], $[output]), optional(commas)),
      );
    },
    [name]: ($) => {
      const unit = choice(
        listItem($, item),
        uncheckedGroup($, list, "if_section"),
      );
      return choice(
        unit,
        seq($[name], repeat1(p($, ",")), unit),
        output === "parameter_identifiers"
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
  const elif = uncheckedGroup($, list, "elif_group");
  const last = uncheckedGroup($, list, "else_group");
  const selected = (kind) => groupRef($, context, kind);
  const otherElse = canSkip ? last : optional(last);
  const unchecked = $[`_any_${list}_branches`];
  const selectedPrefix = choice(
    selected("if_group"),
    seq(unchecked, selected("elif_group")),
  );
  const paths = [
    seq(selectedPrefix, repeat(elif), otherElse),
    seq(unchecked, selected("else_group")),
  ];
  if (canSkip) paths.push(unchecked);
  return seq($._structural_start, choice(...paths), $.endif_line);
}

function listRules(list, item) {
  const states = listStates;
  const rules = {
    ...uncheckedListRules(list, item),
    [listRoot(list)]: ($) => {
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
              ? choice(listItem($, item), section)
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

// Join branch states before continuing so a completed if_section can be reused.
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
  const variadicTail = ($, from, to) => {
    const staying = (state) => group($, "if_section", state, state);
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
      if (parameters) rules[`_${name}_fragment`] = ($) => fragment($, from, to);
      rules[`_${name}_body`] = ($) =>
        parameters ? body($, from, to) : fragment($, from, to);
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
          const contents = $[`_${name}_body`];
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

const keywordChoice = ($, ...words) =>
  choice(...words.map((word) => kw($, word)));
const specifierNode = ($, rule) =>
  field("specifiers", alias(rule, $.declaration_specifiers));
const declarationSpecifiers = ($) =>
  choice(
    specifierNode($, $._ordinary_specifiers),
    specifierNode($, $._typedef_all_sequence),
    specifierNode($, $._typedef_mixed_sequence),
  );
const initDeclarator = ($, name) =>
  seq(
    field("declarator", name),
    optional(seq(p($, "="), field("initializer", $.initializer))),
  );
const parens = ($, item) => seq(p($, "("), item, p($, ")"));
const callArguments = ($, start) =>
  parens(
    $,
    seq(start, optional(field("arguments", $.argument_expression_list))),
  );
const parenthesizedCastType = ($) =>
  seq(
    p($, "("),
    field("type", $.type_name),
    choice(p($, ")"), alias($._cast_operand_close, ")")),
  );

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
    _cast_chain: ($) =>
      prec.dynamic(
        1,
        seq(
          optional($._cast_chain),
          p($, "("),
          $.type_or_expression,
          alias($._cast_chain_close, ")"),
        ),
      ),
    _cast_head: ($) =>
      seq(
        optional($._cast_chain),
        p($, "("),
        $.type_or_expression,
        choice(
          p($, ")"),
          alias($._cast_operator_close, ")"),
          alias($._macro_cast_operator_close, ")"),
        ),
        repeat(field("operator", oneOf($, ["++", "--"]))),
      ),
    _cast_heads: ($) =>
      choice(
        $._cast_head,
        prec(
          1,
          prec.dynamic(1, seq($._cast_heads, castOperator($), $._cast_head)),
        ),
      ),
    cast_or_expression: ($) =>
      prec.dynamic(
        1,
        choice(
          seq(
            choice($._cast_chain, $._cast_head),
            field("operand", $._parenthesized_cast_operand),
          ),
          seq($._cast_heads, castOperator($), field("operand", $._cast)),
        ),
      ),
    named_or_abstract_declarator: ($) =>
      prec.dynamic(
        1,
        seq(
          optional($.pointer),
          group($, $._parameter_declarator_group),
          repeat($._named_or_abstract_suffix),
        ),
      ),
    _parameter_declarator_group: ($) =>
      parens(
        $,
        choice(
          seq($.identifier, repeat($._named_or_abstract_suffix)),
          $.named_or_abstract_declarator,
        ),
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

function macroArgumentList(argument, comma) {
  return choice(
    argument,
    seq(optional(argument), repeat1(seq(comma, optional(argument)))),
  );
}

function preprocessingCall($, args) {
  return seq(
    field("name", $.identifier),
    parens($, optional(field("arguments", alias(args, $.macro_argument_list)))),
  );
}

function callScope($, body, contents) {
  return choice(
    contents,
    ...[0, 1, 2, 3].map((bits) =>
      seq($[`_save_scope_${bits}`], body, $[`_restore_scope_${bits}`]),
    ),
  );
}

function macroCandidate($, start) {
  return seq(
    field("name", $._candidate_base),
    p($, "("),
    start,
    $._candidate_body,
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
          optional(
            choice($._region_start, field("replacement", $.replacement_list)),
          ),
        ),
        seq(
          pp($, "include"),
          field("argument", choice($.header_name, $.pp_tokens)),
        ),
        seq(pp($, "undef"), field("name", $.identifier)),
        seq(
          pp($, "line"),
          choice(
            prec.dynamic(
              1,
              seq(
                field("line_number", alias($._line_digits, $.pp_number)),
                optional(
                  field("file_name", alias($._file_string, $.string_literal)),
                ),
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
    [
      $._specifiers_if_group,
      $._specifiers_all_sequence,
      $._specifiers_mixed_sequence,
      $._following_specifier,
    ],
    [$._keyword_type_specifier, $._macro_argument_token],
    [$._specifiers_if_group, $._following_specifiers_if_group],
    [$._following_specifier, $.type_specifier],
    [$._specifiers_item, $._following_specifier],
    [$._specifiers_mixed_sequence],
    [$._typedef_all_sequence],
    [$._typedef_mixed_sequence],
    ...["all", "mixed"].flatMap((paths) => [
      [$._specifiers_typed_if_section, $[`_specifiers_${paths}_sequence`]],
      [$._ordinary_specifiers, $[`_specifiers_${paths}_sequence`]],
      [$[`_typedef_${paths}_if_group`], $.parameter_declaration],
    ]),
    ...["if_group", "elif_group"].map((kind) => [
      $._ordinary_specifiers,
      $[`_specifiers_${kind}`],
      $._specifiers_all_sequence,
      $._specifiers_mixed_sequence,
    ]),
    [$._typedef_all_sequence, $.parameter_declaration],
    [
      $._typedef_all_sequence,
      $._typedef_mixed_sequence,
      $.parameter_declaration,
    ],
    [$.init_declarator, $.function_definition],
    ...["init_declarator_list", ...contextualLists].map((list) => [
      $._specifiers_if_group,
      $[`_any_${list}_if_group`],
      $[`_${list}_start_start_if_group`],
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
      ];
    }),
    [$.direct_declarator, $._derived_direct],
    [$.typedef_name, $._variable_name_direct],
    [$._variable_name_direct, $._function_name_direct],
    [$.typedef_name, $.parameter_name_or_typedef],
    [$._parameter_declarator, $.abstract_declarator],
    ...["", "_body", "_if_group"].map((part) => [
      $[`_any_old_parameters${part}`],
      $[`_any_parameter_identifiers${part}`],
    ]),
    [$._raw_region, $._expression_region],
    [$.typedef_name, $.label_or_bit_field],
    [$._statement_region, $._member_region],
    [$._raw_region, $._statement_region, $._member_region],
    [$._group_raw, $._group_c],
    [$._pp_call, $._pp_atom],
    [$._expression_region, $._statement_region, $._declaration_region],
    [
      $._raw_region,
      $._expression_region,
      $._statement_region,
      $._declaration_region,
    ],
    [$.type_or_expression, $.primary_expression],
    [$.type_or_expression, $.declaration_or_expression, $.primary_expression],
    [$._pp_unary, $._pp_atom],
    [$.defined_expression, $._pp_atom],
    [$._raw_region, $._statement_region],
    [$._raw_region, $._statement_region, $._declaration_region],
    [$._raw_region, $._expression_region, $._statement_region],
    [$._structural_control_line, $._pp_atom],
    [$.stdc_pragma, $._pp_atom],
    [$.control_line, $._pp_atom],
    [$._pp_argument_part, $._pp_unary],
    [$._pp_unary_expression, $._pp_argument_token],
    [$._pp_argument_group, $._pp_condition_delimiter],
    [$._pp_argument_group, $._pp_parentheses, $._pp_condition_delimiter],
    ...[...Object.keys(listItems), ...contextualLists].flatMap((list) =>
      listConflicts($, list),
    ),
    [$._argument_value, $.postfix_expression],
    [$._candidate_body, $._candidate_expression_body],
    [$._direct_call, $._macro_token_call],
    [$._candidate_expressions, $._argument_value],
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
    [$.type_or_expression, $._macro_argument_token],
    [$.struct_or_union_specifier, $._macro_argument_token],
    [$.enum_specifier, $._macro_argument_token],
    [$.atomic_type_specifier, $._macro_argument_token],
    [$.alignment_specifier, $._macro_argument_token],
    [$.type_qualifier, $._macro_argument_token],
    [$._macro_argument_token, $.primary_expression],
    [$._macro_argument_token, $.generic_selection],
    [$.unary_expression, $._macro_argument_token],
    [$.and_expression, $.exclusive_or_expression],
    [$.additive_expression, $.shift_expression],
    [$.multiplicative_expression, $.additive_expression],
    [$.primary_expression],
    [$.and_expression, $._exclusive_or],
    [$.additive_expression, $._shift],
    [$._unary, $.postfix_expression],
    [$.multiplicative_expression, $._additive],
    [$.parameter_declaration],
    [$.struct_declarator],
    ...typeArgumentMacros.map((name) => [
      $.identifier,
      $._candidate_name,
      $[`_${name}_callee`],
    ]),
    [$._postfix_cast_operand, $.cast_or_expression],
    [$._expression_if_group, $._sizeof_operand_if_group],
    [$._type_argument_if_group, $._specifier_qualifiers_if_group],
    [
      $._expression_if_group,
      $._sizeof_operand_if_group,
      $._specifier_qualifiers_if_group,
    ],
    [$._alignment_operand_if_group, $._specifier_qualifiers_if_group],
    [
      $._parameter_declarator_group,
      $.typedef_name,
      $._parameter_direct_declarator,
    ],
    [$._shared_function, $._shared_abstract_group],
    [$._shared_function, $._shared_empty_group],
    [$._shared_declarator_suffix, $.type_or_expression],
    [$.type_or_expression, $.typedef_name],
    [$.declarator_or_expression, $.type_or_expression],
    [$.declaration_or_expression, $.typedef_name, $.primary_expression],
    [$.type_or_expression, $.typedef_name, $.primary_expression],
    [$.typedef_name, $.primary_expression],
    [$._ordinary_specifiers],
    [$.specifier_qualifier_list],
    [$.specifier_qualifier_list, $._specifier_qualifiers_typed_if_group],
    [
      $.specifier_qualifier_list,
      $._specifier_qualifiers_if_group,
      $._specifier_qualifiers_typed_if_group,
    ],
    [$.type_qualifier_list],
    [$.pointer],
    [$._external_if_group, $._specifiers_if_group],
    [$._specifiers_if_group, $._old_declarations_if_group],
    [$._specifier_qualifiers_if_group, $._member_if_group],
    [$._specifier_qualifiers_if_group, $._any_generic_assoc_list_if_group],
    [$._initializer_entry, $._initializer_if_group],
    [$._initializer_if_group, $._any_initializer_list_if_group],
    [$._statement_if_group, $._expression_if_group],
    [$._expression_if_group, $._specifier_qualifiers_if_group],
    [$._expression_if_group, $._specifiers_if_group],
    [$._expression_if_group, $._specifiers_if_group, $._block_if_group],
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
        groupRef($, "external", "if_section"),
      ),
    external_declaration: ($) => choice($.declaration, $.function_definition),
    declaration: ($) =>
      choice(seq($._declaration_body, p($, ";")), $.static_assert_declaration),
    _declaration_body: ($) =>
      choice($._declaration_with_declarators, declarationSpecifiers($)),
    _declaration_with_declarators: ($) =>
      choice(
        seq(
          specifierNode($, $._ordinary_specifiers),
          field("declarators", $.init_declarator_list),
        ),
        ...Object.entries(typedefRoles).map(([paths, role]) =>
          seq(
            specifierNode($, $[`_typedef_${paths}_sequence`]),
            field("declarators", roleDeclarators($, role)),
          ),
        ),
      ),
    ...specifierListRules("_ordinary_specifiers", "specifiers", ($) => [
      $.type_qualifier,
      $.storage_class_specifier,
      $.function_specifier,
      $.alignment_specifier,
    ]),
    _specifiers_typed_if_section: ($) =>
      choice($._specifiers_all_if_section, $._specifiers_mixed_if_section),
    ...specifierPathRules(
      "specifiers",
      ($) => $._specifiers_modifier,
      ($) => $.type_specifier,
      {
        followingType: ($) =>
          choice(
            $._following_specifier,
            groupRef($, "following_specifiers", "if_section"),
          ),
      },
    ),
    _following_specifier: ($) =>
      choice(
        $._specifiers_modifier,
        alias($._keyword_type_specifier, $.type_specifier),
      ),
    ...repeatedRules("following_specifiers", ($) => $._following_specifier),
    storage_class_specifier: ($) =>
      keywordChoice($, "extern", "static", "_Thread_local", "auto", "register"),
    _typedef_storage: ($) => kw($, "typedef"),
    ...specifierPathRules(
      "typedef",
      null,
      ($) => alias($._typedef_storage, $.storage_class_specifier),
      {
        unmarked: {
          span: ($) => $._ordinary_specifiers,
          group: ($, kind) =>
            choice(
              ...["specifiers", "specifiers_all", "specifiers_mixed"].map(
                (name) => groupRef($, name, kind),
              ),
            ),
          branches: ($) =>
            choice(
              $._specifiers_branches,
              $._specifiers_all_branches,
              $._specifiers_mixed_branches,
            ),
        },
      },
    ),
    type_specifier: ($) => choice($._keyword_type_specifier, $.typedef_name),
    _keyword_type_specifier: ($) =>
      choice(
        keywordChoice($, ...tokens.simpleTypeSpecifiers),
        $.struct_or_union_specifier,
        $.enum_specifier,
        $.atomic_type_specifier,
      ),
    typedef_name: ($) => prec.dynamic(-1, $.identifier),
    type_qualifier: ($) => keywordChoice($, ...tokens.typeQualifiers),
    type_qualifier_list: ($) => specifiers($, "qualifiers", $.type_qualifier),
    function_specifier: ($) => keywordChoice($, "inline", "_Noreturn"),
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
            braceList($, "enumerator_list"),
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
    ...Object.assign(
      {},
      ...initRoles.map((role) =>
        listRules(roleList(role), ($) => roleNode($, role, "init_declarator")),
      ),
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
            alias($._any_old_parameters, $.parameter_identifiers),
          ),
          p($, ")"),
        ),
        parens($, alias($._old_function_declarator, $.declarator)),
        seq(
          alias($._old_function_direct, $.direct_declarator),
          $._declarator_suffix,
        ),
      ),
    ...uncheckedListRules(
      "old_parameters",
      ($) => field("parameter", $.identifier),
      "parameter_identifiers",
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
    ...uncheckedListRules("parameter_identifiers", "identifier"),
    parameter_identifiers: ($) => $._any_parameter_identifiers,
    parameter_declaration: ($) =>
      choice(
        prec.dynamic(
          1,
          seq(
            specifierNode($, $._specifiers_mixed_sequence),
            $.parameter_name_or_typedef,
          ),
        ),
        seq(
          declarationSpecifiers($),
          optional(
            field(
              "declarator",
              choice(
                roleNode($, "parameter", "declarator"),
                $.abstract_declarator,
                $.named_or_abstract_declarator,
              ),
            ),
          ),
        ),
      ),
    parameter_name_or_typedef: ($) =>
      seq($.identifier, repeat($._named_or_abstract_suffix)),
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
    ...specifierListRules(
      "specifier_qualifier_list",
      "specifier_qualifiers",
      ($) => [$.type_qualifier, $.alignment_specifier],
    ),
    initializer: ($) =>
      choice(
        $._assignment,
        $._braced_initializer,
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
        declarationSpecifiers($),
        choice(
          seq(
            field("declarator", $.declarator),
            optional(field("declarations", $.declaration_list)),
          ),
          prec.dynamic(
            1,
            seq(
              field(
                "declarator",
                alias($._old_function_declarator, $.declarator),
              ),
              field("declarations", $.declaration_list),
            ),
          ),
        ),
        field("body", $.compound_statement),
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
      seq(parenthesizedCastType($), field("operand", $._cast)),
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
          keywordChoice($, "sizeof", "_Alignof"),
          parens($, field("type", $.type_name)),
        ),
      ),
    _postfix: ($) =>
      choice(
        $.primary_expression,
        $.postfix_expression,
        $.macro_invocation_candidate,
      ),
    _candidate_name: ($) => prec.dynamic(1, identifierSpelling($)),
    macro_invocation_candidate: ($) =>
      macroCandidate(
        $,
        choice($._candidate_start, $._preprocessing_only_start),
      ),
    _external_candidate: ($) => macroCandidate($, $._external_candidate_start),
    _candidate_base: ($) => alias($._candidate_name, $.identifier),
    _candidate_body: ($) =>
      callScope(
        $,
        $._candidate_body,
        prec.dynamic(
          -4,
          seq(
            $._candidate_arguments,
            optional(field("arguments", $.macro_argument_list)),
            alias($._candidate_close, ")"),
          ),
        ),
      ),
    _candidate_expression_body: ($) =>
      callScope(
        $,
        $._candidate_expression_body,
        seq(
          $._candidate_arguments,
          optional(
            field(
              "arguments",
              alias($._candidate_expressions, $.argument_expression_list),
            ),
          ),
          alias($._candidate_close, ")"),
        ),
      ),
    _candidate_expressions: ($) =>
      separated($._assignment, alias($._candidate_comma, ",")),
    macro_argument_list: ($) =>
      macroArgumentList($.macro_argument, alias($._candidate_comma, ",")),
    macro_argument: ($) => {
      const leading = alias($._leading_pragma, $.pragma_operator);
      const trailing = alias($._trailing_pragma, $.pragma_operator);
      return choice(
        seq(repeat1(leading), optional($._argument_value), optional(trailing)),
        seq($._argument_value, optional(trailing)),
      );
    },
    _argument_value: ($) =>
      choice(
        seq($._preprocessing_only_start, $._macro_argument_tokens),
        seq(optional($._expression_start), $._assignment),
        seq(
          optional(alias($._direct_call, $.postfix_expression)),
          $._macro_argument_tokens,
        ),
      ),
    // Rank the complete token sequence so an incomplete expression can fall back.
    _macro_argument_tokens: ($) =>
      prec.dynamic(-2, repeat1($._macro_argument_token)),
    _macro_argument_token: ($) =>
      choice(
        $.identifier,
        $.integer_constant,
        $.floating_constant,
        $.pp_number,
        alias($._pp_constant, $.pp_number),
        $.stringification,
        alias($._paste_operator, $.token_paste_operator),
        alias($._invalid_macro_number, $.pp_number),
        $.other_preprocessing_token,
        $.string_literal,
        $.character_constant,
        $.macro_parenthesized_tokens,
        alias($._macro_token_call, $.macro_invocation_candidate),
        ...preprocessingKeywords($),
        oneOf($, macroArgumentPunctuators),
      ),
    _invalid_macro_number: ($) => seq($._raw_number_head, $._raw_number_tail),
    macro_parenthesized_tokens: ($) =>
      seq(
        choice(p($, "("), alias($._atomic_open, "(")),
        repeat(choice($._macro_argument_token, p($, ","))),
        choice(p($, ")"), alias($._macro_cast_operator_close, ")")),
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
    _macro_call: ($) => prec.dynamic(2, $._macro_call_start),
    macro_argument_separator: ($) => alias($._split_comma, ","),
    _split_begin: ($) => prec.dynamic(4, $._split_call_start),
    _split_call: ($) => seq(p($, "("), $._split_begin, $._split_call_body),
    _split_call_body: ($) =>
      callScope(
        $,
        $._split_call_body,
        seq(
          $._split_arguments,
          field(
            "arguments",
            alias($.argument_expression_list, $.call_or_macro_argument_list),
          ),
          alias($._split_close, ")"),
        ),
      ),
    _postfix_suffix: ($) =>
      choice(
        $._member_designator_suffix,
        $._split_call,
        callArguments($, $._call_start),
        prec.dynamic(-2, callArguments($, $._macro_call)),
        field("operator", oneOf($, ["++", "--"])),
      ),
    _direct_call: ($) =>
      prec.dynamic(
        -2,
        seq(
          field("base", alias($._candidate_base, $.primary_expression)),
          choice(
            seq(p($, "("), $._candidate_start, $._candidate_expression_body),
            callArguments($, $._macro_call),
            $._split_call,
          ),
        ),
      ),
    postfix_expression: ($) =>
      choice(
        $._direct_call,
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
          parenthesizedCastType($),
          braceList($, "initializer_list", "initializer"),
        ),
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
        $.identifier,
        alias($._pp_constant, $.pp_number),
        $.stringification,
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
    _pp_call: ($) => preprocessingCall($, $._pp_arguments),
    _pp_arguments: ($) =>
      macroArgumentList(alias($._pp_argument, $.macro_argument), p($, ",")),
    _pp_argument: ($) => choice($._pp_expression, repeat1($._pp_argument_part)),
    _pp_argument_part: ($) =>
      choice(
        $._pp_structured_operand,
        prec.dynamic(
          -1,
          choice(
            alias($._pp_argument_group, $.macro_parenthesized_tokens),
            alias($._pp_argument_token, $.preprocessing_token),
          ),
        ),
      ),
    _pp_argument_token: ($) =>
      choice($._pp_atom, oneOf($, macroArgumentPunctuators)),
    _pp_argument_group: ($) =>
      parens($, repeat(choice($._pp_argument_part, p($, ",")))),
    _pp_structured_operand: ($) =>
      choice(
        $.defined_expression,
        alias($._pp_call, $.macro_invocation_candidate),
        alias($._pp_parentheses, $.primary_expression),
      ),
    _pp_unary: ($) =>
      choice(
        $._pp_structured_operand,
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
    _pp_condition: ($) =>
      choice(
        $._pp_expression,
        repeat1(
          choice(
            $._pp_argument_part,
            alias($._pp_condition_delimiter, $.preprocessing_token),
          ),
        ),
      ),
    _pp_condition_delimiter: ($) => prec.dynamic(-1, oneOf($, ["(", ")", ","])),
    stringification: ($) =>
      seq(
        field("operator", p($, "#")),
        field("parameter", alias($._stringified_identifier, $.identifier)),
      ),
    _stringified_identifier: ($) =>
      alias($._stringified_parameter, $.macro_parameter_reference),
    replacement_list: ($) =>
      choice(
        seq(
          $._replacement_contents,
          optional(alias($._trailing_pragma, $.pragma_operator)),
        ),
        seq($._region_start, alias($._trailing_pragma, $.pragma_operator)),
      ),
    _replacement_contents: ($) =>
      choice(
        $._replacement_span,
        seq(
          optional(choice($._region_start, $._replacement_span)),
          repeat1(
            seq(
              alias($._unpaired_delimiter, $.preprocessing_token),
              optional(choice($._region_start, $._replacement_span)),
            ),
          ),
        ),
      ),
    _unpaired_delimiter: ($) =>
      choice(
        ...Object.entries(punctuators)
          .filter(([, s]) => brackets.has(s))
          .map(([key, s]) => alias($[`_unpaired_${key}`], s)),
      ),
    _raw_region: ($) =>
      choice(
        $._region_start,
        $._member_start,
        $._operand_start,
        $._statement_start,
        $._preprocessing_only_start,
      ),
    _expression_region: ($) => choice($._region_start, $._operand_start),
    _statement_region: ($) =>
      choice($._region_start, $._member_start, $._statement_start),
    _declaration_region: ($) => $._region_start,
    _member_region: ($) => $._member_start,
    _replacement_span: ($) =>
      choice(
        seq(
          choice($._expression_region, $._expression_start),
          choice(
            prec.dynamic(4, $._expression),
            prec.dynamic(5, $.declaration_or_expression),
            prec.dynamic(3, $.type_or_expression),
          ),
        ),
        prec.dynamic(
          4,
          seq(
            $._expression_start,
            $.expression_statement,
            choice(
              seq(
                $._statement_region,
                choice(
                  $._replacement_items,
                  prec.dynamic(4, $._replacement_fragment),
                ),
              ),
              $._replacement_tokens,
            ),
          ),
        ),
        seq(
          $._statement_region,
          choice(
            $._replacement_items,
            prec.dynamic(4, $.declaration_fragment),
            alias($._static_assertion, $.static_assert_declaration_fragment),
            prec.dynamic(3, $._replacement_control_fragment),
          ),
        ),
        seq(
          $._declaration_region,
          choice(
            prec.dynamic(2, $.type_name),
            prec.dynamic(4, alias($._braced_initializer, $.initializer)),
          ),
        ),
        seq(
          $._member_region,
          choice(
            $.label_or_bit_field,
            $.struct_declaration_fragment,
            seq(
              repeat1($.struct_declaration),
              optional($.struct_declaration_fragment),
            ),
          ),
        ),
        $._replacement_tokens,
      ),
    _replacement_tokens: ($) => seq($._raw_region, $._replacement_fallback),
    _replacement_items: ($) =>
      prec.dynamic(
        4,
        seq(repeat1($._replacement_item), optional($._replacement_fragment)),
      ),
    _replacement_fragment: ($) =>
      choice(
        $._replacement_control_fragment,
        alias($._declaration_body, $.declaration_fragment),
        $.declaration_or_expression,
        $._expression,
      ),
    jump_statement_fragment: ($) => $._jump,
    iteration_statement_fragment: ($) =>
      choice(
        $._iteration_header,
        $._do_while,
        seq(kw($, "do"), optional(field("body", $._body))),
        seq(
          $._iteration_header,
          field("body", $._replacement_statement_fragment),
        ),
      ),
    selection_statement_fragment: ($) =>
      choice(
        seq(
          $._if_header_c,
          optional(field("consequence", $._replacement_statement_fragment)),
        ),
        seq(
          $._if_header_c,
          field("consequence", $._closed_body),
          kw($, "else"),
          optional(field("alternative", $._replacement_statement_fragment)),
        ),
        seq(
          kw($, "switch"),
          $._parenthesized_condition,
          optional(field("body", $._replacement_statement_fragment)),
        ),
      ),
    labeled_statement_fragment: ($) =>
      seq($._label, optional(field("body", $._replacement_statement_fragment))),
    _replacement_item: ($) =>
      choice(
        $._statement,
        $.declaration,
        $.declaration_or_expression_statement,
        $.function_definition,
      ),
    _replacement_control_fragment: ($) =>
      choice(
        $.jump_statement_fragment,
        $.selection_statement_fragment,
        $.labeled_statement_fragment,
        $.iteration_statement_fragment,
      ),
    _replacement_statement_fragment: ($) =>
      choice($._replacement_control_fragment, $._expression),
    declaration_fragment: ($) => $._declaration_with_declarators,
    label_or_bit_field: ($) =>
      prec.dynamic(
        6,
        seq($.identifier, p($, ":"), $._conditional, optional(p($, ";"))),
      ),
    struct_declaration_fragment: ($) =>
      seq($.specifier_qualifier_list, $.struct_declarator_list),
    _braced_initializer: ($) => braceList($, "initializer_list"),
    _macro_token_call: ($) =>
      choice(
        prec(
          1,
          seq(
            field("name", $.identifier),
            p($, "("),
            $._external_candidate_start,
            $._candidate_body,
          ),
        ),
        prec.dynamic(-2, seq(field("name", $._candidate_base), $._split_call)),
      ),
    _replacement_token_tree: ($) =>
      choice(
        alias($._macro_token_call, $.macro_invocation_candidate),
        alias($._external_candidate, $.macro_invocation_candidate),
        $.replacement_group,
        $.stringification,
        alias($._paste_operator, $.token_paste_operator),
        alias($._replacement_token, $.preprocessing_token),
      ),
    // Right recursion defers the token-list penalty until the end of the span.
    _replacement_fallback: ($) =>
      prec.dynamic(
        -replacementFallbackPenalty,
        seq($._replacement_token_tree, optional($._replacement_fallback)),
      ),
    replacement_group: ($) =>
      choice(
        ...delimiters.map(([open, close]) =>
          seq(
            open === "("
              ? choice(p($, open), alias($._atomic_open, "("))
              : p($, open),
            optional(
              choice(
                choice($._group_start, $._operand_start),
                seq($._group_raw, $._replacement_fallback),
                prec.dynamic(
                  replacementFallbackPenalty + 1,
                  seq(
                    $._group_c,
                    choice(
                      $._expression,
                      repeat1(
                        choice(
                          $._statement,
                          $.declaration,
                          $.declaration_or_expression_statement,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
            p($, close),
          ),
        ),
      ),
    _group_raw: ($) => choice($._group_start, $._operand_start),
    _group_c: ($) =>
      choice(
        prec.dynamic(-replacementFallbackPenalty, $._group_start),
        $._operand_start,
      ),
    _replacement_token: ($) =>
      choice(
        $._pp_atom,
        ...Object.values(punctuators)
          .filter((s) => !brackets.has(s))
          .map((s) => p($, s)),
      ),

    pp_tokens: ($) => repeat1($.preprocessing_token),
    preprocessing_token: ($) =>
      choice(
        $._pp_atom,
        ...Object.values(punctuators).map((text) => p($, text)),
      ),
    _pp_atom: ($) =>
      choice(
        ...preprocessingKeywords($),
        prec(-1, $.header_name),
        alias($._pp_constant, $.pp_number),
        alias($._invalid_macro_number, $.pp_number),
        alias($._line_digits, $.pp_number),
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
          seq(
            pp($, "if"),
            field("condition", alias($._pp_condition, $.pp_tokens)),
          ),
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
        field("condition", alias($._pp_condition, $.pp_tokens)),
        $._directive_end,
      ),
    _else_header: ($) => seq(branchHash($), pp($, "else"), $._directive_end),
    ...conditionalRules("external", ($) => repeat($._external_item)),
    if_section: ($) => seq($._transparent_start, sectionBody($, "")),
    ...branchRules("", ($) => repeat(controlDirective($))),
    ...conditionalRules("statement", ($) => optional($._body)),
    ...conditionalRules("initializer", ($) => optional($.initializer)),
    ...conditionalRules("expression", ($) => optional($._expression)),
    ...conditionalOperandRules("alignment_operand", "constant_expression"),
    ...conditionalOperandRules("sizeof_operand", "_expression"),
    ...conditionalOperandRules("type_argument", "_assignment"),
    ...specifierGroupRules("specifier_qualifiers"),
    ...repeatedRules("qualifiers", ($) => $.type_qualifier),
    ...repeatedRules("old_declarations", ($) =>
      alias($._old_declaration, $.declaration),
    ),
    ...conditionalRules("block", ($) => repeat($._block_item)),
    ...repeatedRules("member", ($) => $.struct_declaration),
    _repeated_list_commas: ($) => seq(p($, ","), repeat1(p($, ","))),
    ...callListGrammar(false).rules,
    ...parameterGrammar.rules,
    ...Object.assign(
      {},
      ...Object.entries(listItems).map(([list, item]) => listRules(list, item)),
    ),
    endif_line: ($) => seq(branchHash($), pp($, "endif"), $._directive_end),
    pragma_operator: ($) => pragmaOperator($, $._kw__Pragma),
    _leading_pragma: ($) => pragmaOperator($, $._leading_pragma_keyword),
    _trailing_pragma: ($) => pragmaOperator($, $._trailing_pragma_keyword),
  },
});
