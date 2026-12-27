// DuckDB chooses the physical encoding at runtime. Reproduce the documented
// shared-child invalidation deterministically, independent of the query plan.
#include "../pkg/duckdb/src/columns.c"
#include <assert.h>

static struct _duckdb_v2_vector vectors[3];
static int64_t old_data[] = {10, 20, 30};
static const int64_t moved_data[] = {10, 20, 30};
static int64_t child[67] = {[63] = INT64_MIN, [64] = INT64_MAX, [66] = INT64_MAX};
static const duckdb_v2_sel_t selection[] = {66, 64, 63};
static uint64_t validity[] = {UINT64_MAX, UINT64_MAX - 1};
static bool moved, flattened;

DUCKDB_V2_ERROR duckdb_v2_data_chunk_get_vector(duckdb_v2_data_chunk_handle chunk, idx_t index,
                                               duckdb_v2_vector_handle *out, duckdb_v2_error_info_handle *err) {
    (void)chunk;
    (void)err;
    assert(index < 3);
    *out = &vectors[index];
    return DUCKDB_V2_ERROR_NONE;
}

DUCKDB_V2_ERROR duckdb_v2_vector_get_vector_type(duckdb_v2_vector_handle vec, DUCKDB_V2_VECTOR_TYPE *out,
                                                duckdb_v2_error_info_handle *err) {
    (void)err;
    if (vec == &vectors[1]) *out = DUCKDB_V2_VECTOR_TYPE_DICTIONARY;
    else if (vec == &vectors[2] && !flattened) *out = DUCKDB_V2_VECTOR_TYPE_OTHER;
    else *out = DUCKDB_V2_VECTOR_TYPE_FLAT;
    return DUCKDB_V2_ERROR_NONE;
}

DUCKDB_V2_ERROR duckdb_v2_vector_flatten(duckdb_v2_vector_handle vec, duckdb_v2_error_info_handle *err) {
    (void)err;
    assert(vec == &vectors[2]);
    flattened = true;
    return DUCKDB_V2_ERROR_NONE;
}

DUCKDB_V2_ERROR duckdb_v2_vector_get_view(duckdb_v2_vector_handle vec, duckdb_v2_vector_view *out,
                                         duckdb_v2_error_info_handle *err) {
    (void)err;
    if (vec == &vectors[1]) {
        // Materializing this dictionary's child invalidates earlier aliases.
        moved = true;
        old_data[0] = -1000;
        *out = (duckdb_v2_vector_view){child, validity, selection, 3};
    } else {
        assert(vec != &vectors[2] || flattened);
        *out = (duckdb_v2_vector_view){moved ? moved_data : old_data, NULL, NULL, 3};
    }
    return DUCKDB_V2_ERROR_NONE;
}

int main(void) {
    column columns[3] = {0};
    for (size_t i = 0; i < 3; ++i) columns[i].type = DUCKDB_V2_LOGICAL_TYPE_ID_BIGINT;
    batch b = {.width = 3, .length = 3, .columns = columns};
    assert(init_views(&b, b.length, NULL) == 0);
    int64_t total = 0;
    assert(bloodduck_sum(&b, 0, &total) == 0 && total == 60);
    assert(bloodduck_sum(&b, 2, &total) == 0 && total == 60);

    // Logical rows can address a larger child. Mask bits 63 and 64 belong
    // to different words. A failed copy must leave the destination intact.
    int64_t dest[] = {11, 22, 33};
    assert(bloodduck_read(&b, 1, 1, &total, NULL, NULL) == 0);
    assert(bloodduck_sum(&b, 1, &total) == 0 && total == -1);
    assert(bloodduck_copy_i64(&b, 1, dest, 3) == -3);
    assert(dest[0] == 11 && dest[1] == 22 && dest[2] == 33);
    validity[1] = UINT64_MAX;
    assert(bloodduck_copy_i64(&b, 1, dest, 3) == 0);
    assert(dest[0] == INT64_MAX && dest[1] == INT64_MAX && dest[2] == INT64_MIN);
    // The intermediate sum exceeds INT64_MAX, but the final sum fits.
    assert(bloodduck_sum(&b, 1, &total) == 0 && total == INT64_MAX - 1);
    child[63] = 0;
    assert(bloodduck_sum(&b, 1, &total) == -2);
    child[64] = child[66] = INT64_MIN;
    assert(bloodduck_sum(&b, 1, &total) == -2);
    assert(init_views(&b, 4, NULL) == -4);

    // Bounds & NULL guards on bloodduck_name and bloodduck_copy_bytes.
    uint8_t scratch[16] = {0};
    assert(bloodduck_name(NULL, 0, scratch, sizeof(scratch)) == 0);
    assert(bloodduck_name(&b, 3, scratch, sizeof(scratch)) == 0);
    columns[0].name = (duckdb_v2_identifier_t){"abc", 3};
    assert(bloodduck_name(&b, 0, NULL, sizeof(scratch)) == 3);
    assert(bloodduck_name(&b, 0, scratch, sizeof(scratch)) == 3 && !memcmp(scratch, "abc", 3));
    bloodduck_copy_bytes(NULL, 0, 0, scratch, 3);
    bloodduck_copy_bytes(&b, 3, 0, scratch, 3);
    bloodduck_copy_bytes(&b, 0, 0, scratch, 3); // BIGINT column is ignored safely

    // CONSTANT vector O(1) sum & copy_i64, plus 64-bit word validity sweeps.
    int64_t constant_val = 7;
    duckdb_v2_sel_t zero_sel = 0;
    column extra_cols[2] = {0};
    extra_cols[0].type = DUCKDB_V2_LOGICAL_TYPE_ID_BIGINT;
    extra_cols[0].encoding = DUCKDB_V2_VECTOR_TYPE_CONSTANT;
    extra_cols[0].view = (duckdb_v2_vector_view){&constant_val, NULL, &zero_sel, 100};
    int64_t flat_vals[130];
    for (int i = 0; i < 130; ++i) flat_vals[i] = 1;
    uint64_t flat_mask[3] = {UINT64_MAX, UINT64_MAX ^ (UINT64_C(1) << 1), 0x3u}; // row 65 is NULL
    extra_cols[1].type = DUCKDB_V2_LOGICAL_TYPE_ID_BIGINT;
    extra_cols[1].encoding = DUCKDB_V2_VECTOR_TYPE_FLAT;
    extra_cols[1].view = (duckdb_v2_vector_view){flat_vals, flat_mask, NULL, 130};
    batch b2 = {.width = 2, .length = 100, .columns = extra_cols};
    assert(bloodduck_sum(&b2, 0, &total) == 0 && total == 700);
    int64_t out100[100] = {0};
    assert(bloodduck_copy_i64(&b2, 0, out100, 100) == 0 && out100[0] == 7 && out100[99] == 7);
    b2.length = 130;
    assert(bloodduck_sum(&b2, 1, &total) == 0 && total == 129);
    int64_t out130[130] = {0};
    assert(bloodduck_copy_i64(&b2, 1, out130, 130) == -3);
    flat_mask[1] = UINT64_MAX;
    assert(bloodduck_copy_i64(&b2, 1, out130, 130) == 0 && out130[65] == 1 && out130[129] == 1);
    return 0;
}
