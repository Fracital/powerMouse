#if defined(__linux__)
#define _GNU_SOURCE
#else
#define _POSIX_C_SOURCE 200809L
#endif

#include "stomp_native_pool.h"

#include <ctype.h>
#include <errno.h>
#include <limits.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#if defined(__linux__)
#include <sys/syscall.h>
#endif

#if defined(STOMP_HAVE_LIBCURL)
#include <curl/curl.h>
#else
#include <fcntl.h>
#include <sys/types.h>
#include <sys/wait.h>
#endif

#define STOMP_MAX_BODY_BYTES (16u * 1024u * 1024u)
#define STOMP_DEFAULT_TIMEOUT_MS 15000
#define STOMP_MAX_TIMEOUT_MS 120000
#define STOMP_MIN_TIMEOUT_MS 100

// ---------------------------------------------------------------- growing buffer

typedef struct {
    char *s;
    size_t n;
    size_t cap;
    int bad;
} PoolSb;

static void psb_add(PoolSb *b, const char *s, size_t n) {
    if (b->bad || n == 0) return;
    if (b->n + n + 1 > b->cap) {
        size_t cap = b->cap ? b->cap : 256;
        while (cap < b->n + n + 1) {
            if (cap > (SIZE_MAX / 2)) {
                b->bad = 1;
                return;
            }
            cap *= 2;
        }
        char *p = (char *) realloc(b->s, cap);
        if (!p) {
            b->bad = 1;
            return;
        }
        b->s = p;
        b->cap = cap;
    }
    memcpy(b->s + b->n, s, n);
    b->n += n;
    b->s[b->n] = '\0';
}

static void psb_put(PoolSb *b, const char *s) {
    if (s) psb_add(b, s, strlen(s));
}

static void psb_putc(PoolSb *b, char c) {
    psb_add(b, &c, 1);
}

static void psb_printf(PoolSb *b, const char *fmt, ...) {
    char tmp[128];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(tmp, sizeof(tmp), fmt, ap);
    va_end(ap);
    if (n < 0) {
        b->bad = 1;
        return;
    }
    if ((size_t) n < sizeof(tmp)) {
        psb_add(b, tmp, (size_t) n);
        return;
    }
    char *big = (char *) malloc((size_t) n + 1);
    if (!big) {
        b->bad = 1;
        return;
    }
    va_start(ap, fmt);
    vsnprintf(big, (size_t) n + 1, fmt, ap);
    va_end(ap);
    psb_add(b, big, (size_t) n);
    free(big);
}

static char *psb_take(PoolSb *b) {
    if (b->bad) {
        free(b->s);
        b->s = NULL;
        return NULL;
    }
    if (!b->s) {
        char *empty = (char *) malloc(1);
        if (empty) empty[0] = '\0';
        return empty;
    }
    return b->s;
}

static void psb_json_str(PoolSb *out, const char *s) {
    psb_putc(out, '"');
    for (const unsigned char *p = (const unsigned char *) s; p && *p; p++) {
        switch (*p) {
            case '"':  psb_put(out, "\\\""); break;
            case '\\': psb_put(out, "\\\\"); break;
            case '\b': psb_put(out, "\\b"); break;
            case '\f': psb_put(out, "\\f"); break;
            case '\n': psb_put(out, "\\n"); break;
            case '\r': psb_put(out, "\\r"); break;
            case '\t': psb_put(out, "\\t"); break;
            default:
                if (*p < 0x20) {
                    psb_printf(out, "\\u%04x", *p);
                } else {
                    psb_putc(out, (char) *p);
                }
                break;
        }
    }
    psb_putc(out, '"');
}

// ---------------------------------------------------------------- time, tid, rss

static uint64_t monotonic_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (uint64_t) ts.tv_sec * 1000u + (uint64_t) ts.tv_nsec / 1000000u;
}

static double monotonic_ms_f(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0.0;
    return (double) ts.tv_sec * 1000.0 + (double) ts.tv_nsec / 1000000.0;
}

static uint64_t current_worker_tid(void) {
#if defined(__linux__) && defined(SYS_gettid)
    long tid = syscall(SYS_gettid);
    if (tid > 0) return (uint64_t) tid;
#endif
    return (uint64_t) (uintptr_t) pthread_self();
}

static uint64_t read_process_rss_kb(void) {
#if defined(__linux__)
    FILE *fp = fopen("/proc/self/statm", "r");
    if (!fp) return 0;
    unsigned long long size_pages = 0;
    unsigned long long rss_pages = 0;
    int got = fscanf(fp, "%llu %llu", &size_pages, &rss_pages);
    fclose(fp);
    if (got < 2) return 0;
    long page_size = sysconf(_SC_PAGESIZE);
    if (page_size <= 0) page_size = 4096;
    return (uint64_t) ((rss_pages * (unsigned long long) page_size) / 1024ULL);
#else
    return 0;
#endif
}

// ---------------------------------------------------------------- base64

static const char B64_ENC[64] =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

