// Only DuckDB-produced C Data Interface objects cross this boundary. Schema and
// array children borrow the root. Never release a child or retain its buffers.
#define DUCKDB_V2_API_ALLOW_UNSTABLE 1
#include "duckdb/duckdb_v2.h"
#include <stdlib.h>
#include <string.h>

typedef struct {
    duckdb_v2_arrow_result_handle result;
    struct ArrowSchema schema;
    struct ArrowArray batch;
    bool prefetched;
    bool streaming;
    bool finished;
} arrow_reader;

duckdb_v2_arrow_result_handle bloodduck_arrow_result(arrow_reader *r) { return r ? r->result : NULL; }

bool bloodduck_arrow_unfinished(arrow_reader *r) {
    return r && r->streaming && !r->finished;
}

void bloodduck_arrow_close(arrow_reader *r) {
    if (!r) return;
    if (r->batch.release)
        r->batch.release(&r->batch);
    if (r->schema.release)
        r->schema.release(&r->schema);
    duckdb_v2_arrow_result_destroy(&r->result);
    free(r);
}

static int32_t start_reader(arrow_reader *r, int32_t status, arrow_reader **out, idx_t *count,
                            duckdb_v2_error_info_handle *err) {
    // Anything but a SELECT runs to its end here. See init_schema in columns.c.
    DUCKDB_V2_STATEMENT_TYPE type;
    if (!status) status = duckdb_v2_arrow_result_get_statement_type(r->result, &type, err);
    if (!status) r->streaming = (type == DUCKDB_V2_STATEMENT_TYPE_SELECT);
    if (!status && !r->streaming) {
        status = duckdb_v2_arrow_result_fetch_array(r->result, &r->batch, err);
        r->prefetched = true;
        if (!status && !r->batch.release) r->finished = true;
    }
    if (!status) status = duckdb_v2_arrow_result_get_schema(r->result, &r->schema, err);
    const struct ArrowSchema *s = &r->schema;
    if (!status && (!s->release || !s->format || strcmp(s->format, "+s") || s->dictionary ||
                    s->n_children < 0 || (s->n_children && !s->children)))
        status = -2;
    if (status) {
        bloodduck_arrow_close(r);
        return status;
    }
    *out = r;
    *count = r->schema.n_children;
    return 0;
}

int32_t bloodduck_arrow_open(duckdb_v2_connection_handle conn, duckdb_v2_sql_statement_handle stmt,
                             idx_t size, arrow_reader **out, idx_t *count, duckdb_v2_error_info_handle *err) {
    if (!out || !count) return -2;
    arrow_reader *r = calloc(1, sizeof(*r));
    if (!r)
        return -1;
    int32_t status = duckdb_v2_statement_execute_arrow(conn, stmt, NULL, NULL, 0, size, &r->result, err);
    return start_reader(r, status, out, count, err);
}

int32_t bloodduck_arrow_prepared(duckdb_v2_prepared_statement_handle stmt,
                                 const duckdb_v2_value_handle *params, size_t n, idx_t size,
                                 arrow_reader **out, idx_t *count, duckdb_v2_error_info_handle *err) {
    if (!out || !count) return -2;
    arrow_reader *r = calloc(1, sizeof(*r));
    if (!r)
        return -1;
    int32_t status = duckdb_v2_prepared_statement_execute_arrow(stmt, NULL, params, n, size, &r->result, err);
    return start_reader(r, status, out, count, err);
}

int32_t bloodduck_arrow_next(arrow_reader *r, idx_t *rows, duckdb_v2_error_info_handle *err) {
    if (!r || !rows) return -2;
    struct ArrowArray *a = &r->batch;
    *rows = 0;
    // End of stream is signaled by a released array. An empty array with a
    // release callback is still owned and need not be the final batch.
    do {
        if (r->prefetched) {
            r->prefetched = false;
        } else {
            if (a->release)
                a->release(a);
            memset(a, 0, sizeof(*a));
            int32_t status = duckdb_v2_arrow_result_fetch_array(r->result, a, err);
            if (status) {
                r->finished = true;
                return status;
            }
        }
        if (!a->release) {
            r->finished = true;
            return 0;
        }
        if (a->length < 0 || a->offset || a->null_count || a->dictionary ||
            a->n_children != r->schema.n_children || (a->n_children && !a->children))
            return -2;
    } while (!a->length);
    *rows = (idx_t)a->length;
    return 0;
}

