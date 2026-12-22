#include <string.h>
#include <assert.h>

#ifdef TREE_SITTER_REUSE_ALLOCATOR
#include <stdlib.h>
void *(*ts_current_calloc)(size_t, size_t) = calloc;
void (*ts_current_free)(void *) = free;
#endif

#include "../src/scanner.c"

typedef struct {
  TSLexer lexer;
  const char *source;
  size_t length, position, end;
  bool valid[TOKEN_COUNT];
  void *state;
} Input;

static bool mock_eof(const TSLexer *lexer) {
  const Input *input = (const Input *)lexer;
  return input->position == input->length;
}

static void mock_advance(TSLexer *lexer, bool skip) {
  (void)skip;
  Input *input = (Input *)lexer;
  assert(!mock_eof(lexer));
  ++input->position;
  lexer->lookahead = (unsigned char)input->source[input->position];
}

static void mock_mark_end(TSLexer *lexer) {
  Input *input = (Input *)lexer;
  input->end = input->position;
}

static Input begin(const char *source) {
  Input input = {
    .lexer =
      {.advance = mock_advance, .mark_end = mock_mark_end, .eof = mock_eof},
    .source = source,
    .length = strlen(source),
    .state = tree_sitter_c_external_scanner_create()
  };
  input.lexer.lookahead = (unsigned char)*source;
  for (size_t i = 0; i < TOKEN_COUNT; ++i) input.valid[i] = true;
  return input;
}

static size_t
expect_token(Input *input, enum Token token, const char *spelling) {
  size_t start = input->position;
  assert(tree_sitter_c_external_scanner_scan(
    input->state,
    &input->lexer,
    input->valid
  ));
  assert(input->lexer.result_symbol == token);
  assert(input->end == start + strlen(spelling));
  assert(memcmp(input->source + start, spelling, strlen(spelling)) == 0);
  size_t read_end = input->position;
  input->position = input->end;
  input->lexer.lookahead = (unsigned char)input->source[input->end];
  return read_end;
}

static void finish(Input *input) {
  assert(mock_eof(&input->lexer));
  assert(!tree_sitter_c_external_scanner_scan(
    input->state,
    &input->lexer,
    input->valid
  ));
  tree_sitter_c_external_scanner_destroy(input->state);
}

static void restore(Input *input) {
  char bytes[TREE_SITTER_SERIALIZATION_BUFFER_SIZE];
  unsigned length =
    tree_sitter_c_external_scanner_serialize(input->state, bytes);
  tree_sitter_c_external_scanner_destroy(input->state);
  input->state = tree_sitter_c_external_scanner_create();
  tree_sitter_c_external_scanner_deserialize(input->state, bytes, length);
}

static void trigraph_splice_preserves_the_raw_keyword_range(void) {
  Input input = begin(
    "in?"
    "?/\r\nt x;"
  );
  expect_token(
    &input,
    TOK_KW_INT,
    "in?"
    "?/\r\nt"
  );
  expect_token(&input, TOK_LAYOUT, " ");
  expect_token(&input, TOK_IDENTIFIER, "x");
  expect_token(&input, TOK_P_SEMI, ";");
  finish(&input);
}

static void overlapping_trigraph_starts_at_the_second_question_mark(void) {
  Input input = begin(
    "??"
    "?!"
  );
  expect_token(&input, TOK_LAYOUT, "");
  expect_token(&input, TOK_LAYOUT, "");
  expect_token(&input, TOK_P_QUESTION, "?");
  expect_token(&input, TOK_LAYOUT, "");
  expect_token(
    &input,
    TOK_P_PIPE,
    "?"
    "?!"
  );
  finish(&input);
}