char *stomp_base64_encode(const uint8_t *data, size_t len) {
    size_t out_len = ((len + 2u) / 3u) * 4u;
    char *out = (char *) malloc(out_len + 1u);
    if (!out) return NULL;

    size_t i = 0;
    size_t j = 0;
    while (i + 3u <= len) {
        uint32_t v = ((uint32_t) data[i] << 16) | ((uint32_t) data[i + 1] << 8) | (uint32_t) data[i + 2];
        out[j++] = B64_ENC[(v >> 18) & 0x3fu];
        out[j++] = B64_ENC[(v >> 12) & 0x3fu];
        out[j++] = B64_ENC[(v >> 6) & 0x3fu];
        out[j++] = B64_ENC[v & 0x3fu];
        i += 3u;
    }
    if (i < len) {
        uint32_t v = (uint32_t) data[i] << 16;
        if (i + 1u < len) v |= (uint32_t) data[i + 1u] << 8;
        out[j++] = B64_ENC[(v >> 18) & 0x3fu];
        out[j++] = B64_ENC[(v >> 12) & 0x3fu];
        out[j++] = (i + 1u < len) ? B64_ENC[(v >> 6) & 0x3fu] : '=';
        out[j++] = '=';
    }
    out[j] = '\0';
    return out;
}

static int b64_val(unsigned char c) {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+') return 62;
    if (c == '/') return 63;
    return -1;
}

int stomp_base64_decode(const char *b64, uint8_t **out_data, size_t *out_len) {
    if (!b64 || !out_data || !out_len) return 0;
    *out_data = NULL;
    *out_len = 0;

    size_t in_len = strlen(b64);
    if (in_len == 0) {
        uint8_t *empty = (uint8_t *) malloc(1);
        if (!empty) return 0;
        *out_data = empty;
        *out_len = 0;
        return 1;
    }

    size_t max_out = (in_len / 4u) * 3u + 3u;
    uint8_t *buf = (uint8_t *) malloc(max_out);
    if (!buf) return 0;

    size_t out_n = 0;
    int vals[4];
    int vcount = 0;
    int pad = 0;

    for (size_t i = 0; i < in_len; i++) {
        unsigned char c = (unsigned char) b64[i];
        if (isspace(c)) continue;
        if (c == '=') {
            pad++;
            vals[vcount++] = 0;
        } else {
            if (pad > 0) {
                free(buf);
                return 0;
            }
            int v = b64_val(c);
            if (v < 0) {
                free(buf);
                return 0;
            }
            vals[vcount++] = v;
        }
        if (vcount == 4) {
            uint32_t triple = ((uint32_t) vals[0] << 18) | ((uint32_t) vals[1] << 12) |
                              ((uint32_t) vals[2] << 6) | (uint32_t) vals[3];
            buf[out_n++] = (uint8_t) ((triple >> 16) & 0xffu);
            if (pad < 2) buf[out_n++] = (uint8_t) ((triple >> 8) & 0xffu);
            if (pad < 1) buf[out_n++] = (uint8_t) (triple & 0xffu);
            vcount = 0;
            pad = 0;
        }
    }

    if (vcount != 0) {
        free(buf);
        return 0;
    }

    *out_data = buf;
    *out_len = out_n;
    return 1;
}

// ---------------------------------------------------------------- request/result helpers

void stomp_fetch_request_free(StompFetchRequest *req) {
    if (!req) return;
    free(req->url);
    free(req->method);
    if (req->headers) {
        for (size_t i = 0; i < req->header_count; i++) {
            free(req->headers[i].name);
            free(req->headers[i].value);
        }
        free(req->headers);
    }
    free(req->body);
    memset(req, 0, sizeof(*req));
}

void stomp_fetch_result_free(StompFetchResult *res) {
    if (!res) return;
    free(res->final_url);
    free(res->content_type);
    free(res->headers_json);
    free(res->body_base64);
    free(res->error);
    memset(res, 0, sizeof(*res));
}

// Response header accumulator (lowercased keys, comma-joined duplicates).
typedef struct {
    char *name;
    char *value;
} RespHeader;

typedef struct {
    RespHeader *items;
    size_t count;
    size_t cap;
} RespHeaderList;

static void resp_headers_clear(RespHeaderList *list) {
    for (size_t i = 0; i < list->count; i++) {
        free(list->items[i].name);
        free(list->items[i].value);
    }
    list->count = 0;
}

static void resp_headers_free(RespHeaderList *list) {
    resp_headers_clear(list);
    free(list->items);
    list->items = NULL;
    list->cap = 0;
}

static void resp_headers_add_line(RespHeaderList *list, const char *line, size_t len) {
    while (len > 0 && (line[len - 1] == '\r' || line[len - 1] == '\n')) len--;
    if (len == 0) return;
    if (len >= 5 && strncasecmp(line, "HTTP/", 5) == 0) {
        // New status line (redirect chain): reset headers for the final response.
        resp_headers_clear(list);
        return;
    }
    const char *colon = (const char *) memchr(line, ':', len);
    if (!colon || colon == line) return;

    size_t name_len = (size_t) (colon - line);
    while (name_len > 0 && (line[name_len - 1] == ' ' || line[name_len - 1] == '\t')) name_len--;
    if (name_len == 0) return;

    const char *val = colon + 1;
    size_t val_len = len - (size_t) (val - line);
    while (val_len > 0 && (*val == ' ' || *val == '\t')) {
        val++;
        val_len--;
    }
    while (val_len > 0 && (val[val_len - 1] == ' ' || val[val_len - 1] == '\t')) val_len--;

    char *lower_name = (char *) malloc(name_len + 1);
    if (!lower_name) return;
    for (size_t i = 0; i < name_len; i++) {
        lower_name[i] = (char) tolower((unsigned char) line[i]);
    }
    lower_name[name_len] = '\0';

    for (size_t i = 0; i < list->count; i++) {
        if (strcmp(list->items[i].name, lower_name) == 0) {
            size_t old_len = strlen(list->items[i].value);
            char *merged = (char *) realloc(list->items[i].value, old_len + 2 + val_len + 1);
            if (merged) {
                merged[old_len] = ',';
                merged[old_len + 1] = ' ';
                memcpy(merged + old_len + 2, val, val_len);
                merged[old_len + 2 + val_len] = '\0';
                list->items[i].value = merged;
            }
            free(lower_name);
            return;
        }
    }

    if (list->count == list->cap) {
        size_t ncap = list->cap ? list->cap * 2u : 16u;
        RespHeader *ni = (RespHeader *) realloc(list->items, ncap * sizeof(RespHeader));
        if (!ni) {
            free(lower_name);
            return;
        }
        list->items = ni;
        list->cap = ncap;
    }

    char *val_copy = (char *) malloc(val_len + 1);
    if (!val_copy) {
        free(lower_name);
        return;
    }
    memcpy(val_copy, val, val_len);
    val_copy[val_len] = '\0';

    list->items[list->count].name = lower_name;
    list->items[list->count].value = val_copy;
    list->count++;
}

