/*
 * A check of the fetch layer's correction of the headers of a body curl
 * decoded: the origin's Content-Encoding and Content-Length describe the
 * compressed bytes, and the body holds the decoded ones, so both are
 * corrected where the decode happened.
 *
 * Usage: rw_fetch_header_test <url>
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "rw_fetch.h"

static int header_value(const rw_fetch_result *res, const char *name,
                        char *out, size_t out_len) {
	for (size_t i = 0; i < res->header_count; i++) {
		if (!res->headers[i].name) continue;
		if (strcasecmp(res->headers[i].name, name) != 0) continue;
		if (!res->headers[i].value) return 0;
		snprintf(out, out_len, "%s", res->headers[i].value);
		return 1;
	}
	return 0;
}

int main(int argc, char **argv) {
	if (argc < 2) {
		fprintf(stderr, "usage: %s <url>\n", argv[0]);
		return 2;
	}
	rw_session_store *store = rw_session_store_create();
	if (!store) {
		fprintf(stderr, "no store\n");
		return 2;
	}
	rw_fetch_result res;
	memset(&res, 0, sizeof(res));
	int rc = rw_fetch(store, "GET", argv[1], NULL, 0, NULL, 0, &res);
	if (rc != 0) {
		fprintf(stderr, "fetch failed: %s\n", res.error ? res.error : "?");
		rw_fetch_result_free(&res);
		rw_session_store_free(store);
		return 1;
	}
	char encoding[128] = "";
	char length[128] = "";
	header_value(&res, "content-encoding", encoding, sizeof(encoding));
	header_value(&res, "content-length", length, sizeof(length));
	printf("status=%ld body_len=%zu content-encoding=%s content-length=%s\n",
	       res.status, res.body_len, encoding[0] ? encoding : "(none)",
	       length[0] ? length : "(none)");
	int bad = 0;
	/* "identity" is the marker of a body that was decoded: it names no
	 * encoding, so the browser tries no decoder on it. */
	if (encoding[0] && strcasecmp(encoding, "identity") != 0) {
		fprintf(stderr, "FAIL: the body was decoded, so it must not name an encoding\n");
		bad = 1;
	}
	if (length[0]) {
		long told = strtol(length, NULL, 10);
		if (told != (long)res.body_len) {
			fprintf(stderr,
			        "FAIL: content-length %ld does not match the body's %zu bytes\n",
			        told, res.body_len);
			bad = 1;
		}
	}
	rw_fetch_result_free(&res);
	rw_session_store_free(store);
	if (!bad) printf("PASS\n");
	return bad;
}
