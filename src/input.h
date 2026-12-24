#ifndef TREE_SITTER_C_INPUT_H
#define TREE_SITTER_C_INPUT_H

#include "source.h"
#include "tokens.h"
#include "tree_sitter/alloc.h"
#include <string.h>

#define COUNT(array) (sizeof(array) / sizeof((array)[0]))

typedef struct {
  Source source;
  struct NumberCursor *number;
  char *continuation;
  bool name_escape;
  char name_prefix;
  uint32_t name_rest;
  int32_t after;
} Reader;

static inline int32_t raw(Reader *r) {
  return current(&r->source);
}

static inline void advance(Reader *r) {
  consume(&r->source);
}

static inline void mark(Reader *r) {
  source_mark(&r->source);
  r->after = 0;
}

static inline int32_t event(Reader *r) {
  return source_event(&r->source, true);
}

static inline int32_t logical(Reader *r) {
  int32_t c;
  do {
    c = source_event(&r->source, false);
  } while (c == JOIN);
  return r->after = c;
}

static inline enum Token source_piece(TSLexer *lexer, uint32_t *remaining) {
  Source s = {.lexer = lexer};
  int32_t c = current(&s);
  if (c == '?' || c == '\\') c = source_event(&s, true);
  if (c == END || s.decode_failure) return TOKEN_COUNT;
  if (c != JOIN && !s.pending) {
    while (
      s.position < *remaining && current(&s) != '?' && current(&s) != '\\'
    ) {
      if (source_scalar(&s) == END) return TOKEN_COUNT;
    }
    source_mark(&s);
  }
  if (!s.cut || s.cut > *remaining) return TOKEN_COUNT;
  *remaining -= s.cut;
  return c == JOIN ? TOK_INNER_JOIN : TOK_SOURCE_TEXT;
}

static inline void *
grow_buffer(void *data, void *local, size_t *capacity, size_t item_size) {
  if (*capacity > SIZE_MAX / item_size / 2) return NULL;
  const size_t next = *capacity * 2;
  void *larger = ts_calloc(next, item_size);
  if (!larger) return NULL;
  memcpy(larger, data, *capacity * item_size);
  if (data != local) ts_free(data);
  *capacity = next;
  return larger;
}

typedef struct {
  TSLexer lexer;
  TSLexer *source;
  int32_t local[32];
  int32_t *data;
  size_t capacity, length, position, mark;
  bool failed;
} Lookahead;

static bool probe_eof(const TSLexer *lexer) {
  const Lookahead *p = (const Lookahead *)lexer;
  return p->failed || (p->position == p->length && p->source->eof(p->source));
}

static void probe_seek(Lookahead *p, size_t position) {
  p->position = position;
  p->lexer.lookahead =
    position < p->length ? p->data[position] : p->source->lookahead;
}

static void probe_advance(TSLexer *lexer, bool skip) {
  Lookahead *p = (Lookahead *)lexer;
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
  Lookahead *p = (Lookahead *)lexer;
  if (p->position == p->length) p->position = p->length = 0;
  p->mark = p->position;
}

static inline void init_lookahead(Lookahead *probe, TSLexer *lexer) {
  *probe = (Lookahead){
    .lexer =
      {.lookahead = lexer->lookahead,
        .advance = probe_advance,
        .mark_end = probe_mark,
        .eof = probe_eof},
    .source = lexer,
    .data = probe->local,
    .capacity = COUNT(probe->local),
  };
}

static inline void free_lookahead(Lookahead *p) {
  if (p->data != p->local) ts_free(p->data);
}

#endif
