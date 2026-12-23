#include "tree_sitter/parser.h"
#include "tree_sitter/alloc.h"
#include <stddef.h>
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
  CONDITION,
  CONDITION_TOKENS,
  LINE_ARGUMENT,
  LINE_FILE,
  ERROR_TEXT,
  PRAGMA_ARGUMENT,
  STDC_OPTION,
  STDC_SWITCH
} Mode;

static bool in_directive(Mode mode) {
  return mode != LINE_START && mode != CODE;
}

typedef enum {
  INITIAL,
  ORDINARY,
  BEFORE_STRUCTURAL,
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
  uint8_t part;
  bool hexadecimal;
} NumberCursor;

typedef enum {
  NO_GROUP,
  VALUE_GROUP,
  TYPE_GROUP,
  SHARED_GROUP = VALUE_GROUP | TYPE_GROUP
} GroupForm;

typedef struct {
  uint32_t groups, depth, form;
} GroupRun;

enum {
  OTHER_TOKEN,
  AFTER_IDENTIFIER,
  OPERAND_PREFIX,
  SIZE_OPERATOR,
  ALIGNMENT_WORD,
  ATOMIC_WORD
};

typedef struct {
  uint32_t previous, pragmas;
} Context;

enum { CHECKED_ESCAPE = 1, NAME_ESCAPE = 2 };

// Bytewise state comparison requires padding-free structs.
typedef struct {
  uint8_t mode, group;
  Literal literal;
  char continuation;
  uint8_t checked;
  NumberCursor number;
  Context context, outer;
  uint32_t transparent_depth, name_rest;
  GroupRun group_run;
} Scanner;

typedef char scanner_fits_buffer
  [sizeof(Scanner) <= TREE_SITTER_SERIALIZATION_BUFFER_SIZE ? 1 : -1];

typedef struct {
  TSLexer *lexer;
  char pending_character;
  NumberCursor *number;
  char *continuation;
  bool decode_failure, name_escape;
  char name_prefix;
  uint32_t name_rest;
  int32_t after;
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
  r->after = 0;
}