// A path starts with the top-level column. UINT64_MAX selects dictionary
// values. DuckDB exports zero-offset arrays. Reject any other layout before
// interpreting the data. The depth bound matches Blood Arrow's schema limit.
static bool arrow_width(const char *p, size_t *width) {
    size_t w = 0;
    if (!*p) return false;
    for (; *p; ++p) {
        if (*p < '0' || *p > '9' || w > (INT32_MAX - (size_t)(*p - '0')) / 10)
            return false;
        w = w * 10 + (*p - '0');
    }
    *width = w;
    return true;
}

static bool arrow_shape(const struct ArrowSchema *s) {
    if (!s || !s->release || !s->format || s->metadata || s->n_children < 0 ||
        (s->n_children && !s->children)) return false;
    const char *fmt = s->format;
    // Arrow StringView/BinaryView ("vu"/"vz") use 3 + k variadic buffers and
    // are not exposed through the fixed 3-buffer view interface.
    if (!strcmp(fmt, "vu") || !strcmp(fmt, "vz")) return false;
    if (s->dictionary)
        return !s->n_children && fmt[0] && !fmt[1] && strchr("cCsSiIlL", fmt[0]);
    if (!strcmp(fmt, "+s")) return true;
    if (!strcmp(fmt, "+l") || !strcmp(fmt, "+L") || !strncmp(fmt, "+w:", 3))
        return s->n_children == 1;
    return s->n_children == 0;
}

static bool arrow_array_matches(const struct ArrowSchema *s, const struct ArrowArray *a) {
    if (!a || !a->release || a->offset || a->length < 0 || (uint64_t)a->length > PTRDIFF_MAX / 16 ||
        a->null_count < -1 || a->null_count > a->length || a->n_children != s->n_children ||
        (a->n_children && !a->children) || !!a->dictionary != !!s->dictionary)
        return false;
    const char *fmt = s->format;
    if (!strcmp(fmt, "n")) return !a->n_buffers;
    int buffers = !strcmp(fmt, "+s") || !strncmp(fmt, "+w:", 3) ? 1 :
                  fmt[0] && !fmt[1] && strchr("uUzZ", fmt[0]) ? 3 : 2;
    return a->n_buffers == buffers && a->buffers && (a->null_count <= 0 || a->buffers[0]);
}

// Validate Arrow offset buffers completely (starts at 0, monotonic non-decreasing,
// bounded by max_end) before exposing buffers to zero-copy visitors.
static bool arrow_offsets_i32_ok(const void *buf, size_t n, int64_t *end_out, bool exact, int64_t limit) {
    if (!buf) return false;
    const uint8_t *p = (const uint8_t *)buf;
    int32_t prev;
    memcpy(&prev, p, 4);
    if (prev != 0) return false;
    for (size_t i = 1; i <= n; ++i) {
        int32_t cur;
        memcpy(&cur, p + i * 4, 4);
        if (cur < prev || (int64_t)cur > limit) return false;
        prev = cur;
    }
    if (exact && (int64_t)prev != limit) return false;
    if (end_out) *end_out = prev;
    return true;
}

static bool arrow_offsets_i64_ok(const void *buf, size_t n, int64_t *end_out, bool exact, int64_t limit) {
    if (!buf) return false;
    const uint8_t *p = (const uint8_t *)buf;
    int64_t prev;
    memcpy(&prev, p, 8);
    if (prev != 0) return false;
    for (size_t i = 1; i <= n; ++i) {
        int64_t cur;
        memcpy(&cur, p + i * 8, 8);
        if (cur < prev || cur > limit) return false;
        prev = cur;
    }
    if (exact && prev != limit) return false;
    if (end_out) *end_out = prev;
    return true;
}

static bool arrow_dict_keys_ok(const struct ArrowSchema *s, const struct ArrowArray *a) {
    if (!a->dictionary || a->dictionary->length < 0) return false;
    size_t n = (size_t)a->length;
    if (!n) return true;
    if (!a->buffers[1]) return false;
    uint64_t dict_len = (uint64_t)a->dictionary->length;
    const uint8_t *valid = (a->null_count != 0 && a->buffers[0]) ? (const uint8_t *)a->buffers[0] : NULL;
    const uint8_t *keys = (const uint8_t *)a->buffers[1];
    char kind = s->format[0];
    for (size_t i = 0; i < n; ++i) {
        if (valid && !((valid[i >> 3] >> (i & 7)) & 1)) continue;
        uint64_t idx = 0;
        switch (kind) {
        case 'c': { int8_t v; memcpy(&v, keys + i, 1); if (v < 0) return false; idx = (uint64_t)v; break; }
        case 'C': { uint8_t v; memcpy(&v, keys + i, 1); idx = v; break; }
        case 's': { int16_t v; memcpy(&v, keys + i * 2, 2); if (v < 0) return false; idx = (uint64_t)v; break; }
        case 'S': { uint16_t v; memcpy(&v, keys + i * 2, 2); idx = v; break; }
        case 'i': { int32_t v; memcpy(&v, keys + i * 4, 4); if (v < 0) return false; idx = (uint64_t)v; break; }
        case 'I': { uint32_t v; memcpy(&v, keys + i * 4, 4); idx = v; break; }
        case 'l': { int64_t v; memcpy(&v, keys + i * 8, 8); if (v < 0) return false; idx = (uint64_t)v; break; }
        case 'L': { uint64_t v; memcpy(&v, keys + i * 8, 8); idx = v; break; }
        default: return false;
        }
        if (idx >= dict_len) return false;
    }
    return true;
}