static void restored_macro_name_state_preserves_adjacency_across_splice(void) {
  Input input = begin("#define F\\\n(");
  expect_token(&input, TOK_LAYOUT, "");
  expect_token(&input, TOK_DIRECTIVE_HASH, "#");
  expect_token(&input, TOK_PP_DEFINE, "define");
  expect_token(&input, TOK_LAYOUT, " ");
  expect_token(&input, TOK_IDENTIFIER, "F");
  restore(&input);
  expect_token(&input, TOK_LAYOUT, "\\\n");
  expect_token(&input, TOK_MACRO_OPEN, "(");
  finish(&input);
}

static void restored_replacement_delimiters_bound_the_next_lookahead(void) {
  const struct {
    const char *source, *opener;
    enum Token unpaired;
    uint32_t span;
  } cases[] = {
    {"{F(x)[i]{G(y) tail\n", "{", TOK_UNPAIRED_LBRACE, 0},
    {"[F(x)[i][G(y) tail\n", "[", TOK_UNPAIRED_LBRACKET, 2},
  };
  const enum Token valid[] = {
    TOK_MACRO_OPEN,
    TOK_IDENTIFIER,
    TOK_P_LPAREN,
    TOK_P_RPAREN,
    TOK_P_LBRACKET,
    TOK_P_RBRACKET,
    TOK_UNPAIRED_LBRACE,
    TOK_UNPAIRED_LBRACKET,
    TOK_LAYOUT,
    TOK_DIRECTIVE_END
  };
  for (size_t i = 0; i < COUNT(cases); ++i) {
    Input input = begin(cases[i].source);
    ((Payload *)input.state)->state.mode = REPLACEMENT;
    memset(input.valid, 0, sizeof(input.valid));
    for (size_t j = 0; j < COUNT(valid); ++j) input.valid[valid[j]] = true;
    expect_token(&input, cases[i].unpaired, cases[i].opener);
    restore(&input);
    Pairing *pairs = &((Payload *)input.state)->state.pairing;
    assert(pairs->remaining_delimiters == 7);
    assert(pairs->max_pair_span == cases[i].span);
    expect_token(&input, TOK_IDENTIFIER, "F");
    expect_token(&input, TOK_P_LPAREN, "(");
    expect_token(&input, TOK_IDENTIFIER, "x");
    expect_token(&input, TOK_P_RPAREN, ")");
    expect_token(&input, TOK_P_LBRACKET, "[");
    expect_token(&input, TOK_IDENTIFIER, "i");
    expect_token(&input, TOK_P_RBRACKET, "]");
    restore(&input);
    size_t read_end = expect_token(&input, cases[i].unpaired, cases[i].opener);
    assert(read_end < (size_t)(strstr(input.source, "tail") - input.source));
    expect_token(&input, TOK_IDENTIFIER, "G");
    expect_token(&input, TOK_P_LPAREN, "(");
    expect_token(&input, TOK_IDENTIFIER, "y");
    expect_token(&input, TOK_P_RPAREN, ")");
    expect_token(&input, TOK_LAYOUT, " ");
    expect_token(&input, TOK_IDENTIFIER, "tail");
    expect_token(&input, TOK_DIRECTIVE_END, "\n");
    finish(&input);
  }
}

static void one_probe_covers_every_delimiter_in_a_long_replacement(void) {
  enum { items = 24 };
  const char item[] = "ITEM(value[0]), ";
  char body[items * (sizeof(item) - 1) + 1];
  for (size_t i = 0; i < items; ++i)
    memcpy(body + i * (sizeof(item) - 1), item, sizeof(item));
  Input input = begin(body);
  Payload *payload = input.state;
  assert(!paired_delimiter(
    &input.lexer,
    &payload->state.pairing,
    REPLACEMENT,
    TOK_P_LBRACE
  ));
  restore(&input);
  payload = input.state;
  Pairing *pairs = &payload->state.pairing;
  const enum Token group[] =
    {TOK_P_LPAREN, TOK_P_LBRACKET, TOK_P_RBRACKET, TOK_P_RPAREN};
  for (size_t i = 0; i < items; ++i) {
    for (size_t j = 0; j < COUNT(group); ++j) {
      assert(pairing_cached(pairs, group[j]));
      assert(paired_delimiter(&input.lexer, pairs, REPLACEMENT, group[j]));
    }
  }
  assert(!pairs->remaining_delimiters);
  finish(&input);
}

