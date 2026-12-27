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

typedef struct {
    const void *expected[3];
    size_t size[3];
    int calls;
} visitor_check;

static void visit(const uint8_t *valid, size_t nv, const uint8_t *values, size_t n,
                  const uint8_t *data, size_t nd, void *ctx) {
    visitor_check *check = ctx;
    assert(valid == check->expected[0] && nv == check->size[0]);
    assert(values == check->expected[1] && n == check->size[1]);
    assert(data == check->expected[2] && nd == check->size[2]);
    ++check->calls;
}

// Schema and array have the same shape, but each child has its own length.
// No releases are allowed on the column, child or dictionary.
static void nested_layout(arrow_reader *r, struct ArrowSchema *strings, struct ArrowArray *labels) {
    uint8_t valid = 5;
    uint8_t indices[] = {1, 0, 1};
    const void *dict_buffers[] = {&valid, indices};
    struct ArrowSchema keys = {.format = "C", .flags = ARROW_FLAG_DICTIONARY_ORDERED,
                               .dictionary = strings, .release = release_schema};
    struct ArrowArray dict = {.length = 3, .null_count = 1, .n_buffers = 2, .buffers = dict_buffers,
                              .dictionary = labels, .release = release_array};
    int64_t starts[] = {0, 2, 3};
    const void *list_buffers[] = {NULL, starts};
    struct ArrowSchema *child = &keys;
    struct ArrowArray *items = &dict;
    struct ArrowSchema list = {.format = "+L", .n_children = 1, .children = &child, .release = release_schema};
    struct ArrowArray data = {.length = 2, .n_children = 1, .children = &items,
                              .n_buffers = 2, .buffers = list_buffers, .release = release_array};
    r->schema.children[0] = &list;
    r->batch.children[0] = &data;
    idx_t path[] = {0, 0, UINT64_MAX, 0};
    idx_t children;
    bool dictionary, ordered, nullable;
    assert(bloodduck_arrow_field(r, path, 1, &children, &dictionary, &ordered, &nullable));
    assert(children == 1 && !dictionary && !ordered && !nullable);
    assert(bloodduck_arrow_field(r, path, 2, &children, &dictionary, &ordered, &nullable));
    assert(!children && dictionary && ordered && !nullable);
    keys.flags |= ARROW_FLAG_NULLABLE;
    assert(bloodduck_arrow_field(r, path, 2, &children, &dictionary, &ordered, &nullable));
    assert(nullable);
    keys.flags &= ~ARROW_FLAG_NULLABLE;
    assert(bloodduck_arrow_length(r, path, 1) == 2 && bloodduck_arrow_length(r, path, 2) == 3);
    assert(bloodduck_arrow_length(r, path, 3) == 2 && bloodduck_arrow_length(r, path, 4) == UINT64_MAX);
    assert(bloodduck_arrow_length(r, NULL, 0) == UINT64_MAX);
    assert(bloodduck_arrow_length(r, path, 66) == UINT64_MAX);
    assert(bloodduck_arrow_length(r, path + 2, 1) == UINT64_MAX);
    visitor_check check = {.expected = {&valid, indices, NULL}, .size = {1, 3, 0}};
    assert(bloodduck_arrow_visit(r, path, 2, visit, &check) && check.calls == 1);
    visitor_check text = {.expected = {NULL, buffers[1], buffers[2]}, .size = {0, 12, 3}};
    assert(bloodduck_arrow_visit(r, path, 3, visit, &text) && text.calls == 1);
    visitor_check parent = {.expected = {NULL, starts, NULL}, .size = {0, 24, 0}};
    assert(bloodduck_arrow_visit(r, path, 1, visit, &parent) && parent.calls == 1);
    assert(!bloodduck_arrow_visit(r, path, 3, NULL, NULL));

    starts[2] = -1;
    assert(!bloodduck_arrow_visit(r, path, 2, visit, &check));
    starts[2] = 4;
    assert(bloodduck_arrow_length(r, path, 2) == UINT64_MAX);
    // Non-zero first offset and non-monotonic interior offset must be rejected.
    starts[0] = 1; starts[2] = 3;
    assert(!bloodduck_arrow_visit(r, path, 1, visit, &parent));
    assert(!bloodduck_arrow_visit(r, path, 2, visit, &check));
    starts[0] = 0; starts[1] = 4; starts[2] = 3;
    assert(!bloodduck_arrow_visit(r, path, 1, visit, &parent));
    assert(!bloodduck_arrow_visit(r, path, 2, visit, &check));
    starts[1] = 2; starts[2] = 3;
    // Out-of-bounds dictionary key on a valid row must be rejected; null row is ignored.
    indices[0] = 2; // valid bit 0 is set, dict len is 2 -> OOB!
    assert(!bloodduck_arrow_visit(r, path, 2, visit, &check));
    indices[0] = 1;
    indices[1] = 99; // valid bit 1 is 0 (NULL) -> ignored!
    assert(bloodduck_arrow_visit(r, path, 2, visit, &check) && check.calls == 2);
    indices[1] = 0;
    dict.dictionary = NULL;
    assert(!bloodduck_arrow_visit(r, path, 2, visit, &check));
    dict.dictionary = labels;
    keys.format = "u";
    assert(!bloodduck_arrow_field(r, path, 2, &children, &dictionary, &ordered, &nullable));
    keys.format = "C";
    dict.n_buffers = 3;
    assert(!bloodduck_arrow_visit(r, path, 2, visit, &check));
    dict.n_buffers = 2;
    dict.null_count = 4;
    assert(!bloodduck_arrow_visit(r, path, 2, visit, &check));
    dict.null_count = 1;
    dict_buffers[1] = NULL;
    assert(!bloodduck_arrow_visit(r, path, 2, visit, &check));
    dict_buffers[1] = indices;
    assert(check.calls == 2);

    list.format = "+s";
    data.n_buffers = 1;
    assert(bloodduck_arrow_length(r, path, 2) == UINT64_MAX);
    dict.length = 2;
    assert(bloodduck_arrow_length(r, path, 2) == 2);
    list.format = "+w:2";
    assert(bloodduck_arrow_length(r, path, 2) == UINT64_MAX);
    dict.length = 4;
    assert(bloodduck_arrow_length(r, path, 2) == 4);
    list.format = "+w:2147483648";
    assert(bloodduck_arrow_length(r, path, 2) == UINT64_MAX);
    list.format = "+w:0";
    assert(bloodduck_arrow_length(r, path, 2) == UINT64_MAX);
    list.format = "+w:x";
    assert(bloodduck_arrow_length(r, path, 2) == UINT64_MAX);
    list.n_children = 2;
    assert(!bloodduck_arrow_field(r, path, 1, &children, &dictionary, &ordered, &nullable));
    assert(releases == 1);
    r->schema.children[0] = strings;
    r->batch.children[0] = labels;
}