static char *resp_headers_to_json(const RespHeaderList *list) {
    PoolSb sb = {0};
    psb_putc(&sb, '{');
    for (size_t i = 0; i < list->count; i++) {
        if (i > 0) psb_putc(&sb, ',');
        psb_json_str(&sb, list->items[i].name);
        psb_putc(&sb, ':');
        psb_json_str(&sb, list->items[i].value);
    }
    psb_putc(&sb, '}');
    return psb_take(&sb);
}

static const char *resp_headers_find(const RespHeaderList *list, const char *lower_name) {
    for (size_t i = 0; i < list->count; i++) {
        if (strcmp(list->items[i].name, lower_name) == 0) {
            return list->items[i].value;
        }
    }
    return NULL;
}

static void fetch_result_append_json(PoolSb *out, const StompFetchResult *res) {
    psb_put(out, "{\"ok\":");
    psb_put(out, res->ok ? "true" : "false");
    psb_printf(out, ",\"status\":%ld", res->status);
    psb_put(out, ",\"finalUrl\":");
    psb_json_str(out, res->final_url ? res->final_url : "");
    psb_put(out, ",\"contentType\":");
    psb_json_str(out, res->content_type ? res->content_type : "");
    psb_put(out, ",\"headers\":");
    psb_put(out, (res->headers_json && res->headers_json[0]) ? res->headers_json : "{}");
    psb_put(out, ",\"bodyBase64\":");
    psb_json_str(out, res->body_base64 ? res->body_base64 : "");
    psb_printf(out, ",\"elapsedMs\":%.3f", res->elapsed_ms);
    psb_printf(out, ",\"workerTid\":%llu", (unsigned long long) res->worker_tid);
    psb_put(out, ",\"error\":");
    if (res->error) {
        psb_json_str(out, res->error);
    } else {
        psb_put(out, "null");
    }
    psb_putc(out, '}');
}

// ---------------------------------------------------------------- native HTTP fetch

typedef struct {
    uint8_t *data;
    size_t len;
    size_t cap;
    int overflow;
} ByteBuf;

static int bytebuf_append(ByteBuf *b, const uint8_t *src, size_t n) {
    if (n == 0) return 1;
    if (b->len + n > STOMP_MAX_BODY_BYTES) {
        b->overflow = 1;
        return 0;
    }
    if (b->len + n > b->cap) {
        size_t cap = b->cap ? b->cap : 4096u;
        while (cap < b->len + n) cap *= 2u;
        if (cap > STOMP_MAX_BODY_BYTES) cap = STOMP_MAX_BODY_BYTES;
        uint8_t *p = (uint8_t *) realloc(b->data, cap);
        if (!p) {
            b->overflow = 1;
            return 0;
        }
        b->data = p;
        b->cap = cap;
    }
    memcpy(b->data + b->len, src, n);
    b->len += n;
    return 1;
}

#if defined(STOMP_HAVE_LIBCURL)

static size_t curl_write_body_cb(char *ptr, size_t size, size_t nmemb, void *userdata) {
    ByteBuf *buf = (ByteBuf *) userdata;
    size_t total = size * nmemb;
    if (!bytebuf_append(buf, (const uint8_t *) ptr, total)) return 0;
    return total;
}

static size_t curl_write_header_cb(char *ptr, size_t size, size_t nmemb, void *userdata) {
    RespHeaderList *list = (RespHeaderList *) userdata;
    size_t total = size * nmemb;
    resp_headers_add_line(list, ptr, total);
    return total;
}

