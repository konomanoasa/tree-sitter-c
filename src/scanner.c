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

static bool in_replacement(Mode mode) {
  return mode == AFTER_MACRO_NAME ||
    mode == REPLACEMENT_START ||
    mode == REPLACEMENT;
}

static bool structured_numbers(Mode mode) {
  return in_replacement(mode) || mode == CONDITION || mode == CONDITION_TOKENS;
}

typedef enum {
  INITIAL,
  ORDINARY,
  BEFORE_STRUCTURAL,
  AFTER_KNOWN_OPEN,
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

typedef struct {
  uint32_t first_run, first_matches;
  uint16_t count, index;
} Matches;

typedef struct {
  Matches stringified, references;
  uint16_t name_bytes;
  uint8_t variadic, after_hash;
} Macro;

typedef struct {
  uint32_t remaining_delimiters, max_pair_span, paired_run;
  uint16_t run_paired, paired_kinds;
} Pairing;

typedef enum {
  NO_GROUP,
  VALUE_GROUP,
  TYPE_GROUP,
  SHARED_GROUP = VALUE_GROUP | TYPE_GROUP
} GroupForm;

typedef struct {
  uint32_t groups, depth, form;
} GroupRun;

typedef struct {
  enum {
    OTHER_TOKEN,
    AFTER_IDENTIFIER,
    BEFORE_PRAGMA,
    OPEN_PAREN,
    OPERAND_PREFIX,
    SIZE_OPERATOR,
    ALIGNMENT_WORD,
    ATOMIC_WORD
  } previous;
  uint32_t pragmas;
} Context;

enum { NO_GAP, AFTER_DIRECTIVE, SEPARATED_ATOM };

enum { CHECKED_SECTION = 1, CHECKED_ESCAPE = 2, NAME_ESCAPE = 4 };

// Bytewise state comparison requires padding-free structs.
typedef struct {
  uint16_t mode;
  uint8_t group, directive_gap;
  Literal literal;
  char continuation;
  uint8_t checked;
  NumberCursor number;
  uint16_t section_free;
  Context context, outer;
  uint32_t pp_depth, certain_calls;
  uint32_t transparent_depth, pending_openers;
  uint32_t name_rest;
  uint64_t transparent_openers;
  GroupRun group_run;
  Pairing pairing;
  Macro macro;
} Scanner;

typedef char state_has_whole_words[sizeof(Scanner) % sizeof(uint64_t) ? -1 : 1];

enum {
  MACRO_CAPACITY = TREE_SITTER_SERIALIZATION_BUFFER_SIZE - sizeof(Scanner)
};

typedef struct {
  Scanner state;
  uint8_t macro_data[MACRO_CAPACITY];
} Payload;

typedef struct {
  uint8_t *data, *local;
  size_t length, capacity;
  bool failed;
} Word;

typedef struct {
  TSLexer *lexer;
  Word *word;
  char pending_character;
  NumberCursor *number;
  char *continuation;
  bool preprocessing, fragment, raw_numbers, decode_failure, name_escape;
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
  int32_t c = read_logical(r, true);
  if (c == END || c == '\n') return TOKEN_COUNT;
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
  if (raw(r) == '\\' || raw(r) == '?') {
    if (source_character(r, false) != '\\' || !consume_splice_newline(r, false))
      return TOKEN_COUNT;
    mark(r);
    return TOK_LINE_SPLICE;
  }
  char kind = *r->continuation;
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

static bool literal_start(Reader *r, Mode mode, int32_t quote);

static enum Token word_token(Reader *r, Mode mode, int32_t c, bool mark_word) {
  char word[sizeof("CX_LIMITED_RANGE") + 1];
  size_t length = 0;
  int32_t next;
  if (r->word) r->word->length = 0;
  for (;;) {
    if (r->word) append_character(r->word, c);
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

static enum Token number(Reader *r, Mode mode, int32_t first, int32_t last) {
  Number n = {first == '.' ? DECIMAL_POINT : first == '0' ? ZERO : DECIMAL, 0};
  bool pp = r->preprocessing || structured_numbers(mode);
  bool split = r->number && (!in_directive(mode) || pp);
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
  if (line_digits && r->after != '\\') return TOK_LINE_DIGITS;
  if (in_directive(mode) && !pp) return TOK_PP_NUMBER;
  enum Token digits = number_token(n.state);
  if ((pp || r->raw_numbers) && digits == TOKEN_COUNT) {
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
    return r->preprocessing || structured_numbers(mode) ? TOK_PP_NUMBER_END
                                                        : TOK_NUMBER_END;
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
  if (
    token == TOKEN_COUNT &&
    first != '/' &&
    (in_directive(mode) || r->preprocessing || r->fragment)
  )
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
    *next = MACRO_PARAMETERS;
  } else if (mode == MACRO_PARAMETERS) {
    if (token == TOK_P_RPAREN) *next = REPLACEMENT_START;
  } else if (in_replacement(mode)) *next = REPLACEMENT;
  else if (token == TOK_STDC) *next = STDC_OPTION;
  else if (token == TOK_STDC_OPTION) *next = STDC_SWITCH;
  else if (!structured_numbers(mode) && mode != ERROR_TEXT && mode != LINE_FILE)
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
  bool failed, preprocessing;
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
  Reader r =
    {.lexer = &p->lexer, .word = p->word, .preprocessing = p->preprocessing};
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
  if (form == PP_LITERAL && p->preprocessing && !p->pragma_count)
    return TOK_OTHER_PREPROCESSING_TOKEN;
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
        ++p->pragma_pairs;
      }
    }
  }
}

static enum Token next_source_token(TokenProbe *p) {
  return read_source_token(p, NULL);
}

static void inspect_group(TokenProbe *p, Scanner *state) {
  enum Token first = probe_token(p);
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
  enum { WINDOW = 64 };
  uint8_t opener_at_depth[WINDOW];
  uint8_t remembered = 1;
  uint64_t closed = 0;
  p->depth = 1;
  uint32_t common_depth = UINT32_MAX;
  for (;;) {
    enum Token token = next_source_token(p);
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

static void rewind_probe(TokenProbe *probe) {
  probe_seek(probe, probe->mark);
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

static bool read_pragma_operand(TokenProbe *p) {
  for (size_t i = 0; i < COUNT(pragma_operand); ++i) {
    if (next_source_token(p) != pragma_operand[i]) return false;
  }
  return true;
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
  return macro->name_bytes +
    match_bytes(&macro->stringified) +
    match_bytes(&macro->references);
}

static void record_reference(
  Matches *record,
  uint8_t *decisions,
  unsigned capacity,
  bool matches
) {
  if (!record->count) {
    if (!record->first_run) record->first_matches = matches;
    if (record->first_matches == matches) {
      ++record->first_run;
      return;
    }
  }
  if (record->count < capacity * 8) {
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

static bool save_names(
  Macro *macro,
  uint8_t *data,
  const Word *names,
  size_t count,
  size_t limit
) {
  size_t used = 0;
  for (size_t i = 0; i < count; ++i) {
    const Word *name = &names[i];
    if (limit - used < 2 || name->length > limit - used - 2) return false;
    uint16_t bytes = (uint16_t)name->length;
    memcpy(data + used, &bytes, sizeof(bytes));
    used += sizeof(bytes);
    memcpy(data + used, name->data, bytes);
    used += bytes;
    macro->name_bytes = (uint16_t)used;
  }
  return true;
}

static bool
saved_parameter(const Macro *macro, const uint8_t *data, const Word *word) {
  if (
    macro->variadic &&
    word->length == sizeof("__VA_ARGS__") - 1 &&
    !memcmp(word->data, "__VA_ARGS__", word->length)
  )
    return true;
  for (unsigned i = 0; !word->failed && i < macro->name_bytes;) {
    uint16_t bytes;
    memcpy(&bytes, data + i, sizeof(bytes));
    i += sizeof(bytes);
    if (bytes == word->length && !memcmp(data + i, word->data, bytes))
      return true;
    i += bytes;
  }
  return false;
}

static bool macro_parameter(
  Macro *macro,
  const uint8_t *data,
  const Word *word,
  bool stringified
) {
  if (saved_parameter(macro, data, word)) return true;
  data += macro->name_bytes;
  return stringified ? take_reference(&macro->stringified, data)
                     : take_reference(
                         &macro->references,
                         data + match_bytes(&macro->stringified)
                       );
}

static void
inspect_definition(TSLexer *lexer, Macro *macro, uint8_t *decisions) {
  TokenProbe probe;
  init_probe(&probe, lexer, DIRECTIVE_BODY);
  Word word = {0}, *parameters = NULL;
  size_t count = 0, capacity = 0;
  bool header = true, after_hash = false;
  uint8_t references[MACRO_CAPACITY];
  probe.word = &word;
  for (;;) {
    enum Token t = next_nontrivia(&probe);
    if (word.failed) break;
    if (header) {
      if (t == TOK_P_RPAREN) {
        if (save_names(macro, decisions, parameters, count, MACRO_CAPACITY))
          break;
        header = false;
        probe.mode = REPLACEMENT;
        if (count > 1)
          qsort(parameters, count, sizeof(*parameters), compare_words);
        macro->name_bytes = 0;
        save_names(macro, decisions, parameters, count, MACRO_CAPACITY / 2);
      } else if (t == TOK_IDENTIFIER) {
        if (count == capacity) {
          void *data =
            grow_buffer(parameters, NULL, &capacity, sizeof(*parameters));
          if (!data) break;
          parameters = data;
        }
        parameters[count++] = word;
        word = (Word){0};
      } else if (t == TOK_P_ELLIPSIS) macro->variadic = true;
      else if (t != TOK_P_COMMA) break;
    } else {
      if (end_token(t)) break;
      if (t == TOK_IDENTIFIER && !saved_parameter(macro, decisions, &word)) {
        bool matches = count &&
          bsearch(&word, parameters, count, sizeof(*parameters), compare_words);
        if (after_hash)
          record_reference(
            &macro->stringified,
            decisions + macro->name_bytes,
            MACRO_CAPACITY - macro->name_bytes,
            matches
          );
        else
          record_reference(
            &macro->references,
            references,
            MACRO_CAPACITY,
            matches
          );
      }
      after_hash = t == TOK_P_HASH;
    }
  }
  if (!header) {
    unsigned offset = macro->name_bytes + match_bytes(&macro->stringified);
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

static bool delimiter(enum Token token) {
  return token >= TOK_P_LBRACKET && token <= TOK_P_RBRACE;
}

static unsigned delimiter_bit(enum Token token) {
  return 1u << (token - TOK_P_LBRACKET);
}

static bool opening_delimiter(enum Token token) {
  return token == TOK_P_LPAREN ||
    token == TOK_P_LBRACE ||
    token == TOK_P_LBRACKET;
}

typedef struct {
  size_t parent, end;
  enum Token token;
  bool paired;
} Delimiter;

static void
cache_delimiters(Pairing *pairs, const Delimiter *events, size_t length) {
  pairs->run_paired = events[0].paired;
  size_t i = 0;
  while (i < length && events[i].paired == pairs->run_paired) ++i;
  pairs->paired_run = (uint32_t)i;
  if (i == length || pairs->remaining_delimiters) return;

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
  pairs->remaining_delimiters = (uint32_t)length;
  pairs->paired_kinds = (uint16_t)paired;
  pairs->max_pair_span = (paired & unpaired) ? (uint32_t)longest : 0;
}

static void inspect_delimiters(
  TSLexer *lexer,
  Pairing *pairs,
  Mode mode,
  enum Token first
) {
  Delimiter local[32], *events = local;
  size_t capacity = COUNT(local), length = 0, top = SIZE_MAX;
  size_t limit = pairs->remaining_delimiters;
  if (pairs->max_pair_span < limit) limit = pairs->max_pair_span;
  TokenProbe probe;
  init_probe(&probe, lexer, mode);
  probe.preprocessing = true;
  enum Token t = first;
  for (;;) {
    if (delimiter(t)) {
      if (length == capacity) {
        void *grown = grow_buffer(events, local, &capacity, sizeof(*events));
        if (!grown) break;
        events = grown;
      }
      size_t i = length++;
      events[i] = (Delimiter){.token = t, .parent = top};
      if (opening_delimiter(t)) top = i;
      else {
        if (top != SIZE_MAX && t == events[top].token + 1) {
          events[i].paired = events[top].paired = true;
          events[top].end = i;
          top = events[top].parent;
        } else top = SIZE_MAX;
        if (top == SIZE_MAX) break;
      }
      if (length == limit) {
        length = 1;
        break;
      }
    }
    t = next_nontrivia(&probe);
    if (end_token(t)) break;
  }
  cache_delimiters(pairs, events, length);
  if (events != local) ts_free(events);
  finish_probe(&probe);
}

static bool pairing_cached(const Pairing *pairs, enum Token token) {
  return pairs->paired_run ||
    (pairs->remaining_delimiters &&
      (!pairs->max_pair_span || !(pairs->paired_kinds & delimiter_bit(token))));
}

static bool
paired_delimiter(TSLexer *lexer, Pairing *pairs, Mode mode, enum Token token) {
  bool cached = pairing_cached(pairs, token);
  if (!cached && opening_delimiter(token)) {
    inspect_delimiters(lexer, pairs, mode, token);
    cached = true;
  }
  bool paired = cached &&
    (pairs->paired_run ? pairs->run_paired
                       : (pairs->paired_kinds & delimiter_bit(token)) != 0);
  if (pairs->paired_run && !--pairs->paired_run) pairs->run_paired = 0;
  if (pairs->remaining_delimiters && !--pairs->remaining_delimiters) {
    pairs->max_pair_span = 0;
    pairs->paired_kinds = 0;
  }
  return paired;
}

static bool starts_directive(enum Token token) {
  return token == TOK_IF_HASH ||
    token == TOK_BRANCH_HASH ||
    token == TOK_DIRECTIVE_HASH;
}

static bool has_following_preprocessing_token(TSLexer *lexer) {
  TokenProbe probe;
  init_probe(&probe, lexer, REPLACEMENT);
  enum Token token = next_nontrivia(&probe);
  finish_probe(&probe);
  return !end_token(token);
}

static bool primary_token(enum Token token) {
  return token == TOK_IDENTIFIER ||
    token == TOK_INTEGER_DIGITS ||
    token == TOK_SIGNIFICAND_DIGITS ||
    token == TOK_STRING_OPEN ||
    token == TOK_CHARACTER_OPEN;
}

static bool source_atom(enum Token token) {
  return primary_token(token) ||
    token == TOK_BASE_PREFIX ||
    token == TOK_DECIMAL_POINT ||
    token == TOK_PP_NUMBER ||
    token == TOK_RAW_NUMBER_HEAD ||
    token == TOK_OTHER_PREPROCESSING_TOKEN;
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
  uint32_t questions, commas, index;
  bool filled, assignment, declaration, strings, callee, raw, call;
  bool whole_section, direct_section, contains_section, directives;
  bool typed;
} Span;

typedef struct {
  Span local[8], *spans;
  size_t depth, capacity;
  uint32_t parentheses, first_uncertain;
  bool failed, refused, strict;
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
  if (s->raw) return 0;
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
  Span s = {
    .open = open,
    .last = open,
    .strings = true,
    .call = outer && open == TOK_P_LPAREN && outer->last == TOK_IDENTIFIER
  };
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
  bool operand = before[PLAIN] || before[OPERATED] || before[COMPOSITE];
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
  s->callee = name && operand && s->last != TOK_P_HASH;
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
    s->callee = false;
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
      bool call = s->callee || (readings & ARGUMENTS);
      if (
        (start && expression) ||
        ((value & POSTFIX_VALUE) && call) ||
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
  s->strings = s->callee = false;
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
  r->first_uncertain = UINT32_MAX;
}

static void finish_readings(Readings *r) {
  if (r->spans != r->local) ts_free(r->spans);
}

static void read_group(Readings *r, Span *outer, const Span *inner) {
  if ((r->strict || inner->contains_section) && outer->callee) {
    outer->callee = span_readings(inner) & ARGUMENTS;
    r->refused |= r->strict && !outer->callee;
  }
  parse_group(outer, inner);
}

static void close_span(Readings *r) {
  Span *inner = &r->spans[--r->depth], *outer = inner - 1;
  if (inner->open == TOK_P_LPAREN) {
    unsigned readings = span_readings(inner);
    bool raw = inner->call && !(readings & ARGUMENTS);
    bool uncertain = inner->call ? raw
                                 : (readings & TYPE_NAME) ||
        outer->last == TOK_KW__ALIGNAS ||
        (outer->last == TOK_KW_SIZEOF && (readings & OPERANDS));
    if (uncertain && inner->index && inner->index < r->first_uncertain)
      r->first_uncertain = inner->index;
    outer->typed |= inner->typed || !(readings & ARGUMENTS);
  } else if (!r->strict) outer->typed |= inner->typed;
  outer->contains_section |= inner->contains_section;
  read_group(r, outer, inner);
}

static uint32_t certified_parentheses(const Readings *r) {
  if (!r->strict) return 0;
  uint32_t end = r->parentheses;
  return (r->first_uncertain < end ? r->first_uncertain : end) - 1;
}

static Span *parenthesized_span(Readings *r) {
  size_t i = r->depth - 1;
  while (i && r->spans[i].open != TOK_P_LPAREN) --i;
  return &r->spans[i];
}

static bool section_token(enum Token t) {
  return t == TOK_IF_HASH ||
    t == TOK_PP_ELIF ||
    t == TOK_PP_ELSE ||
    t == TOK_PP_ENDIF;
}

static enum Token enclosing_token(TokenProbe *p, bool *directives) {
  for (;;) {
    enum Token token = read_source_token(p, directives);
    if (token != TOK_IF_HASH) return token;
    bool content = false;
    while (p->depth) {
      token = next_source_token(p);
      if (end_token(token)) return token;
      if (!section_token(token)) content = true;
    }
    if (content) return TOK_IF_HASH;
  }
}

static void parse_token(Readings *r, enum Token t) {
  if (r->failed) return;
  Span *s = &r->spans[r->depth - 1];
  bool opening = opening_delimiter(t);
  if (t == TOK_IF_HASH) {
    s->whole_section = !s->filled;
    s->direct_section = s->contains_section = s->filled = true;
    s->last = t;
    s->callee = false;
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
    Span inner = open_span(s, t);
    if (t == TOK_P_LPAREN) inner.index = r->parentheses++;
    r->spans[r->depth++] = inner;
  } else if (delimiter(t)) {
    if (t != s->open + 1) {
      s = parenthesized_span(r);
      s->raw = true;
      if (t != TOK_P_RPAREN) return;
      r->depth = (size_t)(s - r->spans) + 1;
    }
    if (r->depth > 1) close_span(r);
  } else parse_leaf(s, t);
}

static bool ends_operand(const Readings *r, enum Token t) {
  return end_token(t) ||
    (r->depth == 1 &&
      ((delimiter(t) && !opening_delimiter(t)) ||
        t == TOK_P_SEMI ||
        (t == TOK_P_COLON && !r->spans[0].questions)));
}

static void init_source_probe(TokenProbe *probe, TSLexer *lexer) {
  init_probe(probe, lexer, CODE);
  probe->preprocessing = true;
}

static GroupForm group_form(bool value, bool type) {
  return (GroupForm)((value ? VALUE_GROUP : 0) | (type ? TYPE_GROUP : 0));
}

static bool mismatched(const Readings *r, enum Token t) {
  size_t i = r->depth - 1;
  if (!delimiter(t) || opening_delimiter(t) || t == r->spans[i].open + 1)
    return false;
  while (i && !r->spans[i].call) --i;
  return !i;
}

static GroupForm taken_form(const Span *value, const Span *cast, enum Token t) {
  Span before = *value, after = *cast;
  if (opening_delimiter(t)) {
    Span contents = open_span(value, t);
    contents.filled = contents.direct_section = true;
    parse_group(&before, &contents);
    parse_group(&after, &contents);
  } else if (source_atom(t) && !primary_token(t)) {
    parse_leaf(&before, TOK_INTEGER_DIGITS);
    parse_leaf(&after, TOK_INTEGER_DIGITS);
  } else return SHARED_GROUP;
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
  GroupForm alive,
  uint32_t *groups,
  bool *shared
) {
  enum { WINDOW = 64 };
  Span cast = {.open = TOK_P_LPAREN, .last = TOK_P_RPAREN, .filled = true};
  r->depth = 1;
  r->spans[0] = cast;
  if (alive & VALUE_GROUP) r->spans[0].values[context.side] = POSTFIX_VALUE;
  if (alive & TYPE_GROUP)
    cast.values[context.side] = context.previous == SIZE_OPERATOR
      ? LITERAL_BODY | UNARY_VALUE
      : context.cast ? AFTER_CAST
                     : LITERAL_BODY;
  GroupForm form = NO_GROUP, ended = NO_GROUP;
  const GroupForm run = group_form(positions(&r->spans[0]), true);
  bool chain = true, first = true;
  for (unsigned agreed = 0; agreed < WINDOW && !r->failed;) {
    enum Token t = enclosing_token(p, &r->spans[r->depth - 1].directives);
    if (r->depth == 1)
      ended = group_form(complete_value(&r->spans[0]), complete_value(&cast));
    if (
      ends_operand(r, t) ||
      (r->depth == 1 && t == TOK_IF_HASH) ||
      mismatched(r, t)
    )
      return ended;
    if (r->depth == 1 && !r->refused) {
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
        (!(readings & EXPRESSION) || (run == SHARED_GROUP && !group->typed)) &&
        !group->contains_section;
      *groups += chain;
      read_group(r, &cast, group);
    } else {
      parse_leaf(&cast, t);
      chain = false;
    }
    form = group_form(positions(value), positions(&cast));
    chain &= form == run;
    if (round && form == TYPE_GROUP && positions(&cast) == AFTER_CAST) continue;
    bool settled = !r->refused ||
      shared_cast_operator(t) ||
      (t >= TOK_P_SLASH && t <= TOK_P_COMMA);
    if (
      form == NO_GROUP ||
      (settled &&
        (form != SHARED_GROUP ||
          !memcmp(cast.values, value->values, sizeof(cast.values))))
    )
      break;
    if (positions(&cast) != positions(value)) agreed = 0;
    else if (!agreed) agreed = 1;
  }
  return form;
}

static bool run_part(enum Token last, enum Token t) {
  return source_atom(t) || (t == TOK_P_LPAREN && last == TOK_IDENTIFIER);
}

static GroupForm following_form(
  TokenProbe *p,
  Readings *r,
  OperandContext context,
  GroupForm fallback,
  bool run
) {
  enum Token last = r->spans[r->depth - 1].last;
  for (size_t open = r->depth - 1; open && run;) {
    enum Token t = enclosing_token(p, NULL);
    if (end_token(t)) return fallback;
    if (open == 1 && t != TOK_P_RPAREN) run &= run_part(last, t);
    if (t == TOK_P_LPAREN) ++open;
    else if (t == TOK_P_RPAREN) --open;
    if (open == 1) last = t;
  }
  if (!run) return VALUE_GROUP;
  if (context.previous == ALIGNMENT_WORD) return fallback;
  uint32_t groups = 0;
  bool shared = false;
  GroupForm form =
    inspect_operand(p, r, context, SHARED_GROUP, &groups, &shared);
  return form == VALUE_GROUP || form == TYPE_GROUP ? form : fallback;
}

static GroupForm read_parentheses(
  TSLexer *lexer,
  Scanner *state,
  OperandContext context,
  bool strict
) {
  TokenProbe probe;
  init_source_probe(&probe, lexer);
  bool typed = false, unresolved = false, run = true;
  Readings r;
  init_readings(&r);
  r.strict = strict;
  parse_token(&r, TOK_P_LPAREN);
  uint32_t groups = 0;
  bool operand =
    context.previous == SIZE_OPERATOR || context.previous == ALIGNMENT_WORD;
  while (r.depth > 1 && !r.failed) {
    enum Token t = enclosing_token(&probe, &r.spans[r.depth - 1].directives);
    if (end_token(t)) {
      unresolved = false;
      break;
    }
    if (r.depth == 2 && t != TOK_P_RPAREN) run &= run_part(r.spans[1].last, t);
    parse_token(&r, t);
    const Span *contents = &r.spans[1];
    if (r.depth != 2 || contents->direct_section) continue;
    bool value = positions(contents);
    if (!value && !typed) unresolved = source_atom(t);
    if (!value && !contents->types) break;
    typed = !value;
  }
  GroupForm form = NO_GROUP;
  bool inspected = false;
  if (r.depth == 1) {
    const Span contents = r.spans[1];
    unsigned readings = span_readings(&contents);
    form = group_form(readings & EXPRESSION, readings & TYPE_NAME);
    bool shared = operand && contents.whole_section;
    if (shared) form = SHARED_GROUP;
    else shared = !contents.contains_section && !contents.typed;
    state->certain_calls = certified_parentheses(&r);
    inspected = context.previous != ALIGNMENT_WORD &&
      (form == SHARED_GROUP || (r.refused && form != NO_GROUP));
    if (inspected)
      form = inspect_operand(&probe, &r, context, form, &groups, &shared);
    if (form == SHARED_GROUP && !shared) {
      form = VALUE_GROUP;
      groups = 0;
    }
  }
  bool undecided = !inspected && (form == NO_GROUP || form == TYPE_GROUP);
  run |= form == TYPE_GROUP;
  if (form == NO_GROUP) {
    groups = 0;
    if (!r.refused) form = typed ? TYPE_GROUP : VALUE_GROUP;
  }
  if (undecided && unresolved && form != NO_GROUP && !r.failed)
    form = following_form(&probe, &r, context, form, run);
  if (form == SHARED_GROUP && groups) --groups;
  if (form != VALUE_GROUP && groups > state->group_run.groups)
    state->group_run = (GroupRun){.groups = groups, .depth = 1, .form = form};
  finish_readings(&r);
  finish_probe(&probe);
  return form;
}

static bool skip_pragma_operand(TokenProbe *probe) {
  TokenProbe operand;
  init_probe(&operand, &probe->lexer, probe->mode);
  bool complete = read_pragma_operand(&operand);
  if (complete) {
    probe_seek(probe, probe->position - (operand.length - operand.position));
    probe->mark = probe->position;
    probe->pragma_pairs += 1 + operand.pragma_pairs;
  } else rewind_probe(probe);
  finish_probe(&operand);
  return complete;
}

static enum Token next_c_token(TokenProbe *probe) {
  enum Token token;
  do {
    token = next_nontrivia(probe);
  } while (token == TOK_KW__PRAGMA && skip_pragma_operand(probe));
  return token;
}

static bool unresolved_name_ahead(TSLexer *lexer) {
  TokenProbe probe;
  init_source_probe(&probe, lexer);
  enum Token token;
  do {
    token = next_c_token(&probe);
  } while (token != TOK_IDENTIFIER && source_atom(token));
  finish_probe(&probe);
  return token == TOK_IDENTIFIER;
}

static enum Token next_call_token(TokenProbe *probe, Readings *r) {
  uint32_t pairs = probe->pragma_pairs;
  enum Token token = next_c_token(probe);
  r->parentheses += probe->pragma_pairs - pairs;
  return token;
}

static enum Token inspect_call(TSLexer *lexer, Scanner *state) {
  TokenProbe probe;
  init_source_probe(&probe, lexer);
  Readings r;
  init_readings(&r);
  r.strict = true;
  r.spans[0].callee = true;
  r.spans[0].last = TOK_IDENTIFIER;
  parse_token(&r, TOK_P_LPAREN);
  while (r.depth > 1 && !r.failed) {
    enum Token token = next_call_token(&probe, &r);
    if (end_token(token) || starts_directive(token)) break;
    parse_token(&r, token);
  }
  enum Token start = TOKEN_COUNT;
  if (r.depth == 1) {
    if (span_readings(&r.spans[1]) & ARGUMENTS) {
      start = TOK_CALL_START;
      state->certain_calls = certified_parentheses(&r);
    } else start = TOK_PP_START;
  }
  finish_readings(&r);
  finish_probe(&probe);
  return start;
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

static enum Token
call_start(TSLexer *lexer, Scanner *state, const bool *valid) {
  state->context.previous = OTHER_TOKEN;
  enum Token start = TOK_CALL_START;
  if (valid[TOK_PP_START] || valid[TOK_EXTERNAL_PP_START]) {
    enum Token form = state->group == AFTER_KNOWN_OPEN
      ? TOK_CALL_START
      : inspect_call(lexer, state);
    if (form != TOKEN_COUNT && valid[TOK_EXTERNAL_PP_START])
      start = TOK_EXTERNAL_PP_START;
    else if (form == TOK_PP_START) start = form;
  }
  if (start != TOK_CALL_START) {
    state->pp_depth = 1;
    state->certain_calls = 0;
    state->group_run = (GroupRun){0};
  }
  state->group = ORDINARY;
  return start;
}

static void prepare_group(TSLexer *lexer, Scanner *next) {
  TokenProbe p;
  init_probe(&p, lexer, LINE_START);
  inspect_group(&p, next);
  finish_probe(&p);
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

static enum Token
scan_replacement(Reader *r, Mode *next, Scanner *state, const uint8_t *data) {
  const Mode mode = state->mode;
  Macro *macro = &state->macro;
  uint8_t local[64];
  Word operand = local_word(local, COUNT(local));
  if (macro->name_bytes || macro->variadic) r->word = &operand;
  enum Token token = scan(r, next);
  if (!trivia_token(token)) {
    if (
      token == TOK_IDENTIFIER &&
      macro_parameter(macro, data, &operand, macro->after_hash)
    )
      token = macro->after_hash ? TOK_STRINGIFIED_PARAMETER
                                : TOK_MACRO_PARAMETER_REFERENCE;
    macro->after_hash = token == TOK_P_HASH;
  }
  free_word(&operand);
  r->word = NULL;
  if (
    token == TOK_P_PASTE &&
    mode == REPLACEMENT &&
    has_following_preprocessing_token(r->lexer)
  )
    return TOK_PASTE_OPERATOR;
  return token;
}

static bool decided_form(Scanner *state, GroupForm *form) {
  GroupRun *run = &state->group_run;
  bool known = run->groups && !run->depth, certain = state->certain_calls;
  if (known) *form = run->form;
  if (run->groups) {
    ++run->depth;
    run->groups -= known;
  }
  if (!run->groups) *run = (GroupRun){0};
  state->certain_calls -= certain;
  return known || certain;
}

static enum Token
open_parenthesis(TSLexer *lexer, Scanner *state, const bool *valid) {
  unsigned previous =
    state->context.pragmas ? OTHER_TOKEN : state->context.previous;
  bool fragment = valid[TOK_P_ARROW];
  bool operand = !(previous == AFTER_IDENTIFIER && valid[TOK_P_LPAREN]) &&
    (valid[TOK_SHARED_OPEN] || (valid[TOK_TYPE_OPEN] && !fragment)) &&
    !valid[TOK_MACRO_OPEN];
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
    TokenProbe replay;
    init_probe(&replay, lexer, CODE);
    form = read_parentheses(&replay.lexer, state, context, true);
    if (!form) {
      rewind_probe(&replay);
      form = read_parentheses(&replay.lexer, state, context, false);
    }
    finish_probe(&replay);
  }
  if (identifiers) return TOK_IDENTIFIER_LIST_OPEN;
  if (atomic) return TOK_ATOMIC_OPEN;
  if (operand && form == TYPE_GROUP) return TOK_TYPE_OPEN;
  if (operand && form == SHARED_GROUP && valid[TOK_SHARED_OPEN])
    return fragment ? TOK_SHARED_FRAGMENT_OPEN : TOK_SHARED_OPEN;
  return TOK_P_LPAREN;
}

static bool open_form(enum Token token) {
  return token == TOK_P_LPAREN ||
    token == TOK_ATOMIC_OPEN ||
    token == TOK_IDENTIFIER_LIST_OPEN ||
    token == TOK_TYPE_OPEN ||
    token == TOK_SHARED_OPEN ||
    token == TOK_SHARED_FRAGMENT_OPEN;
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
    .previous = open_form(token) ? OPEN_PAREN
      : token == TOK_IDENTIFIER  ? AFTER_IDENTIFIER
      : token == TOK_KW_SIZEOF   ? SIZE_OPERATOR
      : token == TOK_KW__ALIGNAS ? ALIGNMENT_WORD
      : token == TOK_KW__ATOMIC  ? ATOMIC_WORD
      : operand_prefix(token)    ? OPERAND_PREFIX
                                 : OTHER_TOKEN
  };
}

void *tree_sitter_c_external_scanner_create(void) {
  return ts_calloc(1, sizeof(Payload));
}
void tree_sitter_c_external_scanner_destroy(void *payload) {
  ts_free(payload);
}

static bool zero_word(const char *bytes) {
  uint64_t word;
  memcpy(&word, bytes, sizeof(word));
  return !word;
}

unsigned tree_sitter_c_external_scanner_serialize(void *payload, char *buffer) {
  if (!payload) return 0;
  const char *state = payload;
  const unsigned word = sizeof(uint64_t);
  unsigned data = macro_bytes(&((const Payload *)payload)->state.macro);
  unsigned length = (unsigned)sizeof(Scanner) + data;
  while (!data && length && zero_word(state + length - word)) length -= word;
  memcpy(buffer, state, length);
  return length;
}

void tree_sitter_c_external_scanner_deserialize(
  void *payload,
  const char *buffer,
  unsigned length
) {
  if (!payload) return;
  Payload *storage = payload;
  storage->state = (Scanner){0};
  if (length) memcpy(storage, buffer, length);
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
  if (token == TOK_IDENTIFIER && probe.pragma_pairs && next == TOK_P_LPAREN)
    state->context.previous = BEFORE_PRAGMA;
  finish_probe(&probe);
  return complete || next == TOK_P_LPAREN;
}

static void finish_token(Reader *r, Scanner *state, enum Token token) {
  if (
    state->group != ORDINARY ||
    token == TOK_LAYOUT ||
    (token != TOK_PP_ENDIF && in_directive(state->mode)) ||
    state->literal.quote ||
    state->transparent_depth ||
    state->pp_depth
  )
    return;
  bool parenthesis = read_next_token(r, state, token);
  Context *context = &state->context;
  if (!parenthesis && context->previous == OPERAND_PREFIX && !context->pragmas)
    context->previous = OTHER_TOKEN;
}

static bool starts_expression(enum Token token) {
  if (token == TOK_P_LPAREN) return true;
  Span value = {.values = {[PLAIN] = CAST_OPERAND}};
  read_value(&value, token);
  return positions(&value) != 0;
}

static bool before_section(TSLexer *lexer, Scanner *state, bool expression) {
  TokenProbe p;
  init_probe(&p, lexer, state->mode);
  p.preprocessing = true;
  enum Token token = probe_token(&p);
  if (
    trivia_token(token) ||
    starts_directive(token) ||
    token == TOK_KW__PRAGMA ||
    token == TOK_P_ASSIGN ||
    token == TOK_P_COMMA
  ) {
    finish_probe(&p);
    return false;
  }
  uint16_t prefix = 0;
  unsigned depth = 0;
  bool content = false, nested = false;
  const bool control = token == TOK_KW_IF ||
    token == TOK_KW_SWITCH ||
    token == TOK_KW_WHILE ||
    token == TOK_KW_FOR;
  bool tag = false;
  bool braces =
    token == TOK_KW_RETURN || (expression && starts_expression(token));
  for (;; token = depth ? enclosing_token(&p, NULL) : next_source_token(&p)) {
    if (end_token(token)) break;
    if (token == TOK_IF_HASH) {
      if (depth) {
        nested = true;
        continue;
      }
      do {
        token = next_source_token(&p);
      } while (section_token(token) && p.depth);
      if (!p.depth) continue;
      break;
    }
    if (token == TOK_P_SEMI && !depth) break;
    if (opening_delimiter(token)) {
      if (token == TOK_P_LBRACE && !depth && !braces && !tag) break;
      if (token == TOK_P_LPAREN && !depth && control) break;
      tag = false;
      ++depth;
    } else if (delimiter(token)) {
      if (!depth) break;
      --depth;
    } else if (!depth) {
      braces |= token == TOK_P_ASSIGN;
      tag = tag_word(token) || (tag && token == TOK_IDENTIFIER);
    }
    content = true;
    if (prefix < UINT16_MAX) ++prefix;
  }
  bool interrupted = content && p.depth != 0 && depth == 0 && !end_token(token);
  finish_probe(&p);
  if (!p.depth && !nested && !opening_delimiter(token))
    state->section_free = prefix;
  return interrupted;
}

static enum Token
start_marker(TSLexer *lexer, Scanner *state, const bool *valid) {
  if (valid[TOK_MACRO_OPEN] && valid[TOK_PP_CLOSE]) return TOKEN_COUNT;
  if (state->context.previous == BEFORE_PRAGMA && valid[TOK_BEFORE_PRAGMA]) {
    state->context.previous = AFTER_IDENTIFIER;
    return TOK_BEFORE_PRAGMA;
  }
  if (state->mode == CONDITION && valid[TOK_EXPRESSION_START]) {
    enum Token start = condition_start(lexer);
    if (start == TOK_PREPROCESSING_ONLY_START) state->mode = CONDITION_TOKENS;
    return start;
  }
  if (in_directive(state->mode) || state->pp_depth) return TOKEN_COUNT;
  if (
    state->context.previous == OPEN_PAREN &&
    (valid[TOK_CALL_START] ||
      valid[TOK_PP_START] ||
      valid[TOK_EXTERNAL_PP_START])
  )
    return call_start(lexer, state, valid);
  return TOKEN_COUNT;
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
      if (!section) return TOKEN_COUNT;
      marker = TOK_STRUCTURAL_START;
      break;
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
    state->macro = (Macro){0};
    state->pairing = (Pairing){0};
    state->context = state->outer;
    state->outer = (Context){0};
  } else if (state->mode == REPLACEMENT_START) state->context = (Context){0};
  else if (!trivia_token(token)) follow_token(&state->context, token);
}

static void update_lookahead(Scanner *state, enum Token token) {
  bool directive = starts_directive(token) || token == TOK_DIRECTIVE_END;
  if (directive) state->certain_calls = 0;
  GroupRun *run = &state->group_run;
  if (!run->groups || trivia_token(token) || open_form(token)) return;
  if (token == TOK_P_RPAREN && run->depth) --run->depth;
  else if (!run->depth || directive) *run = (GroupRun){0};
}

static void update_group(Scanner *state, Mode mode, enum Token token) {
  GroupPhase phase = state->group;
  state->group = ORDINARY;
  if (token == TOK_IF_HASH) {
    if (state->transparent_depth || phase == ENTER_TRANSPARENT)
      ++state->transparent_depth;
    if (state->pending_openers) {
      --state->pending_openers;
      state->transparent_openers >>= 1;
    }
  }
  bool transparent_end = token == TOK_PP_ENDIF && state->transparent_depth;
  state->transparent_depth -= transparent_end;
  bool control = phase == IN_CONTROL_LINE || in_replacement(mode);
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

static enum Token
preprocessing_token(TSLexer *lexer, Scanner *state, enum Token token) {
  if (state->pp_depth) {
    if (starts_directive(token)) return TOKEN_COUNT;
    if (token >= TOK_KW_AUTO && token <= TOK_KW__PRAGMA) return TOK_IDENTIFIER;
    if (token == TOK_P_LPAREN) ++state->pp_depth;
    else if (token == TOK_P_RPAREN && !--state->pp_depth) {
      state->pairing = (Pairing){0};
      return TOK_PP_CLOSE;
    }
  }
  if (
    delimiter(token) &&
    !paired_delimiter(lexer, &state->pairing, state->mode, token)
  )
    return (enum Token)(TOK_UNPAIRED_LBRACKET + (token - TOK_P_LBRACKET));
  return token;
}

static enum Token source_token(
  Reader *r,
  Scanner *state,
  const uint8_t *data,
  const bool *valid
) {
  const Mode mode = state->mode;
  const bool replacement = in_replacement(mode);
  const bool certain = state->certain_calls;
  Mode next = mode;
  enum Token token =
    replacement ? scan_replacement(r, &next, state, data) : scan(r, &next);
  state->mode = next;
  if (replacement || mode == CONDITION_TOKENS || state->pp_depth)
    token = preprocessing_token(r->lexer, state, token);
  else if (token == TOK_LINE_DIGITS) {
    if (complete_line(r)) state->mode = LINE_FILE;
    else token = TOK_PP_NUMBER;
  } else if (!in_directive(mode)) {
    if (token == TOK_P_LPAREN) token = open_parenthesis(r->lexer, state, valid);
    else if (
      token == TOK_KW__ATOMIC &&
      valid[TOK_ATOMIC_QUALIFIER] &&
      !valid[TOK_MACRO_OPEN]
    )
      token = TOK_ATOMIC_QUALIFIER;
  }
  if (token == TOK_DIRECTIVE_END) state->directive_gap = AFTER_DIRECTIVE;
  else if (
    state->directive_gap && !trivia_token(token) && token != TOK_ENCODING_PREFIX
  ) {
    if (token == TOK_OTHER_PREPROCESSING_TOKEN) token = TOK_SEPARATED_OTHER;
    state->directive_gap = source_atom(token) ? SEPARATED_ATOM : NO_GAP;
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
  bool certified = certain && open_form(token);
  if (certified || token == TOK_IDENTIFIER_LIST_OPEN)
    state->group = AFTER_KNOWN_OPEN;
  return token == TOK_DIRECTIVE_HASH && !valid[token] ? TOK_EXTRA_DIRECTIVE_HASH
                                                      : token;
}

bool tree_sitter_c_external_scanner_scan(
  void *payload,
  TSLexer *lexer,
  const bool *valid
) {
  if (!payload) return false;
  Payload *storage = payload;
  Scanner next = storage->state;
  Reader reader = {
    .lexer = lexer,
    .number = &next.number,
    .continuation = &next.continuation,
    .preprocessing = next.pp_depth != 0,
    .fragment = valid[TOK_OTHER_PREPROCESSING_TOKEN] && !valid[TOK_MACRO_OPEN],
    .raw_numbers = valid[TOK_RAW_NUMBER_HEAD] && !valid[TOK_MACRO_OPEN]
  };
  mark(&reader);
  enum Token token;
  bool probe_token_start = false;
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
      bool preprocessing = next.pp_depth ||
        next.context.pragmas ||
        in_replacement(next.mode) ||
        next.mode == CONDITION_TOKENS ||
        next.mode == DIRECTIVE_BODY ||
        next.mode == ERROR_TEXT;
      if (preprocessing) token = TOK_LITERAL_TEXT;
      else if (valid[TOK_MACRO_OPEN]) return false;
    }
  } else {
    if (valid[TOK_BEFORE_UNRESOLVED_NAME] && !valid[TOK_MACRO_OPEN]) {
      if (!unresolved_name_ahead(lexer)) return false;
      lexer->result_symbol = TOK_BEFORE_UNRESOLVED_NAME;
      return true;
    }
    if (
      valid[TOK_ATOM_END] &&
      !valid[TOK_MACRO_OPEN] &&
      next.directive_gap != SEPARATED_ATOM
    ) {
      lexer->result_symbol = TOK_ATOM_END;
      return true;
    }
    if (next.directive_gap == SEPARATED_ATOM && !next.literal.quote) {
      if (valid[TOK_AFTER_DIRECTIVE]) {
        storage->state.directive_gap = NO_GAP;
        lexer->result_symbol = TOK_AFTER_DIRECTIVE;
        return true;
      }
      if (valid[TOK_ATOM_END]) return false;
      next.directive_gap = NO_GAP;
    }
    enum Token marker = start_marker(lexer, &next, valid);
    if (marker == TOKEN_COUNT) {
      marker = group_marker(lexer, &next, valid);
      if (marker != TOKEN_COUNT && !valid[marker]) return false;
    }
    if (marker != TOKEN_COUNT) {
      storage->state = next;
      lexer->result_symbol = (TSSymbol)marker;
      return true;
    }
    if (
      !next.section_free &&
      !(next.checked & CHECKED_SECTION) &&
      valid[TOK_BEFORE_SECTION] &&
      !valid[TOK_BEFORE_PRAGMA] &&
      !valid[TOK_MACRO_OPEN] &&
      !next.pp_depth &&
      !in_directive(next.mode) &&
      !next.literal.quote &&
      !blank(lexer->lookahead) &&
      lexer->lookahead != '\n' &&
      lexer->lookahead != ')' &&
      lexer->lookahead != ']' &&
      lexer->lookahead != '}' &&
      lexer->lookahead != '#' &&
      lexer->lookahead != '/' &&
      !lexer->eof(lexer)
    ) {
      next.checked |= CHECKED_SECTION;
      lexer->result_symbol =
        before_section(lexer, &next, valid[TOK_SHARED_OPEN])
        ? TOK_BEFORE_SECTION
        : TOK_LAYOUT;
      storage->state = next;
      return true;
    }
    uint8_t escape = next.checked & CHECKED_ESCAPE ? 0 : check_escape(&reader);
    if (escape) {
      if (reader.decode_failure) return false;
      next.checked |= escape;
      lexer->result_symbol = TOK_LAYOUT;
      storage->state = next;
      return true;
    }
    reader.name_escape = next.checked & NAME_ESCAPE;
    next.checked = 0;
    bool pragma = next.context.pragmas;
    token = source_token(&reader, &next, storage->macro_data, valid);
    next.name_rest = reader.name_rest;
    probe_token_start = !trivia_token(token) &&
      token != TOK_ENCODING_PREFIX &&
      !pragma &&
      !next.context.pragmas;
  }
  if (reader.decode_failure || token == TOKEN_COUNT || !valid[token])
    return false;
  if (starts_directive(token)) next.section_free = 0;
  else if (next.section_free && probe_token_start) --next.section_free;
  if (token == TOK_MACRO_OPEN)
    inspect_definition(lexer, &next.macro, storage->macro_data);
  if (
    !next.continuation &&
    !next.pp_depth &&
    next.mode == LINE_START &&
    possible_hash(lexer)
  )
    prepare_group(lexer, &next);
  finish_token(&reader, &next, token);
  if (reader.name_prefix) {
    bool text = reader.name_prefix == 't';
    if (!text) next.continuation = reader.name_prefix;
    token = token == TOK_IDENTIFIER
      ? (text ? TOK_IDENTIFIER_HEAD : TOK_IDENTIFIER_UCN)
      : token == TOK_MACRO_PARAMETER_REFERENCE
      ? (text ? TOK_PARAMETER_HEAD : TOK_PARAMETER_UCN)
      : (text ? TOK_STRINGIFIED_HEAD : TOK_STRINGIFIED_UCN);
    if (!valid[token]) return false;
  }
  storage->state = next;
  lexer->result_symbol = (TSSymbol)token;
  return true;
}