int main(void) {
    struct ArrowSchema field = {.name = "txt", .format = "u", .release = release_schema};
    struct ArrowSchema *fields[] = {&field};
    struct ArrowArray data = {.length = 2, .n_buffers = 3, .buffers = buffers, .release = release_array};
    arrays[0] = &data;
    arrow_reader r = {.schema = {.format = "+s", .n_children = 1, .children = fields}};
    uint8_t dst[3] = {0};
    idx_t n = 0;
    assert(bloodduck_arrow_copy(&r, (idx_t[]){0}, 1, 4, NULL, 0) == UINT64_MAX);
    assert(bloodduck_arrow_next(&r, &n, NULL) == 0 && n == 2);
    assert(fetches == 2 && releases == 1);
    assert(bloodduck_arrow_copy(&r, (idx_t[]){0}, 1, 4, dst, 2) == 3 && !dst[0]);
    assert(bloodduck_arrow_copy(&r, (idx_t[]){0}, 1, 4, dst, 3) == 3 && !memcmp(dst, "abc", 3));
    assert(bloodduck_arrow_copy(&r, (idx_t[]){1}, 1, 0, NULL, 0) == UINT64_MAX);
    assert(bloodduck_arrow_copy(&r, (idx_t[]){0}, 1, 5, NULL, 0) == UINT64_MAX);

    nested_layout(&r, &field, &data);
    const idx_t path[] = {0};
    visitor_check check = {.expected = {NULL, offsets, buffers[2]}, .size = {0, 12, 3}};
    assert(bloodduck_arrow_visit(&r, path, 1, visit, &check) && check.calls == 1);
    data.null_count = -1; // Unknown count and no bitmap means all-valid.
    assert(bloodduck_arrow_visit(&r, path, 1, visit, &check) && check.calls == 2);
    data.null_count = 0;
    field.format = "n";
    data.n_buffers = 0;
    data.buffers = NULL;
    visitor_check empty = {0};
    assert(bloodduck_arrow_visit(&r, path, 1, visit, &empty) && empty.calls == 1);
    field.format = "w:4";
    data.n_buffers = 2;
    data.buffers = buffers;
    assert(bloodduck_arrow_copy(&r, path, 1, 3, NULL, 0) == 8);
    field.format = "u";
    data.n_buffers = 3;
    offsets[2] = -1;
    assert(bloodduck_arrow_copy(&r, (idx_t[]){0}, 1, 4, NULL, 0) == UINT64_MAX);
    offsets[0] = 1; offsets[2] = 3;
    assert(bloodduck_arrow_copy(&r, (idx_t[]){0}, 1, 4, NULL, 0) == UINT64_MAX);
    offsets[0] = 0; offsets[1] = 3; offsets[2] = 2;
    assert(bloodduck_arrow_copy(&r, (idx_t[]){0}, 1, 4, NULL, 0) == UINT64_MAX);
    offsets[1] = 1; offsets[2] = 3;
    // Arrow StringView/BinaryView formats (vu/vz) must be rejected cleanly.
    field.format = "vu";
    assert(bloodduck_arrow_copy(&r, (idx_t[]){0}, 1, 1, NULL, 0) == UINT64_MAX);
    field.format = "vz";
    assert(bloodduck_arrow_copy(&r, (idx_t[]){0}, 1, 1, NULL, 0) == UINT64_MAX);
    field.format = "u";
    data.offset = 1;
    assert(bloodduck_arrow_copy(&r, (idx_t[]){0}, 1, 3, NULL, 0) == UINT64_MAX);
    data.offset = 0;
    data.null_count = 1;
    assert(bloodduck_arrow_copy(&r, (idx_t[]){0}, 1, 2, NULL, 0) == UINT64_MAX);
    data.null_count = 0;
    data.n_buffers = -1;
    assert(bloodduck_arrow_copy(&r, (idx_t[]){0}, 1, 4, NULL, 0) == UINT64_MAX);
    data.n_buffers = 3;
    data.length = r.batch.length = INT64_MAX;
    assert(bloodduck_arrow_copy(&r, (idx_t[]){0}, 1, 4, NULL, 0) == UINT64_MAX);
    data.length = r.batch.length = 2;
    field.metadata = "extension";
    assert(bloodduck_arrow_copy(&r, (idx_t[]){0}, 1, 1, NULL, 0) == UINT64_MAX);
    field.metadata = NULL;
    field.format = "d:38,0";
    assert(bloodduck_arrow_copy(&r, (idx_t[]){0}, 1, 3, NULL, 0) == UINT64_MAX);
    arrays[0] = NULL;
    assert(bloodduck_arrow_copy(&r, (idx_t[]){0}, 1, 2, NULL, 0) == UINT64_MAX);

    assert(bloodduck_arrow_next(&r, &n, NULL) == 0 && n == 0);
    assert(releases == 2 && fetches == 3);
    assert(!bloodduck_arrow_visit(&r, path, 1, visit, &check) && check.calls == 2);
    return 0;
}
