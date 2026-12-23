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

static void restored_replacement_keeps_individual_tokens_until_newline(void) {
  Input input = begin("#define F(x) #x##if{(1e+]\nint");
  expect_token(&input, TOK_LAYOUT, "");
  expect_token(&input, TOK_DIRECTIVE_HASH, "#");
  expect_token(&input, TOK_PP_DEFINE, "define");
  expect_token(&input, TOK_LAYOUT, " ");
  expect_token(&input, TOK_IDENTIFIER, "F");
  assert(expect_token(&input, TOK_MACRO_OPEN, "(") < input.length - 4);
  expect_token(&input, TOK_IDENTIFIER, "x");
  expect_token(&input, TOK_P_RPAREN, ")");
  expect_token(&input, TOK_LAYOUT, " ");
  expect_token(&input, TOK_P_HASH, "#");
  restore(&input);
  expect_token(&input, TOK_IDENTIFIER, "x");
  expect_token(&input, TOK_P_PASTE, "##");
  expect_token(&input, TOK_IDENTIFIER, "if");
  assert(expect_token(&input, TOK_P_LBRACE, "{") < input.length - 4);
  expect_token(&input, TOK_P_LPAREN, "(");
  restore(&input);
  expect_token(&input, TOK_RAW_NUMBER_HEAD, "1");
  restore(&input);
  expect_token(&input, TOK_RAW_NUMBER_TAIL, "e+");
  expect_token(&input, TOK_P_RBRACKET, "]");
  expect_token(&input, TOK_DIRECTIVE_END, "\n");
  restore(&input);
  expect_token(&input, TOK_KW_INT, "int");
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

static void a_later_branch_with_code_selects_a_structural_section(void) {
  Input input =
    begin("#if X\n#if Y\n#pragma once\n#endif\n#else\nint x;\n#endif\n");
  input.valid[TOK_IF_HASH] = false;
  expect_token(&input, TOK_LAYOUT, "");
  restore(&input);
  expect_token(&input, TOK_STRUCTURAL_START, "");
  input.valid[TOK_IF_HASH] = true;
  expect_token(&input, TOK_IF_HASH, "#");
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
  restored_replacement_keeps_individual_tokens_until_newline();
  restored_numeric_parts_keep_their_original_ranges();
  a_dollar_and_splice_stay_inside_an_identifier();
  identifier_list_lookahead_keeps_the_open_paren_range();
  identifier_lists_restart_only_at_branches_with_content();
  a_later_branch_with_code_selects_a_structural_section();
  transparent_lookahead_preserves_a_long_comment_after_the_hash();
  transparent_marker_and_nesting_survive_scanner_restoration();
  restored_atomic_context_distinguishes_the_pragma_parentheses();
  directive_markers_keep_their_range_across_comments_and_splices();
  trigraph_splice_preserves_the_raw_keyword_range();
  overlapping_trigraph_starts_at_the_second_question_mark();
  line_comment_ends_at_the_unspliced_newline_or_eof();
  restored_macro_name_state_preserves_adjacency_across_splice();
}