static bool arrow_child_length(const struct ArrowSchema *s, const struct ArrowArray *parent,
                               const struct ArrowArray *child) {
    if (!strcmp(s->format, "+s")) return parent->length == child->length;
    if (!strncmp(s->format, "+w:", 3)) {
        size_t width;
        return arrow_width(s->format + 3, &width) && width &&
               (uint64_t)parent->length <= PTRDIFF_MAX / width &&
               (uint64_t)child->length == (uint64_t)parent->length * width;
    }
    size_t n = (size_t)parent->length;
    if (!strcmp(s->format, "+l"))
        return arrow_offsets_i32_ok(parent->buffers[1], n, NULL, true, child->length);
    if (!strcmp(s->format, "+L"))
        return arrow_offsets_i64_ok(parent->buffers[1], n, NULL, true, child->length);
    return false;
}

static bool arrow_lookup(arrow_reader *r, const idx_t *path, size_t depth,
                         const struct ArrowSchema **schema, const struct ArrowArray **array) {
    if (!r || !path || !depth || depth > 65 || r->schema.n_children < 0 || !r->schema.children) return false;
    const struct ArrowSchema *s = &r->schema;
    const struct ArrowArray *a = &r->batch;
    if (array && (r->prefetched || !a->release || !a->children || a->offset || a->null_count ||
                  a->dictionary || a->n_children != s->n_children)) return false;
    for (size_t i = 0; i < depth; ++i) {
        idx_t child = path[i];
        bool dictionary = child == UINT64_MAX;
        if (dictionary ? !i || !s->dictionary : child >= (idx_t)s->n_children) return false;
        const struct ArrowSchema *next = dictionary ? s->dictionary : s->children[child];
        if (!arrow_shape(next)) return false;
        if (array) {
            const struct ArrowArray *v = dictionary ? a->dictionary : a->children[child];
            if (!arrow_array_matches(next, v) || (!dictionary && !arrow_child_length(s, a, v))) return false;
            a = v;
        }
        s = next;
    }
    *schema = s;
    if (array) *array = a;
    return true;
}

bool bloodduck_arrow_field(arrow_reader *r, const idx_t *path, size_t depth, idx_t *children,
                           bool *dictionary, bool *ordered, bool *nullable) {
    const struct ArrowSchema *s;
    if (!children || !dictionary || !ordered || !nullable || !arrow_lookup(r, path, depth, &s, NULL))
        return false;
    *children = s->n_children;
    *dictionary = s->dictionary != NULL;
    *ordered = (s->flags & ARROW_FLAG_DICTIONARY_ORDERED) != 0;
    *nullable = (s->flags & ARROW_FLAG_NULLABLE) != 0;
    return true;
}

uint64_t bloodduck_arrow_length(arrow_reader *r, const idx_t *path, size_t depth) {
    const struct ArrowSchema *s;
    const struct ArrowArray *a;
    if (!arrow_lookup(r, path, depth, &s, &a)) return UINT64_MAX;
    return a->length;
}

typedef struct {
    const uint8_t *data[3];
    size_t size[3];
} arrow_buffers;