static int execute_fetch(CURL *curl, const StompFetchRequest *req, StompFetchResult *out) {
    memset(out, 0, sizeof(*out));
    double t0 = monotonic_ms_f();
    out->worker_tid = current_worker_tid();

    if (!req->url || !req->url[0]) {
        out->error = strdup("missing url");
        out->elapsed_ms = monotonic_ms_f() - t0;
        return 0;
    }

    int timeout_ms = req->timeout_ms > 0 ? req->timeout_ms : STOMP_DEFAULT_TIMEOUT_MS;
    if (timeout_ms < STOMP_MIN_TIMEOUT_MS) timeout_ms = STOMP_MIN_TIMEOUT_MS;
    if (timeout_ms > STOMP_MAX_TIMEOUT_MS) timeout_ms = STOMP_MAX_TIMEOUT_MS;

    curl_easy_reset(curl);

    ByteBuf body = {0};
    RespHeaderList headers = {0};
    struct curl_slist *req_headers = NULL;

    curl_easy_setopt(curl, CURLOPT_URL, req->url);
    curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 1L);
    curl_easy_setopt(curl, CURLOPT_MAXREDIRS, 10L);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT_MS, (long) timeout_ms);
    curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT_MS, (long) (timeout_ms < 5000 ? timeout_ms : 5000));
    curl_easy_setopt(curl, CURLOPT_ACCEPT_ENCODING, "");
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, curl_write_body_cb);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA, &body);
    curl_easy_setopt(curl, CURLOPT_HEADERFUNCTION, curl_write_header_cb);
    curl_easy_setopt(curl, CURLOPT_HEADERDATA, &headers);

    const char *method = (req->method && req->method[0]) ? req->method : "GET";
    if (strcasecmp(method, "HEAD") == 0) {
        curl_easy_setopt(curl, CURLOPT_NOBODY, 1L);
    } else if (strcasecmp(method, "GET") != 0) {
        curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, method);
    }

    if (req->body && req->body_len > 0) {
        curl_easy_setopt(curl, CURLOPT_POSTFIELDS, req->body);
        curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t) req->body_len);
    } else if (strcasecmp(method, "POST") == 0 || strcasecmp(method, "PUT") == 0 || strcasecmp(method, "PATCH") == 0) {
        curl_easy_setopt(curl, CURLOPT_POSTFIELDS, "");
        curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE, 0L);
    }

    for (size_t i = 0; i < req->header_count; i++) {
        if (!req->headers[i].name || !req->headers[i].name[0]) continue;
        PoolSb hline = {0};
        psb_put(&hline, req->headers[i].name);
        psb_put(&hline, ": ");
        psb_put(&hline, req->headers[i].value ? req->headers[i].value : "");
        char *hs = psb_take(&hline);
        if (hs) {
            req_headers = curl_slist_append(req_headers, hs);
            free(hs);
        }
    }
    if (req_headers) {
        curl_easy_setopt(curl, CURLOPT_HTTPHEADER, req_headers);
    }

    CURLcode rc = curl_easy_perform(curl);
    out->elapsed_ms = monotonic_ms_f() - t0;

    if (rc != CURLE_OK) {
        out->ok = 0;
        out->status = 0;
        out->final_url = strdup(req->url);
        out->content_type = strdup("");
        out->headers_json = strdup("{}");
        out->body_base64 = strdup("");
        if (body.overflow) {
            out->error = strdup("response body exceeded 16 MiB limit");
        } else {
            out->error = strdup(curl_easy_strerror(rc));
        }
        if (req_headers) curl_slist_free_all(req_headers);
        resp_headers_free(&headers);
        free(body.data);
        return 0;
    }

    long status = 0;
    curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &status);
    char *eff_url = NULL;
    curl_easy_getinfo(curl, CURLINFO_EFFECTIVE_URL, &eff_url);
    char *ctype = NULL;
    curl_easy_getinfo(curl, CURLINFO_CONTENT_TYPE, &ctype);

    out->status = status;
    out->ok = (status >= 200 && status < 300) ? 1 : 0;
    out->final_url = strdup(eff_url ? eff_url : req->url);
    if (ctype) {
        out->content_type = strdup(ctype);
    } else {
        const char *hdr_ct = resp_headers_find(&headers, "content-type");
        out->content_type = strdup(hdr_ct ? hdr_ct : "");
    }
    out->headers_json = resp_headers_to_json(&headers);
    out->body_base64 = stomp_base64_encode(body.data ? body.data : (const uint8_t *) "", body.len);
    out->error = NULL;

    if (req_headers) curl_slist_free_all(req_headers);
    resp_headers_free(&headers);
    free(body.data);
    return 1;
}

#else

