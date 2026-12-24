// Deliberately vary Arrow C Data Interface metadata which a normal DuckDB
// query never produces. The only objects released here are the parent arrays.
#include "../pkg/duckdb/src/arrow.c"
#include <assert.h>

static int fetches, releases;
static int32_t offsets[] = {0, 1, 3};
static const void *buffers[] = {NULL, offsets, "abc"};
static struct ArrowArray *arrays[1];

static void release_array(struct ArrowArray *a) {
    assert(a && a->release && a != arrays[0]);
    a->release = NULL;
    ++releases;
}

static void release_schema(struct ArrowSchema *s) {
    // Schema children belong to the parent.
    (void)s;
    assert(false);
}

DUCKDB_V2_ERROR duckdb_v2_arrow_result_fetch_array(duckdb_v2_arrow_result_handle result, struct ArrowArray *out,
                                                   duckdb_v2_error_info_handle *err) {
    (void)result;
    (void)err;
    assert(!out->release);
    ++fetches;
    if (fetches <= 2) {
        *out = (struct ArrowArray){.length = fetches == 1 ? 0 : 2, .n_children = 1,
                                   .children = arrays, .release = release_array};
    }
    return DUCKDB_V2_ERROR_NONE;
}

int main(void) {
    struct ArrowSchema field = {.name = "txt", .format = "u", .release = release_schema};
    struct ArrowSchema *fields[] = {&field};
    struct ArrowArray data = {.length = 2, .n_buffers = 3, .buffers = buffers, .release = release_array};
    arrays[0] = &data;
    arrow_reader r = {.schema = {.format = "+s", .n_children = 1, .children = fields}};
    uint8_t dst[3] = {0};
    idx_t n = 0;
    assert(bloodduck_arrow_copy(&r, 0, 4, NULL, 0) == UINT64_MAX);
    assert(bloodduck_arrow_next(&r, &n, NULL) == 0 && n == 2);
    assert(fetches == 2 && releases == 1);
    assert(bloodduck_arrow_copy(&r, 0, 4, dst, 2) == 3 && !dst[0]);
    assert(bloodduck_arrow_copy(&r, 0, 4, dst, 3) == 3 && !memcmp(dst, "abc", 3));
    assert(bloodduck_arrow_copy(&r, 1, 0, NULL, 0) == UINT64_MAX);
    assert(bloodduck_arrow_copy(&r, 0, 5, NULL, 0) == UINT64_MAX);

    offsets[2] = -1;
    assert(bloodduck_arrow_copy(&r, 0, 4, NULL, 0) == UINT64_MAX);
    offsets[2] = 3;
    data.offset = 1;
    assert(bloodduck_arrow_copy(&r, 0, 3, NULL, 0) == UINT64_MAX);
    data.offset = 0;
    data.null_count = 1;
    assert(bloodduck_arrow_copy(&r, 0, 2, NULL, 0) == UINT64_MAX);
    data.null_count = 0;
    data.n_buffers = -1;
    assert(bloodduck_arrow_copy(&r, 0, 4, NULL, 0) == UINT64_MAX);
    data.n_buffers = 3;
    data.length = r.batch.length = INT64_MAX;
    assert(bloodduck_arrow_copy(&r, 0, 4, NULL, 0) == UINT64_MAX);
    data.length = r.batch.length = 2;
    field.metadata = "extension";
    assert(bloodduck_arrow_copy(&r, 0, 1, NULL, 0) == UINT64_MAX);
    field.metadata = NULL;
    field.format = "d:38,0";
    assert(bloodduck_arrow_copy(&r, 0, 3, NULL, 0) == UINT64_MAX);
    arrays[0] = NULL;
    assert(bloodduck_arrow_copy(&r, 0, 2, NULL, 0) == UINT64_MAX);

    assert(bloodduck_arrow_next(&r, &n, NULL) == 0 && n == 0);
    assert(releases == 2 && fetches == 3);
    return 0;
}