static void line_comment_ends_at_the_unspliced_newline_or_eof(void) {
  const char *spelling = "//?"
                         "?"
                         "?/\r\n  //next";
  Input input = begin(
    "//?"
    "?"
    "?/\r\n  //next\r\nint"
  );
  expect_token(&input, TOK_COMMENT_START, "//");
  restore(&input);
  expect_token(&input, TOK_COMMENT_TEXT, spelling + 2);
  expect_token(&input, TOK_LINE_COMMENT_END, "");
  expect_token(&input, TOK_LAYOUT, "\r\n");
  expect_token(&input, TOK_KW_INT, "int");
  finish(&input);
  input = begin("//x\\\n");
  expect_token(&input, TOK_COMMENT_START, "//");
  expect_token(&input, TOK_COMMENT_TEXT, "x\\\n");
  expect_token(&input, TOK_LINE_COMMENT_END, "");
  finish(&input);
  input = begin("//x\\\nint hidden;\nint");
  expect_token(&input, TOK_COMMENT_START, "//");
  expect_token(&input, TOK_COMMENT_TEXT, "x\\\nint hidden;");
  expect_token(&input, TOK_LINE_COMMENT_END, "");
  expect_token(&input, TOK_LAYOUT, "\n");
  expect_token(&input, TOK_KW_INT, "int");
  finish(&input);
}

static void restored_atomic_context_distinguishes_the_pragma_parentheses(void) {
  Input input = begin("_Atomic\n#\n_Pragma(u8\"no\\x74e\")(int)");
  expect_token(&input, TOK_KW__ATOMIC, "_Atomic");
  expect_token(&input, TOK_LAYOUT, "\n");
  expect_token(&input, TOK_DIRECTIVE_HASH, "#");
  restore(&input);
  expect_token(&input, TOK_DIRECTIVE_END, "\n");
  expect_token(&input, TOK_KW__PRAGMA, "_Pragma");
  expect_token(&input, TOK_P_LPAREN, "(");
  expect_token(&input, TOK_ENCODING_PREFIX, "u8");
  expect_token(&input, TOK_STRING_OPEN, "\"");
  expect_token(&input, TOK_LITERAL_TEXT, "no");
  restore(&input);
  expect_token(&input, TOK_ESCAPE_PREFIX, "\\x");
  restore(&input);
  expect_token(&input, TOK_ESCAPE_DIGITS, "74e");
  expect_token(&input, TOK_LITERAL_CLOSE, "\"");
  restore(&input);
  expect_token(&input, TOK_P_RPAREN, ")");
  expect_token(&input, TOK_ATOMIC_OPEN, "(");
  expect_token(&input, TOK_KW_INT, "int");
  expect_token(&input, TOK_P_RPAREN, ")");
  finish(&input);
}

static void
directive_markers_keep_their_range_across_comments_and_splices(void) {
  Input input = begin("%:/**/i\\\nf X\n#else\n#// if\n");
  expect_token(&input, TOK_LAYOUT, "");
  expect_token(&input, TOK_IF_HASH, "%:");
  expect_token(&input, TOK_COMMENT_START, "/*");
  expect_token(&input, TOK_BLOCK_COMMENT_END, "*/");
  expect_token(&input, TOK_PP_IF, "i\\\nf");
  expect_token(&input, TOK_LAYOUT, " ");
  expect_token(&input, TOK_IDENTIFIER, "X");
  expect_token(&input, TOK_DIRECTIVE_END, "\n");
  expect_token(&input, TOK_BRANCH_HASH, "#");
  expect_token(&input, TOK_PP_ELSE, "else");
  expect_token(&input, TOK_DIRECTIVE_END, "\n");
  input.valid[TOK_DIRECTIVE_HASH] = false;
  expect_token(&input, TOK_EXTRA_DIRECTIVE_HASH, "#");
  expect_token(&input, TOK_COMMENT_START, "//");
  expect_token(&input, TOK_COMMENT_TEXT, " if");
  expect_token(&input, TOK_LINE_COMMENT_END, "");
  expect_token(&input, TOK_DIRECTIVE_END, "\n");
  finish(&input);
}

