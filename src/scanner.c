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
  ERROR_TEXT,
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

enum { OBJECT_MACRO, FUNCTION_MACRO, VARIADIC_MACRO };

typedef struct {
  uint64_t shadowed_words;
  uint32_t remaining_delimiters, max_pair_span;
  Matches stringified, references;
  uint32_t paired_run, run_paired;
  uint16_t name_bytes, paired_kinds, form, after_hash;
} Macro;

enum { PLAIN_CALL, SPLIT_CALL, RAW_CALL, CALL_FORMS };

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
    CALLEE_NAME,
    CALLEE_OPEN,
    OTHER_OPEN,
    OPERAND_PREFIX,
    SIZE_OPERATOR,
    ALIGNMENT_WORD,
    ATOMIC_WORD
  } previous;
  uint32_t pragmas;
} Context;

// Bytewise state comparison requires padding-free structs.
typedef struct {
  unsigned mode : 8, group : 8, call_form : 16;
  Literal literal;
  NumberCursor number;
  Context context, outer;
  uint32_t split_depth, candidate_depth, certain_calls;
  uint32_t transparent_depth, pending_openers;
  GroupRun group_run;
  uint64_t transparent_openers;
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

static bool blank(int32_t c) {
  return horizontal(c) || c == 0;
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
  FLOAT_SUFFIX,
  BAD_OCTAL,
  HEX_PREFIX,
  HEX_POINT,
  HEX_FRACTION,
  EXPONENT_MARK,
  EXPONENT_SIGN,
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

static bool floating_suffix(int32_t c) {
  return letter(c, 'f') || letter(c, 'l');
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
    case DECIMAL_POINT:
      if (digit) return DECIMAL_POINT;
      if (letter(c, 'e')) return EXPONENT_MARK;
      return floating_suffix(c) ? FLOAT_SUFFIX : BAD_NUMBER;
    case EXPONENT_MARK:
      if (c == '+' || c == '-') return EXPONENT_SIGN;
      return digit ? EXPONENT_DIGITS : BAD_NUMBER;
    case EXPONENT_SIGN:
      return digit ? EXPONENT_DIGITS : BAD_NUMBER;
    case EXPONENT_DIGITS:
      if (digit) return EXPONENT_DIGITS;
      return floating_suffix(c) ? FLOAT_SUFFIX : BAD_NUMBER;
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

static Token number_token(NumberState state) {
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
    int32_t character = universal_name(r, c);
    if (character < 0 || character > 0x10ffff) return TOKEN_COUNT;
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

typedef char keyword_mask_fits[TOK_KW__PRAGMA - TOK_LIB_ALIGNOF < 64 ? 1 : -1];

static uint64_t macro_word_bit(Token token) {
  return token >= TOK_LIB_ALIGNOF && token <= TOK_KW__PRAGMA
    ? UINT64_C(1) << (token - TOK_LIB_ALIGNOF)
    : 0;
}

static bool literal_start(Reader *r, Mode mode, int32_t quote);

static Token word_token(Reader *r, Mode mode, int32_t c, bool mark_word) {
  char word[sizeof("CX_LIMITED_RANGE") + 1];
  size_t length = 0;
  bool has_dollar = false;
  int32_t next;
  if (r->word) r->word->length = 0;
  for (;;) {
    has_dollar |= c == '$';
    if (r->word) append_character(r->word, c);
    if (length < sizeof(word) - 1)
      word[length++] = c > 0 && c < 128 ? (char)c : '?';
    if (mark_word) mark(r);
    next = logical(r);
    c = next == '\\' ? universal_name(r, logical(r)) : next;
    if (next != '$' && !decimal_digit(c) && !identifier_nondigit(c, false))
      break;
  }
  if (has_dollar && mode != ERROR_TEXT) return TOK_INVALID_TOKEN;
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
    return (r->shadowed_words & macro_word_bit(token)) ? TOK_IDENTIFIER : token;
  }
  if (mode == CONDITION) {
    if (!strcmp(word, "defined")) return TOK_DEFINED;
    if (r->candidate && !strcmp(word, "_Pragma")) return TOK_KW__PRAGMA;
  }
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
    identifier_nondigit(c == '\\' ? universal_name(r, logical(r)) : c, false);
}

static Token number(Reader *r, Mode mode, int32_t first, int32_t last) {
  Number n = {first == '.' ? DECIMAL_POINT : first == '0' ? ZERO : DECIMAL, 0};
  bool pp = r->candidate || structured_numbers(mode);
  bool split = r->number && (!in_directive(mode) || pp);
  bool line_digits = mode == LINE_ARGUMENT && first != '.';
  Token next = split && first == '.' ? TOK_FRACTION_DIGITS : 0;
  bool has_tail = next != 0;
  for (;;) {
    if (!next) mark(r);
    int32_t c = logical(r);
    if (c == '\\') line_digits = false;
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
  if (line_digits) return TOK_LINE_DIGITS;
  if (in_directive(mode) && !pp) return TOK_PP_NUMBER;
  Token digits = number_token(n.state);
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

static Token floating_continuation(int32_t c) {
  if (exponent_marker(c)) return TOK_EXPONENT_MARKER;
  return floating_suffix(c) ? TOK_FLOATING_SUFFIX : 0;
}

static Token number_piece(Reader *r, Mode mode) {
  Token part = r->number->part, next = 0;
  if (part == TOK_NUMBER_END) {
    mark(r);
    r->number->part = 0;
    return r->candidate || structured_numbers(mode) ? TOK_PP_NUMBER_END
                                                    : TOK_NUMBER_END;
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
      if (floating_suffix(c)) next = TOK_FLOATING_SUFFIX;
      break;
    case TOK_INTEGER_SUFFIX:
      if (!integer_suffix(c)) return TOKEN_COUNT;
      do {
        mark(r);
        c = logical(r);
      } while (integer_suffix(c));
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
  bool angle = first == '<';
  int32_t closing = angle ? '>' : '"';
  Token other = angle ? punctuation(r, INCLUDE_ARGUMENT, first) : TOKEN_COUNT;
  if (!angle) logical(r);
  if (r->after == closing && (!angle || other == TOK_P_LT))
    return angle ? other : TOK_STRING_OPEN;
  for (int32_t c = r->after; c != closing; c = logical(r)) {
    if (c == '\n' || c == END) return other;
  }
  mark(r);
  return TOK_HEADER_NAME;
}

static Token read_token(Reader *r, Mode mode, int32_t first) {
  if (!r->pending_character) mark(r);
  int32_t character = first;
  if (first == '\\') {
    character = universal_name(r, logical(r));
    if (character == INVALID_UCN && mode != ERROR_TEXT) return TOKEN_COUNT;
    if (character != INCOMPLETE_UCN) mark(r);
  }
  if (mode == INCLUDE_ARGUMENT && (first == '<' || first == '"'))
    return header_name(r, first);
  if (first == '$' || identifier_nondigit(character, true))
    return word_token(r, mode, character, true);
  if (decimal_digit(first)) return number(r, mode, first, first);
  if ((first == '"' || first == '\'') && literal_start(r, mode, first))
    return first == '"' ? TOK_STRING_OPEN : TOK_CHARACTER_OPEN;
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
  if (blank(first)) {
    while (blank(raw(r))) advance(r);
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
  else if (mode == AFTER_MACRO_NAME) {
    if (token != TOK_P_LPAREN) return TOKEN_COUNT;
    token = TOK_MACRO_OPEN;
    *next = MACRO_PARAMETERS;
  } else if (mode == MACRO_PARAMETERS) {
    if (token == TOK_P_RPAREN) *next = REPLACEMENT_START;
  } else if (mode == REPLACEMENT_START) *next = REPLACEMENT;
  else if (token == TOK_STDC) *next = STDC_OPTION;
  else if (token == TOK_STDC_OPTION) *next = STDC_SWITCH;
  else if (!structured_numbers(mode) && mode != ERROR_TEXT)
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

static Token probe_piece(TokenProbe *p, Literal *literal) {
  Reader r = {
    .lexer = &p->lexer,
    .word = p->word,
    .shadowed_words = p->shadowed_words,
    .candidate = p->macro_arguments
  };
  Token token = literal ? literal_piece(&r, literal) : scan(&r, &p->mode);
  probe_seek(p, p->mark);
  return p->failed ? TOKEN_COUNT : token;
}

static bool probe_literal(TokenProbe *p, char quote) {
  Literal literal = {.quote = quote};
  bool content = quote == '"';
  for (;;) {
    Token part = probe_piece(p, &literal);
    if (part == TOKEN_COUNT) return false;
    if (part == TOK_LITERAL_CLOSE) return content;
    if (part != TOK_LINE_SPLICE) content = true;
  }
}

static Token probe_token(TokenProbe *p) {
  Token token = probe_piece(p, NULL);
  if (token == TOK_LINE_SPLICE) return TOK_LAYOUT;
  if (token == TOK_ENCODING_PREFIX) {
    do {
      token = probe_piece(p, NULL);
    } while (token == TOK_LINE_SPLICE);
  }
  char quote = opening_quote(token);
  return quote && !probe_literal(p, quote) ? TOKEN_COUNT : token;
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

static void init_following_probe(TokenProbe *probe, Reader *r, Mode mode) {
  init_probe(probe, r->lexer, mode, r->shadowed_words);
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
  init_probe(&probe, r->lexer, mode, 0);
  bool complete = probe_literal(&probe, (char)quote);
  finish_probe(&probe);
  return complete;
}

static void rewind_probe(TokenProbe *probe) {
  probe_seek(probe, probe->mark);
}

static bool trivia_token(Token token) {
  return token == TOK_LAYOUT ||
    token == TOK_COMMENT ||
    token == TOK_LINE_SPLICE;
}

static bool end_token(Token token) {
  return token == TOKEN_COUNT || token == TOK_DIRECTIVE_END;
}

static Token next_nontrivia(TokenProbe *probe) {
  Token token;
  do {
    token = probe_token(probe);
  } while (trivia_token(token));
  return token;
}

static bool complete_line(Reader *r) {
  TokenProbe probe;
  init_following_probe(&probe, r, DIRECTIVE_BODY);
  Token token;
  do {
    token = probe_piece(&probe, NULL);
  } while (trivia_token(token));
  if (token == TOK_STRING_OPEN)
    token = probe_literal(&probe, '"') ? next_nontrivia(&probe) : TOKEN_COUNT;
  finish_probe(&probe);
  return end_token(token);
}

static bool read_pragma_operand(TokenProbe *p) {
  for (size_t i = 0; i < COUNT(pragma_operand); ++i) {
    if (next_source_token(p) != pragma_operand[i]) return false;
  }
  return true;
}

static Token preprocessing_pragma(Reader *r, Mode mode, const bool *valid) {
  if (!valid[TOK_MACRO_PRAGMA_KEYWORD]) return TOK_KW__PRAGMA;
  TokenProbe p;
  init_following_probe(&p, r, in_directive(mode) ? REPLACEMENT : mode);
  bool complete = read_pragma_operand(&p);
  finish_probe(&p);
  return complete ? TOK_MACRO_PRAGMA_KEYWORD : TOK_IDENTIFIER;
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
    if (record->first_matches == matches) {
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

static bool spelled_parameters(const Macro *macro) {
  return macro->name_bytes ||
    macro->form == VARIADIC_MACRO ||
    macro->shadowed_words;
}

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
  if (!identifier_nondigit(c, true)) return false;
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
      if (end_token(t)) break;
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

static unsigned delimiter_bit(Token token) {
  return 1u << (token - TOK_P_LBRACKET);
}

static bool opening_delimiter(Token token) {
  return token == TOK_P_LPAREN ||
    token == TOK_P_LBRACE ||
    token == TOK_P_LBRACKET;
}

static bool standard_macro(Token token) {
  return token == TOK_LIB_ALIGNOF ||
    token == TOK_LIB_OFFSETOF ||
    token == TOK_LIB_VA_ARG;
}

static bool identifier_token(Token token) {
  return token == TOK_IDENTIFIER ||
    token == TOK_MACRO_PARAMETER_REFERENCE ||
    standard_macro(token);
}

static bool keyword_identifier(Token token) {
  return standard_macro(token) ||
    (token >= TOK_KW_AUTO && token <= TOK_KW__PRAGMA);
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
  if (token != TOK_IDENTIFIER) return keyword_identifier(token);
  return !after_hash || !macro_parameter(names, data, word, true);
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
  macro->paired_kinds = (uint16_t)paired;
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
  init_probe(&probe, lexer, REPLACEMENT, macro->shadowed_words);
  if (spelled_parameters(macro)) probe.word = &word;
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
        // Only the first opener has reached its match limit.
        length = 1;
        break;
      }
    }
    name = probed_callee(&names, data, &word, t, after_hash);
    after_hash = t == TOK_P_HASH;
    t = next_nontrivia(&probe);
    if (end_token(t)) break;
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

static bool paired_delimiter(
  TSLexer *lexer,
  Macro *macro,
  const uint8_t *data,
  Token token,
  bool name
) {
  bool cached = pairing_cached(macro, token);
  if (!cached && opening_delimiter(token)) {
    inspect_delimiters(lexer, macro, data, token, name);
    cached = true;
  }
  bool paired = cached &&
    (macro->paired_run ? macro->run_paired
                       : (macro->paired_kinds & delimiter_bit(token)) != 0);
  if (macro->paired_run) --macro->paired_run;
  if (macro->remaining_delimiters && !--macro->remaining_delimiters) {
    macro->max_pair_span = 0;
    macro->paired_kinds = 0;
  }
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
  return !end_token(token);
}

static bool primary_token(Token token) {
  return identifier_token(token) ||
    token == TOK_INTEGER_DIGITS ||
    token == TOK_SIGNIFICAND_DIGITS ||
    token == TOK_STRING_OPEN ||
    token == TOK_CHARACTER_OPEN;
}

static bool shared_cast_operator(Token t) {
  return t == TOK_P_MINUS ||
    t == TOK_P_PLUS ||
    t == TOK_P_AMP ||
    t == TOK_P_STAR;
}

static bool operand_prefix(Token t) {
  return shared_cast_operator(t) ||
    t == TOK_P_BANG ||
    t == TOK_P_TILDE ||
    t == TOK_P_RPAREN;
}

static bool tag_word(Token token) {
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
  CUT_VALUE = 1024,
  NO_VALUE = 2048,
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
  CUT_TYPE = 4096,
  CUT_PARAMETER = 8192,
  NO_PARAMETER = 16384,
  BEFORE_DECLARATOR = QUALIFIED | TYPED | TAGGED | POINTER,
  WITHOUT_NAME = BEFORE_DECLARATOR | ABSTRACT,
  PARAMETER = WITHOUT_NAME | NAMED | CUT_TYPE | CUT_PARAMETER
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
  QUALIFIED_BOUND_STAR = 1024,
  TYPE_ARGUMENT = 2048,
  ONLY_TYPE_ARGUMENT = 4096
};

typedef struct {
  enum { GROUP, BOUND, ASSOCIATIONS, INITIALIZERS, MEMBERS, ENUMERATORS } kind;
  Token open, last, tag, callee_name;
  enum { NO_SECTION, WHOLE_SECTION, PART_SECTION } section;
  uint16_t values[SIDES], types, declarators, items;
  uint32_t questions, commas, index;
  bool filled, assignment, declaration, strings, callee, raw, split, call;
  bool whole, owner, sections;
  bool continued, fragment;
  bool macro, standard, typed;
} Span;

typedef struct {
  Span before, after, loose;
  size_t depth;
  unsigned start, readings;
  bool filled, read, complete;
} Section;

typedef enum { ANY_TOKENS, ONE_PATH, EVERY_BRANCH } Strictness;

typedef struct {
  Span local[8], *spans;
  size_t depth, capacity;
  Section local_sections[2], *sections;
  size_t section_count, section_capacity;
  uint32_t parentheses, first[CALL_FORMS + 1];
  bool failed;
  bool refused, partial;
  Strictness strictness;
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
  return !s->questions && (positions(s) & (AFTER_OPERAND | CUT_VALUE));
}

static unsigned span_readings(const Span *s) {
  if (s->raw) return 0;
  bool value = complete_value(s), single = value && !s->commas;
  bool constant = single && !s->assignment && !s->section;
  bool expression = value && s->section != PART_SECTION;
  bool list = value;
  switch (s->kind) {
    case GROUP:
      if (!s->filled) return EMPTY | ARGUMENTS;
      return (expression ? EXPRESSION : 0u) |
        (value || (s->values[PLAIN] & NO_VALUE) ? ARGUMENTS : 0u) |
        (s->whole ? OPERANDS : 0u) |
        (constant ? CONSTANT_EXPRESSION : 0u) |
        (value && s->commas == 1 && !s->assignment && s->strings ? ASSERTED
                                                                 : 0u) |
        ((s->types & WITHOUT_NAME) &&
              !s->commas &&
              !s->declaration &&
              !s->fragment
            ? TYPE_NAME
            : 0u) |
        ((s->types & (PARAMETER | ELLIPSIS | NO_PARAMETER)) &&
              !(s->items & ONLY_TYPE_ARGUMENT)
            ? PARAMETERS
            : 0u) |
        (s->declarators & (POINTER | ABSTRACT) ? ABSTRACT_DECLARATOR : 0u) |
        (s->declarators & NAMED ? DECLARATOR : 0u);
    case BOUND:
      return (expression && !s->declaration ? EXPRESSION : 0u) |
        (constant && !s->declaration ? CONSTANT_EXPRESSION : 0u) |
        ((single && !s->section) ||
              !s->filled ||
              (s->items & (BOUND_QUALIFIERS | BOUND_STAR))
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
  s->continued = s->fragment = false;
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

static Span open_span(const Span *outer, Token open) {
  Span s = {
    .open = open,
    .last = open,
    .callee_name = outer && outer->callee ? outer->last : TOKEN_COUNT,
    .strings = true,
    .call = outer && open == TOK_P_LPAREN && identifier_token(outer->last)
  };
  if (open == TOK_P_LBRACKET) s.kind = BOUND;
  else if (open == TOK_P_LBRACE)
    s.kind = !(outer->types & (TAG | TAGGED)) ? INITIALIZERS
      : outer->tag == TOK_KW_ENUM             ? ENUMERATORS
                                              : MEMBERS;
  else if (outer && outer->last == TOK_KW__GENERIC) s.kind = ASSOCIATIONS;
  start_item(&s, true);
  if (s.kind == GROUP) {
    s.values[PLAIN] |= NO_VALUE;
    s.types |= NO_PARAMETER;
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

static bool assignment_operator(Token t) {
  return t >= TOK_P_ASSIGN && t <= TOK_P_OR_ASSIGN;
}

static void read_value(Span *s, Token t) {
  uint16_t before[SIDES], next[SIDES] = {0};
  operand_positions(s, before);
  bool operand = before[PLAIN] || before[OPERATED] || before[COMPOSITE];
  bool after = positions(s) & AFTER_OPERAND, name = identifier_token(t);
  bool cut = s->values[PLAIN] & CUT_VALUE;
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
    if ((after || cut) && s->questions) {
      next[COMPOSITE] = CAST_OPERAND;
      --s->questions;
    }
  } else if (t == TOK_P_COMMA) {
    if (after || cut) next[PLAIN] = CAST_OPERAND;
  } else if (assignment_operator(t)) {
    if ((s->values[PLAIN] | s->values[OPERATED]) & AFTER_OPERAND)
      next[PLAIN] = CAST_OPERAND;
    s->assignment |= !s->questions;
  }
  s->callee = name && operand && s->last != TOK_P_HASH;
  memcpy(s->values, next, sizeof(next));
}

static bool declaration_word(Token t) {
  return t == TOK_KW_AUTO ||
    t == TOK_KW_EXTERN ||
    t == TOK_KW_INLINE ||
    t == TOK_KW_REGISTER ||
    t == TOK_KW_STATIC ||
    t == TOK_KW_TYPEDEF ||
    t == TOK_KW__NORETURN ||
    t == TOK_KW__THREAD_LOCAL;
}

static uint16_t read_declarator(uint16_t positions, Token t) {
  bool before = positions & BEFORE_DECLARATOR;
  if (identifier_token(t)) return before ? NAMED : 0;
  if (t == TOK_P_STAR) return before ? POINTER : 0;
  return type_keyword[t] == TYPE_QUALIFIER_WORD ? positions & POINTER : 0;
}

static uint16_t read_type(Span *s, Token t) {
  uint16_t positions = s->types;
  uint16_t next = read_declarator(positions, t);
  if (s->continued) next = read_declarator(positions & POINTER, t) & POINTER;
  bool untyped = positions & (SPECIFIERS | QUALIFIED);
  bool typed = positions & (TYPED | TAGGED);
  if (identifier_token(t)) {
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

static bool type_argument(const Span *s) {
  return (s->types & (s->fragment ? CUT_TYPE : WITHOUT_NAME)) &&
    !s->declaration;
}

static bool read_separator(Span *s, Token t) {
  bool value = complete_value(s);
  uint16_t items = s->items;
  if (s->questions) return false;
  if (t == TOK_P_COMMA) {
    bool type = type_argument(s);
    bool parameter = (s->types & PARAMETER) && !(items & ONLY_TYPE_ARGUMENT);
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
      if (
        !s->commas && value && !s->owner && s->callee_name == TOK_LIB_VA_ARG
      ) {
        s->types = SPECIFIERS;
        s->items = parameter ? TYPE_ARGUMENT : ONLY_TYPE_ARGUMENT;
      } else if (!s->commas && type && s->callee_name == TOK_LIB_OFFSETOF)
        s->items = DESIGNATOR_NAME;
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

static uint16_t read_item(Span *s, Token t) {
  uint16_t items = s->items;
  switch (s->kind) {
    case GROUP:
      if (t == TOK_P_DOT || t == TOK_P_ARROW)
        return items & DESIGNATED ? DESIGNATOR_NAME : 0;
      return (items & (TYPE_ARGUMENT | ONLY_TYPE_ARGUMENT)) |
        (identifier_token(t) && (items & DESIGNATOR_NAME) ? DESIGNATED : 0);
    case INITIALIZERS:
      if (t == TOK_P_DOT && (items & (ITEM | DESIGNATED)))
        return DESIGNATOR_NAME;
      return identifier_token(t) && (items & DESIGNATOR_NAME) ? DESIGNATED : 0;
    case ENUMERATORS:
      return identifier_token(t) && (items & ITEM) ? ENUMERATOR : 0;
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

static bool read_bound_prefix(Span *s, Token t) {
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
read_declarator_group(uint16_t positions, Token open, unsigned readings) {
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

static uint16_t read_item_group(const Span *s, Token open, unsigned readings) {
  uint16_t items = s->items;
  bool subscript = open == TOK_P_LBRACKET;
  if (s->kind == GROUP)
    return items &
      (TYPE_ARGUMENT |
        ONLY_TYPE_ARGUMENT |
        (subscript && (readings & EXPRESSION) ? DESIGNATED : 0));
  if (s->kind != INITIALIZERS) return 0;
  if (subscript)
    return (items & (ITEM | DESIGNATED)) && (readings & CONSTANT_EXPRESSION)
      ? DESIGNATED
      : 0;
  return (items & (ITEM | INITIALIZED)) && (readings & LIST) ? BRACED : 0;
}

static void parse_group(Span *s, const Span *inner) {
  unsigned readings = span_readings(inner);
  Token open = inner->open;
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
    else if (s->continued) s->types = 0;
    else s->types = read_declarator_group(s->types, open, readings);
    s->declarators = read_declarator_group(s->declarators, open, readings);
  }
  s->items = read_item_group(s, open, readings);
  s->filled = true;
  s->strings = s->callee = false;
  s->last = (Token)(open + 1);
}

static void parse_leaf(Span *s, Token t) {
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
  r->sections = r->local_sections;
  r->section_capacity = COUNT(r->local_sections);
  r->spans[0] = open_span(NULL, TOK_P_LPAREN);
  for (size_t i = 0; i < COUNT(r->first); ++i) r->first[i] = UINT32_MAX;
}

static void finish_readings(Readings *r) {
  if (r->spans != r->local) ts_free(r->spans);
  if (r->sections != r->local_sections) ts_free(r->sections);
}

static bool standard_call(const Span *s) {
  if (s->raw) return false;
  if (s->callee_name == TOK_LIB_ALIGNOF) return type_argument(s) && !s->commas;
  return s->commas == 1 &&
    ((s->items & DESIGNATED) ||
      ((s->items & (TYPE_ARGUMENT | ONLY_TYPE_ARGUMENT)) && type_argument(s)));
}

static void read_group(Readings *r, Span *outer, const Span *inner) {
  bool standard = inner->call && standard_call(inner);
  bool strict =
    r->strictness || (inner->sections && !standard_macro(inner->callee_name));
  if (strict && outer->callee && !standard) {
    outer->callee = span_readings(inner) & ARGUMENTS;
    r->refused |= r->strictness && !outer->callee;
  }
  parse_group(outer, inner);
  if (r->strictness && standard) {
    outer->types = 0;
    r->refused = true;
  }
}

enum {
  OPEN_VALUE = 1 << 0,
  OPEN_TYPE = 1 << 1,
  OPEN_DECLARATOR = 1 << 2,
  EVERY_READING = OPEN_VALUE | OPEN_TYPE | OPEN_DECLARATOR
};

static unsigned open_readings(const Span *s) {
  if (s->kind != GROUP) return EVERY_READING;
  bool value = complete_value(s) || (s->values[PLAIN] & CAST_OPERAND);
  bool type = s->types & (SPECIFIERS | PARAMETER | ELLIPSIS);
  return (value ? OPEN_VALUE : 0) |
    (type ? OPEN_TYPE : 0) |
    (s->declarators ? OPEN_DECLARATOR : 0);
}

static void close_readings(Span *s, unsigned open) {
  if (!(open & OPEN_VALUE)) memset(s->values, 0, sizeof(s->values));
  if (!(open & OPEN_TYPE)) s->types = 0;
  if (!(open & OPEN_DECLARATOR)) s->declarators = 0;
}

static void loosen(Span *s) {
  unsigned open = open_readings(s);
  if (open & OPEN_VALUE) s->values[PLAIN] |= CAST_OPERAND | CUT_VALUE;
  if (open & OPEN_TYPE) s->types |= SPECIFIERS | CUT_PARAMETER;
}

static Span loose_span(unsigned open) {
  Span s = open_span(NULL, TOK_P_LPAREN);
  s.commas = 1;
  close_readings(&s, open & ~OPEN_DECLARATOR);
  loosen(&s);
  return s;
}

static Section *list_section(Readings *r, size_t count) {
  if (!count || r->spans[r->depth - 1].kind != GROUP) return NULL;
  Section *section = &r->sections[count - 1];
  return section->depth == r->depth ? section : NULL;
}

static void close_span(Readings *r) {
  Span *inner = &r->spans[--r->depth], *outer = inner - 1;
  if (inner->open == TOK_P_LPAREN) {
    unsigned readings = span_readings(inner), form = COUNT(r->first);
    if (inner->call) {
      form = !(readings & ARGUMENTS) ? RAW_CALL
        : inner->split               ? SPLIT_CALL
                                     : PLAIN_CALL;
      if (standard_call(inner)) inner->standard = true;
      else inner->macro |= form == RAW_CALL && !r->strictness;
    } else if (
      inner->index &&
      ((readings & TYPE_NAME) ||
        outer->last == TOK_KW__ALIGNAS ||
        (outer->last == TOK_KW_SIZEOF && (readings & OPERANDS)))
    )
      form = CALL_FORMS;
    if (form < COUNT(r->first) && inner->index < r->first[form])
      r->first[form] = inner->index;
    outer->macro |= inner->macro;
    outer->standard |= inner->standard;
    outer->typed |= inner->typed || !(readings & ARGUMENTS);
  }
  outer->sections |= inner->sections;
  read_group(r, outer, inner);
  Section *section = list_section(r, r->section_count);
  if (section) {
    read_group(r, &section->loose, inner);
    loosen(&section->loose);
  }
}

static uint32_t certified_parentheses(const Readings *r) {
  uint32_t end = r->parentheses;
  for (size_t i = 0; i < COUNT(r->first); ++i) {
    if (r->first[i] && r->first[i] < end) end = r->first[i];
  }
  return end - 1;
}

static Span *parenthesized_span(Readings *r) {
  size_t i = r->depth - 1;
  while (i && r->spans[i].open != TOK_P_LPAREN) --i;
  return &r->spans[i];
}

static void merge_spans(Span *s, const Span *other) {
  for (unsigned side = 0; side < SIDES; ++side)
    s->values[side] |= other->values[side];
  s->types |= other->types;
  s->declarators |= other->declarators;
  s->items |= other->items;
  if (other->section > s->section) s->section = other->section;
  if (other->commas > s->commas) s->commas = other->commas;
  if (other->questions > s->questions) s->questions = other->questions;
  s->filled |= other->filled;
  s->assignment |= other->assignment;
  s->declaration |= other->declaration;
  s->strings &= other->strings;
  s->raw |= other->raw;
  s->split |= other->split;
  s->macro |= other->macro;
  s->standard |= other->standard;
  s->typed |= other->typed;
  s->owner |= other->owner;
  s->fragment |= other->fragment;
  s->sections |= other->sections;
}

static bool starts_item(const Span *s) {
  return s->last == s->open ||
    s->last == TOK_P_COMMA ||
    s->last == TOK_P_QUESTION;
}

static void cut_item(Span *s, uint16_t declarator, uint16_t cut) {
  uint16_t value = s->values[PLAIN] & (CAST_OPERAND | NO_VALUE);
  uint16_t types = s->types & ~(declarator | NAMED);
  if (complete_value(s)) value |= CUT_VALUE;
  if (s->types & declarator) types |= cut;
  if (s->types & NAMED) types |= CUT_PARAMETER;
  memset(s->values, 0, sizeof(s->values));
  s->values[PLAIN] = value;
  s->types = types;
}

static void start_branch(Section *section, Span *s) {
  *s = section->before;
  if (!starts_item(s)) s->last = TOKEN_COUNT;
  s->callee = false;
  if (s->kind != GROUP) return;
  s->callee_name = TOKEN_COUNT;
  s->items &= TYPE_ARGUMENT | ONLY_TYPE_ARGUMENT;
  cut_item(s, ABSTRACT | CUT_TYPE, CUT_PARAMETER);
  s->declarators &= POINTER;
  s->questions = 0;
  s->fragment = false;
  s->continued = !(s->types & SPECIFIERS);
  section->loose = loose_span(section->start);
}

static void end_branch(Section *section, Span *s) {
  if (s->kind == GROUP) {
    if (!(open_readings(s) & OPEN_VALUE)) s->section = PART_SECTION;
    if (s->fragment) cut_item(s, WITHOUT_NAME, CUT_PARAMETER);
    else cut_item(s, s->continued ? ABSTRACT : ABSTRACT | POINTER, CUT_TYPE);
    cut_item(&section->loose, ABSTRACT | POINTER, CUT_PARAMETER);
    s->fragment |= s->commas != section->before.commas ||
      !(s->types & (SPECIFIERS | BEFORE_DECLARATOR));
  }
  if (section->read) merge_spans(&section->after, s);
  else section->after = *s;
  section->read = true;
}

static bool section_token(Token t) {
  return t == TOK_IF_HASH ||
    t == TOK_PP_ELIF ||
    t == TOK_PP_ELSE ||
    t == TOK_PP_ENDIF;
}

static void parse_section(Readings *r, Token t) {
  Span *s = &r->spans[r->depth - 1];
  if (t == TOK_IF_HASH) {
    if (r->section_count == r->section_capacity) {
      Section *sections = grow_buffer(
        r->sections,
        r->local_sections,
        &r->section_capacity,
        sizeof(*sections)
      );
      if (!sections) {
        r->failed = true;
        return;
      }
      r->sections = sections;
    }
    const Section *outer = list_section(r, r->section_count);
    unsigned start = open_readings(s);
    if (outer) start |= open_readings(&outer->loose);
    Section *section = &r->sections[r->section_count++];
    *section = (Section){
      .before = *s,
      .depth = r->depth,
      .start = start,
      .readings = EVERY_READING
    };
    start_branch(section, s);
    return;
  }
  Section *section = &r->sections[r->section_count - 1];
  if (section->depth != r->depth) {
    r->failed = true;
    return;
  }
  Section *outer = list_section(r, r->section_count - 1);
  unsigned open = open_readings(s), loose = open_readings(&section->loose);
  if (r->strictness != EVERY_BRANCH) open |= loose;
  else if (loose & ~open) r->refused = r->partial = true;
  section->readings &= open;
  end_branch(section, s);
  if (outer) merge_spans(&outer->loose, &section->loose);
  if (t != TOK_PP_ENDIF) {
    section->complete |= t == TOK_PP_ELSE;
    start_branch(section, s);
    return;
  }
  const Span *before = &section->before;
  --r->section_count;
  if (!section->filled) {
    *s = *before;
    return;
  }
  if (!section->complete) {
    start_branch(section, s);
    end_branch(section, s);
  }
  *s = section->after;
  s->last = TOKEN_COUNT;
  s->callee = false;
  s->callee_name = before->callee_name;
  close_readings(s, section->readings);
  if (s->fragment) {
    uint16_t cut = starts_item(before) ? CUT_TYPE : CUT_PARAMETER;
    cut_item(s, WITHOUT_NAME | CUT_TYPE, cut);
  }
  s->fragment |= before->fragment;
  s->questions = before->questions;
  s->continued = before->continued;
  s->sections = true;
  s->whole = !before->filled;
  if (s->kind != BOUND || !(s->items & (BOUND_QUALIFIERS | BOUND_STATIC))) {
    bool consequence = before->last == TOK_P_QUESTION;
    s->owner |= !consequence;
    if (before->filled && !consequence) s->section = PART_SECTION;
    else if (!s->section) s->section = WHOLE_SECTION;
  }
  if (r->section_count) r->sections[r->section_count - 1].filled = true;
  if (outer) close_readings(&outer->loose, section->readings);
}

static void parse_token(Readings *r, Token t) {
  if (r->failed) return;
  if (section_token(t)) {
    parse_section(r, t);
    return;
  }
  Span *s = &r->spans[r->depth - 1];
  Section *section = list_section(r, r->section_count);
  bool opening = opening_delimiter(t);
  if (r->section_count) r->sections[r->section_count - 1].filled = true;
  if (opening || !delimiter(t)) {
    s->whole = false;
    if (s->section == WHOLE_SECTION)
      s->section = t == TOK_P_COMMA || (t == TOK_P_COLON && s->questions)
        ? NO_SECTION
        : PART_SECTION;
  }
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
    Span inner =
      open_span(section && !open_readings(s) ? &section->loose : s, t);
    inner.filled = inner.kind == MEMBERS;
    if (t == TOK_P_LPAREN) inner.index = r->parentheses++;
    r->spans[r->depth++] = inner;
  } else if (delimiter(t)) {
    if (t != s->open + 1) {
      s = parenthesized_span(r);
      s->raw = true;
      if (t != TOK_P_RPAREN) return;
      r->depth = (size_t)(s - r->spans) + 1;
    }
    if (r->section_count && r->sections[r->section_count - 1].depth >= r->depth)
      r->failed = true;
    else if (r->depth > 1) close_span(r);
  } else {
    if (t == TOK_P_COMMA && (s->open != TOK_P_LPAREN || s->questions))
      parenthesized_span(r)->split = true;
    parse_leaf(s, t);
    if (section) {
      parse_leaf(&section->loose, t);
      loosen(&section->loose);
    }
  }
}

static bool ends_operand(const Readings *r, Token t) {
  return end_token(t) ||
    (r->depth == 1 &&
      ((delimiter(t) && !opening_delimiter(t)) ||
        t == TOK_P_SEMI ||
        (t == TOK_P_COLON && !r->spans[0].questions)));
}

static void init_source_probe(TokenProbe *probe, TSLexer *lexer) {
  init_probe(probe, lexer, CODE, 0);
  probe->macro_arguments = true;
}

static bool shared_spelling(const Span *s) {
  return !s->macro && !s->standard && !s->typed;
}

static GroupForm group_form(bool value, bool type) {
  return (GroupForm)((value ? VALUE_GROUP : 0) | (type ? TYPE_GROUP : 0));
}

static bool mismatched(const Readings *r, Token t) {
  size_t i = r->depth - 1;
  if (!delimiter(t) || opening_delimiter(t) || t == r->spans[i].open + 1)
    return false;
  while (i && !r->spans[i].call) --i;
  return !i;
}

static GroupForm inspect_operand(
  TokenProbe *p,
  Readings *r,
  Span cast,
  uint32_t *groups,
  bool *shared
) {
  enum { WINDOW = 64 };
  GroupForm form = NO_GROUP, ended = NO_GROUP;
  const GroupForm run = group_form(positions(&r->spans[0]), true);
  bool chain = true, first = true;
  for (unsigned agreed = 0; agreed < WINDOW && !r->failed;) {
    Token t = next_source_token(p);
    if (r->depth == 1 && section_token(t)) continue;
    if (r->depth == 1)
      ended = group_form(complete_value(&r->spans[0]), complete_value(&cast));
    if (ends_operand(r, t) || (r->depth == 1 && p->depth) || mismatched(r, t))
      return ended;
    parse_token(r, t);
    const Span *value = &r->spans[0], *group = &r->spans[1];
    bool round = r->depth == 1 && delimiter(t);
    agreed += agreed != 0;
    if (r->depth > 1) continue;
    if (round) {
      *shared &= !first || !group->owner;
      first = false;
      unsigned readings = span_readings(group);
      chain &= group->open == TOK_P_LPAREN &&
        (readings & TYPE_NAME) &&
        (!(readings & EXPRESSION) ||
          (run == SHARED_GROUP && shared_spelling(group))) &&
        !group->sections;
      *groups += chain;
      read_group(r, &cast, group);
    } else {
      parse_leaf(&cast, t);
      chain = false;
    }
    form = group_form(positions(value), positions(&cast));
    chain &= form == run;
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

typedef struct {
  unsigned previous, side;
  bool cast;
} OperandContext;

static GroupForm read_parentheses(
  TSLexer *lexer,
  Scanner *state,
  OperandContext context,
  Strictness *strictness
) {
  TokenProbe probe;
  init_source_probe(&probe, lexer);
  bool typed = false;
  Readings r;
  init_readings(&r);
  r.strictness = *strictness;
  parse_token(&r, TOK_P_LPAREN);
  uint32_t groups = 0;
  bool size = context.previous == SIZE_OPERATOR;
  bool operand = size || context.previous == ALIGNMENT_WORD;
  while (r.depth > 1 && !r.failed) {
    Token t = next_source_token(&probe);
    if (end_token(t)) break;
    parse_token(&r, t);
    const Span *contents = &r.spans[1];
    if (r.depth != 2 || r.section_count || (operand && contents->whole))
      continue;
    bool value = positions(contents);
    if (!value && !contents->types) break;
    typed = !value;
  }
  GroupForm form = NO_GROUP;
  if (r.depth == 1) {
    const Span contents = r.spans[1];
    unsigned readings = span_readings(&contents);
    form = group_form(readings & EXPRESSION, readings & TYPE_NAME);
    bool shared = operand && contents.whole;
    if (shared) form = SHARED_GROUP;
    else shared = !contents.sections && shared_spelling(&contents);
    state->certain_calls = certified_parentheses(&r);
    state->call_form = PLAIN_CALL;
    if (
      context.previous != ALIGNMENT_WORD &&
      (form == SHARED_GROUP || (r.refused && form != NO_GROUP))
    ) {
      Span value = {.open = TOK_P_LPAREN, .last = TOK_P_RPAREN, .filled = true};
      Span cast = value;
      if (form & VALUE_GROUP) value.values[context.side] = POSTFIX_VALUE;
      if (form & TYPE_GROUP)
        cast.values[context.side] = size ? LITERAL_BODY | UNARY_VALUE
          : context.cast                 ? AFTER_CAST
                                         : LITERAL_BODY;
      r.spans[0] = value;
      form = inspect_operand(&probe, &r, cast, &groups, &shared);
    }
    if (form == SHARED_GROUP && !shared) {
      form = contents.macro && !contents.standard ? TYPE_GROUP : VALUE_GROUP;
      groups = 0;
    }
  }
  if (form == NO_GROUP) {
    groups = 0;
    if (!r.refused) form = typed ? TYPE_GROUP : VALUE_GROUP;
    *strictness = r.partial ? ONE_PATH : ANY_TOKENS;
  }
  if (form == SHARED_GROUP && groups) --groups;
  if (form != VALUE_GROUP && groups > state->group_run.groups)
    state->group_run = (GroupRun){.groups = groups, .depth = 1, .form = form};
  finish_readings(&r);
  finish_probe(&probe);
  return form;
}

static bool skip_pragma_operand(TokenProbe *probe) {
  TokenProbe operand;
  init_probe(&operand, &probe->lexer, probe->mode, probe->shadowed_words);
  bool complete = read_pragma_operand(&operand);
  if (complete) {
    probe_seek(probe, probe->position - (operand.length - operand.position));
    probe->mark = probe->position;
    probe->pragma_pairs += 1 + operand.pragma_pairs;
  } else rewind_probe(probe);
  finish_probe(&operand);
  return complete;
}

static Token next_c_token(TokenProbe *probe) {
  Token token;
  do {
    token = next_nontrivia(probe);
  } while (token == TOK_KW__PRAGMA && skip_pragma_operand(probe));
  return token;
}

static Token next_call_token(TokenProbe *probe, Readings *r) {
  uint32_t pairs = probe->pragma_pairs;
  Token token = next_c_token(probe);
  r->parentheses += probe->pragma_pairs - pairs;
  return token;
}

static bool read_call(TokenProbe *probe, Readings *r) {
  parse_token(r, TOK_P_LPAREN);
  while (r->depth > 1 && !r->failed) {
    Token token = next_call_token(probe, r);
    if (end_token(token) || starts_directive(token)) break;
    parse_token(r, token);
  }
  return r->depth == 1;
}

static bool inspect_call(TSLexer *lexer, Scanner *state) {
  TokenProbe probe;
  init_source_probe(&probe, lexer);
  Readings r;
  init_readings(&r);
  r.spans[0].callee = true;
  r.spans[0].last = TOK_IDENTIFIER;
  bool closed = read_call(&probe, &r);
  if (closed) {
    for (unsigned form = 0; form < CALL_FORMS; ++form) {
      if (!r.first[form]) state->call_form = form;
    }
    state->certain_calls = certified_parentheses(&r);
  }
  finish_readings(&r);
  finish_probe(&probe);
  return closed;
}

static bool read_condition_operand(TokenProbe *probe, Token *token) {
  Token first = *token;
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
  } else if (open && first == TOK_IDENTIFIER) {
    size_t depth = 0;
    do {
      if (*token == TOK_P_LPAREN) ++depth;
      else if (*token == TOK_P_RPAREN) --depth;
      else if (end_token(*token)) return false;
      *token = next_nontrivia(probe);
    } while (depth);
  }
  return true;
}

static bool condition_expression(TokenProbe *probe) {
  Token token = next_nontrivia(probe);
  Token local[16], *open = local;
  size_t depth = 0, capacity = COUNT(local);
  bool value = token == TOK_DIRECTIVE_END, valid = true;
  while (valid) {
    if (token == (value ? TOK_P_QUESTION : TOK_P_LPAREN)) {
      if (depth == capacity) {
        Token *larger = grow_buffer(open, local, &capacity, sizeof(*open));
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

static Token condition_start(TSLexer *lexer) {
  TokenProbe probe;
  init_probe(&probe, lexer, CONDITION, 0);
  bool expression = condition_expression(&probe);
  finish_probe(&probe);
  return expression ? TOK_EXPRESSION_START : TOK_PREPROCESSING_ONLY_START;
}

static Token call_start(TSLexer *lexer, Scanner *state, const bool *valid) {
  bool callee = state->context.previous == CALLEE_OPEN;
  bool split = callee && valid[TOK_SPLIT_CALL_START];
  bool candidate = valid[TOK_CANDIDATE_START];
  bool external = valid[TOK_EXTERNAL_CANDIDATE_START];
  state->context.previous = OTHER_TOKEN;
  Token start = TOK_CALL_START;
  if (
    (split || candidate || external) &&
    (state->group == AFTER_KNOWN_OPEN || inspect_call(lexer, state))
  ) {
    if (split && state->call_form == SPLIT_CALL) start = TOK_SPLIT_CALL_START;
    else if (external) start = TOK_EXTERNAL_CANDIDATE_START;
    else if (candidate && state->call_form == RAW_CALL)
      start = TOK_CANDIDATE_START;
  }
  if (start != TOK_CALL_START && state->split_depth) --state->split_depth;
  if (start == TOK_CANDIDATE_START || start == TOK_EXTERNAL_CANDIDATE_START) {
    state->candidate_depth = 1;
    state->certain_calls = 0;
    state->group_run = (GroupRun){0};
  }
  state->group = ORDINARY;
  return start;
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

static bool identifier_list_ahead(TSLexer *lexer) {
  enum { START = 1, IDENTIFIER = 2, COMMA = 4 };
  IdentifierBranch local[16], *branches = local;
  size_t capacity = COUNT(local);
  uint8_t paths = START;
  bool has_tokens = false, accepted = false;
  TokenProbe probe;
  init_probe(&probe, lexer, CODE, 0);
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
      paths = (paths & (START | COMMA)) ? IDENTIFIER : 0;
    } else if (token == TOK_P_COMMA) {
      has_tokens = true;
      paths = (paths & IDENTIFIER) ? COMMA : 0;
    } else {
      accepted = token == TOK_P_RPAREN &&
        probe.depth == 0 &&
        has_tokens &&
        (paths & (START | IDENTIFIER));
      break;
    }
  }
  if (branches != local) ts_free(branches);
  finish_probe(&probe);
  return accepted;
}

static Token
scan_replacement(Reader *r, Mode *next, Scanner *state, const uint8_t *data) {
  const Mode mode = state->mode;
  Macro *macro = &state->macro;
  uint8_t local[64];
  Word operand = local_word(local, COUNT(local));
  if (spelled_parameters(macro)) r->word = &operand;
  r->definition = macro;
  r->parameter_data = data;
  Token token = scan(r, next);
  if (!trivia_token(token)) {
    if (token == TOK_IDENTIFIER) {
      if (macro_parameter(macro, data, &operand, macro->after_hash))
        token = macro->after_hash ? TOK_STRINGIFIED_PARAMETER
                                  : TOK_MACRO_PARAMETER_REFERENCE;
      if (r->invalid_variadic) token = TOK_INVALID_TOKEN;
    }
    macro->after_hash = token == TOK_P_HASH;
  }
  free_word(&operand);
  r->word = NULL;
  if (
    delimiter(token) &&
    !paired_delimiter(
      r->lexer,
      macro,
      data,
      token,
      state->context.previous == CALLEE_NAME
    )
  )
    return (Token)(TOK_UNPAIRED_LBRACKET + (token - TOK_P_LBRACKET));
  if (token == TOK_P_HASH && r->invalid_hash) return TOK_INVALID_TOKEN;
  if (token == TOK_P_PASTE)
    return mode == REPLACEMENT && has_following_preprocessing_token(r->lexer)
      ? TOK_PASTE_OPERATOR
      : TOK_INVALID_TOKEN;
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

static Token
open_parenthesis(TSLexer *lexer, Scanner *state, const bool *valid) {
  unsigned previous =
    state->context.pragmas ? OTHER_TOKEN : state->context.previous;
  bool operand = (valid[TOK_TYPE_OPEN] || valid[TOK_SHARED_OPEN]) &&
    !valid[TOK_MACRO_OPEN] &&
    !valid[TOK_P_ARROW];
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
    init_probe(&replay, lexer, CODE, 0);
    Strictness strictness = EVERY_BRANCH;
    do {
      rewind_probe(&replay);
      form = read_parentheses(&replay.lexer, state, context, &strictness);
    } while (!form);
    finish_probe(&replay);
  }
  if (identifiers) return TOK_IDENTIFIER_LIST_OPEN;
  if (atomic) return TOK_ATOMIC_OPEN;
  if (operand && form == TYPE_GROUP) return TOK_TYPE_OPEN;
  return operand && form == SHARED_GROUP && valid[TOK_SHARED_OPEN]
    ? TOK_SHARED_OPEN
    : TOK_P_LPAREN;
}

static bool open_form(Token token) {
  return token == TOK_P_LPAREN ||
    token == TOK_ATOMIC_OPEN ||
    token == TOK_IDENTIFIER_LIST_OPEN ||
    token == TOK_TYPE_OPEN ||
    token == TOK_SHARED_OPEN;
}

static void end_callee(Context *context) {
  if (context->previous == CALLEE_NAME) context->previous = OTHER_TOKEN;
}

static void follow_token(Context *context, Token token) {
  if (token == TOK_KW__PRAGMA || token == TOK_MACRO_PRAGMA_KEYWORD) {
    end_callee(context);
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
  bool callee = context->previous == CALLEE_NAME;
  *context = (Context){
    .previous = open_form(token) ? callee ? CALLEE_OPEN : OTHER_OPEN
      : identifier_token(token)  ? CALLEE_NAME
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

static Token call_scope(Scanner *state, const bool *valid) {
  if (valid[TOK_SPLIT_ARGUMENTS]) {
    if (!state->split_depth) {
      state->split_depth = 1;
      return TOK_SPLIT_ARGUMENTS;
    }
    unsigned bit = state->split_depth & 1;
    state->split_depth >>= 1;
    return (Token)(TOK_SAVE_SCOPE_0 + bit);
  }
  for (unsigned bit = 0; bit <= 1; ++bit) {
    Token restore = (Token)(TOK_RESTORE_SCOPE_0 + bit);
    if (valid[restore]) {
      state->split_depth = state->split_depth * 2 + bit;
      return restore;
    }
  }
  return TOKEN_COUNT;
}

static bool read_next_token(Reader *r, Mode mode, Token token) {
  int32_t c = r->after;
  while (blank(c) || c == '\n') {
    if (c == '\n') mode = LINE_START;
    c = logical(r);
  }
  bool complete = token == TOK_P_SEMI || token == TOK_DIRECTIVE_END;
  if (c != '#' && c != '%' && (complete || (c != '/' && c != '_')))
    return complete || c == '(';
  TokenProbe probe;
  init_following_probe(&probe, r, mode);
  Token next = complete ? probe_token(&probe) : next_source_token(&probe);
  while (!complete && section_token(next)) next = next_source_token(&probe);
  finish_probe(&probe);
  return complete || next == TOK_P_LPAREN;
}

static void finish_token(Reader *r, Scanner *state, Token token) {
  if (
    state->group != ORDINARY ||
    token == TOK_LAYOUT ||
    (token != TOK_PP_ENDIF && in_directive(state->mode)) ||
    state->literal.quote ||
    state->transparent_depth ||
    state->candidate_depth
  )
    return;
  bool parenthesis = read_next_token(r, state->mode, token);
  Context *context = &state->context;
  // Recovery cannot skip tokens that change scanner state.
  if (!parenthesis && context->previous == OPERAND_PREFIX && !context->pragmas)
    context->previous = OTHER_TOKEN;
}

static Token start_marker(TSLexer *lexer, Scanner *state, const bool *valid) {
  if (valid[TOK_MACRO_OPEN] && valid[TOK_CANDIDATE_CLOSE]) return TOKEN_COUNT;
  if (state->mode == CONDITION && valid[TOK_EXPRESSION_START])
    return condition_start(lexer);
  if (in_directive(state->mode) || state->candidate_depth) return TOKEN_COUNT;
  if (!valid[TOK_MACRO_OPEN]) {
    Token scope = call_scope(state, valid);
    if (scope != TOKEN_COUNT) return scope;
  }
  if (
    (state->context.previous == CALLEE_OPEN ||
      state->context.previous == OTHER_OPEN) &&
    (valid[TOK_CALL_START] ||
      valid[TOK_CANDIDATE_START] ||
      valid[TOK_EXTERNAL_CANDIDATE_START])
  )
    return call_start(lexer, state, valid);
  return TOKEN_COUNT;
}

static Token group_marker(TSLexer *lexer, Scanner *state, const bool *valid) {
  if (state->group == INITIAL && possible_hash(lexer)) {
    state->group = ORDINARY;
    prepare_group(lexer, state);
    if (state->group != BEFORE_TRANSPARENT) return TOK_LAYOUT;
  }
  const bool section = !valid[TOK_IF_HASH];
  Token marker;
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

static void update_context(Scanner *state, Token token) {
  if (starts_directive(token)) {
    bool branch = token == TOK_BRANCH_HASH && !state->transparent_depth;
    state->outer = branch ? (Context){0} : state->context;
    end_callee(&state->outer);
    state->context = (Context){0};
  } else if (token == TOK_DIRECTIVE_END) {
    state->macro = (Macro){0};
    state->context = state->outer;
    state->outer = (Context){0};
  } else if (state->mode == REPLACEMENT_START) state->context = (Context){0};
  else if (!trivia_token(token)) follow_token(&state->context, token);
}

static void update_lookahead(Scanner *state, Token token) {
  bool directive = starts_directive(token) || token == TOK_DIRECTIVE_END;
  if (directive) state->certain_calls = 0;
  GroupRun *run = &state->group_run;
  if (!run->groups || trivia_token(token) || open_form(token)) return;
  if (token == TOK_P_RPAREN && run->depth) --run->depth;
  else if (!run->depth || directive) *run = (GroupRun){0};
}

static Token scope_token(Scanner *state, Token token) {
  if (state->candidate_depth) {
    if (token == TOK_P_LPAREN) ++state->candidate_depth;
    else if (token == TOK_P_RPAREN && !--state->candidate_depth)
      return TOK_CANDIDATE_CLOSE;
  } else if (state->split_depth) {
    if (open_form(token)) ++state->split_depth;
    else if (token == TOK_P_COMMA && state->split_depth == 1)
      return TOK_SPLIT_COMMA;
    else if (token == TOK_P_RPAREN) --state->split_depth;
  }
  return token;
}

static void update_group(Scanner *state, Mode mode, Token token) {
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
    (token == TOK_COMMENT && !in_directive(mode)) ||
    (token == TOK_LAYOUT && phase == AFTER_TRIVIA)
  )
    state->group = AFTER_TRIVIA;
}

static bool ordinary_callee(Reader *r, const Scanner *state, Token name) {
  TokenProbe probe;
  init_following_probe(&probe, r, state->mode);
  probe.macro_arguments = true;
  Token token;
  do {
    token = next_source_token(&probe);
  } while (section_token(token));
  Readings call;
  init_readings(&call);
  parse_token(&call, name);
  bool ordinary = token == TOK_P_LPAREN &&
    read_call(&probe, &call) &&
    !standard_call(&call.spans[1]);
  finish_readings(&call);
  finish_probe(&probe);
  r->after = '(';
  return ordinary;
}

static Token source_token(
  Reader *r,
  Scanner *state,
  const uint8_t *data,
  const bool *valid
) {
  const Mode mode = state->mode;
  const bool replacement = in_replacement(mode);
  const bool certain = state->certain_calls;
  Mode next = mode;
  Token token =
    replacement ? scan_replacement(r, &next, state, data) : scan(r, &next);
  state->mode = next;
  if (r->candidate && starts_directive(token)) return TOKEN_COUNT;
  if (replacement || r->candidate) {
    if (token == TOK_KW__PRAGMA) token = preprocessing_pragma(r, mode, valid);
    else if (keyword_identifier(token)) token = TOK_IDENTIFIER;
  } else if (token == TOK_LINE_DIGITS && !complete_line(r))
    token = TOK_PP_NUMBER;
  else if (!in_directive(mode)) {
    if (standard_macro(token) && ordinary_callee(r, state, token))
      token = TOK_IDENTIFIER;
    if (token == TOK_P_LPAREN) token = open_parenthesis(r->lexer, state, valid);
    else if (
      token == TOK_KW__ATOMIC &&
      valid[TOK_ATOMIC_QUALIFIER] &&
      !valid[TOK_MACRO_OPEN]
    )
      token = TOK_ATOMIC_QUALIFIER;
  }
  update_context(state, token);
  update_lookahead(state, token);
  if (!in_directive(mode)) token = scope_token(state, token);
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
  if (!certified && !state->certain_calls) state->call_form = PLAIN_CALL;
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
    .shadowed_words = next.macro.shadowed_words,
    .candidate = next.candidate_depth ||
      (next.mode == CONDITION &&
        (valid[TOK_MACRO_PRAGMA_KEYWORD] || next.context.pragmas))
  };
  mark(&reader);
  Token token;
  if (next.number.part) token = number_piece(&reader, next.mode);
  else if (
    next.literal.quote &&
    valid[TOK_LITERAL_TEXT] &&
    lexer->lookahead != '\n' &&
    lexer->lookahead != '\r'
  )
    token = literal_piece(&reader, &next.literal);
  else {
    Token marker = start_marker(lexer, &next, valid);
    if (marker == TOKEN_COUNT) {
      marker = group_marker(lexer, &next, valid);
      if (marker != TOKEN_COUNT && !valid[marker]) return false;
    }
    if (marker != TOKEN_COUNT) {
      storage->state = next;
      lexer->result_symbol = (TSSymbol)marker;
      return true;
    }
    token = source_token(&reader, &next, storage->macro_data, valid);
  }
  if (token == TOKEN_COUNT || !valid[token]) return false;
  if (token == TOK_MACRO_OPEN) {
    next.macro.form = FUNCTION_MACRO;
    inspect_definition(lexer, &next.macro, storage->macro_data);
  }
  if (!next.candidate_depth && next.mode == LINE_START && possible_hash(lexer))
    prepare_group(lexer, &next);
  finish_token(&reader, &next, token);
  storage->state = next;
  lexer->result_symbol = (TSSymbol)token;
  return true;
}
