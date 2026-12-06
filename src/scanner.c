#include "tree_sitter/parser.h"
#include "tree_sitter/alloc.h"
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include "tokens.h"

typedef enum {
  LINE_START,
  CODE,
  DIRECTIVE_NAME,
  DIRECTIVE_BODY,
  INCLUDE_ARGUMENT,
  MACRO_NAME,
  AFTER_MACRO_NAME,
  MACRO_PARAMETERS,
  REPLACEMENT_START,
  REPLACEMENT,
  CONDITION,
  LINE_ARGUMENT,
  PRAGMA_ARGUMENT,
  STDC_OPTION,
  STDC_SWITCH
} Mode;

static bool in_directive(Mode mode) {
  return mode != LINE_START && mode != CODE;
}

static bool in_replacement(Mode mode) {
  return mode == REPLACEMENT_START || mode == REPLACEMENT;
}

static bool structured_numbers(Mode mode) {
  return in_replacement(mode) || mode == CONDITION;
}

enum { NO_ATOMIC, AFTER_ATOMIC };
typedef enum {
  INITIAL,
  ORDINARY,
  BEFORE_STRUCTURAL,
  AFTER_IDENTIFIER_LIST_OPEN,
  AFTER_CALL_START,
  AFTER_WRAPPER_OPEN,
  BEFORE_TRANSPARENT,
  ENTER_TRANSPARENT,
  IN_CONTROL_LINE,
  AFTER_TRIVIA,
  BEFORE_BRANCH_END
} GroupPhase;

typedef struct {
  char quote;
  uint8_t plain_questions;
} Literal;

typedef struct {
  Token part;
  bool hexadecimal;
} NumberCursor;

typedef struct {
  uint32_t first_run;
  uint16_t count, index;
  uint8_t first_matches;
} Matches;

enum { OBJECT_MACRO, FUNCTION_MACRO, VARIADIC_MACRO };

typedef struct {
  uint64_t shadowed_words;
  uint32_t remaining_delimiters, max_pair_span;
  Matches stringified, references;
  uint32_t paired_run, atomic;
  uint16_t name_bytes;
  uint8_t paired_kinds, run_paired, form, after_hash;
  bool raw_span;
} Macro;

enum { RUN_BLOCKED, RUN_VIABLE, RUN_CAST };

typedef struct {
  uint32_t groups, depth, end, tail_depth;
} CastRun;

typedef struct {
  Mode mode;
  bool expression_argument;
  CastRun cast_run;
  Macro macro;
  Literal literal;
  NumberCursor number;
  uint32_t candidate_depth, plain_call_depth, pending_wrappers, argument_depth;
  uint32_t atomic;
  GroupPhase group;
  enum {
    OTHER_TOKEN,
    CALLEE_NAME,
    CALLEE_OPEN,
    OTHER_OPEN,
    RAW_ARGUMENT,
    EXPRESSION_ARGUMENT
  } callee;
  uint32_t transparent_depth;
  uint32_t pending_openers;
  uint64_t transparent_openers;
} Scanner;

enum {
  C_ARGUMENT_FLAG = 0x20,
  RAW_SPAN_FLAG = 0x40,
  CAST_RUN_FLAG = 0x80,
  MODE_BYTES = 7,
  DEPTH_BYTES = MODE_BYTES + 7 * sizeof(uint32_t),
  WINDOW_BYTES = DEPTH_BYTES + sizeof(uint64_t),
  MACRO_LENGTH = offsetof(Macro, after_hash) + sizeof(uint8_t),
  MACRO_BYTES = WINDOW_BYTES + MACRO_LENGTH,
  MACRO_CAPACITY = TREE_SITTER_SERIALIZATION_BUFFER_SIZE - MACRO_BYTES
};

typedef struct {
  Scanner state;
  uint8_t macro_data[MACRO_CAPACITY];
} Payload;

typedef struct {
  uint8_t *data, *local;
  size_t length, capacity;
  Token keyword;
  bool variadic_name, failed;
} Word;

typedef struct {
  TSLexer *lexer;
  Word *word;
  uint64_t shadowed_words;
  char pending_character;
  NumberCursor *number;
  const Macro *definition;
  const uint8_t *parameter_data;
  bool candidate, invalid_hash, invalid_variadic;
  int32_t after_pragma_word;
} Reader;

enum { END = -1 };
#define COUNT(array) (sizeof(array) / sizeof((array)[0]))

static int32_t raw(Reader *r) {
  return r->lexer->eof(r->lexer) ? END : r->lexer->lookahead;
}

static void advance(Reader *r) {
  r->lexer->advance(r->lexer, false);
}
static void mark(Reader *r) {
  r->lexer->mark_end(r->lexer);
}

static int32_t trigraph(int32_t c) {
  switch (c) {
    case '=':
      return '#';
    case '/':
      return '\\';
    case '\'':
      return '^';
    case '(':
      return '[';
    case ')':
      return ']';
    case '!':
      return '|';
    case '<':
      return '{';
    case '>':
      return '}';
    case '-':
      return '~';
    default:
      return END;
  }
}

static int32_t source_character(Reader *r, bool mark_question) {
  int32_t c;
  if (r->pending_character) {
    c = r->pending_character;
    r->pending_character = 0;
  } else {
    c = raw(r);
    if (c == END) return END;
    advance(r);
  }
  if (c == '\r') {
    if (raw(r) == '\n') advance(r);
    return '\n';
  }
  if (c != '?' || raw(r) != '?') return c;
  if (mark_question) mark(r);
  advance(r);
  int32_t replacement = trigraph(raw(r));
  if (replacement == END) {
    r->pending_character = '?';
    return '?';
  }
  advance(r);
  return replacement;
}

static bool horizontal(int32_t c) {
  return c == ' ' || c == '\t' || c == '\v' || c == '\f';
}

static bool consume_splice_newline(Reader *r, bool mark_backslash) {
  int32_t c = raw(r);
  bool has_space = horizontal(c);
  if (has_space) {
    if (mark_backslash) mark(r);
    do {
      advance(r);
      c = raw(r);
    } while (horizontal(c));
  }
  if (c != '\n' && c != '\r') {
    if (has_space) r->pending_character = ' ';
    return false;
  }
  advance(r);
  if (raw(r) == (c == '\r' ? '\n' : '\r')) advance(r);
  return true;
}

static int32_t read_logical(Reader *r, bool mark_character) {
  int32_t c;
  do {
    c = source_character(r, mark_character);
  } while (c == '\\' && consume_splice_newline(r, mark_character));
  return c;
}

static int32_t logical(Reader *r) {
  return read_logical(r, false);
}

static bool basic_nondigit(int32_t c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_';
}

typedef struct {
  uint32_t first, last;
} Range;
static bool extended_nondigit(uint32_t c, bool initial) {
  static const Range ranges[] = {
    {0xa8, 0xa8},
    {0xaa, 0xaa},
    {0xad, 0xad},
    {0xaf, 0xaf},
    {0xb2, 0xb5},
    {0xb7, 0xba},
    {0xbc, 0xbe},
    {0xc0, 0xd6},
    {0xd8, 0xf6},
    {0xf8, 0x167f},
    {0x1681, 0x180d},
    {0x180f, 0x1fff},
    {0x200b, 0x200d},
    {0x202a, 0x202e},
    {0x203f, 0x2040},
    {0x2054, 0x2054},
    {0x2060, 0x206f},
    {0x2070, 0x218f},
    {0x2460, 0x24ff},
    {0x2776, 0x2793},
    {0x2c00, 0x2dff},
    {0x2e80, 0x2fff},
    {0x3004, 0x3007},
    {0x3021, 0x302f},
    {0x3031, 0x303f},
    {0x3040, 0xd7ff},
    {0xf900, 0xfd3d},
    {0xfd40, 0xfdcf},
    {0xfdf0, 0xfe44},
    {0xfe47, 0xfffd}
  };
  if (c < 0xa8 || c > 0xefffd) return false;
  if (c >= 0x10000) return (c & 0xffff) <= 0xfffd;
  if (
    initial &&
    ((c >= 0x300 && c <= 0x36f) ||
      (c >= 0x1dc0 && c <= 0x1dff) ||
      (c >= 0x20d0 && c <= 0x20ff) ||
      (c >= 0xfe20 && c <= 0xfe2f))
  )
    return false;
  for (size_t i = 0; i < COUNT(ranges); ++i) {
    if (c < ranges[i].first) return false;
    if (c <= ranges[i].last) return true;
  }
  return false;
}

typedef enum {
  ZERO,
  DECIMAL,
  OCTAL,
  BAD_OCTAL,
  HEX_PREFIX,
  HEX_INTEGER,
  DECIMAL_POINT,
  HEX_POINT,
  HEX_FRACTION,
  EXPONENT_MARK,
  EXPONENT_SIGN,
  EXPONENT_DIGITS,
  FLOAT_SUFFIX,
  UNSIGNED_SUFFIX,
  LONG_SUFFIX,
  LONG_LONG_SUFFIX,
  UNSIGNED_LONG_SUFFIX,
  INTEGER_SUFFIX_END,
  BAD_NUMBER
} NumberState;

typedef struct {
  NumberState state;
  int32_t long_letter;
} Number;

