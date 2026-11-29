#include "tree_sitter/parser.h"
#include "tree_sitter/alloc.h"
#include <string.h>
#include "tokens.h"

typedef enum {
  LINE_START,
  CODE,
  DIRECTIVE_NAME,
  DIRECTIVE_BODY,
  INCLUDE_ARGUMENT,
  MACRO_NAME,
  AFTER_MACRO_NAME
} Mode;

static bool in_directive(Mode mode) {
  return mode != LINE_START && mode != CODE;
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
  Mode mode;
  Literal literal;
  NumberCursor number;
  uint32_t candidate_depth, plain_call_depth, pending_wrappers;
  uint32_t atomic;
  GroupPhase group;
  uint32_t transparent_depth;
  uint32_t pending_openers;
  uint64_t transparent_openers;
} Scanner;

typedef struct {
  TSLexer *lexer;
  bool pending_question;
  NumberCursor *number;
  bool candidate;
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
  if (r->pending_question) {
    r->pending_question = false;
    c = '?';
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
    r->pending_question = true;
    return '?';
  }
  advance(r);
  return replacement;
}

static bool consume_splice_newline(Reader *r) {
  int32_t c = raw(r);
  if (c != '\n' && c != '\r') return false;
  advance(r);
  if (raw(r) == (c == '\r' ? '\n' : '\r')) advance(r);
  return true;
}

static int32_t read_logical(Reader *r, bool mark_question) {
  int32_t c;
  do {
    c = source_character(r, mark_question);
  } while (c == '\\' && consume_splice_newline(r));
  return c;
}

static int32_t logical(Reader *r) {
  return read_logical(r, false);
}