// Fallback when libcurl dev headers are unavailable: fork/exec `curl` with no shell.
static int execute_fetch(void *unused_handle, const StompFetchRequest *req, StompFetchResult *out) {
    (void) unused_handle;
    memset(out, 0, sizeof(*out));
    double t0 = monotonic_ms_f();
    out->worker_tid = current_worker_tid();

    if (!req->url || !req->url[0]) {
        out->error = strdup("missing url");
        out->elapsed_ms = monotonic_ms_f() - t0;
        return 0;
    }

    int timeout_ms = req->timeout_ms > 0 ? req->timeout_ms : STOMP_DEFAULT_TIMEOUT_MS;
    if (timeout_ms < STOMP_MIN_TIMEOUT_MS) timeout_ms = STOMP_MIN_TIMEOUT_MS;
    if (timeout_ms > STOMP_MAX_TIMEOUT_MS) timeout_ms = STOMP_MAX_TIMEOUT_MS;

    int out_pipe[2] = {-1, -1};
    int in_pipe[2] = {-1, -1};
    if (pipe(out_pipe) != 0) {
        out->error = strdup("pipe failed");
        out->elapsed_ms = monotonic_ms_f() - t0;
        return 0;
    }
    if (req->body && req->body_len > 0) {
        if (pipe(in_pipe) != 0) {
            close(out_pipe[0]);
            close(out_pipe[1]);
            out->error = strdup("pipe failed");
            out->elapsed_ms = monotonic_ms_f() - t0;
            return 0;
        }
    }

    char timeout_sec[32];
    snprintf(timeout_sec, sizeof(timeout_sec), "%.3f", (double) timeout_ms / 1000.0);

    size_t max_args = 16 + req->header_count * 2u;
    char **argv = (char **) calloc(max_args, sizeof(char *));
    char **owned_hdrs = (char **) calloc(req->header_count + 1u, sizeof(char *));
    if (!argv || !owned_hdrs) {
        free(argv);
        free(owned_hdrs);
        close(out_pipe[0]);
        close(out_pipe[1]);
        if (in_pipe[0] >= 0) {
            close(in_pipe[0]);
            close(in_pipe[1]);
        }
        out->error = strdup("out of memory");
        out->elapsed_ms = monotonic_ms_f() - t0;
        return 0;
    }

    size_t argc = 0;
    argv[argc++] = "curl";
    argv[argc++] = "-sS";
    argv[argc++] = "-i";
    argv[argc++] = "-L";
    argv[argc++] = "--max-time";
    argv[argc++] = timeout_sec;

    const char *method = (req->method && req->method[0]) ? req->method : "GET";
    if (strcasecmp(method, "HEAD") == 0) {
        argv[argc++] = "-I";
    } else if (strcasecmp(method, "GET") != 0) {
        argv[argc++] = "-X";
        argv[argc++] = (char *) method;
    }

    size_t oh = 0;
    for (size_t i = 0; i < req->header_count; i++) {
        if (!req->headers[i].name || !req->headers[i].name[0]) continue;
        PoolSb h = {0};
        psb_put(&h, req->headers[i].name);
        psb_put(&h, ": ");
        psb_put(&h, req->headers[i].value ? req->headers[i].value : "");
        char *hs = psb_take(&h);
        if (hs) {
            owned_hdrs[oh++] = hs;
            argv[argc++] = "-H";
            argv[argc++] = hs;
        }
    }

    if (req->body && req->body_len > 0) {
        argv[argc++] = "--data-binary";
        argv[argc++] = "@-";
    }
    argv[argc++] = "--";
    argv[argc++] = req->url;
    argv[argc] = NULL;

    pid_t pid = fork();
    if (pid < 0) {
        for (size_t i = 0; i < oh; i++) free(owned_hdrs[i]);
        free(owned_hdrs);
        free(argv);
        close(out_pipe[0]);
        close(out_pipe[1]);
        if (in_pipe[0] >= 0) {
            close(in_pipe[0]);
            close(in_pipe[1]);
        }
        out->error = strdup("fork failed");
        out->elapsed_ms = monotonic_ms_f() - t0;
        return 0;
    }

    if (pid == 0) {
        dup2(out_pipe[1], STDOUT_FILENO);
        int devnull = open("/dev/null", O_WRONLY);
        if (devnull >= 0) {
            dup2(devnull, STDERR_FILENO);
            close(devnull);
        }
        close(out_pipe[0]);
        close(out_pipe[1]);
        if (in_pipe[0] >= 0) {
            dup2(in_pipe[0], STDIN_FILENO);
            close(in_pipe[0]);
            close(in_pipe[1]);
        }
        execvp("curl", argv);
        _exit(127);
    }

    close(out_pipe[1]);
    if (in_pipe[0] >= 0) {
        close(in_pipe[0]);
        size_t off = 0;
        while (off < req->body_len) {
            ssize_t w = write(in_pipe[1], req->body + off, req->body_len - off);
            if (w <= 0) break;
            off += (size_t) w;
        }
        close(in_pipe[1]);
    }

    ByteBuf raw = {0};
    uint8_t chunk[4096];
    for (;;) {
        ssize_t r = read(out_pipe[0], chunk, sizeof(chunk));
        if (r > 0) {
            if (!bytebuf_append(&raw, chunk, (size_t) r)) break;
        } else if (r == 0) {
            break;
        } else if (errno != EINTR) {
            break;
        }
    }
    close(out_pipe[0]);

    int wstatus = 0;
    while (waitpid(pid, &wstatus, 0) < 0 && errno == EINTR) {}

    for (size_t i = 0; i < oh; i++) free(owned_hdrs[i]);
    free(owned_hdrs);
    free(argv);

    out->elapsed_ms = monotonic_ms_f() - t0;

    if (!WIFEXITED(wstatus) || WEXITSTATUS(wstatus) != 0 || raw.len == 0) {
        free(raw.data);
        out->ok = 0;
        out->status = 0;
        out->final_url = strdup(req->url);
        out->content_type = strdup("");
        out->headers_json = strdup("{}");
        out->body_base64 = strdup("");
        out->error = strdup("curl subprocess failed");
        return 0;
    }

    // Parse final HTTP header block(s) separated by \r\n\r\n.
    size_t pos = 0;
    long status = 0;
    RespHeaderList headers = {0};

    while (pos < raw.len) {
        if (raw.len - pos < 5 || strncasecmp((const char *) (raw.data + pos), "HTTP/", 5) != 0) break;
        size_t hdr_end = pos;
        int found = 0;
        for (size_t i = pos; i + 3 < raw.len; i++) {
            if (raw.data[i] == '\r' && raw.data[i + 1] == '\n' && raw.data[i + 2] == '\r' && raw.data[i + 3] == '\n') {
                hdr_end = i;
                found = 1;
                break;
            }
        }
        if (!found) break;

        // Parse lines from pos..hdr_end.
        resp_headers_clear(&headers);
        size_t lstart = pos;
        int first_line = 1;
        while (lstart < hdr_end) {
            size_t lend = lstart;
            while (lend < hdr_end && raw.data[lend] != '\n') lend++;
            size_t llen = lend - lstart;
            if (first_line) {
                const char *sp = (const char *) memchr(raw.data + lstart, ' ', llen);
                if (sp) status = strtol(sp + 1, NULL, 10);
                first_line = 0;
            } else {
                resp_headers_add_line(&headers, (const char *) (raw.data + lstart), llen);
            }
            lstart = (lend < hdr_end) ? lend + 1 : hdr_end;
        }
        pos = hdr_end + 4;
    }

    size_t body_len = (pos <= raw.len) ? (raw.len - pos) : 0;
    const uint8_t *body_ptr = (body_len > 0) ? (raw.data + pos) : (const uint8_t *) "";

    out->status = status;
    out->ok = (status >= 200 && status < 300) ? 1 : 0;
    out->final_url = strdup(req->url);
    const char *ct = resp_headers_find(&headers, "content-type");
    out->content_type = strdup(ct ? ct : "");
    out->headers_json = resp_headers_to_json(&headers);
    out->body_base64 = stomp_base64_encode(body_ptr, body_len);
    out->error = NULL;

    resp_headers_free(&headers);
    free(raw.data);
    return 1;
}