static void
transparent_lookahead_preserves_a_long_comment_after_the_hash(void) {
  const char *comment = " a directive name may follow a long comment ";
  Input input =
    begin("#/* a directive name may follow a long comment */if X\n#endif\n");
  input.valid[TOK_TRANSPARENT_START] = false;
  assert(
    !tree_sitter_c_external_scanner_scan(input.state, &input.lexer, input.valid)
  );
  input.position = 0;
  input.lexer.lookahead = '#';
  input.valid[TOK_TRANSPARENT_START] = true;
  expect_token(&input, TOK_TRANSPARENT_START, "");
  expect_token(&input, TOK_IF_HASH, "#");
  expect_token(&input, TOK_COMMENT_START, "/*");
  expect_token(&input, TOK_COMMENT_TEXT, comment);
  restore(&input);
  expect_token(&input, TOK_BLOCK_COMMENT_END, "*/");
  expect_token(&input, TOK_PP_IF, "if");
  expect_token(&input, TOK_LAYOUT, " ");
  expect_token(&input, TOK_IDENTIFIER, "X");
  expect_token(&input, TOK_DIRECTIVE_END, "\n");
  expect_token(&input, TOK_BRANCH_HASH, "#");
  expect_token(&input, TOK_PP_ENDIF, "endif");
  expect_token(&input, TOK_DIRECTIVE_END, "\n");
  finish(&input);
}

static void transparent_marker_and_nesting_survive_scanner_restoration(void) {
  Input input = begin("#if X\n#if Y\n#endif\n#endif\n");
  expect_token(&input, TOK_TRANSPARENT_START, "");
  restore(&input);
  for (int i = 0; i < 2; ++i) {
    if (i) expect_token(&input, TOK_TRANSPARENT_START, "");
    expect_token(&input, TOK_IF_HASH, "#");
    expect_token(&input, TOK_PP_IF, "if");
    expect_token(&input, TOK_LAYOUT, " ");
    expect_token(&input, TOK_IDENTIFIER, i == 0 ? "X" : "Y");
    expect_token(&input, TOK_DIRECTIVE_END, "\n");
    restore(&input);
  }
  for (int i = 0; i < 2; ++i) {
    if (i) expect_token(&input, TOK_BRANCH_TRIVIA_END, "");
    expect_token(&input, TOK_BRANCH_HASH, "#");
    expect_token(&input, TOK_PP_ENDIF, "endif");
    expect_token(&input, TOK_DIRECTIVE_END, "\n");
  }
  finish(&input);
}

static void identifier_list_lookahead_keeps_the_open_paren_range(void) {
  enum { depth = 32 };
  const char open[] = "#if X\n", close[] = "#endif\n", names[] = "a,b\n";
  char source
    [sizeof("(\n)") +
      depth * (sizeof(open) + sizeof(close) - 2) +
      sizeof(names) -
      1] = "(\n";
  char *next = source + 2;
  for (int i = 0; i < depth; ++i) {
    memcpy(next, open, sizeof(open) - 1);
    next += sizeof(open) - 1;
  }
  memcpy(next, names, sizeof(names) - 1);
  next += sizeof(names) - 1;
  for (int i = 0; i < depth; ++i) {
    memcpy(next, close, sizeof(close) - 1);
    next += sizeof(close) - 1;
  }
  memcpy(next, ")", sizeof(")"));
  Input input = begin(source);
  expect_token(&input, TOK_IDENTIFIER_LIST_OPEN, "(");
  tree_sitter_c_external_scanner_destroy(input.state);
}