static bool arrow_data(const struct ArrowSchema *s, const struct ArrowArray *a, arrow_buffers *b) {
    size_t n = (size_t)a->length;
    const char *fmt = s->format;
    if (!strcmp(fmt, "n")) return true;
    if (a->null_count && a->buffers[0]) b->size[0] = (n + 7) / 8;
    if (a->n_buffers == 3) {
        int64_t end = 0;
        if (*fmt == 'u' || *fmt == 'z') {
            if (!arrow_offsets_i32_ok(a->buffers[1], n, &end, false, PTRDIFF_MAX)) return false;
            b->size[1] = 4 * (n + 1);
        } else {
            if (!arrow_offsets_i64_ok(a->buffers[1], n, &end, false, PTRDIFF_MAX)) return false;
            b->size[1] = 8 * (n + 1);
        }
        b->size[2] = (size_t)end;
    } else if (!strcmp(fmt, "+l") || !strcmp(fmt, "+L")) {
        int64_t child_len = (a->n_children == 1 && a->children && a->children[0]) ? a->children[0]->length : -1;
        if (child_len < 0) return false;
        if (fmt[1] == 'l') {
            if (!arrow_offsets_i32_ok(a->buffers[1], n, NULL, true, child_len)) return false;
            b->size[1] = (n + 1) * 4;
        } else {
            if (!arrow_offsets_i64_ok(a->buffers[1], n, NULL, true, child_len)) return false;
            b->size[1] = (n + 1) * 8;
        }
    } else if (!strcmp(fmt, "+s") || !strncmp(fmt, "+w:", 3)) {
        // Only the validity bitmap belongs to these parents.
    } else if (!strcmp(fmt, "b")) {
        b->size[1] = (n + 7) / 8;
    } else if (!strncmp(fmt, "w:", 2)) {
        size_t width;
        if (!arrow_width(fmt + 2, &width) || (width && n > PTRDIFF_MAX / width)) return false;
        b->size[1] = n * width;
    } else if (!strcmp(fmt, "tdD")) {
        b->size[1] = n * 4;
    } else if (!strncmp(fmt, "d:", 2)) {
        const char *width = strrchr(fmt, ',');
        if (!width || width == strchr(fmt, ',')) return false;
        if (!strcmp(width, ",32")) b->size[1] = n * 4;
        else if (!strcmp(width, ",64")) b->size[1] = n * 8;
        else if (!strcmp(width, ",128")) b->size[1] = n * 16;
        else return false;
    } else if (!strncmp(fmt, "ts", 2) || !strcmp(fmt, "ttu") || !strcmp(fmt, "ttn")) {
        b->size[1] = n * 8;
    } else if (fmt[0] && !fmt[1] && strchr("cC", *fmt)) b->size[1] = n;
    else if (fmt[0] && !fmt[1] && strchr("sS", *fmt)) b->size[1] = n * 2;
    else if (fmt[0] && !fmt[1] && strchr("iIf", *fmt)) b->size[1] = n * 4;
    else if (fmt[0] && !fmt[1] && strchr("lLg", *fmt)) b->size[1] = n * 8;
    else return false;
    if (s->dictionary && !arrow_dict_keys_ok(s, a)) return false;
    for (int64_t i = 0; i < a->n_buffers; ++i) {
        if (b->size[i] && !a->buffers[i]) return false;
        b->data[i] = b->size[i] ? a->buffers[i] : NULL;
    }
    return true;
}

// 0=name, 1=format, 2=validity, 3=values or offsets, 4=binary payload.
uint64_t bloodduck_arrow_copy(arrow_reader *r, const idx_t *path, size_t depth, idx_t part,
                              uint8_t *dest, size_t cap) {
    const struct ArrowSchema *s;
    const struct ArrowArray *a;
    if (part > 4 || !arrow_lookup(r, path, depth, &s, part < 2 ? NULL : &a)) return UINT64_MAX;
    const void *data;
    size_t size;
    if (part < 2) {
        data = part ? s->format : s->name;
        size = data ? strlen(data) : 0;
    } else {
        arrow_buffers b = {0};
        if (part - 2 >= (idx_t)a->n_buffers || !arrow_data(s, a, &b)) return UINT64_MAX;
        data = b.data[part - 2];
        size = b.size[part - 2];
    }
    if (size && cap >= size) {
        if (!dest) return UINT64_MAX;
        memcpy(dest, data, size);
    }
    return size;
}

// Only this synchronous helper invokes Blood, on the calling thread. DuckDB
// never receives a callback or context. The slices expire on return.
bool bloodduck_arrow_visit(arrow_reader *r, const idx_t *path, size_t depth,
                           void (*visit)(const uint8_t *, size_t, const uint8_t *, size_t,
                                         const uint8_t *, size_t, void *), void *ctx) {
    const struct ArrowSchema *s;
    const struct ArrowArray *a;
    arrow_buffers b = {0};
    if (!visit || !arrow_lookup(r, path, depth, &s, &a) || !arrow_data(s, a, &b)) return false;
    visit(b.data[0], b.size[0], b.data[1], b.size[1], b.data[2], b.size[2], ctx);
    return true;
}