#endif

// ---------------------------------------------------------------- holyWisp runtime reader

static char *read_file_trimmed_json(const char *path) {
    FILE *fp = fopen(path, "rb");
    if (!fp) return NULL;

    if (fseek(fp, 0, SEEK_END) != 0) {
        fclose(fp);
        return NULL;
    }
    long sz = ftell(fp);
    if (sz <= 0 || sz > (1024L * 1024L)) {
        fclose(fp);
        return NULL;
    }
    if (fseek(fp, 0, SEEK_SET) != 0) {
        fclose(fp);
        return NULL;
    }

    char *buf = (char *) malloc((size_t) sz + 1u);
    if (!buf) {
        fclose(fp);
        return NULL;
    }
    size_t got = fread(buf, 1, (size_t) sz, fp);
    fclose(fp);
    buf[got] = '\0';

    const char *start = buf;
    while (*start && isspace((unsigned char) *start)) start++;
    if (*start != '{') {
        free(buf);
        return NULL;
    }
    size_t len = strlen(start);
    while (len > 0 && isspace((unsigned char) start[len - 1])) len--;
    if (len == 0 || start[len - 1] != '}') {
        free(buf);
        return NULL;
    }

    char *trimmed = (char *) malloc(len + 1u);
    if (!trimmed) {
        free(buf);
        return NULL;
    }
    memcpy(trimmed, start, len);
    trimmed[len] = '\0';
    free(buf);
    return trimmed;
}

static char *discover_holywisp_runtime_json(void) {
    const char *xdg = getenv("XDG_RUNTIME_DIR");
    if (xdg && xdg[0]) {
        PoolSb p = {0};
        psb_put(&p, xdg);
        psb_put(&p, "/holywisp/runtime.json");
        char *path = psb_take(&p);
        if (path) {
            char *json = read_file_trimmed_json(path);
            free(path);
            if (json) return json;
        }
    }

    char *run_json = read_file_trimmed_json("/run/holywisp/runtime.json");
    if (run_json) return run_json;

    const char *home = getenv("HOME");
    if (home && home[0]) {
        PoolSb p = {0};
        psb_put(&p, home);
        psb_put(&p, "/.local/state/holywisp/runtime.json");
        char *path = psb_take(&p);
        if (path) {
            char *json = read_file_trimmed_json(path);
            free(path);
            if (json) return json;
        }
    }

    return strdup("null");
}

// ---------------------------------------------------------------- thread pool

typedef enum {
    JOB_FETCH = 1,
    JOB_BATCH_ITEM = 2,
    JOB_HOLYWISP_RUNTIME = 3
} PoolJobKind;

typedef struct {
    pthread_mutex_t mu;
    size_t count;
    size_t remaining;
    StompFetchResult *results;
    StompPoolJsonCallback cb;
    void *userdata;
} BatchState;

typedef struct PoolJob {
    PoolJobKind kind;
    StompFetchRequest req;
    StompPoolJsonCallback cb;
    void *userdata;
    BatchState *batch;
    size_t batch_index;
    struct PoolJob *next;
} PoolJob;

struct StompNativePool {
    pthread_mutex_t mu;
    pthread_cond_t cv;
    pthread_t *workers;
    int thread_count;
    int shutdown;
    int active;
    int queued;
    uint64_t completed;
    uint64_t failed;
    uint64_t start_ms;
    PoolJob *head;
    PoolJob *tail;
};

static int resolve_thread_count(int requested) {
    if (requested > 0) {
        if (requested < 1) return 1;
        if (requested > 64) return 64;
        return requested;
    }
    const char *env = getenv("STOMP_NATIVE_THREADS");
    if (env && env[0]) {
        char *end = NULL;
        long v = strtol(env, &end, 10);
        if (end && *end == '\0' && v >= 1) {
            if (v > 64) v = 64;
            return (int) v;
        }
    }
    long nproc = sysconf(_SC_NPROCESSORS_ONLN);
    if (nproc < 2) return 2;
    if (nproc > 16) return 16;
    return (int) nproc;
}

static void pool_push_job_locked(StompNativePool *pool, PoolJob *job) {
    job->next = NULL;
    if (pool->tail) {
        pool->tail->next = job;
    } else {
        pool->head = job;
    }
    pool->tail = job;
    pool->queued++;
}