static void identifier_lists_restart_only_at_branches_with_content(void) {
  const struct {
    const char *source;
    enum Token token;
  } cases[] = {
    {"(a\n#if X\nb\n#else\nc\n#endif\nd)", TOK_IDENTIFIER_LIST_OPEN},
    {"(a,\n#if X\n,b\n#else\n,c\n#endif\n)", TOK_IDENTIFIER_LIST_OPEN},
    {"(T\n#if X\n#pragma p\n#endif\nx)", TOK_P_LPAREN},
    {"(a,\n#if X\nT x\n#else\nb\n#endif\n)", TOK_P_LPAREN}
  };
  for (size_t i = 0; i < COUNT(cases); ++i) {
    Input input = begin(cases[i].source);
    expect_token(&input, cases[i].token, "(");
    tree_sitter_c_external_scanner_destroy(input.state);
  }
}

static void section_probe_keeps_the_start_of_the_interrupted_value(void) {
  Input input = begin("a + b\n#if A\n+ c\n#endif\n;");
  memset(input.valid, 0, sizeof(input.valid));
  input.valid[TOK_BEFORE_SECTION] = true;
  input.valid[TOK_IDENTIFIER] = true;
  input.valid[TOK_LAYOUT] = true;
  size_t read = expect_token(&input, TOK_BEFORE_SECTION, "");
  assert(read > strlen("a + b\n#if A\n"));
  restore(&input);
  expect_token(&input, TOK_IDENTIFIER, "a");
  tree_sitter_c_external_scanner_destroy(input.state);
}

static void a_dollar_and_splice_stay_inside_an_identifier(void) {
  Input input = begin("p$\\\nq+z");
  expect_token(&input, TOK_IDENTIFIER, "p$\\\nq");
  expect_token(&input, TOK_P_PLUS, "+");
  expect_token(&input, TOK_IDENTIFIER, "z");
  finish(&input);
}

static void restored_numeric_parts_keep_their_original_ranges(void) {
  Input input = begin("0X\\\n1\\\n.\\\nefP-20L");
  expect_token(&input, TOK_BASE_PREFIX, "0X");
  restore(&input);
  expect_token(&input, TOK_NUMBER_SPLICE, "\\\n");
  expect_token(&input, TOK_SIGNIFICAND_DIGITS, "1");
  expect_token(&input, TOK_SIGNIFICAND_SPLICE, "\\\n");
  expect_token(&input, TOK_DECIMAL_POINT, ".");
  restore(&input);
  expect_token(&input, TOK_SIGNIFICAND_SPLICE, "\\\n");
  expect_token(&input, TOK_FRACTION_DIGITS, "ef");
  expect_token(&input, TOK_EXPONENT_MARKER, "P");
  restore(&input);
  expect_token(&input, TOK_EXPONENT_SIGN, "-");
  expect_token(&input, TOK_EXPONENT_DIGITS, "20");
  expect_token(&input, TOK_FLOATING_SUFFIX, "L");
  restore(&input);
  expect_token(&input, TOK_NUMBER_END, "");
  finish(&input);
}

static void restored_pp_group_keeps_nested_delimiters_and_raw_numbers(void) {
  Input input = begin("((a,b),1e+),");
  expect_token(&input, TOK_P_LPAREN, "(");
  input.valid[TOK_PP_CLOSE] = false;
  input.valid[TOK_EXTERNAL_PP_START] = false;
  expect_token(&input, TOK_PP_START, "");
  input.valid[TOK_PP_CLOSE] = true;
  restore(&input);
  expect_token(&input, TOK_P_LPAREN, "(");
  restore(&input);
  expect_token(&input, TOK_IDENTIFIER, "a");
  expect_token(&input, TOK_P_COMMA, ",");
  expect_token(&input, TOK_IDENTIFIER, "b");
  expect_token(&input, TOK_P_RPAREN, ")");
  expect_token(&input, TOK_P_COMMA, ",");
  restore(&input);
  expect_token(&input, TOK_RAW_NUMBER_HEAD, "1");
  restore(&input);
  expect_token(&input, TOK_RAW_NUMBER_TAIL, "e+");
  expect_token(&input, TOK_PP_CLOSE, ")");
  restore(&input);
  expect_token(&input, TOK_P_COMMA, ",");
  finish(&input);
}