static int32_t trigraph(int32_t c) {
  static const char marks[] = "=/'()!<>-", characters[] = "#\\^[]|{}~";
  for (size_t i = 0; marks[i]; ++i) {
    if (c == marks[i]) return characters[i];
  }
  return END;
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
    if (c >= 0xd800 && c <= 0xdfff) {
      if (c > 0xdbff || raw(r) < 0xdc00 || raw(r) > 0xdfff) {
        r->decode_failure = true;
        return END;
      }
      c = 0x10000 + ((c - 0xd800) << 10) + raw(r) - 0xdc00;
      advance(r);
    }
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

static bool unicode_space(int32_t c) {
  return c == 0x85 ||
    c == 0xa0 ||
    c == 0x1680 ||
    c == 0x180e ||
    (c >= 0x2000 && c <= 0x200a) ||
    c == 0x2028 ||
    c == 0x2029 ||
    c == 0x202f ||
    c == 0x205f ||
    c == 0x3000;
}

static bool blank(int32_t c) {
  return horizontal(c) || c == 0 || unicode_space(c);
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
  return r->after = c;
}

static int32_t logical(Reader *r) {
  return read_logical(r, false);
}

typedef struct {
  int32_t first, last;
} Range;

static bool identifier_nondigit(int32_t c, bool initial) {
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
  if (c < 0xa8)
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_';
  if (c > 0xefffd) return false;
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
  HEX_INTEGER,
  UNSIGNED_SUFFIX,
  LONG_SUFFIX,
  LONG_LONG_SUFFIX,
  UNSIGNED_LONG_SUFFIX,
  INTEGER_SUFFIX_END,
  DECIMAL_POINT,
  EXPONENT_DIGITS,
  FLOAT_F,
  FLOAT_SUFFIX,
  BAD_OCTAL,
  HEX_PREFIX,
  HEX_POINT,
  HEX_FRACTION,
  EXPONENT_MARK,
  EXPONENT_SIGN,
  FLOAT_F1,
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

static bool letter(int32_t c, char lowercase) {
  return (c | 32) == lowercase;
}

static bool exponent_marker(int32_t c) {
  return letter(c, 'e') || letter(c, 'p');
}

static NumberState start_floating_suffix(int32_t c) {
  if (letter(c, 'f')) return FLOAT_F;
  return letter(c, 'l') || letter(c, 'q') ? FLOAT_SUFFIX : BAD_NUMBER;
}

static bool integer_suffix(int32_t c) {
  return letter(c, 'u') || letter(c, 'l');
}

static NumberState start_suffix(Number *number, int32_t c) {
  number->long_letter = c;
  return letter(c, 'u') ? UNSIGNED_SUFFIX
    : letter(c, 'l')    ? LONG_SUFFIX
                        : BAD_NUMBER;
}

static NumberState number_step(Number *number, int32_t c) {
  const NumberState state = number->state;
  const bool digit = decimal_digit(c);
  switch (state) {
    case ZERO:
    case OCTAL:
    case BAD_OCTAL:
    case DECIMAL:
      if (state == ZERO && letter(c, 'x')) return HEX_PREFIX;
      if (digit && state == DECIMAL) return DECIMAL;
      if (digit) return c < '8' && state != BAD_OCTAL ? OCTAL : BAD_OCTAL;
      if (c == '.') return DECIMAL_POINT;
      if (letter(c, 'e')) return EXPONENT_MARK;
      return state == BAD_OCTAL ? BAD_NUMBER : start_suffix(number, c);
    case HEX_PREFIX:
      if (c == '.') return HEX_POINT;
      return hex_digit(c) ? HEX_INTEGER : BAD_NUMBER;
    case HEX_INTEGER:
      if (hex_digit(c)) return HEX_INTEGER;
      if (c == '.') return HEX_FRACTION;
      return letter(c, 'p') ? EXPONENT_MARK : start_suffix(number, c);
    case HEX_POINT:
      return hex_digit(c) ? HEX_FRACTION : BAD_NUMBER;
    case HEX_FRACTION:
      if (hex_digit(c)) return HEX_FRACTION;
      return letter(c, 'p') ? EXPONENT_MARK : BAD_NUMBER;
    case EXPONENT_MARK:
      if (c == '+' || c == '-') return EXPONENT_SIGN;
      return digit ? EXPONENT_DIGITS : BAD_NUMBER;
    case EXPONENT_SIGN:
      return digit ? EXPONENT_DIGITS : BAD_NUMBER;
    case DECIMAL_POINT:
    case EXPONENT_DIGITS:
      if (digit) return state;
      if (state == DECIMAL_POINT && letter(c, 'e')) return EXPONENT_MARK;
      return start_floating_suffix(c);
    case FLOAT_F:
      return c == '1' ? FLOAT_F1 : BAD_NUMBER;
    case FLOAT_F1:
      return c == '6' ? FLOAT_SUFFIX : BAD_NUMBER;
    case UNSIGNED_SUFFIX:
      number->long_letter = c;
      return letter(c, 'l') ? UNSIGNED_LONG_SUFFIX : BAD_NUMBER;
    case LONG_SUFFIX:
      if (c == number->long_letter) return LONG_LONG_SUFFIX;
      return letter(c, 'u') ? INTEGER_SUFFIX_END : BAD_NUMBER;
    case LONG_LONG_SUFFIX:
      return letter(c, 'u') ? INTEGER_SUFFIX_END : BAD_NUMBER;
    case UNSIGNED_LONG_SUFFIX:
      return c == number->long_letter ? INTEGER_SUFFIX_END : BAD_NUMBER;
    default:
      return BAD_NUMBER;
  }
}

static enum Token number_token(NumberState state) {
  return state <= INTEGER_SUFFIX_END ? TOK_INTEGER_DIGITS
    : state <= FLOAT_SUFFIX          ? TOK_SIGNIFICAND_DIGITS
                                     : TOKEN_COUNT;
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
    (value >= 0xd800 && value <= 0xdfff) ||
    (value < 0xa0 && value != '$' && value != '@' && value != 0x60)
  )
    return INVALID_UCN;
  return value > INT32_MAX ? INT32_MAX : (int32_t)value;
}

static int32_t word_character(Reader *r, int32_t c) {
  if (c != '\\') return c;
  int32_t character = universal_name(r, logical(r));
  r->after = unicode_space(character) ? character : c;
  return character;
}

static enum Token lookup(const Spelling *table, size_t size, const char *word) {
  for (size_t i = 0; i < size; ++i) {
    if (strcmp(table[i].text, word) == 0) return table[i].token;
  }
  return TOK_IDENTIFIER;
}

static void escape_digits(Reader *r, char kind) {
  int limit = kind == '0' ? 3 : kind == 'u' ? 4 : kind == 'U' ? 8 : 0;
  int32_t c;
  do {
    mark(r);
    if (limit && !--limit) break;
    c = logical(r);
  } while (kind == '0' ? c >= '0' && c <= '7' : hex_digit(c));
}

static enum Token escape_sequence(Reader *r) {
  mark(r);
  int32_t c = read_logical(r, !r->continuation);
  if (c == END || c == '\n') return TOKEN_COUNT;
  if (r->pending_character && r->continuation) {
    *r->continuation = '\\';
    return TOK_ESCAPE_START;
  }
  bool octal = c >= '0' && c <= '7';
  if (!r->pending_character && !(octal && r->continuation)) mark(r);
  if (octal || c == 'x') {
    if (!octal && !hex_digit(logical(r))) return TOK_INVALID_TOKEN;
    if (!r->continuation) escape_digits(r, octal ? '0' : 'x');
  } else if (c == 'u' || c == 'U') {
    if (universal_name(r, c) < 0) return TOK_INVALID_TOKEN;
    if (!r->continuation) mark(r);
  } else {
    if (c <= 0 || c >= 128 || !strchr("'\"?\\abfnrtv", (char)c))
      return TOK_INVALID_TOKEN;
    return TOK_SIMPLE_ESCAPE;
  }
  if (r->continuation) *r->continuation = octal ? '0' : (char)c;
  return TOK_ESCAPE_PREFIX;
}

static enum Token escape_argument(Reader *r) {
  char kind = *r->continuation;
  if (kind == '\\') {
    read_logical(r, true);
    *r->continuation = 0;
    return TOK_SIMPLE_ESCAPE;
  }
  if (raw(r) == '\\' || raw(r) == '?') {
    if (source_character(r, false) != '\\' || !consume_splice_newline(r, false))
      return TOKEN_COUNT;
    mark(r);
    return TOK_LINE_SPLICE;
  }
  if (!hex_digit(logical(r))) return TOKEN_COUNT;
  escape_digits(r, kind);
  *r->continuation = 0;
  return TOK_ESCAPE_DIGITS;
}

static char opening_quote(enum Token token) {
  if (token == TOK_STRING_OPEN) return '"';
  return token == TOK_CHARACTER_OPEN ? '\'' : 0;
}

static enum Token literal_piece(Reader *r, Literal *literal) {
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

static enum Token block_comment(Reader *r, bool split) {
  bool star = false, body = false, first = true;
  for (;;) {
    if (split && !r->pending_character && raw(r) == '*') {
      mark(r);
      body = !first;
    }
    first = false;
    int32_t c = source_character(r, false);
    if (c == END) return TOKEN_COUNT;
    if (c == '\\' && consume_splice_newline(r, false)) continue;
    if (star && c == '/')
      return body ? TOK_COMMENT_TEXT : TOK_BLOCK_COMMENT_END;
    star = c == '*';
  }
}

static int32_t after_directive_space(Reader *r, int32_t c) {
  for (;;) {
    if (c == '/') {
      if (logical(r) != '*') return '/';
      if (block_comment(r, false) == TOKEN_COUNT) return END;
    } else if (c == '\\') {
      if (!unicode_space(universal_name(r, logical(r)))) return c;
    } else if (!blank(c)) return c;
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

static bool literal_start(Reader *r, Mode mode, int32_t quote);

static enum Token word_token(Reader *r, Mode mode, int32_t c, bool mark_word) {
  char word[sizeof("CX_LIMITED_RANGE") + 1];
  size_t length = 0;
  int32_t next;
  for (;;) {
    if (length < sizeof(word) - 1)
      word[length++] = c > 0 && c < 128 ? (char)c : '?';
    if (mark_word && !r->name_prefix) mark(r);
    next = logical(r);
    c = word_character(r, next);
    if (next != '$' && !decimal_digit(c) && !identifier_nondigit(c, false))
      break;
    if (next == '\\' && mark_word && r->continuation && !r->name_prefix)
      r->name_prefix = 't';
    if (r->name_prefix) ++r->name_rest;
  }
  word[length] = '\0';
  if (
    (next == '"' || next == '\'') &&
    (!strcmp(word, "u") ||
      !strcmp(word, "U") ||
      !strcmp(word, "L") ||
      (next == '"' && !strcmp(word, "u8"))) &&
    literal_start(r, mode, next)
  )
    return TOK_ENCODING_PREFIX;
  if (mode == DIRECTIVE_NAME)
    return lookup(directive_names, COUNT(directive_names), word);
  if (!in_directive(mode))
    return lookup(source_words, COUNT(source_words), word);
  if (
    (mode == CONDITION || mode == CONDITION_TOKENS) && !strcmp(word, "defined")
  )
    return TOK_DEFINED;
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

static enum Token directive_hash(Reader *r, int32_t c) {
  c = after_directive_space(r, c);
  if (c != 'i' && c != 'e') return TOK_P_HASH;
  switch (word_token(r, DIRECTIVE_NAME, c, false)) {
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
    c == '$' ||
    ((c == '+' || c == '-') && exponent_marker(last)) ||
    identifier_nondigit(word_character(r, c), false);
}

static bool complete_line(Reader *r);

static enum Token number(Reader *r, Mode mode, int32_t first, int32_t last) {
  Number n = {first == '.' ? DECIMAL_POINT : first == '0' ? ZERO : DECIMAL, 0};
  bool pp = in_directive(mode);
  bool split = r->number != NULL;
  bool line_digits = mode == LINE_ARGUMENT && first != '.';
  enum Token next = split && first == '.' ? TOK_FRACTION_DIGITS : 0;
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
        default:
          break;
      }
    }
    if (next && n.state != HEX_PREFIX) has_tail = true;
    last = c;
  }
  enum Token digits = number_token(n.state);
  if (line_digits && r->after != '\\' && complete_line(r))
    return TOK_LINE_DIGITS;
  if (pp && digits == TOKEN_COUNT) {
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
    if (first == '.') return TOK_DECIMAL_POINT;
  }
  return digits;
}

static bool number_digit(const NumberCursor *number, int32_t c) {
  return number->hexadecimal ? hex_digit(c) : decimal_digit(c);
}

static enum Token floating_continuation(int32_t c) {
  if (exponent_marker(c)) return TOK_EXPONENT_MARKER;
  return start_floating_suffix(c) != BAD_NUMBER ? TOK_FLOATING_SUFFIX : 0;
}

static enum Token number_piece(Reader *r, Mode mode) {
  enum Token part = r->number->part, next = 0;
  if (part == TOK_NUMBER_END) {
    mark(r);
    r->number->part = 0;
    return in_directive(mode) ? TOK_PP_NUMBER_END : TOK_NUMBER_END;
  }
  if (part == TOK_RAW_NUMBER_TAIL) {
    int32_t last = 0, c = logical(r);
    if (!pp_number_continues(r, last, c)) return TOKEN_COUNT;
    do {
      mark(r);
      last = c;
      c = logical(r);
    } while (pp_number_continues(r, last, c));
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
  if (part == TOK_SIGNIFICAND_DIGITS && c == '.') part = TOK_DECIMAL_POINT;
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
        if (integer_suffix(c)) next = TOK_INTEGER_SUFFIX;
      } else next = c == '.' ? TOK_DECIMAL_POINT : floating_continuation(c);
      break;
    case TOK_DECIMAL_POINT:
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
      if (start_floating_suffix(c) != BAD_NUMBER) next = TOK_FLOATING_SUFFIX;
      break;
    case TOK_INTEGER_SUFFIX:
      if (!integer_suffix(c)) return TOKEN_COUNT;
      do {
        mark(r);
        c = logical(r);
      } while (integer_suffix(c));
      break;
    case TOK_FLOATING_SUFFIX:
      if (start_floating_suffix(c) == BAD_NUMBER) return TOKEN_COUNT;
      do {
        mark(r);
      } while (decimal_digit(logical(r)));
      break;
    default:
      return TOKEN_COUNT;
  }
  r->number->part = next ? next : TOK_NUMBER_END;
  if (next != TOK_DECIMAL_POINT && next != TOK_FRACTION_DIGITS)
    r->number->hexadecimal = false;
  return part;
}

static enum Token line_comment(Reader *r) {
  bool body = false;
  int32_t c;
  while ((c = raw(r)) != END && c != '\n' && c != '\r') {
    body = true;
    if (source_character(r, false) == '\\') consume_splice_newline(r, false);
  }
  return body ? TOK_COMMENT_TEXT : TOK_LINE_COMMENT_END;
}

static enum Token comment(Reader *r, bool block) {
  if (r->continuation) {
    *r->continuation = block ? '*' : '/';
    mark(r);
  }
  if (block) {
    if (block_comment(r, false) == TOKEN_COUNT) return TOKEN_COUNT;
  } else if (!r->continuation) line_comment(r);
  if (!r->continuation) mark(r);
  return TOK_COMMENT_START;
}

static enum Token identifier_piece(Reader *r, uint32_t *rest) {
  if (!*rest) return TOK_NAME_END;
  int32_t c = source_character(r, false);
  if (c == '\\') {
    if (consume_splice_newline(r, false)) {
      mark(r);
      return TOK_LINE_SPLICE;
    }
    *r->continuation = (char)logical(r);
    mark(r);
    --*rest;
    return TOK_ESCAPE_PREFIX;
  }
  do {
    mark(r);
    c = source_character(r, false);
  } while (--*rest && c != '\\');
  return TOK_IDENTIFIER_TEXT;
}

static enum Token continuation_piece(Reader *r) {
  char kind = *r->continuation;
  if (kind == '>' || kind == '"') {
    int32_t c = source_character(r, false);
    if (c == kind) {
      *r->continuation = 0;
      mark(r);
      return TOK_HEADER_END;
    }
    do {
      if (c == END || c == '\n') return TOKEN_COUNT;
      if (c == '\\') consume_splice_newline(r, false);
      mark(r);
      c = source_character(r, false);
    } while (c != kind);
    return TOK_HEADER_TEXT;
  }
  if (kind != '/' && kind != '*') return escape_argument(r);
  enum Token part = kind == '/' ? line_comment(r) : block_comment(r, true);
  if (kind == '/' || part == TOK_BLOCK_COMMENT_END) mark(r);
  if (part != TOK_COMMENT_TEXT) *r->continuation = 0;
  return part;
}

static enum Token punctuation(Reader *r, Mode mode, int32_t first) {
  const Spelling *candidates[COUNT(punctuators)];
  size_t count = COUNT(punctuators);
  enum Token best = TOKEN_COUNT;
  int32_t c = first;
  for (size_t offset = 0; c > 0 && c < 128; ++offset) {
    size_t longer = 0;
    enum Token exact = TOKEN_COUNT;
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

static enum Token header_name(Reader *r, int32_t first) {
  bool angle = first == '<';
  int32_t closing = angle ? '>' : '"';
  enum Token other =
    angle ? punctuation(r, INCLUDE_ARGUMENT, first) : TOKEN_COUNT;
  if (!angle) logical(r);
  if (r->after == closing && (!angle || other == TOK_P_LT))
    return angle ? other : TOK_STRING_OPEN;
  for (int32_t c = r->after; c != closing; c = logical(r)) {
    if (c == '\n' || c == END) return other;
  }
  mark(r);
  return TOK_HEADER_NAME;
}

static uint8_t check_escape(Reader *r) {
  int32_t c = raw(r);
  if (c != '\\' && c != '?') return 0;
  advance(r);
  if (c == '?') {
    if (raw(r) != '?') {
      r->pending_character = '?';
      return 0;
    }
    advance(r);
    if (trigraph(raw(r)) != '\\') return CHECKED_ESCAPE;
    advance(r);
  } else if (
    raw(r) != 'u' && raw(r) != 'U' && raw(r) != '\\' && raw(r) != '?'
  ) {
    r->pending_character = '\\';
    return 0;
  }
  bool name = identifier_nondigit(universal_name(r, logical(r)), true);
  return CHECKED_ESCAPE | (name ? NAME_ESCAPE : 0);
}

static enum Token read_token(Reader *r, Mode mode, int32_t first) {
  if (!r->pending_character) mark(r);
  int32_t character = first;
  if (first == '\\') {
    int32_t kind = logical(r);
    if (r->name_escape) mark(r);
    character = universal_name(r, kind);
    if (r->continuation && identifier_nondigit(character, true))
      r->name_prefix = (char)kind;
    else if (character != INCOMPLETE_UCN) mark(r);
    if (character == INVALID_UCN && mode != ERROR_TEXT)
      return TOK_INVALID_TOKEN;
    if (unicode_space(character)) return TOK_LAYOUT;
  }
  if (mode == INCLUDE_ARGUMENT && (first == '<' || first == '"'))
    return header_name(r, first);
  if (first == '$' || identifier_nondigit(character, true))
    return word_token(r, mode, character, true);
  if (decimal_digit(first)) return number(r, mode, first, first);
  if ((first == '"' || first == '\'') && literal_start(r, mode, first))
    return first == '"' ? TOK_STRING_OPEN : TOK_CHARACTER_OPEN;
  enum Token token = punctuation(r, mode, first);
  if (token == TOKEN_COUNT && first != '/' && in_directive(mode))
    return TOK_OTHER_PREPROCESSING_TOKEN;
  return token;
}

static enum Token scan(Reader *r, Mode *next) {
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
  enum Token token;
  if (blank(first)) {
    while (blank(raw(r))) advance(r);
    mark(r);
    token = TOK_LAYOUT;
  } else token = read_token(r, mode, first);
  if (token == TOK_LAYOUT || token == TOK_COMMENT_START) {
    if (mode == AFTER_MACRO_NAME) *next = DIRECTIVE_BODY;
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
      case TOK_PP_ERROR:
        *next = ERROR_TEXT;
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
  else if (mode == AFTER_MACRO_NAME && token == TOK_P_LPAREN) {
    token = TOK_MACRO_OPEN;
    *next = DIRECTIVE_BODY;
  } else if (token == TOK_LINE_DIGITS) *next = LINE_FILE;
  else if (token == TOK_STDC) *next = STDC_OPTION;
  else if (token == TOK_STDC_OPTION) *next = STDC_SWITCH;
  else if (
    mode != CONDITION &&
    mode != CONDITION_TOKENS &&
    mode != ERROR_TEXT &&
    mode != LINE_FILE
  )
    *next = DIRECTIVE_BODY;
  return token;
}

typedef struct {
  uint32_t depth;
  unsigned step;
} PendingPragma;

typedef struct {
  TSLexer lexer;
  TSLexer *source;
  int32_t local[32];
  int32_t *data;
  size_t capacity, length, position, mark;
  bool failed;
  Mode mode;
  uint32_t depth;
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
  probe_seek(p, p->position + 1);
}

static void probe_mark(TSLexer *lexer) {
  TokenProbe *p = (TokenProbe *)lexer;
  if (p->position == p->length) p->position = p->length = 0;
  p->mark = p->position;
}

static enum Token probe_piece(TokenProbe *p, Literal *literal) {
  Reader r = {.lexer = &p->lexer};
  enum Token token = literal ? literal_piece(&r, literal) : scan(&r, &p->mode);
  probe_seek(p, p->mark);
  return p->failed ? TOKEN_COUNT : token;
}

typedef enum { INCOMPLETE_LITERAL, PP_LITERAL, C_LITERAL } LiteralForm;

static LiteralForm probe_literal(TokenProbe *p, char quote) {
  Literal literal = {.quote = quote};
  LiteralForm form = quote == '"' ? C_LITERAL : INCOMPLETE_LITERAL;
  for (;;) {
    enum Token part = probe_piece(p, &literal);
    if (part == TOKEN_COUNT) return INCOMPLETE_LITERAL;
    if (part == TOK_LITERAL_CLOSE) return form;
    if (part == TOK_INVALID_TOKEN) form = PP_LITERAL;
    else if (part != TOK_LINE_SPLICE && form == INCOMPLETE_LITERAL)
      form = C_LITERAL;
  }
}

static enum Token probe_token(TokenProbe *p) {
  enum Token token = probe_piece(p, NULL);
  if (token == TOK_LINE_SPLICE) return TOK_LAYOUT;
  if (token == TOK_ENCODING_PREFIX) {
    do {
      token = probe_piece(p, NULL);
    } while (token == TOK_LINE_SPLICE);
  }
  char quote = opening_quote(token);
  if (!quote) return token;
  LiteralForm form = probe_literal(p, quote);
  if (form == INCOMPLETE_LITERAL) return TOKEN_COUNT;
  if (form == PP_LITERAL && !in_directive(p->mode) && !p->pragma_count)
    return TOKEN_COUNT;
  return token;
}

static const enum Token pragma_operand[] =
  {TOK_P_LPAREN, TOK_STRING_OPEN, TOK_P_RPAREN};

static enum Token read_source_token(TokenProbe *p, bool *directives) {
  for (;;) {
    Mode before = p->mode;
    enum Token token = probe_token(p);
    if (token == TOKEN_COUNT) return token;
    if (directives && (token == TOK_DIRECTIVE_HASH || token == TOK_IF_HASH))
      *directives = true;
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
      token == TOK_COMMENT_START ||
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
      }
    }
  }
}

static enum Token next_source_token(TokenProbe *p) {
  return read_source_token(p, NULL);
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

static void init_following_probe(TokenProbe *probe, Reader *r, Mode mode) {
  init_probe(probe, r->lexer, mode);
  if (!r->after || r->after == END) return;
  probe->data[probe->length++] = r->after;
  probe_seek(probe, 0);
}

static void finish_probe(TokenProbe *probe) {
  if (probe->pragmas != probe->local_pragmas) ts_free(probe->pragmas);
  if (probe->data != probe->local) ts_free(probe->data);
}

static bool literal_start(Reader *r, Mode mode, int32_t quote) {
  if (mode != ERROR_TEXT) return true;
  TokenProbe probe;
  init_probe(&probe, r->lexer, mode);
  bool complete = probe_literal(&probe, (char)quote) != INCOMPLETE_LITERAL;
  finish_probe(&probe);
  return complete;
}

static bool trivia_token(enum Token token) {
  return token == TOK_LAYOUT ||
    token == TOK_COMMENT_START ||
    token == TOK_LINE_SPLICE;
}

static bool end_token(enum Token token) {
  return token == TOKEN_COUNT || token == TOK_DIRECTIVE_END;
}

static enum Token next_nontrivia(TokenProbe *probe) {
  enum Token token;
  do {
    token = probe_token(probe);
  } while (trivia_token(token));
  return token;
}

static bool complete_line(Reader *r) {
  TokenProbe probe;
  init_following_probe(&probe, r, DIRECTIVE_BODY);
  enum Token token;
  do {
    token = probe_piece(&probe, NULL);
  } while (trivia_token(token));
  if (token == TOK_STRING_OPEN)
    token = probe_literal(&probe, '"') != INCOMPLETE_LITERAL
      ? next_nontrivia(&probe)
      : TOKEN_COUNT;
  finish_probe(&probe);
  return end_token(token);
}

static bool delimiter(enum Token token) {
  return token >= TOK_P_LBRACKET && token <= TOK_P_RBRACE;
}

static bool opening_delimiter(enum Token token) {
  return token == TOK_P_LPAREN ||
    token == TOK_P_LBRACE ||
    token == TOK_P_LBRACKET;
}

static bool starts_directive(enum Token token) {
  return token == TOK_IF_HASH ||
    token == TOK_BRANCH_HASH ||
    token == TOK_DIRECTIVE_HASH;
}

static bool primary_token(enum Token token) {
  return token == TOK_IDENTIFIER ||
    token == TOK_INTEGER_DIGITS ||
    token == TOK_SIGNIFICAND_DIGITS ||
    token == TOK_STRING_OPEN ||
    token == TOK_CHARACTER_OPEN;
}

static bool shared_cast_operator(enum Token t) {
  return t == TOK_P_MINUS ||
    t == TOK_P_PLUS ||
    t == TOK_P_AMP ||
    t == TOK_P_STAR;
}

static bool operand_prefix(enum Token t) {
  return shared_cast_operator(t) ||
    t == TOK_P_BANG ||
    t == TOK_P_TILDE ||
    t == TOK_P_RPAREN;
}

static bool tag_word(enum Token token) {
  return token == TOK_KW_STRUCT ||
    token == TOK_KW_UNION ||
    token == TOK_KW_ENUM;
}

enum {
  CAST_OPERAND = 1,
  AFTER_CAST = 2,
  UNARY_OPERAND = 4,
  SIZE_OPERAND = 8,
  ALIGNMENT_OPERAND = 16,
  LITERAL_BODY = 32,
  GENERIC_BODY = 64,
  MEMBER_NAME = 128,
  POSTFIX_VALUE = 256,
  UNARY_VALUE = 512,
  BEFORE_OPERAND = CAST_OPERAND | AFTER_CAST | UNARY_OPERAND | SIZE_OPERAND,
  AFTER_OPERAND = POSTFIX_VALUE | UNARY_VALUE
};

enum { PLAIN, OPERATED, COMPOSITE, SIDES };

enum {
  SPECIFIERS = 1,
  QUALIFIED = 2,
  TYPED = 4,
  TAG = 8,
  TAGGED = 16,
  POINTER = 32,
  ABSTRACT = 64,
  NAMED = 128,
  ELLIPSIS = 256,
  ASSERTION = 512,
  ALIGNMENT = 1024,
  TYPED_ALIGNMENT = 2048,
  BEFORE_DECLARATOR = QUALIFIED | TYPED | TAGGED | POINTER,
  WITHOUT_NAME = BEFORE_DECLARATOR | ABSTRACT,
  PARAMETER = WITHOUT_NAME | NAMED
};

enum {
  ITEM = 1,
  DESIGNATOR_NAME = 2,
  DESIGNATED = 4,
  INITIALIZED = 8,
  BRACED = 16,
  ENUMERATOR = 32,
  DEFAULT_LABEL = 64,
  BOUND_QUALIFIERS = 128,
  BOUND_STATIC = 256,
  BOUND_STAR = 512,
  QUALIFIED_BOUND_STAR = 1024
};

typedef struct {
  enum { GROUP, BOUND, ASSOCIATIONS, INITIALIZERS, MEMBERS, ENUMERATORS } kind;
  enum Token open, last, tag;
  uint16_t values[SIDES], types, declarators, items;
  uint32_t questions, commas;
  bool filled, assignment, declaration, strings;
  bool whole_section, direct_section, contains_section, directives, typed;
} Span;

typedef struct {
  Span local[8], *spans;
  size_t depth, capacity;
  bool failed;
} Readings;

enum {
  EMPTY = 1,
  EXPRESSION = 2,
  CONSTANT_EXPRESSION = 4,
  TYPE_NAME = 8,
  PARAMETERS = 16,
  ABSTRACT_DECLARATOR = 32,
  DECLARATOR = 64,
  ARRAY_BOUND = 128,
  NAMED_ARRAY_BOUND = 256,
  ASSERTED = 512,
  LIST = 1024,
  ARGUMENTS = 2048,
  OPERANDS = 4096
};

static unsigned positions(const Span *s) {
  return s->values[PLAIN] | s->values[OPERATED] | s->values[COMPOSITE];
}

static bool complete_value(const Span *s) {
  return !s->questions && (positions(s) & AFTER_OPERAND);
}

static unsigned span_readings(const Span *s) {
  if (s->open == TOK_P_LBRACE && !s->filled && s->directives) return LIST;
  if (s->direct_section) {
    if (s->kind == GROUP)
      return EXPRESSION |
        TYPE_NAME |
        PARAMETERS |
        ARGUMENTS |
        (s->whole_section ? OPERANDS : 0);
    if (s->kind == BOUND) return ARRAY_BOUND | EXPRESSION;
    return LIST;
  }
  bool value = complete_value(s), single = value && !s->commas;
  bool constant = single && !s->assignment;
  bool list = value;
  switch (s->kind) {
    case GROUP:
      if (!s->filled) return EMPTY | ARGUMENTS;
      return (value ? EXPRESSION | ARGUMENTS : 0u) |
        (constant ? CONSTANT_EXPRESSION : 0u) |
        (value && s->commas == 1 && !s->assignment && s->strings ? ASSERTED
                                                                 : 0u) |
        ((s->types & WITHOUT_NAME) && !s->commas && !s->declaration ? TYPE_NAME
                                                                    : 0u) |
        (s->types & (PARAMETER | ELLIPSIS) ? PARAMETERS : 0u) |
        (s->declarators & (POINTER | ABSTRACT) ? ABSTRACT_DECLARATOR : 0u) |
        (s->declarators & NAMED ? DECLARATOR : 0u);
    case BOUND:
      return (value && !s->declaration ? EXPRESSION : 0u) |
        (constant && !s->declaration ? CONSTANT_EXPRESSION : 0u) |
        (single || !s->filled || (s->items & (BOUND_QUALIFIERS | BOUND_STAR))
            ? ARRAY_BOUND
            : 0u) |
        (s->items & QUALIFIED_BOUND_STAR ? NAMED_ARRAY_BOUND : 0u);
    case ASSOCIATIONS:
      list = value && s->commas;
      break;
    case INITIALIZERS:
    case ENUMERATORS:
      list |=
        (s->items & (BRACED | ENUMERATOR)) || (s->commas && (s->items & ITEM));
      break;
    case MEMBERS:
      list = s->filled && (s->types & SPECIFIERS);
      break;
  }
  return list ? LIST : 0;
}

static void start_item(Span *s, bool complete) {
  s->values[PLAIN] = 0;
  s->types = s->declarators = s->items = 0;
  if (!complete) return;
  switch (s->kind) {
    case GROUP:
      s->types = SPECIFIERS;
      s->values[PLAIN] = CAST_OPERAND;
      break;
    case BOUND:
      s->values[PLAIN] = CAST_OPERAND;
      break;
    case ASSOCIATIONS:
      s->types = SPECIFIERS;
      break;
    case INITIALIZERS:
      s->values[PLAIN] = CAST_OPERAND;
      s->items = ITEM;
      break;
    case MEMBERS:
      s->declarators = TYPED;
      break;
    case ENUMERATORS:
      s->items = ITEM;
      break;
  }
}

static Span open_span(const Span *outer, enum Token open) {
  Span s = {.open = open, .last = open, .strings = true};
  if (open == TOK_P_LBRACKET) s.kind = BOUND;
  else if (open == TOK_P_LBRACE)
    s.kind = !(outer->types & (TAG | TAGGED)) ? INITIALIZERS
      : outer->tag == TOK_KW_ENUM             ? ENUMERATORS
                                              : MEMBERS;
  else if (outer && outer->last == TOK_KW__GENERIC) s.kind = ASSOCIATIONS;
  start_item(&s, true);
  if (s.kind == GROUP) {
    s.declarators = TYPED;
  } else if (s.kind == BOUND) s.items = ITEM;
  else if (s.kind == ASSOCIATIONS) {
    s.types = 0;
    s.values[PLAIN] = CAST_OPERAND;
  } else if (s.kind == MEMBERS) {
    s.types = SPECIFIERS;
    s.declarators = 0;
  }
  return s;
}

static void operand_positions(const Span *s, uint16_t before[SIDES]) {
  uint16_t cast = s->values[PLAIN] & AFTER_CAST;
  before[PLAIN] = (s->values[PLAIN] & BEFORE_OPERAND) ^ cast;
  before[OPERATED] = s->values[OPERATED] & BEFORE_OPERAND;
  before[COMPOSITE] = (s->values[COMPOSITE] & BEFORE_OPERAND) | cast;
}

static bool assignment_operator(enum Token t) {
  return t >= TOK_P_ASSIGN && t <= TOK_P_OR_ASSIGN;
}

static void read_value(Span *s, enum Token t) {
  uint16_t before[SIDES], next[SIDES] = {0};
  operand_positions(s, before);
  bool after = positions(s) & AFTER_OPERAND, name = t == TOK_IDENTIFIER;
  bool binary = shared_cast_operator(t);
  bool string = t == TOK_STRING_OPEN && s->last == TOK_STRING_OPEN;
  for (unsigned side = 0; side < SIDES; ++side) {
    uint16_t value = s->values[side], start = before[side];
    if (primary_token(t)) {
      if (
        start ||
        (name && (value & MEMBER_NAME)) ||
        (string && (value & POSTFIX_VALUE))
      )
        next[side] = POSTFIX_VALUE;
    } else if (binary || t == TOK_P_BANG || t == TOK_P_TILDE) {
      if (start) next[side == PLAIN ? OPERATED : side] = CAST_OPERAND;
    } else if (t == TOK_P_INC || t == TOK_P_DEC)
      next[side] = (start ? UNARY_OPERAND : 0) | (value & POSTFIX_VALUE);
    else if (t == TOK_P_DOT || t == TOK_P_ARROW)
      next[side] = value & POSTFIX_VALUE ? MEMBER_NAME : 0;
    else if (start && t == TOK_KW_SIZEOF) next[side] = SIZE_OPERAND;
    else if (start && t == TOK_KW__ALIGNOF) next[side] = ALIGNMENT_OPERAND;
    else if (start && t == TOK_KW__GENERIC) next[side] = GENERIC_BODY;
  }
  if (binary || (t >= TOK_P_SLASH && t <= TOK_P_OR)) {
    if (after) next[COMPOSITE] = CAST_OPERAND;
  } else if (t == TOK_P_QUESTION) {
    if (after) {
      next[PLAIN] = CAST_OPERAND;
      ++s->questions;
    }
  } else if (t == TOK_P_COLON) {
    if (after && s->questions) {
      next[COMPOSITE] = CAST_OPERAND;
      --s->questions;
    }
  } else if (t == TOK_P_COMMA) {
    if (after) next[PLAIN] = CAST_OPERAND;
  } else if (assignment_operator(t)) {
    if ((s->values[PLAIN] | s->values[OPERATED]) & AFTER_OPERAND)
      next[PLAIN] = CAST_OPERAND;
    s->assignment |= !s->questions;
  }
  memcpy(s->values, next, sizeof(next));
}

static bool declaration_word(enum Token t) {
  return t == TOK_KW_AUTO ||
    t == TOK_KW_EXTERN ||
    t == TOK_KW_INLINE ||
    t == TOK_KW_REGISTER ||
    t == TOK_KW_STATIC ||
    t == TOK_KW_TYPEDEF ||
    t == TOK_KW__NORETURN ||
    t == TOK_KW__THREAD_LOCAL;
}

static uint16_t read_declarator(uint16_t positions, enum Token t) {
  bool before = positions & BEFORE_DECLARATOR;
  if (t == TOK_IDENTIFIER) return before ? NAMED : 0;
  if (t == TOK_P_STAR) return before ? POINTER : 0;
  return type_keyword[t] == TYPE_QUALIFIER_WORD ? positions & POINTER : 0;
}

static uint16_t read_type(Span *s, enum Token t) {
  uint16_t positions = s->types;
  uint16_t next = read_declarator(positions, t);
  bool untyped = positions & (SPECIFIERS | QUALIFIED);
  bool typed = positions & (TYPED | TAGGED);
  if (t == TOK_IDENTIFIER) {
    if (untyped || typed) next |= TYPED;
    if (positions & TAG) next |= TAGGED;
  } else if (type_keyword[t] == TYPE_SPECIFIER_WORD) {
    if (untyped || typed) next |= TYPED;
  } else if (tag_word(t)) {
    if (untyped || typed) next |= TAG;
    s->tag = t;
  } else if (t == TOK_KW__ALIGNAS) {
    next |= (untyped ? ALIGNMENT : 0) | (typed ? TYPED_ALIGNMENT : 0);
  } else if (
    type_keyword[t] == TYPE_QUALIFIER_WORD ||
    (s->kind == GROUP && declaration_word(t))
  ) {
    next |= (untyped ? QUALIFIED : 0) | (typed ? TYPED : 0);
    s->declaration |= declaration_word(t);
  } else if (t == TOK_P_ELLIPSIS) {
    if (s->commas && (positions & SPECIFIERS)) next = ELLIPSIS;
  } else if (t == TOK_KW__STATIC_ASSERT) {
    if (s->kind == MEMBERS && (positions & SPECIFIERS)) next = ASSERTION;
  }
  return next;
}

static bool read_separator(Span *s, enum Token t) {
  bool value = complete_value(s);
  uint16_t items = s->items;
  if (s->questions) return false;
  if (t == TOK_P_COMMA) {
    bool parameter = s->types & PARAMETER;
    bool member = (s->types | s->declarators) & NAMED;
    memset(s->values, 0, sizeof(s->values));
    start_item(
      s,
      value ||
        (s->kind == MEMBERS && member) ||
        (s->kind == GROUP && parameter) ||
        (items & (BRACED | ENUMERATOR))
    );
    if (s->kind == GROUP) {
      if (!value) s->values[PLAIN] = 0;
      if (!parameter) s->types = 0;
    }
    ++s->commas;
    return true;
  }
  if (s->kind == MEMBERS) {
    bool member = (s->types & (QUALIFIED | TYPED | TAGGED | NAMED)) ||
      (s->declarators & NAMED);
    if (t == TOK_P_SEMI) {
      bool assertion = (s->types & ASSERTION) && s->last == TOK_P_RPAREN;
      memset(s->values, 0, sizeof(s->values));
      s->types = value || member || assertion ? SPECIFIERS : 0;
      s->declarators = 0;
      return true;
    }
    if (t == TOK_P_COLON) {
      memset(s->values, 0, sizeof(s->values));
      if (member || (s->declarators & TYPED))
        s->values[COMPOSITE] = CAST_OPERAND;
      s->types = s->declarators = 0;
      return true;
    }
  } else if (s->kind == ASSOCIATIONS && t == TOK_P_COLON) {
    bool label = (s->types & WITHOUT_NAME) || (items & DEFAULT_LABEL);
    memset(s->values, 0, sizeof(s->values));
    s->types = s->items = 0;
    if (label) s->values[PLAIN] = CAST_OPERAND;
    return true;
  } else if (
    t == TOK_P_ASSIGN && s->kind != GROUP && (items & (DESIGNATED | ENUMERATOR))
  ) {
    memset(s->values, 0, sizeof(s->values));
    s->values[items & DESIGNATED ? PLAIN : COMPOSITE] = CAST_OPERAND;
    s->items = items & DESIGNATED ? INITIALIZED : 0;
    return true;
  }
  return false;
}

static uint16_t read_item(Span *s, enum Token t) {
  uint16_t items = s->items;
  switch (s->kind) {
    case INITIALIZERS:
      if (t == TOK_P_DOT && (items & (ITEM | DESIGNATED)))
        return DESIGNATOR_NAME;
      return t == TOK_IDENTIFIER && (items & DESIGNATOR_NAME) ? DESIGNATED : 0;
    case ENUMERATORS:
      return t == TOK_IDENTIFIER && (items & ITEM) ? ENUMERATOR : 0;
    case ASSOCIATIONS:
      return t == TOK_KW_DEFAULT && s->types == SPECIFIERS ? DEFAULT_LABEL : 0;
    case BOUND:
      if (t != TOK_P_STAR) return 0;
      return items & ITEM          ? BOUND_STAR
        : items & BOUND_QUALIFIERS ? QUALIFIED_BOUND_STAR
                                   : 0;
    default:
      return 0;
  }
}

static bool read_bound_prefix(Span *s, enum Token t) {
  if (s->kind != BOUND) return false;
  bool first = s->items & ITEM, qualified = s->items & BOUND_QUALIFIERS;
  if (type_keyword[t] == TYPE_QUALIFIER_WORD) {
    if (!(s->items & (ITEM | BOUND_QUALIFIERS | BOUND_STATIC))) return false;
    if (first) s->items = BOUND_QUALIFIERS;
  } else if (t == TOK_KW_STATIC && (first || qualified))
    s->items = first ? BOUND_STATIC : 0;
  else return false;
  s->declaration = true;
  return true;
}

static uint16_t
read_declarator_group(uint16_t positions, enum Token open, unsigned readings) {
  bool before = positions & BEFORE_DECLARATOR;
  uint16_t suffixed = positions & (ABSTRACT | NAMED);
  if (open == TOK_P_LPAREN) {
    bool function = readings & (EMPTY | PARAMETERS);
    return (before && (function || (readings & ABSTRACT_DECLARATOR)) ? ABSTRACT
                                                                     : 0) |
      (before && (readings & DECLARATOR) ? NAMED : 0) |
      (function ? suffixed : 0);
  }
  if (readings & ARRAY_BOUND) return (before ? ABSTRACT : 0) | suffixed;
  return readings & NAMED_ARRAY_BOUND ? suffixed & NAMED : 0;
}

static uint16_t
read_item_group(const Span *s, enum Token open, unsigned readings) {
  uint16_t items = s->items;
  bool subscript = open == TOK_P_LBRACKET;
  if (s->kind != INITIALIZERS) return 0;
  if (subscript)
    return (items & (ITEM | DESIGNATED)) && (readings & CONSTANT_EXPRESSION)
      ? DESIGNATED
      : 0;
  return (items & (ITEM | INITIALIZED)) && (readings & LIST) ? BRACED : 0;
}

static void parse_group(Span *s, const Span *inner) {
  unsigned readings = span_readings(inner);
  enum Token open = inner->open;
  bool round = open == TOK_P_LPAREN, type = readings & TYPE_NAME;
  bool list = readings & LIST, expression = readings & EXPRESSION;
  bool operand = readings & (TYPE_NAME | OPERANDS);
  uint16_t before[SIDES];
  operand_positions(s, before);
  for (unsigned side = 0; side < SIDES; ++side) {
    uint16_t value = s->values[side], start = before[side], next = 0;
    if (round) {
      if (
        (start && expression) ||
        ((value & POSTFIX_VALUE) && (readings & ARGUMENTS)) ||
        ((value & GENERIC_BODY) && list)
      )
        next |= POSTFIX_VALUE;
      if (type && (start & (CAST_OPERAND | AFTER_CAST))) next |= AFTER_CAST;
      if (type && (start & (UNARY_OPERAND | SIZE_OPERAND)))
        next |= LITERAL_BODY;
      if (operand && ((start & SIZE_OPERAND) || (value & ALIGNMENT_OPERAND)))
        next |= UNARY_VALUE;
    } else if (open == TOK_P_LBRACKET) {
      if ((value & POSTFIX_VALUE) && expression) next = POSTFIX_VALUE;
    } else if ((value & (AFTER_CAST | LITERAL_BODY)) && list)
      next = POSTFIX_VALUE;
    s->values[side] = next;
  }

  if (open == TOK_P_LBRACE) {
    s->types = (s->types & (TAG | TAGGED)) && list ? TYPED : 0;
    s->declarators = 0;
  } else {
    uint16_t alignment = s->types & (ALIGNMENT | TYPED_ALIGNMENT);
    if (alignment) {
      bool aligned = round && (operand || (readings & CONSTANT_EXPRESSION));
      s->types = !aligned ? 0
                          : (alignment & ALIGNMENT ? QUALIFIED : 0) |
          (alignment & TYPED_ALIGNMENT ? TYPED : 0);
    } else if (round && s->last == TOK_KW__STATIC_ASSERT) {
      if (!(readings & ASSERTED)) s->types = 0;
    } else if (
      round && s->last == TOK_KW__ATOMIC && (s->types & (QUALIFIED | TYPED))
    )
      s->types = type ? TYPED : 0;
    else s->types = read_declarator_group(s->types, open, readings);
    s->declarators = read_declarator_group(s->declarators, open, readings);
  }
  s->items = read_item_group(s, open, readings);
  s->filled = true;
  s->strings = false;
  s->last = (enum Token)(open + 1);
}

static void parse_leaf(Span *s, enum Token t) {
  bool separator = read_separator(s, t);
  if (!separator && !read_bound_prefix(s, t)) {
    uint16_t items = read_item(s, t);
    s->types = read_type(s, t);
    s->declarators = read_declarator(s->declarators, t);
    read_value(s, t);
    s->items = items;
  }
  s->strings = separator || (s->strings && t == TOK_STRING_OPEN);
  s->filled = true;
  s->last = t;
}

static void init_readings(Readings *r) {
  *r = (Readings){.depth = 1};
  r->spans = r->local;
  r->capacity = COUNT(r->local);
  r->spans[0] = open_span(NULL, TOK_P_LPAREN);
}

static void finish_readings(Readings *r) {
  if (r->spans != r->local) ts_free(r->spans);
}

static void close_span(Readings *r) {
  Span *inner = &r->spans[--r->depth], *outer = inner - 1;
  if (inner->open == TOK_P_LPAREN)
    outer->typed |= inner->typed || !(span_readings(inner) & ARGUMENTS);
  outer->contains_section |= inner->contains_section;
  parse_group(outer, inner);
}

static bool section_token(enum Token t) {
  return t == TOK_IF_HASH ||
    t == TOK_PP_ELIF ||
    t == TOK_PP_ELSE ||
    t == TOK_PP_ENDIF;
}

static enum Token section_content(TokenProbe *p) {
  const uint32_t depth = p->depth;
  enum Token token;
  do {
    token = next_source_token(p);
  } while (p->depth >= depth && section_token(token));
  return token;
}

static enum Token enclosing_token(TokenProbe *p, bool *directives) {
  const uint32_t outer = p->depth;
  for (;;) {
    enum Token token = read_source_token(p, directives);
    if (token != TOK_IF_HASH) return token;
    token = section_content(p);
    if (token == TOK_PP_ENDIF) continue;
    while (p->depth > outer && !end_token(token)) token = next_source_token(p);
    return end_token(token) ? token : TOK_IF_HASH;
  }
}

static void parse_token(Readings *r, enum Token t) {
  Span *s = &r->spans[r->depth - 1];
  bool opening = opening_delimiter(t);
  if (t == TOK_IF_HASH) {
    s->whole_section = !s->filled;
    s->direct_section = s->contains_section = s->filled = true;
    s->last = t;
    return;
  }
  if (opening || !delimiter(t)) s->whole_section = false;
  if (opening) {
    if (r->depth == r->capacity) {
      Span *spans =
        grow_buffer(r->spans, r->local, &r->capacity, sizeof(*spans));
      if (!spans) {
        r->failed = true;
        return;
      }
      r->spans = spans;
      s = &spans[r->depth - 1];
    }
    r->spans[r->depth++] = open_span(s, t);
  } else if (delimiter(t)) {
    if (t != s->open + 1) r->failed = true;
    else if (r->depth > 1) close_span(r);
  } else parse_leaf(s, t);
}

static bool ends_operand(const Readings *r, enum Token t) {
  return end_token(t) ||
    (r->depth == 1 &&
      ((delimiter(t) && !opening_delimiter(t)) ||
        t == TOK_P_SEMI ||
        (t == TOK_P_COLON && !r->spans[0].questions)));
}

static GroupForm group_form(bool value, bool type) {
  return (GroupForm)((value ? VALUE_GROUP : 0) | (type ? TYPE_GROUP : 0));
}

static GroupForm taken_form(const Span *value, const Span *cast, enum Token t) {
  if (!opening_delimiter(t)) return SHARED_GROUP;
  Span before = *value, after = *cast;
  Span contents = open_span(value, t);
  contents.filled = contents.direct_section = true;
  parse_group(&before, &contents);
  parse_group(&after, &contents);
  return group_form(positions(&before), positions(&after));
}

typedef struct {
  unsigned previous, side;
  bool cast;
} OperandContext;

static GroupForm inspect_operand(
  TokenProbe *p,
  Readings *r,
  OperandContext context,
  uint32_t *groups,
  bool *shared
) {
  enum { WINDOW = 64 };
  Span cast = {.open = TOK_P_LPAREN, .last = TOK_P_RPAREN, .filled = true};
  r->depth = 1;
  r->spans[0] = cast;
  r->spans[0].values[context.side] = POSTFIX_VALUE;
  cast.values[context.side] = context.previous == SIZE_OPERATOR
    ? LITERAL_BODY | UNARY_VALUE
    : context.cast ? AFTER_CAST
                   : LITERAL_BODY;
  GroupForm form = NO_GROUP, ended = NO_GROUP;
  bool chain = true, first = true;
  for (unsigned agreed = 0; agreed < WINDOW && !r->failed;) {
    enum Token t = enclosing_token(p, &r->spans[r->depth - 1].directives);
    if (r->depth == 1)
      ended = group_form(complete_value(&r->spans[0]), complete_value(&cast));
    if (ends_operand(r, t) || (r->depth == 1 && t == TOK_IF_HASH)) return ended;
    if (r->depth == 1) {
      GroupForm taken = taken_form(&r->spans[0], &cast, t);
      if (taken == VALUE_GROUP || taken == TYPE_GROUP) return taken;
    }
    parse_token(r, t);
    const Span *value = &r->spans[0], *group = &r->spans[1];
    bool round = r->depth == 1 && delimiter(t);
    agreed += agreed != 0;
    if (r->depth > 1) continue;
    if (round) {
      *shared &= !first || !group->direct_section;
      first = false;
      unsigned readings = span_readings(group);
      chain &= group->open == TOK_P_LPAREN &&
        (readings & TYPE_NAME) &&
        (!(readings & EXPRESSION) || !group->typed) &&
        !group->contains_section;
      *groups += chain;
      parse_group(&cast, group);
    } else {
      parse_leaf(&cast, t);
      chain = false;
    }
    form = group_form(positions(value), positions(&cast));
    chain &= form == SHARED_GROUP;
    if (round && form == TYPE_GROUP && positions(&cast) == AFTER_CAST) continue;
    if (
      form != SHARED_GROUP ||
      !memcmp(cast.values, value->values, sizeof(cast.values))
    )
      break;
    const bool assignable = value->values[PLAIN] & POSTFIX_VALUE;
    if (assignable || positions(&cast) != positions(value)) agreed = 0;
    else if (!agreed) agreed = 1;
  }
  return form;
}

static GroupForm
read_parentheses(TSLexer *lexer, Scanner *state, OperandContext context) {
  TokenProbe probe;
  init_probe(&probe, lexer, CODE);
  GroupForm prefix = SHARED_GROUP;
  Readings r;
  init_readings(&r);
  parse_token(&r, TOK_P_LPAREN);
  uint32_t groups = 0;
  bool operand =
    context.previous == SIZE_OPERATOR || context.previous == ALIGNMENT_WORD;
  while (r.depth > 1 && !r.failed) {
    enum Token t = enclosing_token(&probe, &r.spans[r.depth - 1].directives);
    if (end_token(t)) break;
    parse_token(&r, t);
    const Span *contents = &r.spans[1];
    if (r.depth != 2 || contents->direct_section) continue;
    const GroupForm next = group_form(positions(contents), contents->types);
    if (next == NO_GROUP) break;
    prefix = next;
  }
  GroupForm form = NO_GROUP;
  if (r.depth == 1) {
    const Span contents = r.spans[1];
    unsigned readings = span_readings(&contents);
    form = group_form(readings & EXPRESSION, readings & TYPE_NAME);
    if (contents.direct_section) form = (GroupForm)(form & prefix);
    bool shared = operand && contents.whole_section;
    if (shared) form = SHARED_GROUP;
    else shared = !contents.contains_section && !contents.typed;
    if (context.previous != ALIGNMENT_WORD && form == SHARED_GROUP)
      form = inspect_operand(&probe, &r, context, &groups, &shared);
    if (form == SHARED_GROUP && !shared) {
      form = VALUE_GROUP;
      groups = 0;
    }
  }
  if (form == NO_GROUP) {
    groups = 0;
    form = prefix == TYPE_GROUP ? TYPE_GROUP : VALUE_GROUP;
  }
  if (form == SHARED_GROUP && groups) --groups;
  if (form != VALUE_GROUP && groups > state->group_run.groups)
    state->group_run = (GroupRun){.groups = groups, .depth = 1, .form = form};
  finish_readings(&r);
  finish_probe(&probe);
  return form;
}

static bool read_condition_operand(TokenProbe *probe, enum Token *token) {
  enum Token first = *token;
  bool defined = first == TOK_DEFINED;
  if (!defined && (!primary_token(first) || first == TOK_STRING_OPEN))
    return false;
  *token = next_nontrivia(probe);
  bool open = *token == TOK_P_LPAREN;
  if (defined) {
    if (open) *token = next_nontrivia(probe);
    if (*token != TOK_IDENTIFIER && *token != TOK_DEFINED) return false;
    *token = next_nontrivia(probe);
    if (!open) return true;
    if (*token != TOK_P_RPAREN) return false;
    *token = next_nontrivia(probe);
  }
  return true;
}

static bool condition_expression(TokenProbe *probe) {
  enum Token token = next_nontrivia(probe);
  enum Token local[16], *open = local;
  size_t depth = 0, capacity = COUNT(local);
  bool value = token == TOK_DIRECTIVE_END, valid = true;
  while (valid) {
    if (token == (value ? TOK_P_QUESTION : TOK_P_LPAREN)) {
      if (depth == capacity) {
        enum Token *larger = grow_buffer(open, local, &capacity, sizeof(*open));
        if (!larger) break;
        open = larger;
      }
      open[depth++] = token;
      value = false;
    } else if (!value) {
      if (token < TOK_P_PLUS || token > TOK_P_BANG) {
        value = valid = read_condition_operand(probe, &token);
        continue;
      }
    } else if (token == TOK_P_COLON || token == TOK_P_RPAREN) {
      value = token == TOK_P_RPAREN;
      valid = depth && open[--depth] == (value ? TOK_P_LPAREN : TOK_P_QUESTION);
    } else if (
      shared_cast_operator(token) || (token >= TOK_P_SLASH && token <= TOK_P_OR)
    )
      value = false;
    else break;
    token = next_nontrivia(probe);
  }
  if (open != local) ts_free(open);
  return valid &&
    value &&
    !depth &&
    (token == TOK_DIRECTIVE_END || probe->lexer.eof(&probe->lexer));
}

static enum Token condition_start(TSLexer *lexer) {
  TokenProbe probe;
  init_probe(&probe, lexer, CONDITION);
  bool expression = condition_expression(&probe);
  finish_probe(&probe);
  return expression ? TOK_EXPRESSION_START : TOK_PREPROCESSING_ONLY_START;
}

static bool identifier_list_ahead(TSLexer *lexer) {
  TokenProbe probe;
  init_probe(&probe, lexer, CODE);
  enum Token previous = TOK_P_LPAREN;
  uint32_t depth = 0;
  bool content = false, accepted = false;
  for (;;) {
    enum Token token = next_source_token(&probe);
    if (section_token(token)) {
      if (
        probe.depth < depth || (probe.depth == depth && token != TOK_PP_ENDIF)
      )
        previous = TOK_IF_HASH;
      continue;
    }
    if (probe.depth != depth) previous = TOK_IF_HASH;
    depth = probe.depth;
    if (token != TOK_IDENTIFIER && token != TOK_P_COMMA) {
      accepted = token == TOK_P_RPAREN &&
        !probe.depth &&
        content &&
        previous != TOK_P_COMMA;
      break;
    }
    if (token == previous || (token == TOK_P_COMMA && previous == TOK_P_LPAREN))
      break;
    previous = token;
    content = true;
  }
  finish_probe(&probe);
  return accepted;
}

static bool decided_form(Scanner *state, GroupForm *form) {
  GroupRun *run = &state->group_run;
  bool known = run->groups && !run->depth;
  if (known) *form = run->form;
  if (run->groups) {
    ++run->depth;
    run->groups -= known;
  }
  if (!run->groups) *run = (GroupRun){0};
  return known;
}

static enum Token
open_parenthesis(TSLexer *lexer, Scanner *state, const bool *valid) {
  unsigned previous =
    state->context.pragmas ? OTHER_TOKEN : state->context.previous;
  bool operand = !(previous == AFTER_IDENTIFIER && valid[TOK_P_LPAREN]) &&
    (valid[TOK_SHARED_OPEN] || valid[TOK_TYPE_OPEN]) &&
    !valid[TOK_INVALID_TOKEN];
  bool atomic = previous == ATOMIC_WORD;
  bool identifiers = valid[TOK_IDENTIFIER_LIST_OPEN] &&
    !operand &&
    !atomic &&
    identifier_list_ahead(lexer);
  GroupForm form = VALUE_GROUP;
  bool decided = decided_form(state, &form);
  if (operand && !valid[TOK_P_LPAREN]) form = TYPE_GROUP;
  else if (operand && !decided) {
    OperandContext context = {
      .previous = previous,
      .side =
        previous == OPERAND_PREFIX && !valid[TOK_P_SEMI] ? OPERATED : PLAIN,
      .cast = valid[TOK_SHARED_OPEN]
    };
    form = read_parentheses(lexer, state, context);
  }
  if (identifiers) return TOK_IDENTIFIER_LIST_OPEN;
  if (atomic) return TOK_ATOMIC_OPEN;
  if (operand && form == TYPE_GROUP) return TOK_TYPE_OPEN;
  if (operand && form == SHARED_GROUP && valid[TOK_SHARED_OPEN])
    return TOK_SHARED_OPEN;
  return TOK_P_LPAREN;
}

static bool open_form(enum Token token) {
  return token == TOK_P_LPAREN ||
    token == TOK_ATOMIC_OPEN ||
    token == TOK_IDENTIFIER_LIST_OPEN ||
    token == TOK_TYPE_OPEN ||
    token == TOK_SHARED_OPEN;
}

static void follow_token(Context *context, enum Token token) {
  if (token == TOK_KW__PRAGMA) {
    ++context->pragmas;
    return;
  }
  if (context->pragmas) {
    if (
      token == TOK_P_LPAREN ||
      token == TOK_STRING_OPEN ||
      token == TOK_ENCODING_PREFIX
    )
      return;
    if (token == TOK_P_RPAREN) {
      --context->pragmas;
      return;
    }
  }
  *context = (Context){
    .previous = token == TOK_IDENTIFIER ? AFTER_IDENTIFIER
      : token == TOK_KW_SIZEOF          ? SIZE_OPERATOR
      : token == TOK_KW__ALIGNAS        ? ALIGNMENT_WORD
      : token == TOK_KW__ATOMIC         ? ATOMIC_WORD
      : operand_prefix(token)           ? OPERAND_PREFIX
                                        : OTHER_TOKEN
  };
}

void *tree_sitter_c_external_scanner_create(void) {
  return ts_calloc(1, sizeof(Scanner));
}
void tree_sitter_c_external_scanner_destroy(void *payload) {
  ts_free(payload);
}

unsigned tree_sitter_c_external_scanner_serialize(void *payload, char *buffer) {
  if (!payload) return 0;
  const char *state = payload;
  unsigned length = sizeof(Scanner);
  while (length && !state[length - 1]) --length;
  memcpy(buffer, state, length);
  return length;
}

void tree_sitter_c_external_scanner_deserialize(
  void *payload,
  const char *buffer,
  unsigned length
) {
  if (!payload) return;
  memset(payload, 0, sizeof(Scanner));
  if (length && length <= sizeof(Scanner)) memcpy(payload, buffer, length);
}

static bool read_next_token(Reader *r, Scanner *state, enum Token token) {
  Mode mode = state->mode;
  int32_t c = r->after;
  while (blank(c) || c == '\n') {
    if (c == '\n') mode = LINE_START;
    c = word_character(r, logical(r));
  }
  bool complete = token == TOK_P_SEMI || token == TOK_DIRECTIVE_END;
  if (c != '#' && c != '%' && (complete || (c != '/' && c != '_')))
    return complete || c == '(';
  TokenProbe probe;
  init_following_probe(&probe, r, mode);
  enum Token next = complete ? probe_token(&probe) : next_source_token(&probe);
  while (!complete && section_token(next)) next = next_source_token(&probe);
  if (probe.depth) next = TOK_IF_HASH;
  finish_probe(&probe);
  return complete || next == TOK_P_LPAREN;
}

static void finish_token(Reader *r, Scanner *state, enum Token token) {
  if (
    state->group != ORDINARY ||
    (token != TOK_PP_ENDIF && in_directive(state->mode)) ||
    state->literal.quote ||
    state->transparent_depth
  )
    return;
  bool parenthesis = read_next_token(r, state, token);
  Context *context = &state->context;
  if (!parenthesis && context->previous == OPERAND_PREFIX && !context->pragmas)
    context->previous = OTHER_TOKEN;
}

static void inspect_group(TokenProbe *p, Scanner *state) {
  const enum Token first = probe_token(p);
  if (first != TOK_IF_HASH) {
    if (first == TOK_BRANCH_HASH && state->group == AFTER_TRIVIA)
      state->group = BEFORE_BRANCH_END;
    return;
  }
  if (!state->transparent_depth) {
    p->depth = 1;
    if (section_content(p) != TOK_PP_ENDIF) {
      state->group = BEFORE_STRUCTURAL;
      return;
    }
  }
  state->group = BEFORE_TRANSPARENT;
}

static void prepare_group(TSLexer *lexer, Scanner *next) {
  TokenProbe p;
  init_probe(&p, lexer, LINE_START);
  inspect_group(&p, next);
  finish_probe(&p);
}

static enum Token
group_marker(TSLexer *lexer, Scanner *state, const bool *valid) {
  if (state->group == INITIAL && possible_hash(lexer)) {
    state->group = ORDINARY;
    prepare_group(lexer, state);
    if (state->group != BEFORE_TRANSPARENT) return TOK_LAYOUT;
  }
  const bool section = !valid[TOK_IF_HASH];
  enum Token marker;
  switch (state->group) {
    case BEFORE_TRANSPARENT:
      state->group = ENTER_TRANSPARENT;
      return section && valid[TOK_DIRECTIVE_GROUP_START]
        ? TOK_DIRECTIVE_GROUP_START
        : TOK_TRANSPARENT_START;
    case BEFORE_STRUCTURAL:
      if (!section || !valid[TOK_STRUCTURAL_START]) return TOKEN_COUNT;
      state->group = ORDINARY;
      return TOK_STRUCTURAL_START;
    case BEFORE_BRANCH_END:
      marker = TOK_BRANCH_TRIVIA_END;
      break;
    case AFTER_TRIVIA:
      if (lexer->lookahead != ')') return TOKEN_COUNT;
      marker = TOK_ELLIPSIS_TRIVIA_END;
      break;
    default:
      return TOKEN_COUNT;
  }
  if (!valid[marker]) return TOKEN_COUNT;
  state->group = ORDINARY;
  return marker;
}

static void update_context(Scanner *state, enum Token token) {
  if (starts_directive(token)) {
    bool branch = (token == TOK_BRANCH_HASH || token == TOK_IF_HASH) &&
      !state->transparent_depth &&
      state->group != ENTER_TRANSPARENT;
    state->outer = branch ? (Context){0} : state->context;
    state->context = (Context){0};
  } else if (token == TOK_DIRECTIVE_END) {
    state->context = state->outer;
    state->outer = (Context){0};
  } else if (!in_directive(state->mode) && !trivia_token(token))
    follow_token(&state->context, token);
}

static void update_lookahead(Scanner *state, enum Token token) {
  bool directive = starts_directive(token) || token == TOK_DIRECTIVE_END;
  GroupRun *run = &state->group_run;
  if (!run->groups || trivia_token(token) || open_form(token)) return;
  if (token == TOK_P_RPAREN && run->depth) --run->depth;
  else if (!run->depth || directive) *run = (GroupRun){0};
}

static void update_group(Scanner *state, Mode mode, enum Token token) {
  GroupPhase phase = state->group;
  state->group = ORDINARY;
  if (
    token == TOK_IF_HASH &&
    (state->transparent_depth || phase == ENTER_TRANSPARENT)
  )
    ++state->transparent_depth;
  bool transparent_end = token == TOK_PP_ENDIF && state->transparent_depth;
  state->transparent_depth -= transparent_end;
  bool control = phase == IN_CONTROL_LINE;
  if (token == TOK_DIRECTIVE_END) {
    if (control) state->group = AFTER_TRIVIA;
  } else if (control || transparent_end || token == TOK_DIRECTIVE_HASH)
    state->group = IN_CONTROL_LINE;
  else if (
    token == TOK_PRAGMA_CLOSE ||
    (token == TOK_COMMENT_START && !in_directive(mode)) ||
    (token == TOK_LAYOUT && phase == AFTER_TRIVIA)
  )
    state->group = AFTER_TRIVIA;
}

static enum Token source_token(Reader *r, Scanner *state, const bool *valid) {
  const Mode mode = state->mode;
  Mode next = mode;
  enum Token token = scan(r, &next);
  state->mode = next;
  if (!in_directive(mode)) {
    if (token == TOK_P_LPAREN) token = open_parenthesis(r->lexer, state, valid);
    else if (
      token == TOK_KW__ATOMIC &&
      valid[TOK_ATOMIC_QUALIFIER] &&
      !valid[TOK_INVALID_TOKEN]
    )
      token = TOK_ATOMIC_QUALIFIER;
  }
  update_context(state, token);
  update_lookahead(state, token);
  if (token == TOK_LAYOUT && state->literal.quote && valid[TOK_LITERAL_TEXT])
    token = TOK_DIRECTIVE_END;
  else if (
    token == TOK_LINE_SPLICE && (!valid[token] || valid[TOK_ENCODING_PREFIX])
  )
    token = TOK_LAYOUT;
  else if (
    token == TOK_P_RPAREN && valid[TOK_PRAGMA_CLOSE] && !valid[TOK_P_RPAREN]
  )
    token = TOK_PRAGMA_CLOSE;
  state->literal = (Literal){.quote = opening_quote(token)};
  update_group(state, mode, token);
  return token == TOK_DIRECTIVE_HASH && !valid[token] ? TOK_EXTRA_DIRECTIVE_HASH
                                                      : token;
}

bool tree_sitter_c_external_scanner_scan(
  void *payload,
  TSLexer *lexer,
  const bool *valid
) {
  if (!payload) return false;
  Scanner next = *(Scanner *)payload;
  Reader reader = {
    .lexer = lexer,
    .number = &next.number,
    .continuation = &next.continuation
  };
  mark(&reader);
  enum Token token;
  if (next.continuation) token = continuation_piece(&reader);
  else if (valid[TOK_NAME_END] && !valid[TOK_IDENTIFIER])
    token = identifier_piece(&reader, &next.name_rest);
  else if (
    next.mode == INCLUDE_ARGUMENT &&
    (lexer->lookahead == '<' || lexer->lookahead == '"') &&
    valid[TOK_HEADER_NAME]
  ) {
    int32_t closing = lexer->lookahead == '<' ? '>' : '"';
    advance(&reader);
    int32_t c = logical(&reader);
    bool text = c != closing;
    while (c != END && c != '\n' && c != closing) c = logical(&reader);
    token = text && c == closing ? TOK_HEADER_NAME : TOK_INCLUDE_FALLBACK;
    next.mode = DIRECTIVE_BODY;
  } else if (valid[TOK_HEADER_ANGLE] && !valid[TOK_IDENTIFIER]) {
    bool angle = lexer->lookahead == '<';
    next.continuation = angle ? '>' : '"';
    advance(&reader);
    mark(&reader);
    token = angle ? TOK_HEADER_ANGLE : TOK_HEADER_QUOTE;
  } else if (next.number.part) token = number_piece(&reader, next.mode);
  else if (
    next.literal.quote &&
    valid[TOK_LITERAL_TEXT] &&
    lexer->lookahead != '\n' &&
    lexer->lookahead != '\r'
  ) {
    token = literal_piece(&reader, &next.literal);
    if (token == TOK_INVALID_TOKEN) {
      bool preprocessing = next.context.pragmas ||
        next.mode == CONDITION_TOKENS ||
        next.mode == DIRECTIVE_BODY ||
        next.mode == ERROR_TEXT;
      if (preprocessing) token = TOK_LITERAL_TEXT;
      else return false;
    }
  } else {
    enum Token marker;
    if (
      next.mode == CONDITION &&
      valid[TOK_EXPRESSION_START] &&
      !valid[TOK_INVALID_TOKEN]
    ) {
      marker = condition_start(lexer);
      if (marker == TOK_PREPROCESSING_ONLY_START) next.mode = CONDITION_TOKENS;
    } else {
      marker = group_marker(lexer, &next, valid);
      if (marker != TOKEN_COUNT && !valid[marker]) return false;
    }
    if (marker != TOKEN_COUNT) {
      *(Scanner *)payload = next;
      lexer->result_symbol = (TSSymbol)marker;
      return true;
    }
    uint8_t escape = next.checked & CHECKED_ESCAPE ? 0 : check_escape(&reader);
    if (escape) {
      if (reader.decode_failure) return false;
      next.checked |= escape;
      lexer->result_symbol = TOK_LAYOUT;
      *(Scanner *)payload = next;
      return true;
    }
    reader.name_escape = next.checked & NAME_ESCAPE;
    next.checked = 0;
    token = source_token(&reader, &next, valid);
    next.name_rest = reader.name_rest;
  }
  if (reader.decode_failure || token == TOKEN_COUNT || !valid[token])
    return false;
  if (!next.continuation && next.mode == LINE_START && possible_hash(lexer))
    prepare_group(lexer, &next);
  if (token != TOK_LAYOUT) finish_token(&reader, &next, token);
  if (reader.name_prefix) {
    bool text = reader.name_prefix == 't';
    if (!text) next.continuation = reader.name_prefix;
    token = text ? TOK_IDENTIFIER_HEAD : TOK_IDENTIFIER_UCN;
    if (!valid[token]) return false;
  }
  *(Scanner *)payload = next;
  lexer->result_symbol = (TSSymbol)token;
  return true;
}
