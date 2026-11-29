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

static bool at_end(const TSLexer *lexer) {
  const Input *input = (const Input *)lexer;
  return input->position == input->length;
}

static void move(TSLexer *lexer, bool skip) {
  (void)skip;
  Input *input = (Input *)lexer;
  assert(!at_end(lexer));
  ++input->position;
  lexer->lookahead = (unsigned char)input->source[input->position];
}

static void remember(TSLexer *lexer) {
  Input *input = (Input *)lexer;
  input->end = input->position;
}

static Input begin(const char *source) {
  Input input = {
    .lexer = {.advance = move, .mark_end = remember, .eof = at_end},
    .source = source,
    .length = strlen(source),
    .state = tree_sitter_c_external_scanner_create()
  };
  input.lexer.lookahead = (unsigned char)*source;
  for (size_t i = 0; i < TOKEN_COUNT; ++i) input.valid[i] = true;
  return input;
}

static void expect_token(Input *input, Token token, const char *spelling) {
  size_t start = input->position;
  assert(tree_sitter_c_external_scanner_scan(
    input->state,
    &input->lexer,
    input->valid
  ));
  assert(input->lexer.result_symbol == token);
  assert(input->end == start + strlen(spelling));
  assert(memcmp(input->source + start, spelling, strlen(spelling)) == 0);
  input->position = input->end;
  input->lexer.lookahead = (unsigned char)input->source[input->end];
}

static void finish(Input *input) {
  assert(at_end(&input->lexer));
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
  expect_token(&input, TOK_P_QUESTION, "?");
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

static void line_comment_ends_at_the_unspliced_newline_or_eof(void) {
  const char *spelling = "//?"
                         "?"
                         "?/\r\n";
  Input input = begin(
    "//?"
    "?"
    "?/\r\n\r\nint"
  );
  expect_token(&input, TOK_COMMENT, spelling);
  expect_token(&input, TOK_LAYOUT, "\r\n");
  expect_token(&input, TOK_KW_INT, "int");
  finish(&input);
  input = begin("//x\\\n");
  expect_token(&input, TOK_COMMENT, "//x\\\n");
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
  expect_token(&input, TOK_ESCAPE_SEQUENCE, "\\x74e");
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
  expect_token(&input, TOK_COMMENT, "/**/");
  expect_token(&input, TOK_PP_IF, "i\\\nf");
  expect_token(&input, TOK_LAYOUT, " ");
  expect_token(&input, TOK_IDENTIFIER, "X");
  expect_token(&input, TOK_DIRECTIVE_END, "\n");
  expect_token(&input, TOK_BRANCH_HASH, "#");
  expect_token(&input, TOK_PP_ELSE, "else");
  expect_token(&input, TOK_DIRECTIVE_END, "\n");
  input.valid[TOK_DIRECTIVE_HASH] = false;
  expect_token(&input, TOK_EXTRA_DIRECTIVE_HASH, "#");
  expect_token(&input, TOK_COMMENT, "// if");
  expect_token(&input, TOK_DIRECTIVE_END, "\n");
  finish(&input);
}

static void
transparent_lookahead_preserves_a_long_comment_after_the_hash(void) {
  const char *comment = "/* a directive name may follow a long comment */";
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
  expect_token(&input, TOK_COMMENT, comment);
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
  finish(&input);
}

static void restored_candidate_nesting_distinguishes_separators(void) {
  Input input = begin("((a,b),1e+)");
  expect_token(&input, TOK_P_LPAREN, "(");
  input.valid[TOK_CANDIDATE_CLOSE] = false;
  input.valid[TOK_EXTERNAL_CANDIDATE_START] = false;
  input.valid[TOK_CALL_START] = false;
  expect_token(&input, TOK_CANDIDATE_START, "");
  input.valid[TOK_CANDIDATE_CLOSE] = true;
  expect_token(&input, TOK_IDENTIFIER_LIST_OPEN, "(");
  restore(&input);
  expect_token(&input, TOK_IDENTIFIER, "a");
  expect_token(&input, TOK_P_COMMA, ",");
  expect_token(&input, TOK_IDENTIFIER, "b");
  expect_token(&input, TOK_P_RPAREN, ")");
  expect_token(&input, TOK_CANDIDATE_COMMA, ",");
  expect_token(&input, TOK_RAW_NUMBER_HEAD, "1");
  restore(&input);
  expect_token(&input, TOK_RAW_NUMBER_TAIL, "e+");
  expect_token(&input, TOK_CANDIDATE_CLOSE, ")");
  finish(&input);
}

int main(void) {
  restored_numeric_parts_keep_their_original_ranges();
  restored_candidate_nesting_distinguishes_separators();
  identifier_list_lookahead_keeps_the_open_paren_range();
  transparent_lookahead_preserves_a_long_comment_after_the_hash();
  transparent_marker_and_nesting_survive_scanner_restoration();
  restored_atomic_context_distinguishes_the_pragma_parentheses();
  directive_markers_keep_their_range_across_comments_and_splices();
  trigraph_splice_preserves_the_raw_keyword_range();
  overlapping_trigraph_starts_at_the_second_question_mark();
  line_comment_ends_at_the_unspliced_newline_or_eof();
  restored_macro_name_state_preserves_adjacency_across_splice();
}
