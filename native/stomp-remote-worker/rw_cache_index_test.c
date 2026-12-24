#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "rw_cache.c"

/* The index test never loads or frees a response body. */
void rw_fetch_result_free(rw_fetch_result *res) {
	(void)res;
}

int main(void) {
	char keys[2048][65];
	for (size_t i = 0; i < 2048; i++) {
		snprintf(keys[i], sizeof(keys[i]), "%064zx", (i * 1543u) % 2048u);
	}

	for (size_t i = 0; i < 2048; i++) {
		cache_index_upsert_locked(keys[i], i + 1, (int64_t)i);
	}
	assert(g_entry_count == 2048);
	for (size_t i = 1; i < g_entry_count; i++) {
		assert(memcmp(g_entries[i - 1].key_hex, g_entries[i].key_hex, 64) < 0);
	}
	for (size_t i = 0; i < 2048; i++) {
		assert(cache_index_find_locked(keys[i]) >= 0);
	}

	cache_index_upsert_locked(keys[17], 9000, 9000);
	assert(cache_index_find_locked(keys[17]) >= 0);

	for (size_t i = 0; i < 2048; i += 2) {
		ssize_t idx = cache_index_find_locked(keys[i]);
		assert(idx >= 0);
		cache_index_remove_locked((size_t)idx);
	}
	assert(g_entry_count == 1024);
	for (size_t i = 0; i < 2048; i++) {
		assert((cache_index_find_locked(keys[i]) >= 0) == (i % 2 == 1));
	}
	for (size_t i = 1; i < g_entry_count; i++) {
		assert(memcmp(g_entries[i - 1].key_hex, g_entries[i].key_hex, 64) < 0);
	}

	uint64_t expected = 0;
	for (size_t i = 1; i < 2048; i += 2) {
		expected += i == 17 ? 9000 : i + 1;
	}
	assert(g_total_bytes == expected);

	free(g_entries);
	g_entries = NULL;
	g_entry_count = 0;
	g_entry_cap = 0;
	g_total_bytes = 0;
	for (size_t i = 0; i < 2048; i++) {
		cache_index_append_locked(keys[i], i + 1, (int64_t)i);
	}
	qsort(g_entries, g_entry_count, sizeof(*g_entries), cache_index_key_cmp);
	for (size_t i = 1; i < g_entry_count; i++) {
		assert(memcmp(g_entries[i - 1].key_hex, g_entries[i].key_hex, 64) < 0);
	}
	for (size_t i = 0; i < 2048; i++) {
		assert(cache_index_find_locked(keys[i]) >= 0);
	}

	free(g_entries);
	puts("rw_cache sorted index: insert, startup append/sort, update, lookup, remove, ordering and byte accounting passed");
	return 0;
}