static void *worker_main(void *arg) {
    StompNativePool *pool = (StompNativePool *) arg;

#if defined(STOMP_HAVE_LIBCURL)
    CURL *curl = curl_easy_init();
#else
    void *curl = NULL;
#endif

    for (;;) {
        pthread_mutex_lock(&pool->mu);
        while (!pool->shutdown && pool->head == NULL) {
            pthread_cond_wait(&pool->cv, &pool->mu);
        }
        if (pool->shutdown && pool->head == NULL) {
            pthread_mutex_unlock(&pool->mu);
            break;
        }
        PoolJob *job = pool->head;
        pool->head = job->next;
        if (!pool->head) pool->tail = NULL;
        pool->queued--;
        pool->active++;
        pthread_mutex_unlock(&pool->mu);

        int succeeded = 1;

        if (job->kind == JOB_FETCH) {
            StompFetchResult res;
            int transport_ok = execute_fetch(curl, &job->req, &res);
            succeeded = transport_ok;

            PoolSb sb = {0};
            fetch_result_append_json(&sb, &res);
            char *json = psb_take(&sb);
            stomp_fetch_result_free(&res);
            stomp_fetch_request_free(&job->req);

            pthread_mutex_lock(&pool->mu);
            pool->active--;
            if (succeeded) pool->completed++;
            else pool->failed++;
            pthread_mutex_unlock(&pool->mu);

            if (job->cb) {
                if (json) {
                    job->cb(json, NULL, job->userdata);
                } else {
                    job->cb(NULL, strdup("out of memory serializing fetch result"), job->userdata);
                }
            } else {
                free(json);
            }
        } else if (job->kind == JOB_BATCH_ITEM) {
            BatchState *batch = job->batch;
            StompFetchResult res;
            int transport_ok = execute_fetch(curl, &job->req, &res);
            succeeded = transport_ok;
            stomp_fetch_request_free(&job->req);

            pthread_mutex_lock(&pool->mu);
            pool->active--;
            if (succeeded) pool->completed++;
            else pool->failed++;
            pthread_mutex_unlock(&pool->mu);

            int is_last = 0;
            pthread_mutex_lock(&batch->mu);
            batch->results[job->batch_index] = res;
            batch->remaining--;
            if (batch->remaining == 0) is_last = 1;
            pthread_mutex_unlock(&batch->mu);

            if (is_last) {
                PoolSb sb = {0};
                psb_putc(&sb, '[');
                for (size_t i = 0; i < batch->count; i++) {
                    if (i > 0) psb_putc(&sb, ',');
                    fetch_result_append_json(&sb, &batch->results[i]);
                    stomp_fetch_result_free(&batch->results[i]);
                }
                psb_putc(&sb, ']');
                char *json = psb_take(&sb);

                StompPoolJsonCallback cb = batch->cb;
                void *ud = batch->userdata;
                pthread_mutex_destroy(&batch->mu);
                free(batch->results);
                free(batch);

                if (cb) {
                    if (json) {
                        cb(json, NULL, ud);
                    } else {
                        cb(NULL, strdup("out of memory serializing batch fetch"), ud);
                    }
                } else {
                    free(json);
                }
            }
        } else if (job->kind == JOB_HOLYWISP_RUNTIME) {
            char *json = discover_holywisp_runtime_json();
            succeeded = (json != NULL);

            pthread_mutex_lock(&pool->mu);
            pool->active--;
            if (succeeded) pool->completed++;
            else pool->failed++;
            pthread_mutex_unlock(&pool->mu);

            if (job->cb) {
                if (json) {
                    job->cb(json, NULL, job->userdata);
                } else {
                    job->cb(NULL, strdup("out of memory reading runtime manifest"), job->userdata);
                }
            } else {
                free(json);
            }
        }

        free(job);
    }

#if defined(STOMP_HAVE_LIBCURL)
    if (curl) curl_easy_cleanup(curl);
#endif
    return NULL;
}

StompNativePool *stomp_pool_create(int thread_count) {
    StompNativePool *pool = (StompNativePool *) calloc(1, sizeof(StompNativePool));
    if (!pool) return NULL;

#if defined(STOMP_HAVE_LIBCURL)
    curl_global_init(CURL_GLOBAL_DEFAULT);
#endif

    pool->thread_count = resolve_thread_count(thread_count);
    pool->start_ms = monotonic_ms();
    if (pthread_mutex_init(&pool->mu, NULL) != 0) {
        free(pool);
        return NULL;
    }
    if (pthread_cond_init(&pool->cv, NULL) != 0) {
        pthread_mutex_destroy(&pool->mu);
        free(pool);
        return NULL;
    }

    pool->workers = (pthread_t *) calloc((size_t) pool->thread_count, sizeof(pthread_t));
    if (!pool->workers) {
        pthread_cond_destroy(&pool->cv);
        pthread_mutex_destroy(&pool->mu);
        free(pool);
        return NULL;
    }

    int created = 0;
    for (int i = 0; i < pool->thread_count; i++) {
        if (pthread_create(&pool->workers[i], NULL, worker_main, pool) != 0) {
            break;
        }
        created++;
    }
    if (created == 0) {
        free(pool->workers);
        pthread_cond_destroy(&pool->cv);
        pthread_mutex_destroy(&pool->mu);
        free(pool);
        return NULL;
    }
    pool->thread_count = created;
    return pool;
}

void stomp_pool_destroy(StompNativePool *pool) {
    if (!pool) return;

    pthread_mutex_lock(&pool->mu);
    pool->shutdown = 1;
    pthread_cond_broadcast(&pool->cv);
    pthread_mutex_unlock(&pool->mu);

    for (int i = 0; i < pool->thread_count; i++) {
        pthread_join(pool->workers[i], NULL);
    }

    // Drain any leftover jobs if something was enqueued during shutdown (defensive).
    PoolJob *j = pool->head;
    while (j) {
        PoolJob *next = j->next;
        stomp_fetch_request_free(&j->req);
        free(j);
        j = next;
    }

    free(pool->workers);
    pthread_cond_destroy(&pool->cv);
    pthread_mutex_destroy(&pool->mu);
    free(pool);

#if defined(STOMP_HAVE_LIBCURL)
    curl_global_cleanup();
#endif
}