static bool horizontal(int32_t c) {
  return c == ' ' || c == '\t' || c == '\v' || c == '\f';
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
    if (!r->pending_question) mark(r);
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
    if (!consume_splice_newline(r)) return escape_sequence(r);
    mark(r);
    return TOK_LINE_SPLICE;
  }
  // The first question mark is already marked. Batch the others that cannot
  // start a trigraph, leaving a trailing trigraph backslash for the next token.
  uint8_t confirmed = 0;
  while (r->pending_question) {
    c = source_character(r, false);
    if (c == '?') ++confirmed;
    if (c == '\\' || confirmed == UINT8_MAX) {
      literal->plain_questions = confirmed;
      return TOK_LITERAL_TEXT;
    }
  }
  while (!r->pending_question) {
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

enum { WORD_SIZE = 16 };

static int32_t
read_word(Reader *r, int32_t c, char word[WORD_SIZE], bool mark_word) {
  size_t length = 0;
  do {
    if (length < WORD_SIZE - 1)
      word[length++] = c > 0 && c < 128 ? (char)c : '?';
    if (mark_word) mark(r);
    c = logical(r);
  } while (decimal_digit(c) || continuing_nondigit(r, c, false));
  word[length] = '\0';
  return c;
}

static Token word_token(Reader *r, Mode mode, int32_t first) {
  char word[WORD_SIZE];
  int32_t c = read_word(r, first, word, true);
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
  if (!in_directive(mode))
    return lookup(source_words, COUNT(source_words), word);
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
  bool split = r->number && !in_directive(mode);
  // For .5, punctuation already marked the point and consumed the first digit.
  Token next = split && first == '.' ? TOK_FRACTION_DIGITS : 0;
  bool has_tail = next != 0;
  for (;;) {
    if (!next) mark(r);
    int32_t c = logical(r);
    if (!pp_number_continues(r, last, c)) break;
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
  if (in_directive(mode)) return TOK_PP_NUMBER;
  Token digits = number_token(n.state);
  if (r->candidate && digits == TOKEN_COUNT) {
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

// The first part validates the entire pp-number and marks its first boundary.
// Subsequent parts replay only their own characters, including internal splices.
static Token number_piece(Reader *r) {
  Token part = r->number->part, next = 0;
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
  if (c == '\\' && consume_splice_newline(r)) {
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
  r->number->part = next;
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
      if (source_character(r, false) == '\\') consume_splice_newline(r);
    }
  }
  mark(r);
  return TOK_COMMENT;
}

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
      if (!r->pending_question) mark(r);
    }
    if (!longer) break;
    c = logical(r);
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
  if (!r->pending_question) mark(r);
  int32_t character = first;
  if (first == '\\') {
    character = universal_name(r, logical(r));
    if (character == INVALID_UCN) return TOKEN_COUNT;
    if (character >= 0) mark(r);
  }
  if (mode == INCLUDE_ARGUMENT && (first == '<' || first == '"'))
    return header_name(r, first);
  if (basic_nondigit(first) || extended_nondigit((uint32_t)character, true))
    return word_token(r, mode, first);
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

static Token scan(Reader *r, Mode mode, Mode *next) {
  int32_t first = source_character(r, true);
  if (first == END) return TOKEN_COUNT;
  if (first == '\\' && consume_splice_newline(r)) {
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
    if (mode == AFTER_MACRO_NAME) *next = DIRECTIVE_BODY;
    return TOK_LAYOUT;
  }
  Token token = read_token(r, mode, first);
  if (token == TOK_COMMENT) {
    if (mode == AFTER_MACRO_NAME) *next = DIRECTIVE_BODY;
  } else if (
    mode == LINE_START &&
    (token == TOK_P_HASH || token == TOK_IF_HASH || token == TOK_BRANCH_HASH)
  ) {
    if (token == TOK_P_HASH) token = TOK_DIRECTIVE_HASH;
    *next = DIRECTIVE_NAME;
  } else if (!in_directive(mode)) *next = CODE;
  else if (mode == DIRECTIVE_NAME && token == TOK_PP_DEFINE) *next = MACRO_NAME;
  else if (mode == DIRECTIVE_NAME && token == TOK_PP_INCLUDE)
    *next = INCLUDE_ARGUMENT;
  else if (mode == MACRO_NAME && token == TOK_IDENTIFIER)
    *next = AFTER_MACRO_NAME;
  else {
    if (mode == AFTER_MACRO_NAME) {
      if (token != TOK_P_LPAREN) return TOKEN_COUNT;
      token = TOK_MACRO_OPEN;
    }
    *next = DIRECTIVE_BODY;
  }
  return token;
}

typedef struct {
  uint32_t depth;
  unsigned step;
} PendingPragma;

// Replay only characters read beyond a token's mark. The source lexer keeps
// its original mark while the ordinary scanner inspects successive tokens.
typedef struct {
  TSLexer lexer;
  TSLexer *source;
  int32_t local[32];
  int32_t *data;
  size_t capacity, length, position, end;
  bool failed, macro_arguments;
  Mode mode;
  uint32_t depth;
  PendingPragma local_pragmas[4], *pragmas;
  size_t pragma_count, pragma_capacity;
} TokenProbe;

static bool probe_eof(const TSLexer *lexer) {
  const TokenProbe *p = (const TokenProbe *)lexer;
  return p->failed || (p->position == p->length && p->source->eof(p->source));
}

static void *
grow_buffer(void *data, void *local, size_t *capacity, size_t item_size) {
  if (*capacity > SIZE_MAX / item_size / 2) return NULL;
  void *larger = ts_calloc(2 * *capacity, item_size);
  if (!larger) return NULL;
  memcpy(larger, data, *capacity * item_size);
  if (data != local) ts_free(data);
  *capacity *= 2;
  return larger;
}

static void probe_advance(TSLexer *lexer, bool skip) {
  TokenProbe *p = (TokenProbe *)lexer;
  if (p->position == p->length) {
    if (p->length == p->capacity) {
      int32_t *data =
        grow_buffer(p->data, p->local, &p->capacity, sizeof(*data));
      if (!data) {
        p->failed = true;
        lexer->lookahead = 0;
        return;
      }
      p->data = data;
    }
    p->data[p->length++] = lexer->lookahead;
    p->source->advance(p->source, skip);
  }
  ++p->position;
  lexer->lookahead =
    p->position < p->length ? p->data[p->position] : p->source->lookahead;
}

static void probe_mark(TSLexer *lexer) {
  TokenProbe *p = (TokenProbe *)lexer;
  if (p->position == p->length) p->position = p->length = 0;
  p->end = p->position;
}

static Token probe_piece(TokenProbe *p, Literal *literal) {
  Reader r = {.lexer = &p->lexer, .candidate = p->macro_arguments};
  Token token =
    literal ? literal_piece(&r, literal) : scan(&r, p->mode, &p->mode);
  p->length -= p->end;
  if (p->end && p->length)
    memmove(p->data, p->data + p->end, p->length * sizeof(*p->data));
  p->end = p->position = 0;
  p->lexer.lookahead = p->length ? p->data[0] : p->source->lookahead;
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

static Token next_source_token(TokenProbe *p) {
  static const Token operand[] = {TOK_P_LPAREN, TOK_STRING_OPEN, TOK_P_RPAREN};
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
      in_directive(before) ||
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
      if (pragma->depth != p->depth || token != operand[pragma->step])
        return TOKEN_COUNT;
      if (++pragma->step == COUNT(operand)) --p->pragma_count;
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
  // Remember which of the next openers close before the first C token. A miss
  // only causes another lookahead, so this window does not limit nesting.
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

static void init_probe(TokenProbe *probe, TSLexer *lexer, Mode mode) {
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
    .pragmas = probe->local_pragmas,
    .pragma_capacity = COUNT(probe->local_pragmas)
  };
}

static void finish_probe(TokenProbe *probe) {
  if (probe->pragmas != probe->local_pragmas) ts_free(probe->pragmas);
  if (probe->data != probe->local) ts_free(probe->data);
}

typedef enum {
  C_ONLY_CALL,
  PLAIN_CALL,
  OUTER_CALL,
  RAW_CALL,
  POSSIBLE_CALL
} CallForm;

static bool identifier_token(Token token) {
  return token == TOK_IDENTIFIER ||
    token == TOK_LIB_ALIGNOF ||
    token == TOK_LIB_OFFSETOF ||
    token == TOK_LIB_VA_ARG;
}

static bool primary_token(Token token) {
  return identifier_token(token) ||
    token == TOK_INTEGER_DIGITS ||
    token == TOK_SIGNIFICAND_DIGITS ||
    token == TOK_STRING_OPEN ||
    token == TOK_CHARACTER_OPEN;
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

typedef struct {
  size_t brackets;
  Token first, last;
  bool comma, raw;
} ArgumentBounds;

static void argument_boundary(ArgumentBounds *bounds, Token token) {
  if (token == TOK_P_LBRACE || token == TOK_P_LBRACKET) ++bounds->brackets;
  if ((token == TOK_P_COMMA && !bounds->brackets) || token == TOK_P_RPAREN) {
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
      primary_token(bounds->last) &&
      primary_token(token) &&
      !(bounds->last == TOK_STRING_OPEN && token == TOK_STRING_OPEN)
    )
      bounds->raw = true;
  }
  if ((token == TOK_P_RBRACE || token == TOK_P_RBRACKET) && bounds->brackets)
    --bounds->brackets;
  bounds->last = token;
}

// Certify simple calls and reject impossible outer argument boundaries before
// competing expression and preprocessing parses fill the GLR stacks.
static CallForm call_form(TSLexer *lexer, uint32_t *wrappers) {
  bool leading = true, needs_name = true;
  TokenProbe probe;
  init_probe(&probe, lexer, CODE);
  probe.macro_arguments = true;
  size_t depth = 1;
  bool pragma = false, name = false;
  ExpressionShape plain = {.valid = true, .empty = true}, outer = plain;
  size_t nested_call = 0;
  ArgumentBounds bounds = {.first = TOKEN_COUNT, .last = TOKEN_COUNT};
  CallForm form = C_ONLY_CALL;
  while (depth) {
    Token token = probe_token(&probe);
    if (token == TOKEN_COUNT) break;
    if (token == TOK_LAYOUT || token == TOK_COMMENT) continue;
    if (
      token == TOK_IF_HASH ||
      token == TOK_BRANCH_HASH ||
      token == TOK_DIRECTIVE_HASH
    ) {
      break;
    }
    if (token == TOK_KW__PRAGMA) pragma = true;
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
    if (depth == 1) argument_boundary(&bounds, token);
    expression_token(&plain, token);
    // A balanced invocation of a direct name can be an operand even when
    // its own arguments need preprocessing syntax.
    if (!nested_call) {
      if (token == TOK_P_LPAREN && name) nested_call = depth;
      else expression_token(&outer, token);
    }
    if (token == TOK_P_LPAREN) ++depth;
    else if (token == TOK_P_RPAREN) {
      --depth;
      if (depth == 1) bounds.last = token;
      if (depth == nested_call) nested_call = 0;
    }
    name = identifier_token(token);
  }
  if (!depth) {
    if (plain.valid) form = PLAIN_CALL;
    else if (outer.valid) form = OUTER_CALL;
    else form = bounds.raw && !pragma ? RAW_CALL : POSSIBLE_CALL;
  }
  finish_probe(&probe);
  return form;
}

static void prepare_group(TSLexer *lexer, Scanner *next) {
  TokenProbe p;
  init_probe(&p, lexer, LINE_START);
  inspect_group(&p, next);
  finish_probe(&p);
}

typedef struct {
  uint8_t incoming, alternatives;
  bool has_else;
} IdentifierBranch;

static bool identifier_list_ahead(TSLexer *lexer) {
  enum { EMPTY = 1, IDENTIFIER = 2, COMMA = 4 };
  IdentifierBranch local[16], *branches = local;
  size_t capacity = COUNT(local);
  uint8_t paths = EMPTY;
  bool has_tokens = false, accepted = false;
  TokenProbe probe;
  init_probe(&probe, lexer, CODE);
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
  return accepted;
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
  return ts_calloc(1, sizeof(Scanner));
}
void tree_sitter_c_external_scanner_destroy(void *payload) {
  ts_free(payload);
}

enum {
  MODE_BYTES = 6,
  DEPTH_BYTES = MODE_BYTES + 6 * sizeof(uint32_t),
  WINDOW_BYTES = DEPTH_BYTES + sizeof(uint64_t)
};

unsigned tree_sitter_c_external_scanner_serialize(void *payload, char *buffer) {
  if (!payload) return 0;
  const Scanner *state = payload;
  buffer[0] = (char)state->mode;
  buffer[1] = (char)state->group;
  buffer[2] = state->literal.quote;
  buffer[3] = (char)state->literal.plain_questions;
  buffer[4] = (char)state->number.part;
  buffer[5] = (char)state->number.hexadecimal;
  if (
    !state->atomic &&
    !state->transparent_depth &&
    !state->pending_openers &&
    !state->candidate_depth &&
    !state->plain_call_depth &&
    !state->pending_wrappers
  )
    return MODE_BYTES;
  const uint32_t counts[] = {
    state->atomic,
    state->transparent_depth,
    state->pending_openers,
    state->candidate_depth,
    state->plain_call_depth,
    state->pending_wrappers
  };
  memcpy(buffer + MODE_BYTES, counts, sizeof(counts));
  if (!state->transparent_openers) return DEPTH_BYTES;
  memcpy(buffer + DEPTH_BYTES, &state->transparent_openers, sizeof(uint64_t));
  return WINDOW_BYTES;
}

void tree_sitter_c_external_scanner_deserialize(
  void *payload,
  const char *buffer,
  unsigned length
) {
  if (!payload) return;
  Scanner *state = payload;
  *state = (Scanner){0};
  if (
    (length != MODE_BYTES && length != DEPTH_BYTES && length != WINDOW_BYTES) ||
    (unsigned char)buffer[0] > AFTER_MACRO_NAME ||
    (unsigned char)buffer[1] > BEFORE_BRANCH_END ||
    (buffer[2] && buffer[2] != '"' && buffer[2] != '\'') ||
    (uint8_t)buffer[5] > 1 ||
    (buffer[4] &&
      (uint8_t)buffer[4] != TOK_RAW_NUMBER_TAIL &&
      ((uint8_t)buffer[4] < TOK_INTEGER_DIGITS ||
        (uint8_t)buffer[4] > TOK_FLOATING_SUFFIX))
  )
    return;
  state->mode = (Mode)buffer[0];
  state->group = (GroupPhase)buffer[1];
  state->literal = (Literal){buffer[2], (uint8_t)buffer[3]};
  state->number = (NumberCursor){(Token)(uint8_t)buffer[4], buffer[5] != 0};
  if (length >= DEPTH_BYTES) {
    uint32_t counts[6];
    memcpy(counts, buffer + MODE_BYTES, sizeof(counts));
    state->atomic = counts[0];
    state->transparent_depth = counts[1];
    state->pending_openers = counts[2];
    state->candidate_depth = counts[3];
    state->plain_call_depth = counts[4];
    state->pending_wrappers = counts[5];
  }
  if (length == WINDOW_BYTES)
    memcpy(&state->transparent_openers, buffer + DEPTH_BYTES, sizeof(uint64_t));
}

bool tree_sitter_c_external_scanner_scan(
  void *payload,
  TSLexer *lexer,
  const bool *valid
) {
  if (!payload) return false;
  Scanner *state = payload;
  Scanner next = *state;
  Reader reader = {
    .lexer = lexer,
    .number = &next.number,
    .candidate = state->candidate_depth != 0
  };
  Token token;
  if (next.number.part) {
    token = number_piece(&reader);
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
  bool external_candidate = valid[TOK_EXTERNAL_CANDIDATE_START];
  bool candidate = !state->candidate_depth &&
    (external_candidate || valid[TOK_CANDIDATE_START]);
  bool ordinary = valid[TOK_CALL_START] && state->group != AFTER_CALL_START;
  if ((candidate || ordinary) && !valid[TOK_CANDIDATE_CLOSE]) {
    mark(&reader);
    bool plain =
      state->plain_call_depth || state->group == AFTER_IDENTIFIER_LIST_OPEN;
    uint32_t wrappers = 0;
    CallForm form = plain                  ? PLAIN_CALL
      : state->group == AFTER_WRAPPER_OPEN ? OUTER_CALL
                                           : call_form(lexer, &wrappers);
    if (ordinary && form != RAW_CALL) {
      if (!plain && form == PLAIN_CALL) state->plain_call_depth = 1;
      if (form == OUTER_CALL && wrappers > 1)
        state->pending_wrappers = wrappers - 1;
      state->group = AFTER_CALL_START;
      lexer->result_symbol = TOK_CALL_START;
      return true;
    }
    if (
      !candidate ||
      form == C_ONLY_CALL ||
      (!external_candidate && (form == PLAIN_CALL || form == OUTER_CALL))
    )
      return false;
    state->candidate_depth = 1;
    lexer->result_symbol =
      external_candidate ? TOK_EXTERNAL_CANDIDATE_START : TOK_CANDIDATE_START;
    return true;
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
  token = scan(&reader, state->mode, &next.mode);
  if (next.plain_call_depth && !in_directive(state->mode)) {
    if (token == TOK_P_LPAREN) ++next.plain_call_depth;
    else if (token == TOK_P_RPAREN) --next.plain_call_depth;
    else if (
      token == TOK_IF_HASH ||
      token == TOK_DIRECTIVE_HASH ||
      token == TOK_BRANCH_HASH
    )
      next.plain_call_depth = 0;
  }
  if (next.candidate_depth) {
    if (
      token == TOK_IF_HASH ||
      token == TOK_DIRECTIVE_HASH ||
      token == TOK_BRANCH_HASH
    )
      return false;
    if (token == TOK_P_LPAREN) ++next.candidate_depth;
    else if (token == TOK_P_RPAREN && !--next.candidate_depth)
      token = TOK_CANDIDATE_CLOSE;
    else if (token == TOK_P_COMMA && next.candidate_depth == 1)
      token = TOK_CANDIDATE_COMMA;
  }
  // A raw newline ends an unterminated literal and lets recovery resume on the next line.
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
  if (!in_directive(state->mode) && !next.transparent_depth)
    token = atomic_token(&next.atomic, token);
  if (
    token == TOK_P_LPAREN &&
    !in_directive(state->mode) &&
    valid[TOK_IDENTIFIER_LIST_OPEN] &&
    identifier_list_ahead(lexer)
  )
    token = TOK_IDENTIFIER_LIST_OPEN;
  if (token == TOK_P_RPAREN && valid[TOK_PRAGMA_CLOSE] && !valid[TOK_P_RPAREN])
    token = TOK_PRAGMA_CLOSE;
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
  if (token == TOKEN_COUNT || !valid[token]) return false;
  if (!next.candidate_depth && next.mode == LINE_START && possible_hash(lexer))
    prepare_group(lexer, &next);
  lexer->result_symbol = (TSSymbol)token;
  *state = next;
  return true;
}
