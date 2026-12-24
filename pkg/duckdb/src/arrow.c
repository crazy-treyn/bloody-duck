// Only DuckDB-produced C Data Interface objects cross this boundary. We never
// import caller pointers. Copy each column buffer while its parent is alive.
#define DUCKDB_V2_API_ALLOW_UNSTABLE 1
#include "duckdb/duckdb_v2.h"
#include <stdlib.h>
#include <string.h>

typedef struct {
    duckdb_v2_arrow_result_handle result;
    struct ArrowSchema schema;
    struct ArrowArray batch;
    bool prefetched;
} arrow_reader;

void bloodduck_arrow_close(arrow_reader *r) {
    if (r->batch.release)
        r->batch.release(&r->batch);
    if (r->schema.release)
        r->schema.release(&r->schema);
    duckdb_v2_arrow_result_destroy(&r->result);
    free(r);
}

static int32_t start_reader(arrow_reader *r, int32_t status, arrow_reader **out, idx_t *count,
                            duckdb_v2_error_info_handle *err) {
    if (!status) {
        status = duckdb_v2_arrow_result_get_schema(r->result, &r->schema, err);
        // Expanding statements bind their schema on the first fetch.
        if (status == DUCKDB_V2_ERROR_INPUT_METADATA_DEFERRED) {
            if (err && *err) duckdb_v2_error_info_destroy(err);
            status = duckdb_v2_arrow_result_fetch_array(r->result, &r->batch, err);
            if (!status) {
                r->prefetched = true;
                status = duckdb_v2_arrow_result_get_schema(r->result, &r->schema, err);
            }
        }
    }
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
    arrow_reader *r = calloc(1, sizeof(*r));
    if (!r)
        return -1;
    int32_t status = duckdb_v2_statement_execute_arrow(conn, stmt, NULL, NULL, 0, size, &r->result, err);
    return start_reader(r, status, out, count, err);
}

int32_t bloodduck_arrow_prepared(duckdb_v2_prepared_statement_handle stmt,
                                 const duckdb_v2_value_handle *params, size_t n, idx_t size,
                                 arrow_reader **out, idx_t *count, duckdb_v2_error_info_handle *err) {
    arrow_reader *r = calloc(1, sizeof(*r));
    if (!r)
        return -1;
    int32_t status = duckdb_v2_prepared_statement_execute_arrow(stmt, NULL, params, n, size, &r->result, err);
    return start_reader(r, status, out, count, err);
}

int32_t bloodduck_arrow_next(arrow_reader *r, idx_t *rows, duckdb_v2_error_info_handle *err) {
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
            if (status) return status;
        }
        if (!a->release) return 0;
        if (a->length < 0 || a->offset || a->null_count || a->dictionary ||
            a->n_children != r->schema.n_children || (a->n_children && !a->children))
            return -2;
    } while (!a->length);
    *rows = (idx_t)a->length;
    return 0;
}

// 0=name, 1=format, 2=validity, 3=values or offsets, 4=binary payload.
// A zero-capacity call measures the buffer. UINT64_MAX signals a rejected layout.
uint64_t bloodduck_arrow_copy(arrow_reader *r, idx_t col, idx_t part, uint8_t *dest, size_t cap) {
    if (r->schema.n_children < 0 || col >= (idx_t)r->schema.n_children || !r->schema.children)
        return UINT64_MAX;
    const struct ArrowSchema *s = r->schema.children[col];
    if (!s || !s->release || !s->format || s->dictionary || s->n_children || s->metadata)
        return UINT64_MAX;
    const char *fmt = s->format;
    const void *data = NULL;
    size_t size = 0;
    if (part < 2) {
        data = part ? fmt : s->name;
        size = data ? strlen(data) : 0;
    } else {
        if (r->prefetched || !r->batch.release || !r->batch.children || r->batch.offset || r->batch.n_children != r->schema.n_children)
            return UINT64_MAX;
        const struct ArrowArray *a = r->batch.children[col];
        // 16 bytes is the widest supported element. This bound also covers
        // the n+1 offsets used by variable-length columns.
        if (!a || !a->release || a->offset || a->length != r->batch.length || a->length < 0 ||
            (uint64_t)a->length > SIZE_MAX / 16 || a->null_count < -1 || a->null_count > a->length ||
            a->dictionary || a->n_children || !a->buffers || a->n_buffers < 0 || part > 4 ||
            part - 2 >= (idx_t)a->n_buffers)
            return UINT64_MAX;
        size_t n = a->length;
        data = a->buffers[part - 2];
        if (part == 2) {
            if (!a->null_count)
                return 0;
            size = (n + 7) / 8;
        } else if (part == 4) {
            if (!a->buffers[1])
                return UINT64_MAX;
            if (!strcmp(fmt, "u") || !strcmp(fmt, "z")) {
                int32_t end;
                memcpy(&end, (const uint8_t *)a->buffers[1] + 4 * n, 4);
                if (end < 0)
                    return UINT64_MAX;
                size = end;
            } else if (!strcmp(fmt, "U") || !strcmp(fmt, "Z")) {
                int64_t end;
                memcpy(&end, (const uint8_t *)a->buffers[1] + 8 * n, 8);
                if (end < 0)
                    return UINT64_MAX;
                size = end;
            } else
                return UINT64_MAX;
        } else if (!strcmp(fmt, "b"))
            size = (n + 7) / 8;
        else if (!strcmp(fmt, "u") || !strcmp(fmt, "z"))
            size = 4 * (n + 1);
        else if (!strcmp(fmt, "U") || !strcmp(fmt, "Z"))
            size = 8 * (n + 1);
        else if (!strcmp(fmt, "tdD"))
            size = 4 * n;
        else if (!strncmp(fmt, "d:", 2)) {
            const char *width = strrchr(fmt, ',');
            if (!width || width == strchr(fmt, ','))
                return UINT64_MAX;
            if (!strcmp(width, ",32"))
                size = 4 * n;
            else if (!strcmp(width, ",64"))
                size = 8 * n;
            else if (!strcmp(width, ",128"))
                size = 16 * n;
            else
                return UINT64_MAX;
        } else if (!strncmp(fmt, "ts", 2) || !strcmp(fmt, "ttu") || !strcmp(fmt, "ttn"))
            size = 8 * n;
        else if (fmt[0] && !fmt[1] && strchr("cC", fmt[0]))
            size = n;
        else if (fmt[0] && !fmt[1] && strchr("sS", fmt[0]))
            size = 2 * n;
        else if (fmt[0] && !fmt[1] && strchr("iIf", fmt[0]))
            size = 4 * n;
        else if (fmt[0] && !fmt[1] && strchr("lLg", fmt[0]))
            size = 8 * n;
        else
            return UINT64_MAX;
    }
    if (size && !data)
        return UINT64_MAX;
    if (size && cap >= size)
        memcpy(dest, data, size);
    return size;
}