void stomp_pool_stats(StompNativePool *pool, StompPoolStats *out) {
    memset(out, 0, sizeof(*out));
    if (!pool) return;

    pthread_mutex_lock(&pool->mu);
    out->threads = pool->thread_count;
    out->active = pool->active;
    out->queued = pool->queued;
    out->completed = pool->completed;
    out->failed = pool->failed;
    uint64_t now = monotonic_ms();
    out->uptime_ms = (now >= pool->start_ms) ? (now - pool->start_ms) : 0;
    pthread_mutex_unlock(&pool->mu);

    out->rss_kb = read_process_rss_kb();
}

char *stomp_pool_stats_json(StompNativePool *pool) {
    StompPoolStats st;
    stomp_pool_stats(pool, &st);
    PoolSb sb = {0};
    psb_printf(&sb,
               "{\"threads\":%d,\"active\":%d,\"queued\":%d,\"completed\":%llu,\"failed\":%llu,"
               "\"rssKb\":%llu,\"uptimeMs\":%llu}",
               st.threads, st.active, st.queued, (unsigned long long) st.completed,
               (unsigned long long) st.failed, (unsigned long long) st.rss_kb,
               (unsigned long long) st.uptime_ms);
    return psb_take(&sb);
}

int stomp_pool_fetch(StompNativePool *pool, StompFetchRequest *req, StompPoolJsonCallback cb, void *userdata) {
    if (!pool || !req) return 0;

    PoolJob *job = (PoolJob *) calloc(1, sizeof(PoolJob));
    if (!job) return 0;

    job->kind = JOB_FETCH;
    job->req = *req;
    memset(req, 0, sizeof(*req));
    job->cb = cb;
    job->userdata = userdata;

    pthread_mutex_lock(&pool->mu);
    if (pool->shutdown) {
        pthread_mutex_unlock(&pool->mu);
        stomp_fetch_request_free(&job->req);
        free(job);
        return 0;
    }
    pool_push_job_locked(pool, job);
    pthread_cond_signal(&pool->cv);
    pthread_mutex_unlock(&pool->mu);
    return 1;
}

int stomp_pool_batch_fetch(StompNativePool *pool, StompFetchRequest *reqs, size_t count, StompPoolJsonCallback cb,
                           void *userdata) {
    if (!pool) return 0;
    if (count == 0) {
        if (cb) cb(strdup("[]"), NULL, userdata);
        return 1;
    }
    if (!reqs) return 0;

    BatchState *batch = (BatchState *) calloc(1, sizeof(BatchState));
    if (!batch) return 0;
    batch->results = (StompFetchResult *) calloc(count, sizeof(StompFetchResult));
    if (!batch->results) {
        free(batch);
        return 0;
    }
    if (pthread_mutex_init(&batch->mu, NULL) != 0) {
        free(batch->results);
        free(batch);
        return 0;
    }
    batch->count = count;
    batch->remaining = count;
    batch->cb = cb;
    batch->userdata = userdata;

    PoolJob **jobs = (PoolJob **) calloc(count, sizeof(PoolJob *));
    if (!jobs) {
        pthread_mutex_destroy(&batch->mu);
        free(batch->results);
        free(batch);
        return 0;
    }

    for (size_t i = 0; i < count; i++) {
        jobs[i] = (PoolJob *) calloc(1, sizeof(PoolJob));
        if (!jobs[i]) {
            for (size_t k = 0; k < i; k++) free(jobs[k]);
            free(jobs);
            pthread_mutex_destroy(&batch->mu);
            free(batch->results);
            free(batch);
            return 0;
        }
        jobs[i]->kind = JOB_BATCH_ITEM;
        jobs[i]->batch = batch;
        jobs[i]->batch_index = i;
    }

    pthread_mutex_lock(&pool->mu);
    if (pool->shutdown) {
        pthread_mutex_unlock(&pool->mu);
        for (size_t i = 0; i < count; i++) free(jobs[i]);
        free(jobs);
        pthread_mutex_destroy(&batch->mu);
        free(batch->results);
        free(batch);
        return 0;
    }
    for (size_t i = 0; i < count; i++) {
        jobs[i]->req = reqs[i];
        memset(&reqs[i], 0, sizeof(reqs[i]));
        pool_push_job_locked(pool, jobs[i]);
    }
    pthread_cond_broadcast(&pool->cv);
    pthread_mutex_unlock(&pool->mu);

    free(jobs);
    return 1;
}

int stomp_pool_holywisp_runtime(StompNativePool *pool, StompPoolJsonCallback cb, void *userdata) {
    if (!pool) return 0;

    PoolJob *job = (PoolJob *) calloc(1, sizeof(PoolJob));
    if (!job) return 0;

    job->kind = JOB_HOLYWISP_RUNTIME;
    job->cb = cb;
    job->userdata = userdata;

    pthread_mutex_lock(&pool->mu);
    if (pool->shutdown) {
        pthread_mutex_unlock(&pool->mu);
        free(job);
        return 0;
    }
    pool_push_job_locked(pool, job);
    pthread_cond_signal(&pool->cv);
    pthread_mutex_unlock(&pool->mu);
    return 1;
}