static bool decimal_digit(int32_t c) {
  return c >= '0' && c <= '9';
}
static bool hex_digit(int32_t c) {
  return decimal_digit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

static bool exponent_marker(int32_t c) {
  return (c | 32) == 'e' || (c | 32) == 'p';
}

static bool floating_suffix(int32_t c) {
  return (c | 32) == 'f' || (c | 32) == 'l';
}

static NumberState exponent_or_suffix(int32_t c) {
  if (c == 'e' || c == 'E') return EXPONENT_MARK;
  return floating_suffix(c) ? FLOAT_SUFFIX : BAD_NUMBER;
}

static NumberState integer_suffix(Number *number, int32_t c) {
  if (c == 'u' || c == 'U') return UNSIGNED_SUFFIX;
  if (c == 'l' || c == 'L') {
    number->long_letter = c;
    return LONG_SUFFIX;
  }
  return BAD_NUMBER;
}

static NumberState number_step(Number *number, int32_t c) {
  if (number->state == ZERO && (c == 'x' || c == 'X')) return HEX_PREFIX;
  switch (number->state) {
    case ZERO:
    case OCTAL:
    case BAD_OCTAL:
    case DECIMAL:
      if (decimal_digit(c)) {
        if (number->state == DECIMAL) return DECIMAL;
        return c < '8' && number->state != BAD_OCTAL ? OCTAL : BAD_OCTAL;
      }
      if (c == '.') return DECIMAL_POINT;
      if (c == 'e' || c == 'E') return EXPONENT_MARK;
      return number->state == BAD_OCTAL ? BAD_NUMBER
                                        : integer_suffix(number, c);
    case HEX_PREFIX:
      if (c == '.') return HEX_POINT;
      return hex_digit(c) ? HEX_INTEGER : BAD_NUMBER;
    case HEX_INTEGER:
      if (hex_digit(c)) return HEX_INTEGER;
      if (c == '.') return HEX_FRACTION;
      if (c == 'p' || c == 'P') return EXPONENT_MARK;
      return integer_suffix(number, c);
    case HEX_POINT:
      return hex_digit(c) ? HEX_FRACTION : BAD_NUMBER;
    case HEX_FRACTION:
      if (hex_digit(c)) return HEX_FRACTION;
      return c == 'p' || c == 'P' ? EXPONENT_MARK : BAD_NUMBER;
    case DECIMAL_POINT:
      return decimal_digit(c) ? DECIMAL_POINT : exponent_or_suffix(c);
    case EXPONENT_MARK:
      if (c == '+' || c == '-') return EXPONENT_SIGN;
      return decimal_digit(c) ? EXPONENT_DIGITS : BAD_NUMBER;
    case EXPONENT_SIGN:
      return decimal_digit(c) ? EXPONENT_DIGITS : BAD_NUMBER;
    case EXPONENT_DIGITS:
      if (decimal_digit(c)) return EXPONENT_DIGITS;
      return floating_suffix(c) ? FLOAT_SUFFIX : BAD_NUMBER;
    case UNSIGNED_SUFFIX:
      if (c != 'l' && c != 'L') return BAD_NUMBER;
      number->long_letter = c;
      return UNSIGNED_LONG_SUFFIX;
    case LONG_SUFFIX:
      if (c == number->long_letter) return LONG_LONG_SUFFIX;
      return c == 'u' || c == 'U' ? INTEGER_SUFFIX_END : BAD_NUMBER;
    case LONG_LONG_SUFFIX:
      return c == 'u' || c == 'U' ? INTEGER_SUFFIX_END : BAD_NUMBER;
    case UNSIGNED_LONG_SUFFIX:
      return c == number->long_letter ? INTEGER_SUFFIX_END : BAD_NUMBER;
    default:
      return BAD_NUMBER;
  }
}

static Token number_token(NumberState state) {
  switch (state) {
    case ZERO:
    case DECIMAL:
    case OCTAL:
    case HEX_INTEGER:
    case UNSIGNED_SUFFIX:
    case LONG_SUFFIX:
    case LONG_LONG_SUFFIX:
    case UNSIGNED_LONG_SUFFIX:
    case INTEGER_SUFFIX_END:
      return TOK_INTEGER_DIGITS;
    case DECIMAL_POINT:
    case EXPONENT_DIGITS:
    case FLOAT_SUFFIX:
      return TOK_SIGNIFICAND_DIGITS;
    default:
      return TOKEN_COUNT;
  }
}

enum { INCOMPLETE_UCN = -1, INVALID_UCN = -2 };

static int32_t universal_name(Reader *r, int32_t kind) {
  int digits = kind == 'u' ? 4 : kind == 'U' ? 8 : 0;
  if (!digits) return INCOMPLETE_UCN;
  uint32_t value = 0;
  for (int i = 0; i < digits; ++i) {
    int32_t c = logical(r);
    if (!hex_digit(c)) return INCOMPLETE_UCN;
    value = (value << 4) |
      (uint32_t)(decimal_digit(c) ? c - '0' : (c | 32) - 'a' + 10);
  }
  if (
    value > 0x10ffff ||
    (value >= 0xd800 && value <= 0xdfff) ||
    (value < 0xa0 && value != '$' && value != '@' && value != 0x60)
  )
    return INVALID_UCN;
  return (int32_t)value;
}

static bool continuing_nondigit(Reader *r, int32_t c, bool in_number) {
  if (basic_nondigit(c)) return true;
  if (c == '\\') {
    c = universal_name(r, logical(r));
    if (in_number) return c >= 0;
  }
  return extended_nondigit((uint32_t)c, false);
}

static Token lookup(const Spelling *table, size_t size, const char *word) {
  for (size_t i = 0; i < size; ++i) {
    if (strcmp(table[i].text, word) == 0) return table[i].token;
  }
  return TOK_IDENTIFIER;
}

static Token escape_sequence(Reader *r) {
  int32_t c = read_logical(r, true);
  if (c == 'x') {
    if (!hex_digit(logical(r))) return TOKEN_COUNT;
    do {
      mark(r);
    } while (hex_digit(logical(r)));
  } else if (c == 'u' || c == 'U') {
    if (universal_name(r, c) < 0) return TOKEN_COUNT;
    mark(r);
  } else if (c >= '0' && c <= '7') {
    mark(r);
    for (int i = 1; i < 3; ++i) {
      c = logical(r);
      if (c < '0' || c > '7') break;
      mark(r);
    }
  } else if (c > 0 && c < 128 && strchr("'\"?\\abfnrtv", (char)c)) {
    if (!r->pending_character) mark(r);
  } else {
    return TOKEN_COUNT;
  }
  return TOK_ESCAPE_SEQUENCE;
}

static char opening_quote(Token token) {
  if (token == TOK_STRING_OPEN) return '"';
  return token == TOK_CHARACTER_OPEN ? '\'' : 0;
}

static Token literal_piece(Reader *r, Literal *literal) {
  uint8_t questions = literal->plain_questions;
  literal->plain_questions = 0;
  if (questions && raw(r) == '?') {
    do {
      advance(r);
    } while (--questions && raw(r) == '?');
    mark(r);
    return TOK_LITERAL_TEXT;
  }
  int32_t c = source_character(r, true);
  if (c == END || c == '\n') return TOKEN_COUNT;
  if (c == literal->quote) {
    mark(r);
    literal->quote = 0;
    return TOK_LITERAL_CLOSE;
  }
  if (c == '\\') {
    if (!consume_splice_newline(r, false)) return escape_sequence(r);
    mark(r);
    return TOK_LINE_SPLICE;
  }
  uint8_t confirmed = 0;
  while (r->pending_character == '?') {
    c = source_character(r, false);
    if (c == '?') ++confirmed;
    if (c == '\\' || confirmed == UINT8_MAX) {
      literal->plain_questions = confirmed;
      return TOK_LITERAL_TEXT;
    }
  }
  while (!r->pending_character) {
    mark(r);
    c = source_character(r, false);
    if (c == END || c == '\n' || c == '\\' || c == literal->quote) break;
  }
  return TOK_LITERAL_TEXT;
}

static bool consume_block_comment(Reader *r) {
  bool star = false;
  for (;;) {
    int32_t c = logical(r);
    if (c == END) return false;
    if (star && c == '/') return true;
    star = c == '*';
  }
}

static int32_t after_directive_space(Reader *r, int32_t c) {
  for (;;) {
    if (c == '/') {
      if (logical(r) != '*') return '/';
      if (!consume_block_comment(r)) return END;
    } else if (!horizontal(c)) return c;
    c = logical(r);
  }
}

static void *
grow_buffer(void *data, void *local, size_t *capacity, size_t item_size) {
  if (*capacity > SIZE_MAX / item_size / 2) return NULL;
  size_t next = *capacity ? *capacity * 2 : 8;
  void *larger = ts_calloc(next, item_size);
  if (!larger) return NULL;
  if (data) memcpy(larger, data, *capacity * item_size);
  if (data != local) ts_free(data);
  *capacity = next;
  return larger;
}

static Word local_word(uint8_t *buffer, size_t capacity) {
  return (Word){.data = buffer, .local = buffer, .capacity = capacity};
}

static void free_word(Word *word) {
  if (word->data != word->local) ts_free(word->data);
}

static void append_character(Word *word, uint32_t c) {
  if (word->failed) return;
  do {
    if (word->length == word->capacity) {
      void *data = grow_buffer(
        word->data,
        word->local,
        &word->capacity,
        sizeof(*word->data)
      );
      if (!data) {
        word->failed = true;
        return;
      }
      word->data = data;
    }
    word->data[word->length++] = (uint8_t)((c & 0x7f) | (c > 0x7f ? 0x80 : 0));
    c >>= 7;
  } while (c);
}

typedef char keyword_mask_fits[TOK_KW__PRAGMA - TOK_LIB_ALIGNOF < 64 ? 1 : -1];

static uint64_t macro_word_bit(Token token) {
  return token >= TOK_LIB_ALIGNOF && token <= TOK_KW__PRAGMA
    ? UINT64_C(1) << (token - TOK_LIB_ALIGNOF)
    : 0;
}

enum { WORD_SIZE = sizeof("CX_LIMITED_RANGE") + 1 };

static int32_t
read_word(Reader *r, int32_t c, char word[WORD_SIZE], bool mark_word) {
  size_t length = 0;
  if (r->word) r->word->length = 0;
  for (;;) {
    if (r->word) append_character(r->word, c);
    if (length < WORD_SIZE - 1)
      word[length++] = c > 0 && c < 128 ? (char)c : '?';
    if (mark_word) mark(r);
    int32_t next = logical(r);
    c = next == '\\' ? universal_name(r, logical(r)) : next;
    if (!(decimal_digit(c) ||
          basic_nondigit(c) ||
          extended_nondigit((uint32_t)c, false))) {
      word[length] = '\0';
      return next;
    }
  }
}

static Token word_token(Reader *r, Mode mode, int32_t first, bool mark_word) {
  char word[WORD_SIZE];
  int32_t c = read_word(r, first, word, mark_word);
  if (
    (c == '"' || c == '\'') &&
    (!strcmp(word, "u") ||
      !strcmp(word, "U") ||
      !strcmp(word, "L") ||
      (c == '"' && !strcmp(word, "u8")))
  )
    return TOK_ENCODING_PREFIX;
  if (mode == DIRECTIVE_NAME)
    return lookup(directive_names, COUNT(directive_names), word);
  bool variadic_name =
    (r->word || r->definition) && !strcmp(word, "__VA_ARGS__");
  r->invalid_variadic =
    r->definition && r->definition->form != VARIADIC_MACRO && variadic_name;
  if (r->word) {
    r->word->keyword = lookup(source_words, COUNT(source_words), word);
    r->word->variadic_name = variadic_name;
  }
  if (!in_directive(mode) || in_replacement(mode)) {
    Token token = r->word ? r->word->keyword
                          : lookup(source_words, COUNT(source_words), word);
    if (token == TOK_KW__PRAGMA) r->after_pragma_word = c;
    return (r->shadowed_words & macro_word_bit(token)) ? TOK_IDENTIFIER : token;
  }
  if (mode == CONDITION && !strcmp(word, "defined")) return TOK_DEFINED;
  if (mode == PRAGMA_ARGUMENT && !strcmp(word, "STDC")) return TOK_STDC;
  if (
    mode == STDC_OPTION &&
    (!strcmp(word, "CX_LIMITED_RANGE") ||
      !strcmp(word, "FENV_ACCESS") ||
      !strcmp(word, "FP_CONTRACT"))
  )
    return TOK_STDC_OPTION;
  if (
    mode == STDC_SWITCH &&
    (!strcmp(word, "ON") || !strcmp(word, "OFF") || !strcmp(word, "DEFAULT"))
  )
    return TOK_STDC_SWITCH;
  return TOK_IDENTIFIER;
}

static Token directive_hash(Reader *r, int32_t c) {
  c = after_directive_space(r, c);
  if (c != 'i' && c != 'e') return TOK_P_HASH;
  char word[WORD_SIZE];
  read_word(r, c, word, false);
  switch (lookup(directive_names, COUNT(directive_names), word)) {
    case TOK_PP_IF:
    case TOK_PP_IFDEF:
    case TOK_PP_IFNDEF:
      return TOK_IF_HASH;
    case TOK_PP_ELIF:
    case TOK_PP_ELSE:
    case TOK_PP_ENDIF:
      return TOK_BRANCH_HASH;
    default:
      return TOK_P_HASH;
  }
}

static bool pp_number_continues(Reader *r, int32_t last, int32_t c) {
  return decimal_digit(c) ||
    c == '.' ||
    ((c == '+' || c == '-') && exponent_marker(last)) ||
    continuing_nondigit(r, c, true);
}

static Token number(Reader *r, Mode mode, int32_t first, int32_t last) {
  Number n = {first == '.' ? DECIMAL_POINT : first == '0' ? ZERO : DECIMAL, 0};
  bool pp = structured_numbers(mode);
  bool split = r->number && (!in_directive(mode) || pp);
  bool line_digits = mode == LINE_ARGUMENT && first != '.';
  // For .5, punctuation already marked the point and consumed the first digit.
  Token next = split && first == '.' ? TOK_FRACTION_DIGITS : 0;
  bool has_tail = next != 0;
  for (;;) {
    if (!next) mark(r);
    int32_t c = logical(r);
    if (!pp_number_continues(r, last, c)) break;
    if (!decimal_digit(c)) line_digits = false;
    n.state = number_step(&n, c);
    if (split && !next) {
      switch (n.state) {
        case HEX_PREFIX:
          mark(r);
          next = TOK_BASE_PREFIX;
          break;
        case DECIMAL_POINT:
          next = TOK_DECIMAL_POINT;
          break;
        case EXPONENT_MARK:
          next = TOK_EXPONENT_MARKER;
          break;
        case UNSIGNED_SUFFIX:
        case LONG_SUFFIX:
          next = TOK_INTEGER_SUFFIX;
          break;
        case FLOAT_SUFFIX:
          next = TOK_FLOATING_SUFFIX;
          break;
        default:
          break;
      }
    }
    if (next && n.state != HEX_PREFIX) has_tail = true;
    last = c;
  }
  if (line_digits) return TOK_LINE_DIGITS;
  if (in_directive(mode) && !pp) return TOK_PP_NUMBER;
  Token digits = number_token(n.state);
  if ((r->candidate || pp) && digits == TOKEN_COUNT) {
    if (!has_tail) return TOK_PP_NUMBER;
    r->number->part = TOK_RAW_NUMBER_TAIL;
    return TOK_RAW_NUMBER_HEAD;
  }
  if (split && digits != TOKEN_COUNT) {
    if (next == TOK_BASE_PREFIX) {
      *r->number = (NumberCursor){.part = digits, .hexadecimal = true};
      return TOK_BASE_PREFIX;
    }
    r->number->part = next;
    if (pp && !next) return TOK_PP_INTEGER_DIGITS;
    if (first == '.') return TOK_LEADING_DECIMAL_POINT;
  }
  return digits;
}

static bool number_digit(const NumberCursor *number, int32_t c) {
  return number->hexadecimal ? hex_digit(c) : decimal_digit(c);
}

static Token floating_continuation(int32_t c) {
  if (exponent_marker(c)) return TOK_EXPONENT_MARKER;
  return floating_suffix(c) ? TOK_FLOATING_SUFFIX : 0;
}

static Token number_piece(Reader *r, Mode mode) {
  Token part = r->number->part, next = 0;
  if (part == TOK_NUMBER_END) {
    mark(r);
    r->number->part = 0;
    return structured_numbers(mode) ? TOK_PP_NUMBER_END : TOK_NUMBER_END;
  }
  if (part == TOK_RAW_NUMBER_TAIL) {
    int32_t c = logical(r);
    if (!pp_number_continues(r, 0, c)) return TOKEN_COUNT;
    do {
      mark(r);
      int32_t last = c;
      c = logical(r);
      if (!pp_number_continues(r, last, c)) break;
    } while (true);
    r->number->part = 0;
    return part;
  }
  int32_t c = source_character(r, false);
  if (c == '\\' && consume_splice_newline(r, false)) {
    mark(r);
    if (part == TOK_DECIMAL_POINT || part == TOK_FRACTION_DIGITS)
      return TOK_SIGNIFICAND_SPLICE;
    return TOK_NUMBER_SPLICE;
  }
  if (part == TOK_SIGNIFICAND_DIGITS && c == '.')
    part = TOK_LEADING_DECIMAL_POINT;
  switch (part) {
    case TOK_INTEGER_DIGITS:
    case TOK_SIGNIFICAND_DIGITS:
    case TOK_FRACTION_DIGITS:
      if (!number_digit(r->number, c)) return TOKEN_COUNT;
      do {
        mark(r);
        c = logical(r);
      } while (number_digit(r->number, c));
      if (part == TOK_INTEGER_DIGITS) {
        if ((c | 32) == 'u' || (c | 32) == 'l') next = TOK_INTEGER_SUFFIX;
      } else next = c == '.' ? TOK_DECIMAL_POINT : floating_continuation(c);
      break;
    case TOK_DECIMAL_POINT:
    case TOK_LEADING_DECIMAL_POINT:
      if (c != '.') return TOKEN_COUNT;
      mark(r);
      c = logical(r);
      next = number_digit(r->number, c) ? TOK_FRACTION_DIGITS
                                        : floating_continuation(c);
      break;
    case TOK_EXPONENT_MARKER:
      if (!exponent_marker(c)) return TOKEN_COUNT;
      mark(r);
      c = logical(r);
      next = c == '+' || c == '-' ? TOK_EXPONENT_SIGN : TOK_EXPONENT_DIGITS;
      break;
    case TOK_EXPONENT_SIGN:
      if (c != '+' && c != '-') return TOKEN_COUNT;
      mark(r);
      next = TOK_EXPONENT_DIGITS;
      break;
    case TOK_EXPONENT_DIGITS:
      if (!decimal_digit(c)) return TOKEN_COUNT;
      do {
        mark(r);
        c = logical(r);
      } while (decimal_digit(c));
      if (floating_suffix(c)) next = TOK_FLOATING_SUFFIX;
      break;
    case TOK_INTEGER_SUFFIX:
      if ((c | 32) != 'u' && (c | 32) != 'l') return TOKEN_COUNT;
      do {
        mark(r);
        c = logical(r);
      } while ((c | 32) == 'u' || (c | 32) == 'l');
      break;
    case TOK_FLOATING_SUFFIX:
      if (!floating_suffix(c)) return TOKEN_COUNT;
      mark(r);
      break;
    default:
      return TOKEN_COUNT;
  }
  r->number->part = next ? next : TOK_NUMBER_END;
  if (next != TOK_DECIMAL_POINT && next != TOK_FRACTION_DIGITS)
    r->number->hexadecimal = false;
  return part;
}

static Token comment(Reader *r, bool block) {
  if (block) {
    if (!consume_block_comment(r)) return TOKEN_COUNT;
  } else {
    int32_t c;
    while ((c = raw(r)) != END && c != '\n' && c != '\r') {
      if (source_character(r, false) == '\\') consume_splice_newline(r, false);
    }
  }
  mark(r);
  return TOK_COMMENT;
}

static bool following_parameter(Reader *r, int32_t c);

static Token punctuation(Reader *r, Mode mode, int32_t first) {
  const Spelling *candidates[COUNT(punctuators)];
  size_t count = COUNT(punctuators);
  Token best = TOKEN_COUNT;
  int32_t c = first;
  for (size_t offset = 0; c > 0 && c < 128; ++offset) {
    size_t longer = 0;
    Token exact = TOKEN_COUNT;
    for (size_t i = 0; i < count; ++i) {
      const Spelling *entry = offset ? candidates[i] : &punctuators[i];
      if (entry->text[offset] != c) continue;
      if (entry->text[offset + 1]) candidates[longer++] = entry;
      else exact = entry->token;
    }
    if (exact != TOKEN_COUNT) {
      best = exact;
      if (!r->pending_character) mark(r);
    }
    if (!longer) break;
    c = logical(r);
    if (
      exact == TOK_P_HASH &&
      r->definition &&
      r->definition->form != OBJECT_MACRO
    ) {
      r->invalid_hash = true;
      if (c != (first == '%' ? '%' : '#')) {
        r->invalid_hash = !following_parameter(r, c);
        return best;
      }
    }
    if (offset == 0) {
      if (first == '/' && (c == '/' || c == '*')) return comment(r, c == '*');
      if (first == '.' && decimal_digit(c)) return number(r, mode, '.', c);
    }
    if (mode == LINE_START && exact == TOK_P_HASH && c != '#' && c != '%')
      return directive_hash(r, c);
    count = longer;
  }
  return best;
}

static Token header_name(Reader *r, int32_t first) {
  int32_t closing = first == '<' ? '>' : '"';
  Token fallback = first == '<' ? TOK_P_LT : TOKEN_COUNT;
  mark(r);
  int32_t c = logical(r);
  if (c == closing) return first == '"' ? TOK_STRING_OPEN : fallback;
  if (first == '<') {
    switch (c) {
      case '<':
        fallback = TOK_P_SHL;
        break;
      case '=':
        fallback = TOK_P_LE;
        break;
      case '%':
        fallback = TOK_P_LBRACE;
        break;
      case ':':
        fallback = TOK_P_LBRACKET;
        break;
    }
    if (fallback != TOK_P_LT) mark(r);
    if (c == '<') {
      c = logical(r);
      if (c == '=') {
        mark(r);
        fallback = TOK_P_SHL_ASSIGN;
      }
    }
  }
  while (c != END && c != '\n') {
    if (c == closing) {
      mark(r);
      return TOK_HEADER_NAME;
    }
    c = logical(r);
  }
  return fallback;
}

static Token read_token(Reader *r, Mode mode, int32_t first) {
  if (!r->pending_character) mark(r);
  int32_t character = first;
  if (first == '\\') {
    character = universal_name(r, logical(r));
    if (character == INVALID_UCN) return TOKEN_COUNT;
    if (character >= 0) mark(r);
  }
  if (mode == INCLUDE_ARGUMENT && (first == '<' || first == '"'))
    return header_name(r, first);
  if (basic_nondigit(first) || extended_nondigit((uint32_t)character, true))
    return word_token(r, mode, character, true);
  if (decimal_digit(first)) return number(r, mode, first, first);
  if (first == '"') return TOK_STRING_OPEN;
  if (first == '\'') return TOK_CHARACTER_OPEN;
  Token token = punctuation(r, mode, first);
  if (
    token == TOKEN_COUNT && first != '/' && (in_directive(mode) || r->candidate)
  )
    return TOK_OTHER_PREPROCESSING_TOKEN;
  return token;
}

static Token scan(Reader *r, Mode *next) {
  Mode mode = *next;
  int32_t first = source_character(r, true);
  if (first == END) return TOKEN_COUNT;
  if (first == '\\' && consume_splice_newline(r, true)) {
    mark(r);
    return TOK_LINE_SPLICE;
  }
  if (first == '\n') {
    mark(r);
    *next = LINE_START;
    return in_directive(mode) ? TOK_DIRECTIVE_END : TOK_LAYOUT;
  }
  if (horizontal(first)) {
    while (horizontal(raw(r))) advance(r);
    mark(r);
    if (mode == AFTER_MACRO_NAME) *next = REPLACEMENT_START;
    return TOK_LAYOUT;
  }
  Token token = read_token(r, mode, first);
  if (token == TOK_COMMENT) {
    if (mode == AFTER_MACRO_NAME) *next = REPLACEMENT_START;
  } else if (
    mode == LINE_START &&
    (token == TOK_P_HASH || token == TOK_IF_HASH || token == TOK_BRANCH_HASH)
  ) {
    if (token == TOK_P_HASH) token = TOK_DIRECTIVE_HASH;
    *next = DIRECTIVE_NAME;
  } else if (!in_directive(mode)) *next = CODE;
  else if (mode == DIRECTIVE_NAME) {
    switch (token) {
      case TOK_PP_DEFINE:
        *next = MACRO_NAME;
        break;
      case TOK_PP_INCLUDE:
        *next = INCLUDE_ARGUMENT;
        break;
      case TOK_PP_LINE:
        *next = LINE_ARGUMENT;
        break;
      case TOK_PP_PRAGMA:
        *next = PRAGMA_ARGUMENT;
        break;
      case TOK_PP_IF:
      case TOK_PP_ELIF:
        *next = CONDITION;
        break;
      default:
        *next = DIRECTIVE_BODY;
        break;
    }
  } else if (mode == MACRO_NAME && token == TOK_IDENTIFIER)
    *next = AFTER_MACRO_NAME;
  else if (mode == AFTER_MACRO_NAME) {
    if (token != TOK_P_LPAREN) return TOKEN_COUNT;
    token = TOK_MACRO_OPEN;
    *next = MACRO_PARAMETERS;
  } else if (mode == MACRO_PARAMETERS) {
    if (token == TOK_P_RPAREN) *next = REPLACEMENT_START;
  } else if (mode == REPLACEMENT_START) *next = REPLACEMENT;
  else if (token == TOK_STDC) *next = STDC_OPTION;
  else if (token == TOK_STDC_OPTION) *next = STDC_SWITCH;
  else if (!structured_numbers(mode)) *next = DIRECTIVE_BODY;
  return token;
}

typedef struct {
  uint32_t depth;
  unsigned step;
} PendingPragma;

// Replay past the original token mark without moving it.
typedef struct {
  TSLexer lexer;
  TSLexer *source;
  int32_t local[32];
  int32_t *data;
  size_t capacity, start, length, position, end;
  bool failed, macro_arguments;
  uint64_t shadowed_words;
  Word *word;
  Mode mode;
  uint32_t depth;
  uint32_t pragma_pairs;
  PendingPragma local_pragmas[4], *pragmas;
  size_t pragma_count, pragma_capacity;
} TokenProbe;

static bool probe_eof(const TSLexer *lexer) {
  const TokenProbe *p = (const TokenProbe *)lexer;
  return p->failed || (p->position == p->length && p->source->eof(p->source));
}

static void probe_seek(TokenProbe *p, size_t position) {
  p->position = position;
  p->lexer.lookahead =
    position < p->length ? p->data[position] : p->source->lookahead;
}

static void probe_advance(TSLexer *lexer, bool skip) {
  TokenProbe *p = (TokenProbe *)lexer;
  if (p->position == p->length && p->length == p->capacity) {
    if (p->start) {
      p->length -= p->start;
      memmove(p->data, p->data + p->start, p->length * sizeof(*p->data));
      p->position = p->length;
      p->end -= p->start;
      p->start = 0;
    } else {
      int32_t *data =
        grow_buffer(p->data, p->local, &p->capacity, sizeof(*data));
      if (!data) {
        p->failed = true;
        lexer->lookahead = 0;
        return;
      }
      p->data = data;
    }
  }
  if (p->position == p->length) {
    p->data[p->length++] = lexer->lookahead;
    p->source->advance(p->source, skip);
  }
  probe_seek(p, p->position + 1);
}

static void probe_mark(TSLexer *lexer) {
  TokenProbe *p = (TokenProbe *)lexer;
  if (p->position == p->length) p->start = p->position = p->length = 0;
  p->end = p->position;
}

static Token probe_piece(TokenProbe *p, Literal *literal) {
  Reader r = {
    .lexer = &p->lexer,
    .word = p->word,
    .shadowed_words = p->shadowed_words,
    .candidate = p->macro_arguments
  };
  Token token = literal ? literal_piece(&r, literal) : scan(&r, &p->mode);
  p->start = p->end;
  probe_seek(p, p->start);
  return p->failed ? TOKEN_COUNT : token;
}

static Token probe_token(TokenProbe *p) {
  Token token = probe_piece(p, NULL);
  if (token == TOK_LINE_SPLICE) return TOK_LAYOUT;
  if (token == TOK_ENCODING_PREFIX) {
    do {
      token = probe_piece(p, NULL);
    } while (token == TOK_LINE_SPLICE);
  }
  Literal literal = {.quote = opening_quote(token)};
  if (!literal.quote) return token;
  bool content = literal.quote == '"';
  for (;;) {
    Token part = probe_piece(p, &literal);
    if (part == TOKEN_COUNT) return TOKEN_COUNT;
    if (part == TOK_LITERAL_CLOSE) return content ? token : TOKEN_COUNT;
    if (part != TOK_LINE_SPLICE) content = true;
  }
}

static const Token pragma_operand[] =
  {TOK_P_LPAREN, TOK_STRING_OPEN, TOK_P_RPAREN};

static Token next_source_token(TokenProbe *p) {
  const bool replacement = in_replacement(p->mode);
  for (;;) {
    Mode before = p->mode;
    Token token = probe_token(p);
    if (token == TOKEN_COUNT) return token;
    if (token == TOK_IF_HASH) {
      ++p->depth;
      return token;
    }
    PendingPragma *pragma =
      p->pragma_count ? &p->pragmas[p->pragma_count - 1] : NULL;
    if (token == TOK_PP_ELIF || token == TOK_PP_ELSE || token == TOK_PP_ENDIF) {
      if (!p->depth || (pragma && pragma->depth == p->depth))
        return TOKEN_COUNT;
      if (token == TOK_PP_ENDIF) --p->depth;
      return token;
    }
    if (
      (in_directive(before) && !replacement) ||
      token == TOK_LAYOUT ||
      token == TOK_COMMENT ||
      token == TOK_DIRECTIVE_HASH ||
      token == TOK_BRANCH_HASH
    )
      continue;
    if (token == TOK_KW__PRAGMA) {
      if (p->pragma_count == p->pragma_capacity) {
        PendingPragma *more = grow_buffer(
          p->pragmas,
          p->local_pragmas,
          &p->pragma_capacity,
          sizeof(*more)
        );
        if (!more) return TOKEN_COUNT;
        p->pragmas = more;
      }
      p->pragmas[p->pragma_count++] = (PendingPragma){.depth = p->depth};
    } else if (!pragma) return token;
    else {
      if (pragma->depth != p->depth || token != pragma_operand[pragma->step])
        return TOKEN_COUNT;
      if (++pragma->step == COUNT(pragma_operand)) {
        --p->pragma_count;
        ++p->pragma_pairs;
      }
    }
  }
}

static void inspect_group(TokenProbe *p, Scanner *state) {
  Token first = probe_token(p);
  if (first != TOK_IF_HASH) {
    if (first == TOK_BRANCH_HASH && state->group == AFTER_TRIVIA)
      state->group = BEFORE_BRANCH_END;
    return;
  }
  state->group = BEFORE_STRUCTURAL;
  if (state->transparent_depth) {
    state->group = BEFORE_TRANSPARENT;
    return;
  }
  if (state->pending_openers) {
    if (state->transparent_openers & 1) state->group = BEFORE_TRANSPARENT;
    return;
  }
  // On a cache miss, scan again regardless of nesting depth.
  enum { WINDOW = 64 };
  uint8_t opener_at_depth[WINDOW];
  uint8_t remembered = 1;
  uint64_t closed = 0;
  p->depth = 1;
  uint32_t common_depth = UINT32_MAX;
  for (;;) {
    Token token = next_source_token(p);
    if (token == TOK_PP_ENDIF) {
      if (!p->depth) {
        state->group = BEFORE_TRANSPARENT;
        return;
      }
      if (p->depth < WINDOW && opener_at_depth[p->depth] < WINDOW)
        closed |= UINT64_C(1) << opener_at_depth[p->depth];
      if (p->depth < common_depth) common_depth = p->depth;
    } else if (token == TOK_IF_HASH) {
      if (p->depth <= WINDOW) opener_at_depth[p->depth - 1] = remembered;
      if (remembered < WINDOW) ++remembered;
    } else if (token != TOK_PP_ELIF && token != TOK_PP_ELSE) break;
  }
  uint32_t leading = p->depth < common_depth ? p->depth : common_depth;
  state->pending_openers = leading > remembered ? leading : remembered;
  state->transparent_openers = closed;
}

static bool possible_hash(const TSLexer *lexer) {
  return lexer->lookahead == '#' ||
    lexer->lookahead == '%' ||
    lexer->lookahead == '?';
}

static void init_probe(
  TokenProbe *probe,
  TSLexer *lexer,
  Mode mode,
  uint64_t shadowed_words
) {
  *probe = (TokenProbe){
    .lexer =
      {.lookahead = lexer->lookahead,
        .advance = probe_advance,
        .mark_end = probe_mark,
        .eof = probe_eof},
    .source = lexer,
    .data = probe->local,
    .capacity = COUNT(probe->local),
    .mode = mode,
    .shadowed_words = shadowed_words,
    .pragmas = probe->local_pragmas,
    .pragma_capacity = COUNT(probe->local_pragmas)
  };
}

static void finish_probe(TokenProbe *probe) {
  if (probe->pragmas != probe->local_pragmas) ts_free(probe->pragmas);
  if (probe->data != probe->local) ts_free(probe->data);
}

static void rewind_probe(TokenProbe *probe) {
  probe_seek(probe, probe->start);
}

static Token next_nontrivia(TokenProbe *probe) {
  Token token;
  do {
    token = probe_token(probe);
  } while (token == TOK_LAYOUT || token == TOK_COMMENT);
  return token;
}

static bool read_pragma_operand(TokenProbe *p) {
  for (size_t i = 0; i < COUNT(pragma_operand); ++i) {
    if (next_source_token(p) != pragma_operand[i]) return false;
  }
  return true;
}

static Token
preprocessing_pragma(Reader *r, Mode mode, bool argument, const bool *valid) {
  if (
    !valid[TOK_PRAGMA_NAME] &&
    !valid[TOK_LEADING_PRAGMA_KEYWORD] &&
    !valid[TOK_TRAILING_PRAGMA_KEYWORD]
  )
    return TOK_KW__PRAGMA;
  TokenProbe p;
  init_probe(&p, r->lexer, mode, r->shadowed_words);
  p.macro_arguments = argument;
  if (r->after_pragma_word != END) {
    p.data[p.length++] = r->after_pragma_word;
    probe_seek(&p, 0);
  }
  Token result = TOK_PRAGMA_NAME;
  if (read_pragma_operand(&p)) {
    result = TOK_KW__PRAGMA;
    if (argument && valid[TOK_LEADING_PRAGMA_KEYWORD])
      result = TOK_LEADING_PRAGMA_KEYWORD;
    else if (valid[TOK_TRAILING_PRAGMA_KEYWORD]) {
      Token after = next_nontrivia(&p);
      if (
        (in_replacement(mode) &&
          (after == TOK_DIRECTIVE_END ||
            (after == TOKEN_COUNT && p.lexer.eof(&p.lexer)))) ||
        (argument && (after == TOK_P_COMMA || after == TOK_P_RPAREN))
      )
        result = TOK_TRAILING_PRAGMA_KEYWORD;
    }
  }
  finish_probe(&p);
  return result;
}

static int compare_words(const void *left, const void *right) {
  const Word *a = left, *b = right;
  if (a->length != b->length) return a->length < b->length ? -1 : 1;
  return memcmp(a->data, b->data, a->length);
}

static unsigned match_bytes(const Matches *matches) {
  return (matches->count + 7u) / 8;
}

static unsigned macro_bytes(const Macro *macro) {
  return macro->name_bytes
    ? macro->name_bytes
    : match_bytes(&macro->stringified) + match_bytes(&macro->references);
}

static void
record_reference(Matches *record, uint8_t *decisions, bool matches) {
  if (!record->count) {
    if (!record->first_run) record->first_matches = matches;
    if (record->first_matches == matches && record->first_run < UINT32_MAX) {
      ++record->first_run;
      return;
    }
  }
  if (record->count < MACRO_CAPACITY * 8) {
    unsigned bit = record->count++;
    if (!(bit % 8)) decisions[bit / 8] = 0;
    if (matches) decisions[bit / 8] |= (uint8_t)(1u << (bit % 8));
  }
}

static bool take_reference(Matches *record, const uint8_t *decisions) {
  if (record->first_run) {
    --record->first_run;
    return record->first_matches;
  }
  if (record->index >= record->count) return false;
  unsigned bit = record->index++;
  return (decisions[bit / 8] & (1u << (bit % 8))) != 0;
}

static bool
save_names(Macro *macro, uint8_t *data, const Word *names, size_t count) {
  size_t used = 0;
  for (size_t i = 0; i < count; ++i) {
    const Word *name = &names[i];
    if (MACRO_CAPACITY - used < 2 || name->length > MACRO_CAPACITY - used - 2)
      return false;
    uint16_t bytes = (uint16_t)name->length;
    memcpy(data + used, &bytes, sizeof(bytes));
    used += sizeof(bytes);
    memcpy(data + used, name->data, bytes);
    used += bytes;
  }
  macro->name_bytes = (uint16_t)used;
  return true;
}

static bool known_parameter(const Macro *macro, const Word *word) {
  return (macro->form == VARIADIC_MACRO && word->variadic_name) ||
    (macro->shadowed_words & macro_word_bit(word->keyword));
}

static bool
saved_parameter(const Macro *macro, const uint8_t *data, const Word *word) {
  if (word->failed) return false;
  for (unsigned i = 0; i + sizeof(uint16_t) <= macro->name_bytes;) {
    uint16_t bytes;
    memcpy(&bytes, data + i, sizeof(bytes));
    i += sizeof(bytes);
    if (bytes > macro->name_bytes - i) return false;
    if (bytes == word->length && bytes && !memcmp(data + i, word->data, bytes))
      return true;
    i += bytes;
  }
  return false;
}

static bool spelled_parameters(const Macro *macro) {
  return macro->name_bytes ||
    macro->form == VARIADIC_MACRO ||
    macro->shadowed_words;
}

static void init_replacement_probe(
  TokenProbe *probe,
  TSLexer *lexer,
  const Macro *macro,
  Word *word
) {
  init_probe(probe, lexer, REPLACEMENT, macro->shadowed_words);
  if (spelled_parameters(macro)) probe->word = word;
}

// Without saved names, consume cached decisions in source order.
static bool macro_parameter(
  Macro *macro,
  const uint8_t *data,
  const Word *word,
  bool stringified
) {
  if (known_parameter(macro, word)) return true;
  if (macro->name_bytes) return saved_parameter(macro, data, word);
  return stringified ? take_reference(&macro->stringified, data)
                     : take_reference(
                         &macro->references,
                         data + match_bytes(&macro->stringified)
                       );
}

static bool following_parameter(Reader *r, int32_t c) {
  c = after_directive_space(r, c);
  if (c == '\\') c = universal_name(r, logical(r));
  if (!basic_nondigit(c) && !extended_nondigit((uint32_t)c, true)) return false;
  uint8_t local[64];
  Word word = local_word(local, COUNT(local));
  Reader probe = *r;
  probe.word = &word;
  Macro macro = *r->definition;
  bool unknown = macro.stringified.index == MACRO_CAPACITY * 8;
  bool parameter =
    word_token(&probe, REPLACEMENT, c, false) == TOK_IDENTIFIER &&
    !probe.invalid_variadic &&
    (unknown || macro_parameter(&macro, r->parameter_data, &word, true));
  free_word(&word);
  return parameter;
}

static void
inspect_definition(TSLexer *lexer, Macro *macro, uint8_t *decisions) {
  TokenProbe probe;
  init_probe(&probe, lexer, DIRECTIVE_BODY, 0);
  Word word = {0}, *parameters = NULL;
  size_t count = 0, capacity = 0;
  bool variadic = false, header = true, after_hash = false;
  uint8_t references[MACRO_CAPACITY];
  probe.word = &word;
  for (;;) {
    Token t = next_nontrivia(&probe);
    if (word.failed) break;
    if (header) {
      if (t == TOK_P_RPAREN) {
        if (variadic) macro->form = VARIADIC_MACRO;
        if (save_names(macro, decisions, parameters, count)) break;
        header = false;
        probe.mode = REPLACEMENT;
        probe.shadowed_words = macro->shadowed_words;
        if (count > 1)
          qsort(parameters, count, sizeof(*parameters), compare_words);
      } else if (t == TOK_IDENTIFIER) {
        uint64_t bit = macro_word_bit(word.keyword);
        if (bit) {
          macro->shadowed_words |= bit;
          continue;
        }
        if (count == capacity) {
          void *data =
            grow_buffer(parameters, NULL, &capacity, sizeof(*parameters));
          if (!data) break;
          parameters = data;
        }
        parameters[count++] = word;
        word = (Word){0};
      } else if (t == TOK_P_ELLIPSIS) variadic = true;
      else if (t != TOK_P_COMMA) break;
    } else {
      if (t == TOKEN_COUNT || t == TOK_DIRECTIVE_END) break;
      if (t == TOK_IDENTIFIER && !known_parameter(macro, &word)) {
        bool matches = count &&
          bsearch(&word, parameters, count, sizeof(*parameters), compare_words);
        if (after_hash)
          record_reference(&macro->stringified, decisions, matches);
        else record_reference(&macro->references, references, matches);
      }
      after_hash = t == TOK_P_HASH;
    }
  }
  if (!header) {
    unsigned offset = match_bytes(&macro->stringified);
    unsigned limit = (MACRO_CAPACITY - offset) * 8;
    if (macro->references.count > limit)
      macro->references.count = (uint16_t)limit;
    memcpy(decisions + offset, references, match_bytes(&macro->references));
  }
  free_word(&word);
  for (size_t i = 0; i < count; ++i) ts_free(parameters[i].data);
  ts_free(parameters);
  finish_probe(&probe);
}

static bool delimiter(Token token) {
  return token >= TOK_P_LBRACKET && token <= TOK_P_RBRACE;
}

enum { DELIMITER_KINDS = TOK_P_RBRACE - TOK_P_LBRACKET + 1 };

static unsigned delimiter_bit(Token token) {
  return 1u << (token - TOK_P_LBRACKET);
}

static bool opening_delimiter(Token token) {
  return token == TOK_P_LPAREN ||
    token == TOK_P_LBRACE ||
    token == TOK_P_LBRACKET;
}

static bool identifier_token(Token token) {
  return token == TOK_IDENTIFIER ||
    token == TOK_MACRO_PARAMETER_REFERENCE ||
    token == TOK_LIB_ALIGNOF ||
    token == TOK_LIB_OFFSETOF ||
    token == TOK_LIB_VA_ARG;
}

typedef struct {
  size_t parent, parent_paren, end;
  Token token;
  bool call, paired;
} Delimiter;

static bool probed_callee(
  Macro *names,
  const uint8_t *data,
  const Word *word,
  Token token,
  bool after_hash
) {
  return identifier_token(token) &&
    !(after_hash &&
      token == TOK_IDENTIFIER &&
      macro_parameter(names, data, word, true));
}

static void cache_delimiters(Macro *macro, Delimiter *events, size_t length) {
  for (size_t i = 0; i < length; ++i) {
    if (events[i].call && events[i].end) {
      size_t end = events[i].end;
      while (i < end) events[++i].paired = true;
    }
  }
  macro->run_paired = events[0].paired;
  size_t i = 0;
  while (i < length && events[i].paired == macro->run_paired) ++i;
  macro->paired_run = (uint32_t)i;
  if (i == length || macro->remaining_delimiters) return;

  unsigned paired = 0, unpaired = 0;
  size_t longest = 0;
  for (; i < length; ++i) {
    unsigned kind = delimiter_bit(events[i].token);
    if (events[i].paired) paired |= kind;
    else unpaired |= kind;
    if (events[i].end) {
      size_t span = events[i].end - i + 1;
      if (span > longest) longest = span;
    }
  }
  macro->remaining_delimiters = (uint32_t)length;
  macro->paired_kinds = (uint8_t)paired;
  macro->max_pair_span = (paired & unpaired) ? (uint32_t)longest : 0;
}

static void inspect_delimiters(
  TSLexer *lexer,
  Macro *macro,
  const uint8_t *data,
  Token first,
  bool name
) {
  Delimiter local[32], *events = local;
  size_t capacity = COUNT(local), length = 0, top = SIZE_MAX;
  size_t paren = SIZE_MAX, calls = 0;
  size_t limit = macro->remaining_delimiters;
  if (macro->max_pair_span < limit) limit = macro->max_pair_span;
  uint8_t spelling[64];
  Word word = local_word(spelling, COUNT(spelling));
  Macro names = *macro;
  TokenProbe probe;
  init_replacement_probe(&probe, lexer, macro, &word);
  Token t = first;
  bool after_hash = false;
  for (;;) {
    if (delimiter(t)) {
      if (length == capacity) {
        void *grown = grow_buffer(events, local, &capacity, sizeof(*events));
        if (!grown) break;
        events = grown;
      }
      size_t i = length++;
      events[i] = (Delimiter){.token = t, .parent = top, .parent_paren = paren};
      if (opening_delimiter(t)) {
        top = i;
        if (t == TOK_P_LPAREN) {
          paren = i;
          if (name) {
            events[i].call = true;
            ++calls;
          }
        }
      } else {
        if (t == TOK_P_RPAREN && paren != SIZE_MAX) {
          if (events[paren].call) {
            top = paren;
            --calls;
          }
          paren = events[paren].parent_paren;
        }
        if (top != SIZE_MAX && t == events[top].token + 1) {
          events[i].paired = events[top].paired = true;
          events[top].end = i;
          top = events[top].parent;
        } else top = SIZE_MAX;
        if (top == SIZE_MAX && !calls) break;
      }
      if (length == limit) {
        // Only the first opener has exhausted its possible matching span.
        length = 1;
        break;
      }
    }
    name = probed_callee(&names, data, &word, t, after_hash);
    after_hash = t == TOK_P_HASH;
    t = next_nontrivia(&probe);
    if (t == TOKEN_COUNT || t == TOK_DIRECTIVE_END) break;
  }
  cache_delimiters(macro, events, length);
  if (events != local) ts_free(events);
  free_word(&word);
  finish_probe(&probe);
}

static bool pairing_cached(const Macro *macro, Token token) {
  return macro->paired_run ||
    (macro->remaining_delimiters &&
      (!macro->max_pair_span || !(macro->paired_kinds & delimiter_bit(token))));
}

static bool delimiter_pairing(
  TSLexer *lexer,
  Macro *macro,
  const uint8_t *data,
  Token token,
  bool name
) {
  if (!pairing_cached(macro, token)) {
    if (!opening_delimiter(token)) return false;
    inspect_delimiters(lexer, macro, data, token, name);
  }
  return macro->paired_run ? macro->run_paired
                           : (macro->paired_kinds & delimiter_bit(token)) != 0;
}

static void advance_delimiter(Macro *macro) {
  if (macro->paired_run) --macro->paired_run;
  if (macro->remaining_delimiters && !--macro->remaining_delimiters) {
    macro->max_pair_span = 0;
    macro->paired_kinds = 0;
  }
}

static bool paired_delimiter(
  TSLexer *lexer,
  Macro *macro,
  const uint8_t *data,
  Token token,
  bool name
) {
  bool paired = delimiter_pairing(lexer, macro, data, token, name);
  advance_delimiter(macro);
  return paired;
}

static bool starts_directive(Token token) {
  return token == TOK_IF_HASH ||
    token == TOK_BRANCH_HASH ||
    token == TOK_DIRECTIVE_HASH;
}

static bool has_following_preprocessing_token(TSLexer *lexer) {
  TokenProbe probe;
  init_probe(&probe, lexer, DIRECTIVE_BODY, 0);
  Token token = next_nontrivia(&probe);
  finish_probe(&probe);
  return token != TOK_DIRECTIVE_END && token != TOKEN_COUNT;
}

typedef enum {
  C_ONLY_CALL,
  PLAIN_CALL,
  OUTER_CALL,
  RAW_CALL,
  POSSIBLE_CALL
} CallForm;

static bool primary_token(Token token) {
  return identifier_token(token) ||
    token == TOK_INTEGER_DIGITS ||
    token == TOK_SIGNIFICAND_DIGITS ||
    token == TOK_STRING_OPEN ||
    token == TOK_CHARACTER_OPEN;
}

static bool adjacent_operands(Token previous, Token token) {
  return primary_token(previous) &&
    primary_token(token) &&
    !(previous == TOK_STRING_OPEN && token == TOK_STRING_OPEN);
}

static bool preprocessing_only_token(Token token) {
  return token == TOK_OTHER_PREPROCESSING_TOKEN ||
    token == TOK_PP_NUMBER ||
    token == TOK_P_PASTE;
}

static bool expression_start(Token token) {
  return primary_token(token) ||
    token == TOK_P_LPAREN ||
    token == TOK_KW_SIZEOF ||
    token == TOK_KW__ALIGNOF ||
    token == TOK_KW__GENERIC ||
    token == TOK_P_INC ||
    token == TOK_P_DEC ||
    (token >= TOK_P_AMP && token <= TOK_P_BANG);
}

static bool expression_end(Token token) {
  return primary_token(token) ||
    token == TOK_P_RPAREN ||
    token == TOK_P_RBRACKET ||
    token == TOK_P_RBRACE ||
    token == TOK_P_INC ||
    token == TOK_P_DEC;
}

static bool shared_cast_operator(Token t) {
  return t == TOK_P_MINUS ||
    t == TOK_P_PLUS ||
    t == TOK_P_AMP ||
    t == TOK_P_STAR;
}

static bool cast_only_operand(Token t) {
  return primary_token(t) ||
    t == TOK_P_LBRACE ||
    t == TOK_P_BANG ||
    t == TOK_P_TILDE ||
    t == TOK_KW_SIZEOF ||
    t == TOK_KW__ALIGNOF ||
    t == TOK_KW__GENERIC;
}

static Token next_cast_token(TokenProbe *probe) {
  if (in_directive(probe->mode) && !in_replacement(probe->mode))
    return next_nontrivia(probe);
  Token t;
  do {
    t = next_source_token(probe);
  } while (
    t == TOK_IF_HASH ||
    t == TOK_PP_ELIF ||
    t == TOK_PP_ELSE ||
    t == TOK_PP_ENDIF
  );
  return probe->depth ? TOK_IF_HASH : t;
}

static bool replacement_cast_tail(TokenProbe *probe, Token t) {
  size_t parens = 0, brackets = 0, questions = 0;
  Token last = TOK_P_RPAREN;
  for (;;) {
    if (t == TOKEN_COUNT || t == TOK_DIRECTIVE_END) break;
    if (t == TOK_P_LPAREN) ++parens;
    else if (t == TOK_P_RPAREN) {
      if (!parens) break;
      --parens;
    } else if (!parens) {
      if (t == TOK_P_LBRACKET) ++brackets;
      else if (t == TOK_P_RBRACKET) {
        if (!brackets) break;
        if (!expression_end(last)) return false;
        --brackets;
      } else if (t == TOK_P_QUESTION) ++questions;
      else if (t == TOK_P_COLON) {
        if (!questions) break;
        --questions;
      } else if (
        t == TOK_P_SEMI ||
        t == TOK_P_RBRACE ||
        (t == TOK_P_COMMA && !brackets && !questions)
      )
        break;
      else if (
        t == TOK_OTHER_PREPROCESSING_TOKEN ||
        t == TOK_P_PASTE ||
        t == TOK_RAW_NUMBER_HEAD
      )
        return false;
    }
    last = t;
    t = next_source_token(probe);
  }
  return !parens && !brackets && !questions && expression_end(last);
}

static Token
cast_chain_ahead(TokenProbe *p, CastRun *run, bool cached, bool c_operand) {
  if (cached && run->end != RUN_VIABLE)
    return run->end == RUN_CAST ? TOK_CAST_OPERAND_CLOSE : TOKEN_COUNT;
  bool replacement = in_replacement(p->mode);
  bool remember = !cached && !run->groups;
  uint32_t groups = 0;
  Token t;
  do {
    t = next_cast_token(p);
    if (!groups && !identifier_token(t)) return TOKEN_COUNT;
    if (groups == 1 && t == TOK_P_RPAREN) return TOKEN_COUNT;
    if (t != TOK_P_RPAREN && !expression_start(t)) return TOKEN_COUNT;
    if (cached && groups) return TOK_CAST_CHAIN_CLOSE;
    size_t depth = 1, brackets = 0;
    Token last = TOK_P_LPAREN;
    for (;;) {
      if (t == TOK_P_RPAREN) {
        if (!brackets && last != TOK_P_LPAREN && !expression_end(last)) {
          if (c_operand && depth == 1) {
            if (remember) {
              run->groups = groups;
              run->end = RUN_CAST;
            }
            return TOK_CAST_OPERAND_CLOSE;
          }
          if (!groups) return TOKEN_COUNT;
        }
        if (!--depth) break;
      } else if (t == TOK_P_LPAREN) ++depth;
      else if (t == TOK_P_LBRACKET) ++brackets;
      else if (t == TOK_P_RBRACKET && brackets) --brackets;
      else if (
        t == TOKEN_COUNT || t == TOK_DIRECTIVE_END || starts_directive(t)
      )
        return TOKEN_COUNT;
      last = t;
      t = next_cast_token(p);
    }
    ++groups;
    if (remember) {
      run->groups = groups - 1;
      run->end = RUN_BLOCKED;
    }
    t = next_cast_token(p);
  } while (t == TOK_P_LPAREN);
  bool postfix = t == TOK_P_INC || t == TOK_P_DEC;
  while (t == TOK_P_INC || t == TOK_P_DEC) t = next_cast_token(p);
  bool op = shared_cast_operator(t) || (postfix && t == TOK_P_LPAREN);
  bool viable;
  bool suffix = op || t == TOK_P_LBRACKET || t == TOK_P_DOT || t == TOK_P_ARROW;
  if (
    replacement &&
    (suffix || (t >= TOK_P_SLASH && t <= TOK_P_OR) || t == TOK_P_QUESTION)
  ) {
    viable = run->tail_depth == 1 || replacement_cast_tail(p, t);
    if (viable && !run->tail_depth) run->tail_depth = 1;
  } else if (op || t == TOK_P_LBRACKET)
    viable = expression_start(next_cast_token(p));
  else if (t == TOK_P_DOT || t == TOK_P_ARROW)
    viable = identifier_token(next_cast_token(p));
  else
    viable = t == TOK_DIRECTIVE_END ||
      t == TOKEN_COUNT ||
      t == TOK_P_RPAREN ||
      t == TOK_P_SEMI ||
      t == TOK_P_RBRACKET ||
      t == TOK_P_COMMA ||
      t == TOK_P_RBRACE ||
      t == TOK_P_COLON ||
      t == TOK_P_QUESTION ||
      (t >= TOK_P_SLASH && t <= TOK_P_OR);
  // In a replacement list, committing the run changes which readings the
  // parser's version limit drops, so only C code commits it.
  bool cast = !replacement && !postfix && cast_only_operand(t);
  if (remember) run->end = cast ? RUN_CAST : viable ? RUN_VIABLE : RUN_BLOCKED;
  if (cast) return TOK_CAST_OPERAND_CLOSE;
  return viable && (op || groups > 1) ? TOK_CAST_CHAIN_CLOSE : TOKEN_COUNT;
}

static Token cast_close(
  TSLexer *lexer,
  Scanner *state,
  const bool *valid,
  bool candidate,
  bool cached_chain
) {
  TokenProbe probe;
  Mode mode = state->mode;
  init_probe(&probe, lexer, mode, state->macro.shadowed_words);
  Token token;
  bool immediate = true, after_postfix = false;
  for (;;) {
    token = in_directive(mode) && !in_replacement(mode)
      ? next_nontrivia(&probe)
      : next_source_token(&probe);
    bool branch = token == TOK_IF_HASH ||
      token == TOK_PP_ELIF ||
      token == TOK_PP_ELSE ||
      token == TOK_PP_ENDIF;
    bool postfix = !probe.depth && (token == TOK_P_INC || token == TOK_P_DEC);
    if (!branch && !postfix) break;
    after_postfix |= postfix;
    immediate = false;
  }
  bool shared = !probe.depth && shared_cast_operator(token);
  Token run = !after_postfix && !probe.depth && token == TOK_P_LPAREN
    ? cast_chain_ahead(
        &probe,
        &state->cast_run,
        cached_chain,
        !candidate && (!in_directive(mode) || state->expression_argument)
      )
    : TOKEN_COUNT;
  finish_probe(&probe);
  if (shared && valid[TOK_CAST_OPERATOR_CLOSE])
    return candidate ? TOK_MACRO_CAST_OPERATOR_CLOSE : TOK_CAST_OPERATOR_CLOSE;
  if (candidate && !in_directive(mode) && valid[TOK_OTHER_PREPROCESSING_TOKEN])
    return TOK_P_RPAREN;
  if (run == TOK_CAST_CHAIN_CLOSE && valid[TOK_CAST_CHAIN_CLOSE])
    return TOK_CAST_CHAIN_CLOSE;
  if (
    (!candidate || !in_directive(mode)) &&
    immediate &&
    valid[TOK_CAST_OPERAND_CLOSE] &&
    (cast_only_operand(token) || run == TOK_CAST_OPERAND_CLOSE)
  )
    return TOK_CAST_OPERAND_CLOSE;
  return TOK_P_RPAREN;
}

typedef enum { NO_EXPRESSION, UNDECIDED, COMPLETE_EXPRESSION } ChainReading;
enum {
  EXPECT_OPERAND = 1,
  CAST_HEAD = 2,
  HAVE_VALUE = 4,
  EXPECT_MEMBER = 8,
  TYPE_OPERAND = 16,
  EXPECT_UNARY = 32,
  COMPOUND_HEAD = 64,
  GENERIC_CONTROL = 128,
  INITIALIZER_START = 256,
  DESIGNATOR_MEMBER = 512,
  AFTER_DESIGNATOR = 1024,
  DESIGNATOR_POSITIONS = INITIALIZER_START | AFTER_DESIGNATOR,
  OPERAND_POSITIONS = EXPECT_OPERAND | EXPECT_UNARY | CAST_HEAD
};
typedef enum {
  NO_TYPE,
  TYPE_QUALIFIERS,
  TYPE_SPECIFIED,
  TYPE_POINTER,
  TYPE_SUFFIX,
  NAMED_PARAMETER,
  VARIADIC_PARAMETER,
  EXPECT_TAG_NAME,
  NOT_A_TYPE
} TypeShape;

typedef enum {
  LHS_START,
  LHS_PREFIX,
  LHS_PRIMARY,
  LHS_POSTFIX,
  LHS_CAST_HEAD,
  LHS_COMPOSITE
} AssignmentLeft;

typedef struct {
  Token open, first, last;
  unsigned positions;
  TypeShape type;
  AssignmentLeft lhs;
  size_t questions;
  bool arguments, parameters, comma, chain, direct_name, bare_declarator;
  bool opaque, opaque_type, uncertain_lhs, invalid_expression, top_assignment;
  bool defer_expression, defer_argument;
} ChainFrame;

typedef struct {
  ChainFrame local[8], *frames;
  size_t depth, capacity;
  bool failed;
} ChainProbe;

static unsigned initial_positions(Token open) {
  return EXPECT_OPERAND | (open == TOK_P_LBRACE ? INITIALIZER_START : 0);
}

static ChainFrame chain_frame(Token open) {
  return (
    ChainFrame
  ){.open = open,
    .first = TOKEN_COUNT,
    .last = TOKEN_COUNT,
    .positions = initial_positions(open),
    .arguments = true,
    .parameters = true};
}

static void init_chain(ChainProbe *probe) {
  probe->frames = probe->local;
  probe->depth = 1;
  probe->capacity = COUNT(probe->local);
  probe->failed = false;
  probe->frames[0] = chain_frame(TOKEN_COUNT);
}

static void finish_chain(ChainProbe *probe) {
  if (probe->frames != probe->local) ts_free(probe->frames);
}

static bool complete_argument(const ChainFrame *frame) {
  return frame->arguments &&
    (frame->positions & HAVE_VALUE) &&
    !frame->questions;
}

static bool parameter_type(TypeShape type) {
  return type >= TYPE_SPECIFIED && type <= NAMED_PARAMETER;
}

static bool complete_parameter(const ChainFrame *frame) {
  return !frame->bare_declarator && parameter_type(frame->type);
}

static bool tag_word(Token token) {
  return token == TOK_KW_STRUCT ||
    token == TOK_KW_UNION ||
    token == TOK_KW_ENUM;
}

static void type_token(ChainFrame *frame, Token token) {
  TypeShape type = frame->type;
  if (type == NOT_A_TYPE) return;
  if (type == EXPECT_TAG_NAME) {
    type = identifier_token(token) ? TYPE_SPECIFIED : NOT_A_TYPE;
  } else if (tag_word(token) && type <= TYPE_SPECIFIED) {
    type = EXPECT_TAG_NAME;
  } else if (identifier_token(token)) {
    if (type <= TYPE_QUALIFIERS) type = TYPE_SPECIFIED;
    else if (type == TYPE_SPECIFIED || type == TYPE_POINTER)
      type = NAMED_PARAMETER;
    else type = NOT_A_TYPE;
  } else if (
    type_keyword[token] == TYPE_SPECIFIER_WORD && type <= TYPE_SPECIFIED
  ) {
    type = TYPE_SPECIFIED;
  } else if (
    type_keyword[token] == TYPE_QUALIFIER_WORD && type <= TYPE_POINTER
  ) {
    if (type == NO_TYPE) type = TYPE_QUALIFIERS;
  } else if (
    token == TOK_P_STAR && (type == TYPE_SPECIFIED || type == TYPE_POINTER)
  ) {
    type = TYPE_POINTER;
  } else if (type == NO_TYPE && token == TOK_P_STAR) {
    type = TYPE_POINTER;
    frame->bare_declarator = true;
  } else if (
    type == NO_TYPE &&
    frame->comma &&
    frame->parameters &&
    token == TOK_P_ELLIPSIS
  ) {
    type = VARIADIC_PARAMETER;
  } else {
    frame->opaque_type |=
      token == TOK_P_ELLIPSIS || frame->last == TOK_KW__ATOMIC;
    type = NOT_A_TYPE;
  }
  frame->type = type;
}

static unsigned expression_token_positions(ChainFrame *frame, Token token) {
  unsigned positions = frame->positions;
  bool operand = positions & OPERAND_POSITIONS;
  bool value = positions & HAVE_VALUE;
  if (token == TOK_P_DOT && (positions & DESIGNATOR_POSITIONS))
    return DESIGNATOR_MEMBER;
  if ((positions & DESIGNATOR_MEMBER) && identifier_token(token))
    return AFTER_DESIGNATOR;
  if ((positions & AFTER_DESIGNATOR) && token == TOK_P_ASSIGN)
    return EXPECT_OPERAND;
  if (primary_token(token)) {
    bool member = (positions & EXPECT_MEMBER) && identifier_token(token);
    bool string =
      value && frame->last == TOK_STRING_OPEN && token == TOK_STRING_OPEN;
    return operand || member || string ? HAVE_VALUE : 0;
  }
  if (shared_cast_operator(token)) return operand || value ? EXPECT_OPERAND : 0;
  if (token == TOK_P_BANG || token == TOK_P_TILDE)
    return operand ? EXPECT_OPERAND : 0;
  if (token == TOK_P_INC || token == TOK_P_DEC)
    return (operand ? EXPECT_UNARY : 0) | (value ? HAVE_VALUE : 0);
  if (token == TOK_P_DOT || token == TOK_P_ARROW)
    return value ? EXPECT_MEMBER : 0;
  if (token == TOK_KW_SIZEOF) return operand ? EXPECT_UNARY | TYPE_OPERAND : 0;
  if (token == TOK_KW__ALIGNOF) return operand ? TYPE_OPERAND : 0;
  if (token == TOK_KW__GENERIC) return operand ? GENERIC_CONTROL : 0;
  if (token == TOK_P_QUESTION && value) {
    ++frame->questions;
    return EXPECT_OPERAND;
  }
  if (token == TOK_P_COLON && value && frame->questions) {
    --frame->questions;
    return EXPECT_OPERAND;
  }
  if (
    (token >= TOK_P_SLASH && token <= TOK_P_OR) ||
    (token >= TOK_P_ASSIGN && token <= TOK_P_COMMA)
  )
    return value ? EXPECT_OPERAND : 0;
  return 0;
}

static void assignment_token(ChainFrame *frame, Token token) {
  if (frame->lhs == LHS_CAST_HEAD)
    frame->lhs = token == TOK_P_LBRACE ? LHS_POSTFIX : LHS_COMPOSITE;

  if (token == TOK_P_ASSIGN && (frame->positions & AFTER_DESIGNATOR)) {
    frame->lhs = LHS_START;
  } else if (token >= TOK_P_ASSIGN && token <= TOK_P_OR_ASSIGN) {
    frame->top_assignment |= !frame->questions;
    frame->invalid_expression |= frame->lhs == LHS_COMPOSITE;
    frame->uncertain_lhs |= frame->lhs != LHS_PRIMARY;
    frame->lhs = LHS_START;
  } else if (token == TOK_P_COMMA || token == TOK_P_QUESTION) {
    frame->lhs = LHS_START;
  } else if (
    (token >= TOK_P_SLASH && token <= TOK_P_OR) || token == TOK_P_COLON
  ) {
    frame->lhs = LHS_COMPOSITE;
  } else if (frame->lhs == LHS_START) {
    if (primary_token(token)) frame->lhs = LHS_PRIMARY;
    else frame->lhs = token == TOK_P_LPAREN ? LHS_POSTFIX : LHS_PREFIX;
  } else if (shared_cast_operator(token)) {
    if (
      frame->lhs == LHS_PRIMARY ||
      frame->lhs == LHS_POSTFIX ||
      (frame->lhs == LHS_PREFIX && primary_token(frame->last))
    )
      frame->lhs = LHS_COMPOSITE;
  } else if (
    frame->lhs == LHS_POSTFIX &&
    frame->last == TOK_P_RPAREN &&
    token != TOK_P_LBRACE &&
    cast_only_operand(token)
  ) {
    frame->lhs = LHS_COMPOSITE;
  } else if (frame->lhs == LHS_PRIMARY) frame->lhs = LHS_POSTFIX;
}

static void chain_leaf(ChainFrame *frame, Token token) {
  frame->invalid_expression |= token == TOK_P_SEMI;
  assignment_token(frame, token);
  if (frame->first == TOKEN_COUNT) frame->first = token;
  if (token == TOK_P_COMMA && !frame->questions) {
    frame->arguments &= (frame->positions & HAVE_VALUE) != 0;
    frame->parameters &= complete_parameter(frame);
    frame->bare_declarator = false;
    frame->positions = initial_positions(frame->open);
    frame->type = NO_TYPE;
    frame->comma = true;
  } else {
    bool keyword = token >= TOK_KW_AUTO && token <= TOK_KW__PRAGMA;
    frame->opaque |= token == TOK_P_HASH ||
      (keyword &&
        !tag_word(token) &&
        token != TOK_KW__GENERIC &&
        !type_keyword[token] &&
        token != TOK_KW_SIZEOF &&
        token != TOK_KW__ALIGNOF);
    type_token(frame, token);
    bool operand = frame->positions & OPERAND_POSITIONS;
    frame->positions = expression_token_positions(frame, token);
    frame->direct_name = operand && identifier_token(token);
  }
  frame->last = token;
}

static void
type_group(ChainFrame *frame, const ChainFrame *inner, bool empty, bool type) {
  Token open = inner->open;
  bool parameters = inner->parameters &&
    (complete_parameter(inner) || inner->type == VARIADIC_PARAMETER);
  bool suffix =
    open == TOK_P_LBRACKET || (open == TOK_P_LPAREN && (empty || parameters));
  bool grouped = open == TOK_P_LPAREN &&
    inner->bare_declarator &&
    !inner->comma &&
    (inner->type == TYPE_POINTER || inner->type == TYPE_SUFFIX);
  if (open == TOK_P_LPAREN && frame->last == TOK_KW__ATOMIC) {
    if (type && frame->type <= TYPE_SPECIFIED) frame->type = TYPE_SPECIFIED;
    else {
      frame->type = NOT_A_TYPE;
      frame->opaque_type = true;
    }
  } else if (
    (frame->type == EXPECT_TAG_NAME || frame->type == TYPE_SPECIFIED) &&
    open == TOK_P_LBRACE
  ) {
    frame->type = NOT_A_TYPE;
    frame->opaque_type = true;
  } else if (
    grouped &&
    (frame->type == NO_TYPE ||
      frame->type == TYPE_SPECIFIED ||
      frame->type == TYPE_POINTER)
  ) {
    frame->bare_declarator |= frame->type == NO_TYPE;
    frame->type = TYPE_SUFFIX;
  } else if (parameter_type(frame->type) && suffix) {
    if (frame->type != NAMED_PARAMETER) frame->type = TYPE_SUFFIX;
  } else {
    if (
      parameter_type(frame->type) &&
      open == TOK_P_LPAREN &&
      (inner->first == TOK_P_STAR || opening_delimiter(inner->first))
    )
      frame->opaque_type = true;
    frame->type = NOT_A_TYPE;
  }
}

static void chain_group(ChainFrame *frame, const ChainFrame *inner) {
  Token open = inner->open;
  bool lhs_start = frame->lhs == LHS_START;
  assignment_token(frame, open);
  if (frame->first == TOKEN_COUNT) frame->first = open;
  bool empty = inner->first == TOKEN_COUNT;
  bool expression = complete_argument(inner);
  bool type = complete_parameter(inner) &&
    inner->type != NAMED_PARAMETER &&
    !inner->comma;
  frame->defer_argument |=
    inner->defer_argument || (expression && inner->type == TYPE_SUFFIX);
  unsigned positions = frame->positions, next = 0;
  bool operand = positions & OPERAND_POSITIONS;
  bool qualified_bound = open == TOK_P_LBRACKET &&
    !empty &&
    (type_keyword[inner->first] == TYPE_QUALIFIER_WORD ||
      inner->first == TOK_KW_STATIC);
  bool generic = open == TOK_P_LPAREN && (positions & GENERIC_CONTROL);
  frame->defer_expression |=
    inner->defer_expression || qualified_bound || generic;
  if (open != TOK_P_LBRACE && !qualified_bound && !generic)
    frame->opaque |=
      inner->opaque || inner->opaque_type || inner->uncertain_lhs;
  if (open == TOK_P_LPAREN) {
    frame->defer_expression |=
      frame->last == TOK_P_INC || frame->last == TOK_P_DEC;
    frame->chain |= frame->last == TOK_P_RPAREN || (operand && inner->chain);
    bool call =
      (positions & HAVE_VALUE) && (frame->direct_name || empty || expression);
    if (
      generic ||
      call ||
      (operand && expression) ||
      ((positions & TYPE_OPERAND) && type)
    )
      next = HAVE_VALUE;
    if (operand && type) {
      next |=
        positions & (EXPECT_OPERAND | CAST_HEAD) ? CAST_HEAD : COMPOUND_HEAD;
    }
    frame->defer_argument |= positions == HAVE_VALUE && !next;
  } else if (open == TOK_P_LBRACKET) {
    frame->opaque |= !empty && !expression && !qualified_bound;
    if ((positions & HAVE_VALUE) && expression) next = HAVE_VALUE;
    if (
      (positions & DESIGNATOR_POSITIONS) &&
      expression &&
      !inner->comma &&
      !inner->top_assignment &&
      !inner->invalid_expression
    )
      next = AFTER_DESIGNATOR;
  } else if (positions == HAVE_VALUE && frame->last == TOK_P_RPAREN) {
    frame->chain = true;
  } else if ((positions & (CAST_HEAD | COMPOUND_HEAD)) && !empty) {
    next = HAVE_VALUE;
    frame->defer_expression |= !expression ||
      inner->opaque ||
      inner->opaque_type ||
      inner->uncertain_lhs ||
      inner->invalid_expression;
  }

  if (lhs_start && next == CAST_HEAD && !inner->opaque && !inner->opaque_type)
    frame->lhs = LHS_CAST_HEAD;

  type_group(frame, inner, empty, type);
  frame->direct_name = false;
  frame->positions = next;
  frame->last = (Token)(open + 1);
}

static void chain_token(ChainProbe *probe, Token token) {
  if (probe->failed) return;
  ChainFrame *frame = &probe->frames[probe->depth - 1];
  if (opening_delimiter(token)) {
    if (probe->depth == probe->capacity) {
      ChainFrame *frames = grow_buffer(
        probe->frames,
        probe->local,
        &probe->capacity,
        sizeof(*frames)
      );
      if (!frames) {
        probe->failed = true;
        return;
      }
      probe->frames = frames;
    }
    probe->frames[probe->depth++] = chain_frame(token);
  } else if (delimiter(token)) {
    if (probe->depth == 1 || token != frame->open + 1) {
      probe->failed = true;
      return;
    }
    --probe->depth;
    chain_group(&probe->frames[probe->depth - 1], frame);
  } else chain_leaf(frame, token);
}

static ChainReading chain_reading(const ChainProbe *probe) {
  const ChainFrame *frame = probe->frames;
  if (probe->failed || probe->depth != 1 || !frame->chain) return UNDECIDED;
  if (frame->invalid_expression) return NO_EXPRESSION;
  if (frame->opaque) return UNDECIDED;
  if (!complete_argument(frame)) return NO_EXPRESSION;
  return frame->uncertain_lhs || frame->defer_expression ? UNDECIDED
                                                         : COMPLETE_EXPRESSION;
}

typedef struct {
  bool ended, ambiguous_declarator, specifier_cast;
} CastPrefix;

static void
replacement_chain_token(ChainProbe *chain, CastPrefix *prefix, Token token) {
  chain_token(chain, token);
  if (prefix->ended || chain->failed || chain->depth != 1) return;
  unsigned positions = chain->frames[0].positions;
  if (token != TOK_P_RPAREN || !(positions & CAST_HEAD)) {
    prefix->ended = true;
    return;
  }
  // The outer ')' leaves the completed parenthesized group in the second frame.
  const ChainFrame *head = &chain->frames[1];
  if (positions == CAST_HEAD) {
    prefix->specifier_cast = prefix->ambiguous_declarator &&
      head->type == TYPE_SPECIFIED &&
      !expression_start(head->first);
    prefix->ambiguous_declarator = false;
  } else
    prefix->ambiguous_declarator |=
      head->type == TYPE_SUFFIX && complete_argument(head);
}

typedef struct {
  bool valid, operand, empty;
} ExpressionShape;

static void expression_token(ExpressionShape *shape, Token token) {
  if (!shape->valid) return;
  if (primary_token(token)) {
    shape->valid = !shape->operand;
    shape->operand = true;
  } else if (token == TOK_P_LPAREN) {
    shape->empty = shape->operand;
    shape->operand = false;
    return;
  } else if (token == TOK_P_RPAREN) {
    shape->valid = shape->empty || shape->operand;
    shape->operand = true;
  } else if (
    token == TOK_P_AMP ||
    token == TOK_P_STAR ||
    token == TOK_P_MINUS ||
    token == TOK_P_PLUS
  ) {
    shape->operand = false;
  } else if (token == TOK_P_BANG || token == TOK_P_TILDE) {
    shape->valid = !shape->operand;
  } else if (
    token == TOK_P_COMMA || (token >= TOK_P_SLASH && token <= TOK_P_OR)
  ) {
    shape->valid = shape->operand;
    shape->operand = false;
  } else shape->valid = false;
  shape->empty = false;
}

// The C view skips pragma operands, but their parentheses still occupy slots
// in the replacement's preprocessing delimiter cache.
static Token next_replacement_source(TokenProbe *probe, Macro *queue) {
  Token token;
  while ((token = next_nontrivia(probe)) == TOK_KW__PRAGMA) {
    TokenProbe operand;
    init_probe(&operand, &probe->lexer, REPLACEMENT, probe->shadowed_words);
    bool complete = read_pragma_operand(&operand);
    if (complete) {
      probe_seek(probe, probe->position - (operand.length - operand.position));
      probe->start = probe->end = probe->position;
      uint32_t pairs = 1 + operand.pragma_pairs;
      probe->pragma_pairs += pairs;
      for (
        uint32_t i = 0;
        i < 2 * pairs && (queue->paired_run || queue->remaining_delimiters);
        ++i
      )
        advance_delimiter(queue);
    } else rewind_probe(probe);
    finish_probe(&operand);
    if (!complete) break;
  }
  return token;
}

static bool starts_distinct_replacement_tail(
  TokenProbe *probe,
  const Macro *macro,
  Token token
) {
  if (
    token == TOK_P_PASTE || (token == TOK_P_HASH && macro->form != OBJECT_MACRO)
  ) {
    bool has_operand = has_following_preprocessing_token(&probe->lexer);
    rewind_probe(probe);
    return has_operand;
  }
  return preprocessing_only_token(token) ||
    token == TOK_P_HASH ||
    (token >= TOK_KW_AUTO &&
      token <= TOK_KW__THREAD_LOCAL &&
      !expression_start(token));
}

static Token
replacement_start(TSLexer *lexer, Macro *macro, const uint8_t *data) {
  uint8_t spelling[64];
  Word word = local_word(spelling, COUNT(spelling));
  TokenProbe probe;
  init_replacement_probe(&probe, lexer, macro, &word);
  Macro queue = *macro;
  Token t = next_replacement_source(&probe, &queue);
  ChainProbe chain;
  init_chain(&chain);
  CastPrefix prefix = {0};
  bool parenthesized = t == TOK_P_LPAREN;
  ChainReading reading = UNDECIDED;
  bool member =
    identifier_token(t) || (t >= TOK_KW_AUTO && t <= TOK_KW__THREAD_LOCAL);
  bool leading_name = identifier_token(t);
  bool ends_with_semicolon = false;
  bool operand = expression_start(t) && !identifier_token(t);
  Token previous = TOKEN_COUNT;
  size_t depth = 0;
  uint32_t delimiters = 0;
  ExpressionShape expression = {.valid = true};
  Token start = TOK_REGION_START;
  bool leading = !probe.pragma_pairs, callee = false, after_hash = false,
       span_end = false;
  while (t != TOKEN_COUNT && t != TOK_DIRECTIVE_END) {
    if (
      operand &&
      !depth &&
      (preprocessing_only_token(t) || adjacent_operands(previous, t))
    ) {
      start = TOK_PREPROCESSING_ONLY_START;
      break;
    }
    previous = t;
    if (!depth && member) {
      if (t == TOK_P_COLON) {
        start = TOK_MEMBER_START;
        break;
      }
      if (t == TOK_P_QUESTION || t == TOK_P_ASSIGN) member = false;
    }
    if (delimiter(t)) {
      if (leading) {
        delimiter_pairing(&probe.lexer, macro, data, t, false);
        queue = *macro;
      }
      bool paired = paired_delimiter(&probe.lexer, &queue, data, t, callee);
      rewind_probe(&probe);
      if (!paired) {
        span_end = !leading;
        break;
      }
      ++delimiters;
      if (opening_delimiter(t)) ++depth;
      else if (!depth) break;
      else --depth;
    }
    ends_with_semicolon = !depth && t == TOK_P_SEMI;
    if (parenthesized) {
      if (ends_with_semicolon) {
        reading = chain_reading(&chain);
        parenthesized = false;
      } else replacement_chain_token(&chain, &prefix, t);
    }
    if (ends_with_semicolon) operand = false;
    if (t == TOK_P_LPAREN && expression.operand) expression.valid = false;
    expression_token(&expression, t);
    if (!expression.valid && !member && !operand && !ends_with_semicolon) break;
    callee = probed_callee(&queue, data, &word, t, after_hash);
    after_hash = t == TOK_P_HASH;
    leading = false;
    t = next_replacement_source(&probe, &queue);
    if (ends_with_semicolon && prefix.specifier_cast) {
      if (
        reading == COMPLETE_EXPRESSION &&
        starts_distinct_replacement_tail(&probe, macro, t)
      ) {
        start = TOK_EXPRESSION_START;
        break;
      }
      prefix.specifier_cast = false;
    }
    if (leading_name) {
      leading_name = false;
      if (
        t == TOK_P_PLUS ||
        t == TOK_P_MINUS ||
        t == TOK_P_AMP ||
        (t >= TOK_P_SLASH && t <= TOK_P_OR)
      ) {
        member = false;
        operand = true;
      }
    }
  }
  span_end |= t == TOK_DIRECTIVE_END;
  if (span_end && !depth && expression.valid && expression.operand) {
    start = TOK_EXPRESSION_START;
    if (t == TOK_DIRECTIVE_END) {
      macro->paired_run = delimiters + 2 * probe.pragma_pairs;
      macro->run_paired = true;
      macro->remaining_delimiters = 0;
      macro->max_pair_span = 0;
      macro->paired_kinds = 0;
    }
  }
  if (start == TOK_REGION_START && ends_with_semicolon && span_end)
    start = TOK_STATEMENT_START;
  if (start == TOK_REGION_START && operand && !depth && span_end)
    start = TOK_OPERAND_START;
  if (parenthesized && span_end && !depth) reading = chain_reading(&chain);
  macro->raw_span =
    reading == NO_EXPRESSION && start != TOK_PREPROCESSING_ONLY_START;
  if (reading == NO_EXPRESSION) start = TOK_PREPROCESSING_ONLY_START;
  finish_chain(&chain);
  free_word(&word);
  finish_probe(&probe);
  return start;
}

typedef struct {
  size_t brackets, conditionals;
  Token first, last;
  bool comma, raw, split, call_open, after_call;
} ArgumentBounds;

static void argument_boundary(ArgumentBounds *bounds, Token token) {
  if (token == TOK_P_LBRACE || token == TOK_P_LBRACKET) ++bounds->brackets;
  if (
    !bounds->brackets &&
    (token == TOK_P_SEMI ||
      token == TOK_P_ELLIPSIS ||
      (token == TOK_P_COLON && !bounds->conditionals) ||
      (token >= TOK_KW_AUTO &&
        token <= TOK_KW__THREAD_LOCAL &&
        !expression_start(token)))
  )
    bounds->raw = true;
  if (token == TOK_P_QUESTION) ++bounds->conditionals;
  if (token == TOK_P_COLON && bounds->conditionals) --bounds->conditionals;
  bool split =
    token == TOK_P_COMMA && (bounds->brackets || bounds->conditionals);
  bounds->split |= split;
  if (
    (split && !expression_end(bounds->last)) ||
    (bounds->last == TOK_P_COMMA &&
      (token == TOK_P_COMMA || token == TOK_P_RBRACKET || token == TOK_P_COLON))
  )
    bounds->raw = true;
  if ((token == TOK_P_COMMA && !split) || token == TOK_P_RPAREN) {
    if (bounds->first == TOKEN_COUNT)
      bounds->raw |= bounds->comma || token == TOK_P_COMMA;
    else
      bounds->raw |=
        !expression_start(bounds->first) || !expression_end(bounds->last);
    bounds->first = TOKEN_COUNT;
    bounds->comma = true;
  } else {
    if (bounds->first == TOKEN_COUNT) bounds->first = token;
    if (
      !bounds->brackets &&
      (adjacent_operands(bounds->last, token) ||
        (bounds->after_call && primary_token(token)))
    )
      bounds->raw = true;
  }
  if ((token == TOK_P_RBRACE || token == TOK_P_RBRACKET) && bounds->brackets)
    --bounds->brackets;
  bounds->call_open = token == TOK_P_LPAREN && identifier_token(bounds->last);
  bounds->after_call = false;
  bounds->last = token;
}

// The argument owns its first token after layout. Remember the decision until
// that position so the zero-width marker does not extend its public range.
static void prepare_candidate_argument(TSLexer *lexer, Scanner *state) {
  state->expression_argument = false;
  TokenProbe probe;
  init_probe(
    &probe,
    lexer,
    in_replacement(state->mode) ? REPLACEMENT : CODE,
    state->macro.shadowed_words
  );
  probe.macro_arguments = true;
  Token token = next_nontrivia(&probe);
  if (token == TOK_P_LPAREN) {
    ChainProbe chain;
    init_chain(&chain);
    size_t parens = 0;
    for (;;) {
      if (
        token == TOKEN_COUNT ||
        token == TOK_DIRECTIVE_END ||
        starts_directive(token)
      )
        break;
      if (!parens && (token == TOK_P_RPAREN || token == TOK_P_COMMA)) {
        ChainReading reading = chain_reading(&chain);
        if (!chain.failed && chain.depth > 1 && !chain.frames[0].opaque) {
          unsigned required = chain.frames[1].open == TOK_P_LBRACE
            ? CAST_HEAD | COMPOUND_HEAD
            : HAVE_VALUE;
          if (!(chain.frames[0].positions & required)) reading = NO_EXPRESSION;
        }
        if (reading == NO_EXPRESSION) state->callee = RAW_ARGUMENT;
        else if (
          reading == COMPLETE_EXPRESSION && !chain.frames[0].defer_argument
        )
          state->callee = EXPRESSION_ARGUMENT;
        break;
      }
      if (token == TOK_KW__PRAGMA) {
        if (!read_pragma_operand(&probe)) break;
      } else {
        if (token == TOK_P_LPAREN) ++parens;
        else if (token == TOK_P_RPAREN) --parens;
        chain_token(&chain, token);
        if (chain.failed) break;
      }
      token = next_nontrivia(&probe);
    }
    finish_chain(&chain);
  }
  finish_probe(&probe);
}

static bool can_close_parenthesis(Token previous) {
  return expression_end(previous) ||
    previous == TOK_P_LPAREN ||
    previous == TOK_P_STAR ||
    previous == TOK_P_ELLIPSIS ||
    (previous >= TOK_KW_AUTO && previous <= TOK_KW__THREAD_LOCAL);
}

static CallForm call_form(
  TSLexer *lexer,
  uint32_t *wrappers,
  bool *split,
  Mode mode,
  const Macro *macro
) {
  bool leading = true, needs_name = true;
  TokenProbe probe;
  init_probe(&probe, lexer, mode, macro->shadowed_words);
  probe.macro_arguments = true;
  size_t depth = 1, token_count = 0;
  bool name = false, member_argument = false;
  ExpressionShape plain = {.valid = true, .empty = true}, outer = plain;
  size_t nested_call = 0;
  Token previous = TOKEN_COUNT;
  ArgumentBounds bounds = {.first = TOKEN_COUNT, .last = TOKEN_COUNT};
  ChainProbe chain;
  init_chain(&chain);
  CallForm form = C_ONLY_CALL;
  while (depth) {
    Token token = next_nontrivia(&probe);
    if (
      token == TOKEN_COUNT ||
      token == TOK_DIRECTIVE_END ||
      starts_directive(token)
    )
      break;
    ++token_count;
    if (token == TOK_KW__PRAGMA) {
      if (read_pragma_operand(&probe)) continue;
      form = POSSIBLE_CALL;
      *wrappers = 0;
      break;
    }
    // Leading direct calls whose only argument is the next invocation can
    // share the scan even if the innermost argument needs the full grammar.
    if (leading) {
      if (needs_name && identifier_token(token)) needs_name = false;
      else if (!needs_name && token == TOK_P_LPAREN) {
        ++*wrappers;
        needs_name = true;
      } else leading = false;
    } else if (depth <= *wrappers && token != TOK_P_RPAREN) {
      *wrappers = (uint32_t)depth - 1;
    }
    if (depth != 1 || token != TOK_P_RPAREN) chain_token(&chain, token);
    if (depth == 1) argument_boundary(&bounds, token);
    expression_token(&plain, token);
    if (!nested_call) {
      if (
        preprocessing_only_token(token) ||
        (token == TOK_P_HASH && macro->form == OBJECT_MACRO) ||
        (depth > 1 && token == TOK_P_RPAREN && !can_close_parenthesis(previous))
      )
        bounds.raw = true;
      if (token == TOK_P_LPAREN && name) nested_call = depth;
      else expression_token(&outer, token);
    }
    if (token == TOK_P_LPAREN) ++depth;
    else if (token == TOK_P_RPAREN) {
      --depth;
      if (depth == 1) {
        bounds.after_call = bounds.call_open;
        bounds.last = token;
      }
      if (depth == nested_call) nested_call = 0;
    }
    name = identifier_token(token);
    if (token_count == 3)
      member_argument = name &&
        (previous == TOK_P_DOT || previous == TOK_P_ARROW) &&
        identifier_token(bounds.first);
    previous = token;
  }
  if (!depth) {
    *split = bounds.split;
    if (plain.valid) form = PLAIN_CALL;
    else if (outer.valid || (member_argument && token_count == 4))
      form = OUTER_CALL;
    else form = bounds.raw ? RAW_CALL : POSSIBLE_CALL;
    ChainReading reading = chain_reading(&chain);
    if (reading == NO_EXPRESSION) form = RAW_CALL;
    else if (reading == COMPLETE_EXPRESSION && form == POSSIBLE_CALL)
      form = OUTER_CALL;
  }
  finish_chain(&chain);
  finish_probe(&probe);
  return form;
}

static void prepare_group(TSLexer *lexer, Scanner *next) {
  TokenProbe p;
  init_probe(&p, lexer, LINE_START, 0);
  inspect_group(&p, next);
  finish_probe(&p);
}

typedef struct {
  uint8_t incoming, alternatives;
  bool has_else;
} IdentifierBranch;

static uint32_t
identifier_list_ahead(TSLexer *lexer, Mode mode, uint64_t shadowed) {
  enum { EMPTY = 1, IDENTIFIER = 2, COMMA = 4 };
  IdentifierBranch local[16], *branches = local;
  size_t capacity = COUNT(local);
  uint8_t paths = EMPTY;
  bool has_tokens = false, accepted = false;
  TokenProbe probe;
  init_probe(&probe, lexer, mode, shadowed);
  for (;;) {
    Token token = next_source_token(&probe);
    if (token == TOKEN_COUNT) break;
    if (token == TOK_IF_HASH) {
      if (probe.depth > capacity) {
        IdentifierBranch *larger =
          grow_buffer(branches, local, &capacity, sizeof(*branches));
        if (!larger) break;
        branches = larger;
      }
      branches[probe.depth - 1] = (IdentifierBranch){.incoming = paths};
    } else if (token == TOK_PP_ELIF || token == TOK_PP_ELSE) {
      if (branches[probe.depth - 1].has_else) break;
      IdentifierBranch *branch = &branches[probe.depth - 1];
      branch->alternatives |= paths;
      branch->has_else = token == TOK_PP_ELSE;
      paths = branch->incoming;
    } else if (token == TOK_PP_ENDIF) {
      IdentifierBranch branch = branches[probe.depth];
      paths |= branch.alternatives | (branch.has_else ? 0 : branch.incoming);
    } else if (identifier_token(token)) {
      has_tokens = true;
      paths = (paths & (EMPTY | COMMA)) ? IDENTIFIER : 0;
    } else if (token == TOK_P_COMMA) {
      has_tokens = true;
      paths = (paths & IDENTIFIER) ? COMMA : 0;
    } else {
      accepted = token == TOK_P_RPAREN &&
        probe.depth == 0 &&
        has_tokens &&
        (paths & (EMPTY | IDENTIFIER));
      break;
    }
  }
  if (branches != local) ts_free(branches);
  finish_probe(&probe);
  return accepted ? 2 + 2 * probe.pragma_pairs : 0;
}

static bool replacement_identifier_list(
  TSLexer *lexer,
  Macro *macro,
  const uint8_t *data,
  bool name
) {
  if (pairing_cached(macro, TOK_P_LPAREN))
    return identifier_list_ahead(lexer, REPLACEMENT, macro->shadowed_words);

  TokenProbe replay;
  init_probe(&replay, lexer, REPLACEMENT, 0);
  uint32_t delimiters =
    identifier_list_ahead(&replay.lexer, REPLACEMENT, macro->shadowed_words);
  if (delimiters) {
    macro->paired_run = delimiters;
    macro->run_paired = true;
  } else {
    rewind_probe(&replay);
    inspect_delimiters(&replay.lexer, macro, data, TOK_P_LPAREN, name);
  }
  finish_probe(&replay);
  return delimiters != 0;
}

static Token scan_replacement(
  Reader *r,
  Scanner *state,
  const uint8_t *data,
  bool check_names,
  bool *identifier_list
) {
  Mode mode = state->mode;
  Macro *macro = &state->macro;
  uint8_t local[64];
  Word operand = local_word(local, COUNT(local));
  if (spelled_parameters(macro)) r->word = &operand;
  r->definition = macro;
  r->parameter_data = data;
  Token token = scan(r, &state->mode);
  if (token != TOK_LAYOUT && token != TOK_COMMENT && token != TOK_LINE_SPLICE) {
    if (token == TOK_IDENTIFIER) {
      if (macro_parameter(macro, data, &operand, macro->after_hash))
        token = macro->after_hash ? TOK_STRINGIFIED_PARAMETER
                                  : TOK_MACRO_PARAMETER_REFERENCE;
      if (r->invalid_variadic) token = TOK_INVALID_MACRO_TOKEN;
    }
    macro->after_hash = token == TOK_P_HASH;
  }
  free_word(&operand);
  r->word = NULL;
  if (delimiter(token)) {
    bool name = mode == REPLACEMENT && state->callee == CALLEE_NAME;
    if (token == TOK_P_LPAREN && check_names && !macro->atomic)
      *identifier_list =
        replacement_identifier_list(r->lexer, macro, data, name);
    if (!paired_delimiter(r->lexer, macro, data, token, name))
      return (Token)(TOK_UNPAIRED_LBRACKET + (token - TOK_P_LBRACKET));
  }
  if (token == TOK_P_HASH && r->invalid_hash) return TOK_INVALID_MACRO_TOKEN;
  if (token == TOK_P_PASTE)
    return mode == REPLACEMENT && has_following_preprocessing_token(r->lexer)
      ? TOK_PASTE_OPERATOR
      : TOK_INVALID_MACRO_TOKEN;
  return token;
}

static Token atomic_token(uint32_t *context, Token token) {
  if (
    token == TOK_LAYOUT || token == TOK_COMMENT || token == TOK_DIRECTIVE_HASH
  )
    return token;
  if (*context && token == TOK_KW__PRAGMA) {
    ++*context;
    return token;
  }
  if (*context > AFTER_ATOMIC) {
    if (
      token == TOK_P_LPAREN ||
      token == TOK_STRING_OPEN ||
      token == TOK_ENCODING_PREFIX
    )
      return token;
    if (token == TOK_P_RPAREN) {
      --*context;
      return token;
    }
  } else if (*context == AFTER_ATOMIC && token == TOK_P_LPAREN)
    token = TOK_ATOMIC_OPEN;
  *context = token == TOK_KW__ATOMIC ? AFTER_ATOMIC : NO_ATOMIC;
  return token;
}

void *tree_sitter_c_external_scanner_create(void) {
  return ts_calloc(1, sizeof(Payload));
}
void tree_sitter_c_external_scanner_destroy(void *payload) {
  ts_free(payload);
}

static unsigned serialize_state(const Payload *storage, char *buffer) {
  const Scanner *state = &storage->state;
  buffer[0] = (char)(state->mode |
    (state->expression_argument ? C_ARGUMENT_FLAG : 0) |
    (state->macro.raw_span ? RAW_SPAN_FLAG : 0));
  buffer[1] = (char)state->group;
  buffer[2] = state->literal.quote;
  buffer[3] = (char)state->literal.plain_questions;
  buffer[4] = (char)state->number.part;
  buffer[5] = (char)state->number.hexadecimal;
  buffer[6] = (char)state->callee;
  const Macro *macro = &state->macro;
  bool has_macro = macro->name_bytes ||
    macro->form != OBJECT_MACRO ||
    macro->after_hash ||
    macro->shadowed_words ||
    macro->stringified.first_run ||
    macro->stringified.count ||
    macro->references.first_run ||
    macro->references.count ||
    macro->paired_run ||
    macro->remaining_delimiters ||
    macro->atomic;
  if (
    !has_macro &&
    !state->atomic &&
    !state->transparent_depth &&
    !state->pending_openers &&
    !state->candidate_depth &&
    !state->plain_call_depth &&
    !state->pending_wrappers &&
    !state->argument_depth
  )
    return MODE_BYTES;
  const uint32_t counts[] = {
    state->atomic,
    state->transparent_depth,
    state->pending_openers,
    state->candidate_depth,
    state->plain_call_depth,
    state->pending_wrappers,
    state->argument_depth
  };
  memcpy(buffer + MODE_BYTES, counts, sizeof(counts));
  if (!has_macro && !state->transparent_openers) return DEPTH_BYTES;
  memcpy(buffer + DEPTH_BYTES, &state->transparent_openers, sizeof(uint64_t));
  if (!has_macro) return WINDOW_BYTES;
  memcpy(buffer + WINDOW_BYTES, macro, MACRO_LENGTH);
  unsigned bytes = macro_bytes(macro);
  memcpy(buffer + MACRO_BYTES, storage->macro_data, bytes);
  return MACRO_BYTES + bytes;
}

unsigned tree_sitter_c_external_scanner_serialize(void *payload, char *buffer) {
  if (!payload) return 0;
  const Payload *storage = payload;
  unsigned length = serialize_state(storage, buffer);
  const CastRun *run = &storage->state.cast_run;
  if (
    (run->groups || run->tail_depth) &&
    length + sizeof(*run) <= TREE_SITTER_SERIALIZATION_BUFFER_SIZE
  ) {
    buffer[0] |= (char)CAST_RUN_FLAG;
    memcpy(buffer + length, run, sizeof(*run));
    length += sizeof(*run);
  }
  return length;
}

void tree_sitter_c_external_scanner_deserialize(
  void *payload,
  const char *buffer,
  unsigned length
) {
  if (!payload) return;
  Payload *storage = payload;
  Scanner *state = &storage->state;
  *state = (Scanner){0};
  if (!length || length > TREE_SITTER_SERIALIZATION_BUFFER_SIZE) return;
  unsigned mode = (unsigned char)buffer[0];
  bool expression_argument = mode & C_ARGUMENT_FLAG;
  bool raw_span = mode & RAW_SPAN_FLAG, has_run = mode & CAST_RUN_FLAG;
  mode &= ~(unsigned)(C_ARGUMENT_FLAG | RAW_SPAN_FLAG | CAST_RUN_FLAG);
  if (has_run) {
    if (length < MODE_BYTES + sizeof(CastRun)) return;
    length -= sizeof(CastRun);
  }
  if (
    (length != MODE_BYTES &&
      length != DEPTH_BYTES &&
      length != WINDOW_BYTES &&
      (length < MACRO_BYTES ||
        length > TREE_SITTER_SERIALIZATION_BUFFER_SIZE)) ||
    mode > STDC_SWITCH ||
    (raw_span && !in_replacement((Mode)mode)) ||
    (unsigned char)buffer[1] > BEFORE_BRANCH_END ||
    (buffer[2] && buffer[2] != '"' && buffer[2] != '\'') ||
    (uint8_t)buffer[5] > 1 ||
    (uint8_t)buffer[6] > EXPRESSION_ARGUMENT ||
    (buffer[4] &&
      (uint8_t)buffer[4] != TOK_NUMBER_END &&
      (uint8_t)buffer[4] != TOK_RAW_NUMBER_TAIL &&
      ((uint8_t)buffer[4] < TOK_INTEGER_DIGITS ||
        (uint8_t)buffer[4] > TOK_FLOATING_SUFFIX))
  )
    return;
  if (length >= MACRO_BYTES) {
    Macro macro = {0};
    memcpy(&macro, buffer + WINDOW_BYTES, MACRO_LENGTH);
    unsigned bytes = macro_bytes(&macro);
    if (
      MACRO_BYTES + bytes != length ||
      macro.stringified.index > macro.stringified.count ||
      macro.references.index > macro.references.count ||
      (macro.name_bytes &&
        (macro.stringified.count || macro.references.count)) ||
      macro.form > VARIADIC_MACRO ||
      macro.after_hash > 1 ||
      macro.paired_kinds >= 1u << DELIMITER_KINDS ||
      macro.run_paired > 1 ||
      macro.stringified.first_matches > 1 ||
      macro.references.first_matches > 1
    )
      return;
    memcpy(storage->macro_data, buffer + MACRO_BYTES, bytes);
    state->macro = macro;
  }
  if (has_run) memcpy(&state->cast_run, buffer + length, sizeof(CastRun));
  state->expression_argument = expression_argument;
  state->macro.raw_span = raw_span;
  state->mode = (Mode)mode;
  state->group = (GroupPhase)buffer[1];
  state->literal = (Literal){buffer[2], (uint8_t)buffer[3]};
  state->number = (NumberCursor){(Token)(uint8_t)buffer[4], buffer[5] != 0};
  state->callee = (uint8_t)buffer[6];
  if (length >= DEPTH_BYTES) {
    uint32_t counts[7];
    memcpy(counts, buffer + MODE_BYTES, sizeof(counts));
    state->atomic = counts[0];
    state->transparent_depth = counts[1];
    state->pending_openers = counts[2];
    state->candidate_depth = counts[3];
    state->plain_call_depth = counts[4];
    state->pending_wrappers = counts[5];
    state->argument_depth = counts[6];
  }
  if (length >= WINDOW_BYTES)
    memcpy(&state->transparent_openers, buffer + DEPTH_BYTES, sizeof(uint64_t));
}

static Token call_scope(Scanner *state, const bool *valid) {
  if (valid[TOK_SPLIT_ARGUMENTS] || valid[TOK_CANDIDATE_ARGUMENTS]) {
    if (!state->argument_depth && !state->candidate_depth) {
      if (valid[TOK_CANDIDATE_ARGUMENTS]) {
        state->candidate_depth = 1;
        return TOK_CANDIDATE_ARGUMENTS;
      }
      state->argument_depth = 1;
      return TOK_SPLIT_ARGUMENTS;
    }
    unsigned bits =
      (state->argument_depth & 1u) | ((state->candidate_depth & 1u) << 1);
    Token save = (Token)(TOK_SAVE_SCOPE_0 + bits);
    if (!valid[save]) return TOKEN_COUNT;
    state->argument_depth >>= 1;
    state->candidate_depth >>= 1;
    return save;
  }
  for (unsigned bits = 0; bits < 4; ++bits) {
    Token restore = (Token)(TOK_RESTORE_SCOPE_0 + bits);
    if (valid[restore]) {
      state->argument_depth = state->argument_depth * 2 + (bits & 1u);
      state->candidate_depth = state->candidate_depth * 2 + (bits >> 1);
      return restore;
    }
  }
  return TOKEN_COUNT;
}

bool tree_sitter_c_external_scanner_scan(
  void *payload,
  TSLexer *lexer,
  const bool *valid
) {
  if (!payload) return false;
  Payload *storage = payload;
  Scanner *state = &storage->state;
  Scanner next = *state;
  Reader reader = {
    .lexer = lexer,
    .number = &next.number,
    .shadowed_words = next.macro.shadowed_words,
    .candidate = state->candidate_depth != 0
  };
  Token token;
  if (next.number.part) {
    token = number_piece(&reader, state->mode);
    if (token == TOKEN_COUNT || !valid[token]) return false;
    state->number = next.number;
    lexer->result_symbol = (TSSymbol)token;
    return true;
  }
  bool literal_body = state->literal.quote && valid[TOK_LITERAL_TEXT];
  if (literal_body && lexer->lookahead != '\n' && lexer->lookahead != '\r') {
    token = literal_piece(&reader, &next.literal);
    if (token == TOKEN_COUNT || !valid[token]) return false;
    state->literal = next.literal;
    lexer->result_symbol = (TSSymbol)token;
    return true;
  }
  bool replacement = in_replacement(state->mode);
  if (!valid[TOK_MACRO_OPEN]) {
    token = call_scope(state, valid);
    if (token != TOKEN_COUNT) {
      mark(&reader);
      if (token == TOK_CANDIDATE_ARGUMENTS)
        prepare_candidate_argument(lexer, state);
      lexer->result_symbol = (TSSymbol)token;
      return true;
    }
  }
  if (
    replacement &&
    (valid[TOK_GROUP_START] || valid[TOK_REGION_START]) &&
    !valid[TOK_CANDIDATE_CLOSE] &&
    !horizontal(lexer->lookahead) &&
    lexer->lookahead != '\r' &&
    lexer->lookahead != '\n' &&
    !lexer->eof(lexer)
  ) {
    mark(&reader);
    if (valid[TOK_GROUP_START])
      token = next.macro.raw_span && valid[TOK_OPERAND_START]
        ? TOK_OPERAND_START
        : TOK_GROUP_START;
    else
      token = valid[TOK_MEMBER_START]
        ? replacement_start(lexer, &next.macro, storage->macro_data)
        : TOK_REGION_START;
    lexer->result_symbol = (TSSymbol)token;
    *state = next;
    return true;
  }
  bool opened = state->callee == CALLEE_OPEN || state->callee == OTHER_OPEN;
  bool external_candidate = opened && valid[TOK_EXTERNAL_CANDIDATE_START];
  bool candidate = external_candidate || (opened && valid[TOK_CANDIDATE_START]);
  Token call_start = (replacement || state->candidate_depth)
    ? TOK_MACRO_CALL_START
    : TOK_CALL_START;
  bool ordinary = valid[call_start] && state->group != AFTER_CALL_START;
  bool split_start = state->callee == CALLEE_OPEN &&
    valid[TOK_SPLIT_CALL_START] &&
    state->group != AFTER_CALL_START;
  if ((candidate || ordinary || split_start) && !valid[TOK_CANDIDATE_CLOSE]) {
    mark(&reader);
    bool plain =
      state->plain_call_depth || state->group == AFTER_IDENTIFIER_LIST_OPEN;
    uint32_t wrappers = 0;
    bool split = false;
    CallForm form = PLAIN_CALL;
    if (!plain)
      form = state->group == AFTER_WRAPPER_OPEN
        ? OUTER_CALL
        : call_form(
            lexer,
            &wrappers,
            &split,
            replacement ? REPLACEMENT : CODE,
            &next.macro
          );
    if (
      split_start &&
      split &&
      form != RAW_CALL &&
      (ordinary || !candidate || external_candidate)
    ) {
      if (state->argument_depth) --state->argument_depth;
      if (state->candidate_depth) --state->candidate_depth;
      state->group = AFTER_CALL_START;
      lexer->result_symbol = TOK_SPLIT_CALL_START;
      return true;
    }
    if (ordinary && form != RAW_CALL) {
      if (!plain && form == PLAIN_CALL) state->plain_call_depth = 1;
      if (form == OUTER_CALL && wrappers > 1)
        state->pending_wrappers = wrappers - 1;
      state->group = AFTER_CALL_START;
      lexer->result_symbol = (TSSymbol)call_start;
      return true;
    }
    if (
      !candidate ||
      form == C_ONLY_CALL ||
      (!external_candidate && (form == PLAIN_CALL || form == OUTER_CALL))
    )
      return false;
    if (state->argument_depth) --state->argument_depth;
    if (state->candidate_depth) --state->candidate_depth;
    if (form == RAW_CALL && valid[TOK_PREPROCESSING_ONLY_START])
      lexer->result_symbol = TOK_PREPROCESSING_ONLY_START;
    else
      lexer->result_symbol =
        external_candidate ? TOK_EXTERNAL_CANDIDATE_START : TOK_CANDIDATE_START;
    return true;
  }
  if (
    (state->callee == RAW_ARGUMENT || state->callee == EXPRESSION_ARGUMENT) &&
    !valid[TOK_MACRO_OPEN] &&
    lexer->lookahead == '('
  ) {
    Token start = state->callee == RAW_ARGUMENT ? TOK_PREPROCESSING_ONLY_START
                                                : TOK_EXPRESSION_START;
    if (valid[start]) {
      state->expression_argument = start == TOK_EXPRESSION_START;
      mark(&reader);
      state->callee = OTHER_TOKEN;
      lexer->result_symbol = (TSSymbol)start;
      return true;
    }
  }
  if (next.group == BEFORE_BRANCH_END && valid[TOK_BRANCH_TRIVIA_END]) {
    token = TOK_BRANCH_TRIVIA_END;
  } else if (
    next.group == AFTER_TRIVIA &&
    lexer->lookahead == ')' &&
    valid[TOK_ELLIPSIS_TRIVIA_END]
  ) {
    token = TOK_ELLIPSIS_TRIVIA_END;
  } else if (
    next.group == BEFORE_STRUCTURAL &&
    valid[TOK_STRUCTURAL_START] &&
    !valid[TOK_IF_HASH]
  ) {
    token = TOK_STRUCTURAL_START;
  } else if (next.group == BEFORE_TRANSPARENT) {
    token = TOK_TRANSPARENT_START;
  } else if (next.group == INITIAL && possible_hash(lexer)) {
    // At the start of input there is no earlier layout token to hold the mark.
    mark(&reader);
    next.group = ORDINARY;
    prepare_group(lexer, &next);
    token =
      next.group == BEFORE_TRANSPARENT ? TOK_TRANSPARENT_START : TOK_LAYOUT;
  } else {
    token = TOKEN_COUNT;
  }
  if (token != TOKEN_COUNT) {
    if (!valid[token]) return false;
    if (state->group != INITIAL) mark(&reader);
    if (token != TOK_LAYOUT)
      next.group =
        token == TOK_TRANSPARENT_START ? ENTER_TRANSPARENT : ORDINARY;
    lexer->result_symbol = (TSSymbol)token;
    *state = next;
    return true;
  }

  next.group = ORDINARY;
  bool replacement_ids = false;
  token = replacement ? scan_replacement(
                          &reader,
                          &next,
                          storage->macro_data,
                          valid[TOK_IDENTIFIER_LIST_OPEN],
                          &replacement_ids
                        )
                      : scan(&reader, &next.mode);
  if (token == TOK_DIRECTIVE_END) next.macro = (Macro){0};
  if (token != TOK_LAYOUT && token != TOK_COMMENT && token != TOK_LINE_SPLICE) {
    next.callee = token == TOK_P_LPAREN
      ? state->callee == CALLEE_NAME ? CALLEE_OPEN : OTHER_OPEN
      : identifier_token(token) ? CALLEE_NAME
                                : OTHER_TOKEN;
  }
  Token punctuation = token;
  CastRun *run = &next.cast_run;
  if (run->tail_depth) {
    if (token == TOK_DIRECTIVE_END || starts_directive(token))
      run->tail_depth = 0;
    else if (opening_delimiter(token)) ++run->tail_depth;
    else if (delimiter(token)) --run->tail_depth;
    else if (
      run->tail_depth == 1 &&
      (token == TOK_P_COMMA || token == TOK_P_COLON || token == TOK_P_SEMI)
    )
      run->tail_depth = 0;
  }
  bool cached_chain = run->groups && run->depth == 1;
  if (run->groups) {
    if (starts_directive(token) || token == TOK_DIRECTIVE_END)
      *run = (CastRun){0};
    else if (token == TOK_P_LPAREN) ++run->depth;
    else if (token == TOK_P_RPAREN && run->depth && !--run->depth)
      --run->groups;
    else if (
      !run->depth &&
      token != TOK_LAYOUT &&
      token != TOK_COMMENT &&
      token != TOK_LINE_SPLICE
    )
      run->groups = 0;
  }
  if (next.plain_call_depth && (!in_directive(state->mode) || replacement)) {
    if (token == TOK_P_LPAREN) ++next.plain_call_depth;
    else if (token == TOK_P_RPAREN) --next.plain_call_depth;
    else if (starts_directive(token)) next.plain_call_depth = 0;
  }
  if (next.candidate_depth) {
    if (starts_directive(token)) return false;
    if (token == TOK_P_LPAREN) ++next.candidate_depth;
    else if (token == TOK_P_RPAREN && !--next.candidate_depth)
      token = TOK_CANDIDATE_CLOSE;
    else if (token == TOK_P_COMMA && next.candidate_depth == 1)
      token = TOK_CANDIDATE_COMMA;
  }
  if (next.argument_depth && (!in_directive(state->mode) || replacement)) {
    if (punctuation == TOK_P_LPAREN) ++next.argument_depth;
    else if (
      punctuation == TOK_P_RPAREN &&
      !--next.argument_depth &&
      valid[TOK_SPLIT_CLOSE]
    )
      token = TOK_SPLIT_CLOSE;
    else if (
      token == TOK_P_COMMA && next.argument_depth == 1 && valid[TOK_SPLIT_COMMA]
    )
      token = TOK_SPLIT_COMMA;
  }
  if (literal_body && token == TOK_LAYOUT) token = TOK_DIRECTIVE_END;
  next.literal = (Literal){.quote = opening_quote(token)};
  if (token == TOK_LINE_SPLICE) {
    if (valid[TOK_LINE_SPLICE] && !valid[TOK_ENCODING_PREFIX]) {
      lexer->result_symbol = TOK_LINE_SPLICE;
      return true;
    }
    token = TOK_LAYOUT;
  }
  if (token == TOK_IF_HASH) {
    if (next.transparent_depth || state->group == ENTER_TRANSPARENT)
      ++next.transparent_depth;
    if (next.pending_openers) {
      --next.pending_openers;
      next.transparent_openers >>= 1;
    }
  }
  if (replacement) token = atomic_token(&next.macro.atomic, token);
  else if (!in_directive(state->mode) && !next.transparent_depth)
    token = atomic_token(&next.atomic, token);
  if (
    token == TOK_P_LPAREN &&
    (replacement_ids ||
      (!in_directive(state->mode) &&
        valid[TOK_IDENTIFIER_LIST_OPEN] &&
        identifier_list_ahead(lexer, CODE, 0)))
  )
    token = TOK_IDENTIFIER_LIST_OPEN;
  // A cast-only operand or shared prefix/infix operator distinguishes the
  // closing parenthesis. Recovery enables every external, including MACRO_OPEN.
  if (token == TOK_P_RPAREN && valid[TOK_PRAGMA_CLOSE] && !valid[TOK_P_RPAREN])
    token = TOK_PRAGMA_CLOSE;
  else if (token == TOK_P_RPAREN && !valid[TOK_MACRO_OPEN])
    token = cast_close(
      lexer,
      &next,
      valid,
      state->candidate_depth && !state->expression_argument,
      cached_chain
    );
  if (token == TOK_KW__PRAGMA && (replacement || state->candidate_depth))
    token = preprocessing_pragma(
      &reader,
      state->mode,
      state->candidate_depth == 1,
      valid
    );
  if (token == TOK_PP_ENDIF && next.transparent_depth) {
    --next.transparent_depth;
    next.group = IN_CONTROL_LINE;
  } else if (token == TOK_DIRECTIVE_HASH) next.group = IN_CONTROL_LINE;
  else if (state->group == IN_CONTROL_LINE)
    next.group = token == TOK_DIRECTIVE_END ? AFTER_TRIVIA : IN_CONTROL_LINE;
  else if (
    token == TOK_PRAGMA_CLOSE ||
    (token == TOK_COMMENT && !in_directive(state->mode)) ||
    (state->group == AFTER_TRIVIA && token == TOK_LAYOUT)
  )
    next.group = AFTER_TRIVIA;
  if (token == TOK_DIRECTIVE_HASH && !valid[token])
    token = TOK_EXTRA_DIRECTIVE_HASH;
  if (next.pending_wrappers) {
    if (token == TOK_P_LPAREN || token == TOK_IDENTIFIER_LIST_OPEN) {
      --next.pending_wrappers;
      next.group = AFTER_WRAPPER_OPEN;
    } else if (
      token != TOK_LAYOUT && token != TOK_COMMENT && !identifier_token(token)
    )
      next.pending_wrappers = 0;
  }
  if (token == TOK_IDENTIFIER_LIST_OPEN)
    next.group = AFTER_IDENTIFIER_LIST_OPEN;
  if (replacement && token == TOK_DIRECTIVE_END) next.group = AFTER_TRIVIA;
  if (token == TOKEN_COUNT || !valid[token]) return false;
  if (token == TOK_MACRO_OPEN) {
    next.macro.form = FUNCTION_MACRO;
    inspect_definition(lexer, &next.macro, storage->macro_data);
  }
  if (!next.candidate_depth && next.mode == LINE_START && possible_hash(lexer))
    prepare_group(lexer, &next);
  if (token == TOK_CANDIDATE_COMMA) prepare_candidate_argument(lexer, &next);
  if (token == TOK_CANDIDATE_CLOSE || token == TOK_DIRECTIVE_END)
    next.expression_argument = false;
  lexer->result_symbol = (TSSymbol)token;
  *state = next;
  return true;
}