static void call_lookahead_certifies_the_calls_before_another_form(void) {
  const struct {
    const char *source;
    enum Token start;
    uint32_t certain;
  } cases[] = {
    {"p->x)", TOK_CALL_START, 0},
    {"p->)", TOK_PP_START, 0},
    {"p->x, int)", TOK_PP_START, 0},
    {"p.x[i,j])", TOK_CALL_START, 0},
    {"f(1), g(h(2)))", TOK_CALL_START, 3},
    {"f(1), g(int), h(2))", TOK_PP_START, 0},
    {"f(1), g(a[i,j]), h(2))", TOK_CALL_START, 3},
    {"f(1), (T)x, h(2))", TOK_CALL_START, 1},
    {"f(1) _Pragma(\"trace\"), g(2))", TOK_CALL_START, 3},
  };
  for (size_t i = 0; i < COUNT(cases); ++i) {
    Input input = begin(cases[i].source);
    Scanner *state = &((Payload *)input.state)->state;
    assert(inspect_call(&input.lexer, state) == cases[i].start);
    assert(state->certain_calls == cases[i].certain);
    finish(&input);
  }
}

static void call_lookahead_needs_the_closing_parenthesis(void) {
  const char *sources[] = {"p.x", "p.x\n#if A\n)"};
  for (size_t i = 0; i < COUNT(sources); ++i) {
    Input input = begin(sources[i]);
    assert(
      inspect_call(&input.lexer, &((Payload *)input.state)->state) ==
      TOKEN_COUNT
    );
    tree_sitter_c_external_scanner_destroy(input.state);
  }
}

static void restored_escapes_stop_at_the_last_logical_digit(void) {
  Input input = begin("\"\\1234\\u\\\n00\\\na0f\"");
  expect_token(&input, TOK_STRING_OPEN, "\"");
  expect_token(&input, TOK_ESCAPE_PREFIX, "\\");
  restore(&input);
  expect_token(&input, TOK_ESCAPE_DIGITS, "123");
  expect_token(&input, TOK_LITERAL_TEXT, "4");
  expect_token(&input, TOK_ESCAPE_PREFIX, "\\u");
  expect_token(&input, TOK_LINE_SPLICE, "\\\n");
  restore(&input);
  expect_token(&input, TOK_ESCAPE_DIGITS, "00\\\na0");
  expect_token(&input, TOK_LITERAL_TEXT, "f");
  expect_token(&input, TOK_LITERAL_CLOSE, "\"");
  finish(&input);
}

int main(void) {
  restored_escapes_stop_at_the_last_logical_digit();
  one_probe_covers_every_delimiter_in_a_long_replacement();
  restored_replacement_delimiters_bound_the_next_lookahead();
  call_lookahead_certifies_the_calls_before_another_form();
  call_lookahead_needs_the_closing_parenthesis();
  restored_numeric_parts_keep_their_original_ranges();
  a_dollar_and_splice_stay_inside_an_identifier();
  restored_pp_group_keeps_nested_delimiters_and_raw_numbers();
  identifier_list_lookahead_keeps_the_open_paren_range();
  identifier_lists_restart_only_at_branches_with_content();
  section_probe_keeps_the_start_of_the_interrupted_value();
  transparent_lookahead_preserves_a_long_comment_after_the_hash();
  transparent_marker_and_nesting_survive_scanner_restoration();
  restored_atomic_context_distinguishes_the_pragma_parentheses();
  directive_markers_keep_their_range_across_comments_and_splices();
  trigraph_splice_preserves_the_raw_keyword_range();
  overlapping_trigraph_starts_at_the_second_question_mark();
  line_comment_ends_at_the_unspliced_newline_or_eof();
  restored_macro_name_state_preserves_adjacency_across_splice();
}
