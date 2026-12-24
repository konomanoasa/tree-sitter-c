#ifndef TREE_SITTER_C_SOURCE_H
#define TREE_SITTER_C_SOURCE_H

#include "tree_sitter/parser.h"

enum { END = -1, JOIN = -2 };

// Offsets count physical scalars from the start of this scan.
typedef struct {
  TSLexer *lexer;
  uint32_t position, end, cut;
  char pending;
  enum { EMIT, PROBE, PREVIEW } mode;
  bool decode_failure, divided;
} Source;

static inline int32_t current(const Source *s) {
  return s->lexer->eof(s->lexer) ? END : s->lexer->lookahead;
}

static inline void consume(Source *s) {
  s->lexer->advance(s->lexer, false);
  ++s->position;
}

static inline uint32_t source_position(const Source *s) {
  return s->position - (s->pending == '?');
}

// Keep the native mark before the first join and at the start of a preview.
static inline void source_mark(Source *s) {
  s->end = source_position(s);
  if (s->end != s->position) s->divided = true;
  if (!s->divided) {
    s->cut = s->end;
    if (s->mode != PREVIEW) s->lexer->mark_end(s->lexer);
  }
}

static inline int32_t trigraph(int32_t c) {
  static const char marks[] = "=/'()!<>-", characters[] = "#\\^[]|{}~";
  for (size_t i = 0; marks[i]; ++i) {
    if (c == marks[i]) return characters[i];
  }
  return END;
}

static inline int32_t source_scalar(Source *s) {
  int32_t c = current(s);
  if (c == END) return END;
  consume(s);
  if (c < 0xd800 || c > 0xdfff) return c;
  if (c > 0xdbff || current(s) < 0xdc00 || current(s) > 0xdfff) {
    s->decode_failure = true;
    return END;
  }
  c = 0x10000 + ((c - 0xd800) << 10) + current(s) - 0xdc00;
  s->lexer->advance(s->lexer, false);
  return c;
}

static inline int32_t source_character(Source *s, bool mark_question) {
  int32_t c = s->pending ? s->pending : source_scalar(s);
  s->pending = 0;
  if (c == '\r') {
    if (current(s) == '\n') consume(s);
    return '\n';
  }
  if (c != '?' || current(s) != '?') return c;
  if (mark_question) source_mark(s);
  consume(s);
  int32_t replacement = trigraph(current(s));
  if (replacement == END) {
    s->pending = '?';
    return '?';
  }
  consume(s);
  return replacement;
}

static inline bool horizontal(int32_t c) {
  return c == ' ' || c == '\t' || c == '\v' || c == '\f';
}

static inline bool newline(int32_t c) {
  return c == '\n' || c == '\r';
}

static inline bool consume_splice_newline(Source *s, bool mark_backslash) {
  int32_t c = current(s);
  bool has_space = horizontal(c);
  if (has_space) {
    if (mark_backslash) source_mark(s);
    do {
      consume(s);
      c = current(s);
    } while (horizontal(c));
  }
  if (!newline(c)) {
    if (has_space) s->pending = ' ';
    return false;
  }
  consume(s);
  if (current(s) == (c == '\r' ? '\n' : '\r')) consume(s);
  return true;
}

static inline int32_t source_event(Source *s, bool first) {
  int32_t c = source_character(s, first);
  if (c != '\\') return c;
  if (first && newline(current(s))) source_mark(s);
  if (!consume_splice_newline(s, first)) return c;
  if (s->mode != PROBE) s->divided = true;
  return JOIN;
}

#endif
