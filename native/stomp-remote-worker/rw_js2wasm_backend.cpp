#include "rw_v8.h"
#include "rw_render.h"
#include "rw_webapi.h"
#include "rw_gl.h"

extern "C" __attribute__((weak)) int rw_render_set_canvas_pixels(rw_render_ctx *ctx,
                                                                 uint32_t node_id,
                                                                 uint32_t width,
                                                                 uint32_t height,
                                                                 const uint8_t *rgba,
                                                                 size_t len);

#include <malloc.h>
#include <openssl/bn.h>
#include <openssl/evp.h>
#include <openssl/hmac.h>
#include <openssl/rand.h>
#include <openssl/rsa.h>
#include <openssl/x509.h>
#include <unistd.h>
#include <zlib.h>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <fstream>
#include <mutex>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

// Expose the 7 host WebGL entry points as real JS closures so
// `typeof g.__rw_gl_* === "function"` in rw_gl_polyfill.js succeeds.
// Shared between run_loop() and run_cache_prewarm() so MODULE_CACHE
// keys (data_base, table_base) match across prewarm and real sessions.
static const char *kGlShim =
    "(function(g){"
    "for(const name of ["
    "\"__rw_gl_create_ctx\",\"__rw_gl_resize\",\"__rw_gl_destroy_ctx\","
    "\"__rw_gl_exec_batch\",\"__rw_gl_query\",\"__rw_gl_present\",\"__rw_gl_readback\""
    "]){"
    "const fn=function(...args){return __rw_call_n(name,args);};"
    "g[name]=fn;"
    "}"
    "})(globalThis);";
static const char *kGlShimUrl = "__rw_gl_bindings.js";

extern "C" {

/* Opaque handle exported by rust/js2wasm_runner (libjs2wasm_runner.a).
 * CoroSession is unified with Js2wasmSession. */
typedef struct Js2wasmSession Js2wasmSession;

typedef void (*js2wasm_session_send_cb)(void *user_data, const uint8_t *ptr, size_t len);
typedef void (*js2wasm_session_log_cb)(void *user_data, int32_t level, const uint8_t *ptr, size_t len);
typedef int32_t (*js2wasm_rw_call_fn)(void *user_data,
                                      const uint8_t *arg0_json,
                                      size_t arg0_len,
                                      const uint8_t *arg1_json,
                                      size_t arg1_len,
                                      uint8_t **out_json,
                                      size_t *out_len);
typedef int32_t (*js2wasm_rw_call_args_fn)(void *user_data,
                                           const uint8_t *name_ptr,
                                           size_t name_len,
                                           const uint8_t *args_json,
                                           size_t args_len,
                                           uint8_t **out_json,
                                           size_t *out_len);
typedef void (*js2wasm_free_buf_fn)(uint8_t *ptr, size_t len);

typedef int32_t (*js2wasm_vdom_str_to_i32_fn)(void *user_data, const uint8_t *ptr, size_t len);
typedef int32_t (*js2wasm_vdom_two_i32_to_i32_fn)(void *user_data, int32_t a, int32_t b);
typedef void (*js2wasm_vdom_set_text_fn)(void *user_data, int32_t node_id, const uint8_t *ptr, size_t len);
typedef int32_t (*js2wasm_vdom_get_text_fn)(void *user_data, int32_t node_id, uint8_t *out_ptr, size_t max_len);
typedef void (*js2wasm_vdom_set_attr_fn)(void *user_data,
                                         int32_t node_id,
                                         const uint8_t *k_ptr,
                                         size_t k_len,
                                         const uint8_t *v_ptr,
                                         size_t v_len);
typedef int32_t (*js2wasm_vdom_get_attr_fn)(void *user_data,
                                            int32_t node_id,
                                            const uint8_t *k_ptr,
                                            size_t k_len,
                                            uint8_t *out_ptr,
                                            size_t max_len);
typedef void (*js2wasm_vdom_add_listener_fn)(void *user_data,
                                             int32_t node_id,
                                             const uint8_t *ev_ptr,
                                             size_t ev_len,
                                             int32_t cb_idx);

/* Field-for-field match with rust/js2wasm_runner/src/runtime.rs Js2wasmHostBindings. */
typedef struct Js2wasmHostBindings {
	void *user_data;
	js2wasm_free_buf_fn free_buf;

	/* __rw_* globals (17) */
	js2wasm_session_log_cb rw_log;
	js2wasm_session_send_cb rw_send_binary;
	js2wasm_rw_call_fn rw_fetch_async;
	js2wasm_rw_call_fn rw_set_timer;
	js2wasm_rw_call_fn rw_clear_timer;
	js2wasm_rw_call_fn rw_now_ms;
	js2wasm_rw_call_fn rw_read_file;
	js2wasm_rw_call_fn rw_random_bytes;
	js2wasm_rw_call_fn rw_cookie_get;
	js2wasm_rw_call_fn rw_cookie_set;
	js2wasm_rw_call_fn rw_storage_get;
	js2wasm_rw_call_fn rw_storage_set;
	js2wasm_rw_call_fn rw_storage_remove;
	js2wasm_rw_call_fn rw_storage_clear;
	js2wasm_rw_call_fn rw_crypto_digest;
	js2wasm_rw_call_fn rw_crypto_hmac;
	js2wasm_rw_call_fn rw_zlib;

	/* env::vdom_* imports (8) */
	js2wasm_vdom_str_to_i32_fn vdom_get_by_id;
	js2wasm_vdom_str_to_i32_fn vdom_create_el;
	js2wasm_vdom_two_i32_to_i32_fn vdom_append_child;
	js2wasm_vdom_set_text_fn vdom_set_text;
	js2wasm_vdom_get_text_fn vdom_get_text;
	js2wasm_vdom_set_attr_fn vdom_set_attr;
	js2wasm_vdom_get_attr_fn vdom_get_attr;
	js2wasm_vdom_add_listener_fn vdom_add_listener;
} Js2wasmHostBindings;

/* Persistent session API (rust/js2wasm_runner/src/lib.rs). */
Js2wasmSession *js2wasm_session_create(js2wasm_session_send_cb send_cb,
                                       js2wasm_session_log_cb log_cb,
                                       void *user_data);
int32_t js2wasm_session_set_bindings(Js2wasmSession *sess, const Js2wasmHostBindings *bindings);
int32_t js2wasm_session_set_call_handler(Js2wasmSession *sess, js2wasm_rw_call_args_fn handler);
int32_t js2wasm_session_eval(Js2wasmSession *sess,
                             const uint8_t *src,
                             size_t src_len,
                             const uint8_t *url,
                             size_t url_len);
int32_t js2wasm_session_call_global(Js2wasmSession *sess,
                                    const uint8_t *name,
                                    size_t name_len,
                                    const uint8_t *args_json,
                                    size_t args_len,
                                    uint8_t **out_json,
                                    size_t *out_len);
void js2wasm_session_terminate(Js2wasmSession *sess);
void js2wasm_session_destroy(Js2wasmSession *sess);
int32_t js2wasm_session_take_logs(Js2wasmSession *sess, uint8_t **out_ptr, size_t *out_len);
int32_t js2wasm_session_take_error(Js2wasmSession *sess, uint8_t **out_ptr, size_t *out_len);
void js2wasm_session_free(uint8_t *ptr, size_t len);

/* Coroutine scheduler API (rust/js2wasm_runner/src/coro.rs, unified on Js2wasmSession). */
uint64_t js2wasm_session_spawn_coro(Js2wasmSession *sess,
                                    const uint8_t *src_ptr,
                                    size_t src_len,
                                    const uint8_t *url_ptr,
                                    size_t url_len);
int32_t js2wasm_session_resume_coro(Js2wasmSession *sess, uint64_t handle);
int32_t js2wasm_session_poll_coro(Js2wasmSession *sess,
                                  uint64_t handle,
                                  int32_t *out_status,
                                  char **out_value_json);
int32_t js2wasm_session_kill_coro(Js2wasmSession *sess, uint64_t handle);
int32_t js2wasm_session_answer_host_call(Js2wasmSession *sess,
                                         uint64_t call_id,
                                         const uint8_t *payload_json,
                                         size_t payload_len);
int32_t js2wasm_session_drain_outbound_calls(Js2wasmSession *sess,
                                             uint8_t *out_buf,
                                             size_t out_cap,
                                             size_t *out_len);
int32_t js2wasm_session_step_coros(Js2wasmSession *sess);
uint64_t js2wasm_session_call_global_coro(Js2wasmSession *sess,
                                          const uint8_t *name,
                                          size_t name_len,
                                          const uint8_t *args_json,
                                          size_t args_len);
int32_t js2wasm_session_drain_promises(Js2wasmSession *sess);
int32_t js2wasm_session_take_unhandled(Js2wasmSession *sess,
                                       uint8_t **out_ptr,
                                       size_t *out_len);
int64_t js2wasm_session_next_coro_wait_ms(Js2wasmSession *sess);
void js2wasm_coro_free_cstr(char *ptr);

#ifdef RW_WITH_V8
int rw_v8_impl_init(void);
void rw_v8_impl_shutdown(void);
rw_v8_session *rw_v8_impl_session_create(rw_session_store *store,
                                         rw_v8_send_fn send_fn,
                                         rw_v8_log_fn log_fn,
                                         void *user_data);
void rw_v8_impl_session_destroy(rw_v8_session *sess);
void rw_v8_impl_session_set_callbacks(rw_v8_session *sess,
                                      rw_v8_send_fn send_fn,
                                      rw_v8_log_fn log_fn,
                                      void *user_data);
int rw_v8_impl_eval_script(rw_v8_session *sess,
                           const char *code,
                           const char *filename,
                           char *err_buf,
                           size_t err_buf_len);
int rw_v8_impl_dispatch_binary(rw_v8_session *sess,
                               const uint8_t *data,
                               size_t len,
                               int *handled);
#endif

} /* extern "C" */

namespace {

using Clock = std::chrono::steady_clock;

/* WireProtocol v1 constants (src/vdom/WireProtocol.ts). */
constexpr uint8_t kWireMagic0 = 0x53; /* 'S' */
constexpr uint8_t kWireMagic1 = 0x57; /* 'W' */
constexpr uint8_t kWireVersion = 1;
constexpr size_t kWireHeaderBytes = 12;
constexpr uint8_t kWireFlagLz4 = 1 << 2;
constexpr uint8_t kWireOpInit = 0x01;
constexpr uint8_t kWireOpMutations = 0x06;
constexpr uint8_t kWireOpCanvasFrame = 0x18;
constexpr uint8_t kWireOpCustom = 0x7f;
constexpr uint8_t kWireTagUndefined = 0x00;
constexpr uint8_t kWireTagNull = 0x01;
constexpr uint8_t kWireTagFalse = 0x02;
constexpr uint8_t kWireTagTrue = 0x03;
constexpr uint8_t kWireTagInt32 = 0x04;
constexpr uint8_t kWireTagFloat64 = 0x05;
constexpr uint8_t kWireTagString = 0x06;
constexpr uint8_t kWireTagStrRef = 0x07;
constexpr uint8_t kWireTagBytes = 0x08;
constexpr uint8_t kWireTagArray = 0x09;
constexpr uint8_t kWireTagObject = 0x0a;

/* Minimal WireProtocol v1 reader for extracting client paint-frame
 * capabilities from WIRE_OP_INIT without invoking JS. */
struct WireReader {
	const uint8_t *data;
	size_t len;
	size_t pos;
	std::vector<std::string> str_table;

	bool read_varuint(uint32_t &out) {
		uint32_t v = 0;
		int shift = 0;
		while (pos < len && shift < 35) {
			uint8_t b = data[pos++];
			v |= static_cast<uint32_t>(b & 0x7f) << shift;
			if ((b & 0x80) == 0) {
				out = v;
				return true;
			}
			shift += 7;
		}
		return false;
	}

	bool read_str(std::string &out) {
		if (pos >= len) return false;
		uint8_t tag = data[pos++];
		if (tag == kWireTagString) {
			uint32_t n = 0;
			if (!read_varuint(n) || pos + n > len) return false;
			out.assign(reinterpret_cast<const char *>(data + pos), n);
			pos += n;
			str_table.push_back(out);
			return true;
		}
		if (tag == kWireTagStrRef) {
			uint32_t idx = 0;
			if (!read_varuint(idx) || idx >= str_table.size()) return false;
			out = str_table[idx];
			return true;
		}
		return false;
	}

	bool skip_value(int depth = 0) {
		if (depth > 16 || pos >= len) return false;
		uint8_t tag = data[pos++];
		switch (tag) {
			case kWireTagUndefined:
			case kWireTagNull:
			case kWireTagFalse:
			case kWireTagTrue:
				return true;
			case kWireTagInt32: {
				uint32_t zz = 0;
				return read_varuint(zz);
			}
			case kWireTagFloat64:
				if (pos + 8 > len) return false;
				pos += 8;
				return true;
			case kWireTagString: {
				uint32_t n = 0;
				if (!read_varuint(n) || pos + n > len) return false;
				str_table.emplace_back(reinterpret_cast<const char *>(data + pos), n);
				pos += n;
				return true;
			}
			case kWireTagStrRef: {
				uint32_t idx = 0;
				return read_varuint(idx);
			}
			case kWireTagBytes: {
				uint32_t n = 0;
				if (!read_varuint(n) || pos + n > len) return false;
				pos += n;
				return true;
			}
			case kWireTagArray: {
				uint32_t count = 0;
				if (!read_varuint(count)) return false;
				for (uint32_t i = 0; i < count; i++) {
					if (!skip_value(depth + 1)) return false;
				}
				return true;
			}
			case kWireTagObject: {
				uint32_t count = 0;
				if (!read_varuint(count)) return false;
				for (uint32_t i = 0; i < count; i++) {
					std::string k;
					if (!read_str(k)) return false;
					if (!skip_value(depth + 1)) return false;
				}
				return true;
			}
			default:
				return false;
		}
	}
};

struct PaintInitCaps {
	bool found_init = false;
	bool has_paint_frames = false;
	bool paint_frames = false;
	std::string codec;
	int32_t fps = 0;
	int32_t bitrate = 0;
	int32_t width = 0;
	int32_t height = 0;
};

PaintInitCaps parse_init_paint_caps(const uint8_t *data, size_t len) {
	PaintInitCaps caps;
	if (!data || len < kWireHeaderBytes + 2) return caps;
	if (data[0] != kWireMagic0 || data[1] != kWireMagic1 || data[2] != kWireVersion) return caps;
	if (data[4] != kWireOpInit) return caps;
	if (data[3] != 0) return caps; /* skip compressed frames */
	caps.found_init = true;

	WireReader r{data, len, kWireHeaderBytes, {}};
	if (r.pos >= r.len || r.data[r.pos++] != kWireTagObject) return caps;
	uint32_t count = 0;
	if (!r.read_varuint(count)) return caps;
	for (uint32_t i = 0; i < count && r.pos < r.len; i++) {
		std::string key;
		if (!r.read_str(key)) break;
		if (r.pos >= r.len) break;
		uint8_t vtag = r.data[r.pos];
		if (key == "paintFrames" && (vtag == kWireTagTrue || vtag == kWireTagFalse)) {
			r.pos++;
			caps.has_paint_frames = true;
			caps.paint_frames = (vtag == kWireTagTrue);
		} else if (key == "paintFrameCodec" && (vtag == kWireTagString || vtag == kWireTagStrRef)) {
			if (!r.read_str(caps.codec)) break;
		} else if ((key == "paintFrameFps" || key == "paintFrameBitrate" ||
		            key == "viewportWidth" || key == "viewportHeight") &&
		           (vtag == kWireTagInt32 || vtag == kWireTagFloat64)) {
			int32_t val = 0;
			r.pos++;
			if (vtag == kWireTagInt32) {
				uint32_t zz = 0;
				if (!r.read_varuint(zz)) break;
				val = static_cast<int32_t>((zz >> 1) ^ -(zz & 1));
			} else {
				if (r.pos + 8 > r.len) break;
				double dv = 0.0;
				std::memcpy(&dv, r.data + r.pos, 8);
				r.pos += 8;
				val = static_cast<int32_t>(dv);
			}
			if (key == "paintFrameFps") caps.fps = val;
			else if (key == "paintFrameBitrate") caps.bitrate = val;
			else if (key == "viewportWidth") caps.width = val;
			else if (key == "viewportHeight") caps.height = val;
		} else {
			if (!r.skip_value()) break;
		}
	}
	return caps;
}

int64_t monotonic_ms() {
	return std::chrono::duration_cast<std::chrono::milliseconds>(
	           Clock::now().time_since_epoch())
	    .count();
}

std::string get_exe_dir() {
	char buf[4096];
	ssize_t n = readlink("/proc/self/exe", buf, sizeof(buf) - 1);
	if (n <= 0) return {};
	buf[n] = '\0';
	std::string p(buf, static_cast<size_t>(n));
	size_t slash = p.rfind('/');
	if (slash == std::string::npos) return {};
	return p.substr(0, slash);
}

bool file_exists(const std::string &path) {
	std::ifstream f(path, std::ios::binary);
	return f.good();
}

std::string resolve_native_dir() {
	const char *env = std::getenv("STOMP_RW_NATIVE_DIR");
	if (env && *env) return std::string(env);
	std::string exe_dir = get_exe_dir();
	if (!exe_dir.empty() && file_exists(exe_dir + "/rw_bootstrap.js")) return exe_dir;
	if (file_exists("./rw_bootstrap.js")) return ".";
	if (file_exists("native/stomp-remote-worker/rw_bootstrap.js")) {
		return "native/stomp-remote-worker";
	}
	return exe_dir.empty() ? std::string(".") : exe_dir;
}

std::string resolve_dist_dir(const std::string &native_dir) {
	const char *env = std::getenv("STOMP_RW_DIST_DIR");
	if (env && *env) return std::string(env);
	if (file_exists("./dist/vdomWorker.js")) return "./dist";
	std::string rel = native_dir + "/../../dist";
	if (file_exists(rel + "/vdomWorker.js")) return rel;
	std::string sibling = native_dir + "/dist";
	if (file_exists(sibling + "/vdomWorker.js")) return sibling;
	return "./dist";
}

bool use_v8_engine() {
	const char *v = std::getenv("STOMP_RW_ENGINE");
	if (!v || !*v) return false;
	return std::strcmp(v, "v8") == 0;
}

bool read_file_bytes(const std::string &path, std::vector<uint8_t> &out) {
	std::ifstream f(path, std::ios::binary | std::ios::ate);
	if (!f.is_open()) return false;
	std::streamsize sz = f.tellg();
	if (sz < 0 || sz > 64 * 1024 * 1024) return false;
	f.seekg(0, std::ios::beg);
	out.resize(static_cast<size_t>(sz));
	if (sz > 0 && !f.read(reinterpret_cast<char *>(out.data()), sz)) {
		out.clear();
		return false;
	}
	return true;
}

bool is_safe_rel_path(const std::string &rel) {
	if (rel.empty()) return false;
	if (rel[0] == '/' || rel[0] == '\\') return false;
	if (rel.find("..") != std::string::npos) return false;
	if (rel.find('\0') != std::string::npos) return false;
	return true;
}

void write_json_out(const std::string &json, uint8_t **out_json, size_t *out_len) {
	if (!out_json || !out_len) return;
	*out_json = nullptr;
	*out_len = 0;
	if (json.empty()) return;
	uint8_t *buf = static_cast<uint8_t *>(std::malloc(json.size()));
	if (!buf) return;
	std::memcpy(buf, json.data(), json.size());
	*out_json = buf;
	*out_len = json.size();
}

void rw_free_buf(uint8_t *ptr, size_t /*len*/) {
	std::free(ptr);
}

std::string json_quote(const std::string &s) {
	std::string out;
	out.reserve(s.size() + 2);
	out.push_back('"');
	for (unsigned char c : s) {
		switch (c) {
			case '"': out += "\\\""; break;
			case '\\': out += "\\\\"; break;
			case '\b': out += "\\b"; break;
			case '\f': out += "\\f"; break;
			case '\n': out += "\\n"; break;
			case '\r': out += "\\r"; break;
			case '\t': out += "\\t"; break;
			default:
				if (c < 0x20) {
					char esc[8];
					std::snprintf(esc, sizeof(esc), "\\u%04x", c);
					out += esc;
				} else {
					out.push_back(static_cast<char>(c));
				}
				break;
		}
	}
	out.push_back('"');
	return out;
}

std::string bytes_to_json_array(const uint8_t *data, size_t len) {
	std::string out;
	out.reserve(len * 4 + 2);
	out.push_back('[');
	for (size_t i = 0; i < len; i++) {
		if (i > 0) out.push_back(',');
		char num[8];
		std::snprintf(num, sizeof(num), "%u", static_cast<unsigned>(data[i]));
		out += num;
	}
	out.push_back(']');
	return out;
}

std::string arg_to_str(const uint8_t *ptr, size_t len) {
	if (!ptr || len == 0) return {};
	std::string s(reinterpret_cast<const char *>(ptr), len);
	while (!s.empty() && std::isspace(static_cast<unsigned char>(s.front()))) s.erase(s.begin());
	while (!s.empty() && std::isspace(static_cast<unsigned char>(s.back()))) s.pop_back();
	if (s.size() >= 2 && s.front() == '"' && s.back() == '"') {
		std::string out;
		out.reserve(s.size() - 2);
		for (size_t i = 1; i + 1 < s.size(); i++) {
			if (s[i] == '\\' && i + 2 < s.size()) {
				char e = s[++i];
				if (e == 'n') out.push_back('\n');
				else if (e == 'r') out.push_back('\r');
				else if (e == 't') out.push_back('\t');
				else if (e == 'b') out.push_back('\b');
				else if (e == 'f') out.push_back('\f');
				else out.push_back(e);
			} else {
				out.push_back(s[i]);
			}
		}
		return out;
	}
	if (s == "null" || s == "undefined") return {};
	return s;
}

int64_t arg_to_i64(const uint8_t *ptr, size_t len, int64_t fallback = 0) {
	std::string s = arg_to_str(ptr, len);
	if (s.empty()) return fallback;
	char *end = nullptr;
	long long v = std::strtoll(s.c_str(), &end, 10);
	if (end == s.c_str()) return fallback;
	return static_cast<int64_t>(v);
}

bool parse_json_bytes_array(const uint8_t *ptr, size_t len, std::vector<uint8_t> &out) {
	out.clear();
	if (!ptr || len == 0) return false;
	size_t i = 0;
	while (i < len && std::isspace(ptr[i])) i++;
	if (i < len && ptr[i] == '[') {
		i++;
		while (i < len) {
			while (i < len && std::isspace(ptr[i])) i++;
			if (i < len && ptr[i] == ']') return true;
			char *end = nullptr;
			long v = std::strtol(reinterpret_cast<const char *>(ptr + i), &end, 10);
			if (end == reinterpret_cast<const char *>(ptr + i)) return false;
			out.push_back(static_cast<uint8_t>(v & 0xff));
			i = static_cast<size_t>(end - reinterpret_cast<const char *>(ptr));
			while (i < len && std::isspace(ptr[i])) i++;
			if (i < len && ptr[i] == ',') {
				i++;
				continue;
			}
			if (i < len && ptr[i] == ']') return true;
			break;
		}
		return false;
	}
	std::string s = arg_to_str(ptr, len);
	out.assign(s.begin(), s.end());
	return true;
}

const EVP_MD *resolve_evp_md(const std::string &alg) {
	std::string u;
	u.reserve(alg.size());
	for (unsigned char c : alg) {
		if (c == '-' || c == '_') continue;
		u.push_back(static_cast<char>(std::toupper(c)));
	}
	if (u == "SHA1") return EVP_sha1();
	if (u == "SHA256") return EVP_sha256();
	if (u == "SHA384") return EVP_sha384();
	if (u == "SHA512") return EVP_sha512();
	return nullptr;
}

/* Minimal WireProtocol v1 encoder for outbound VDOM mutations. */
struct WireBuf {
	std::vector<uint8_t> data;
	void u8(uint8_t v) { data.push_back(v); }
	void varuint(size_t v) {
		do {
			uint8_t b = static_cast<uint8_t>(v & 0x7f);
			v >>= 7;
			if (v) b |= 0x80;
			u8(b);
		} while (v);
	}
	void zigzag(int32_t v) {
		uint32_t zz = static_cast<uint32_t>((v << 1) ^ (v >> 31));
		varuint(zz);
	}
	void str(const std::string &s) {
		u8(kWireTagString);
		varuint(s.size());
		data.insert(data.end(), s.begin(), s.end());
	}
	void i32(int32_t v) {
		u8(kWireTagInt32);
		zigzag(v);
	}
	void finish(uint8_t opcode, uint16_t seq) {
		uint32_t raw_len = static_cast<uint32_t>(data.size() - kWireHeaderBytes);
		data[0] = kWireMagic0;
		data[1] = kWireMagic1;
		data[2] = kWireVersion;
		data[3] = 0;
		data[4] = opcode;
		data[5] = 0;
		data[6] = static_cast<uint8_t>(seq & 0xff);
		data[7] = static_cast<uint8_t>((seq >> 8) & 0xff);
		data[8] = static_cast<uint8_t>(raw_len & 0xff);
		data[9] = static_cast<uint8_t>((raw_len >> 8) & 0xff);
		data[10] = static_cast<uint8_t>((raw_len >> 16) & 0xff);
		data[11] = static_cast<uint8_t>((raw_len >> 24) & 0xff);
	}
};

struct TimerEntry {
	int64_t id = 0;
	int64_t due_ms = 0;
	int64_t interval_ms = 1;
	bool repeat = false;
};

struct Task {
	enum Kind { BINARY, FETCH_DONE, EVAL_CODE, WS_EVENT, WORKER_EVENT } kind = BINARY;
	std::vector<uint8_t> bytes;
	int64_t req_id = 0;
	int fetch_rc = 0;
	rw_fetch_result fetch_res{};
	std::string code;
	std::string filename;
	int64_t target_id = 0;
	std::string ev_type;
	int close_code = 0;
	bool is_binary = false;
	std::string payload_json;
};

struct VdomNode {
	int32_t id = 0;
	std::string tag;
	std::string text;
	std::unordered_map<std::string, std::string> attrs;
	std::vector<int32_t> children;
	std::vector<std::pair<std::string, int32_t>> listeners;
};

struct Js2wasmWorkerSession {
	rw_session_store *store = nullptr;
	std::mutex cb_mu;
	rw_v8_send_fn send_fn = nullptr;
	rw_v8_log_fn log_fn = nullptr;
	void *user_data = nullptr;

	static constexpr int kMaxConcurrentFetches = 64;
	static constexpr size_t kMaxQueuedFetches = 1024;
	struct PendingFetch {
		int64_t req_id = 0;
		std::string url;
		std::string method = "GET";
		std::vector<uint8_t> body;
	};

	std::mutex mu;
	std::condition_variable cv;
	std::deque<Task> queue;
	std::vector<TimerEntry> timers;
	std::atomic<bool> stop{false};
	std::mutex fetch_mu;
	std::deque<PendingFetch> pending_fetches;
	std::atomic<int> inflight_fetches{0};
	std::atomic<bool> has_binary_handler{false};
	std::atomic<uint16_t> wire_seq{1};
	std::thread thread;

	std::mutex vdom_mu;
	int32_t next_node_id = 1;
	std::unordered_map<int32_t, VdomNode> nodes;
	std::unordered_map<std::string, int32_t> id_index;

	std::mutex coro_mu;
	std::vector<uint64_t> active_coros;

	std::atomic<Js2wasmSession *> js_sess{nullptr};
	std::atomic<rw_render_ctx *> render{nullptr};
	rw_webapi_state *webapi = nullptr;
	rw_ws_manager *ws_mgr = nullptr;
	rw_worker_manager *worker_mgr = nullptr;
	rw_gl_mgr *gl_mgr = nullptr;
	std::atomic<bool> render_dirty{false};
	std::atomic<bool> paint_frames_enabled{false};
	uint32_t render_target_fps = 30;
	uint32_t render_target_bitrate = 2000000;
	int64_t last_render_flush_ms = 0;
	uint64_t unhandled_rej_suppressed = 0;
	int64_t unhandled_rej_window_start_ms = 0;
	uint32_t unhandled_rej_in_window = 0;
	Clock::time_point start_time;
	std::string dist_dir;
	std::string native_dir;

	void enqueue(Task &&t) {
		{
			std::lock_guard<std::mutex> lk(mu);
			if (stop.load()) {
				if (t.kind == Task::FETCH_DONE) rw_fetch_result_free(&t.fetch_res);
				return;
			}
			queue.push_back(std::move(t));
		}
		cv.notify_one();
	}

	void log_msg(int level, const std::string &msg) {
		rw_v8_log_fn fn = nullptr;
		void *ud = nullptr;
		{
			std::lock_guard<std::mutex> lk(cb_mu);
			fn = log_fn;
			ud = user_data;
		}
		if (fn) fn(ud, level, msg.c_str());
		else std::fprintf(stderr, "[rw-js2wasm:%d] %s\n", level, msg.c_str());
	}

	void send_bytes(const uint8_t *ptr, size_t len) {
		if (!ptr || len == 0) return;
		rw_v8_send_fn fn = nullptr;
		void *ud = nullptr;
		{
			std::lock_guard<std::mutex> lk(cb_mu);
			fn = send_fn;
			ud = user_data;
		}
		if (fn) fn(ud, ptr, len);
	}

	void emit_vdom_mutation(const std::string &op,
	                        int32_t node_id,
	                        const std::string &a,
	                        const std::string &b,
	                        int32_t extra = 0) {
		if (rw_render_ctx *rc = render.load()) {
			if (op == "createElement") {
				rw_render_create_element(rc, static_cast<uint32_t>(node_id), a.c_str());
				render_dirty.store(true);
			} else if (op == "appendChild") {
				rw_render_append_child(rc, static_cast<uint32_t>(node_id), static_cast<uint32_t>(extra));
				render_dirty.store(true);
			} else if (op == "setText") {
				rw_render_set_text(rc, static_cast<uint32_t>(node_id), a.c_str(), a.size());
				render_dirty.store(true);
			} else if (op == "setAttr") {
				rw_render_set_attr(rc, static_cast<uint32_t>(node_id), a.c_str(), b.c_str());
				render_dirty.store(true);
			}
		}
		WireBuf wb;
		wb.data.resize(kWireHeaderBytes, 0);
		wb.u8(kWireTagObject);
		wb.varuint(6);
		wb.str("kind");
		wb.str("MUTATIONS");
		wb.str("op");
		wb.str(op);
		wb.str("nodeId");
		wb.i32(node_id);
		wb.str("a");
		wb.str(a);
		wb.str("b");
		wb.str(b);
		wb.str("extra");
		wb.i32(extra);
		wb.finish(kWireOpCustom, wire_seq.fetch_add(1));
		send_bytes(wb.data.data(), wb.data.size());
	}

	void drain_and_forward_outbound_coro_calls() {
		Js2wasmSession *s = js_sess.load();
		if (!s) return;
		std::vector<uint8_t> buf(4096);
		size_t out_len = 0;
		int32_t rc = js2wasm_session_drain_outbound_calls(s, buf.data(), buf.size(), &out_len);
		if (rc == -2 && out_len > 0) {
			buf.resize(out_len);
			rc = js2wasm_session_drain_outbound_calls(s, buf.data(), buf.size(), &out_len);
		}
		if (rc != 0 || out_len <= 2) return; /* empty "[]" */
		std::string calls_json(reinterpret_cast<const char *>(buf.data()), out_len);
		WireBuf wb;
		wb.data.resize(kWireHeaderBytes, 0);
		wb.u8(kWireTagObject);
		wb.varuint(2);
		wb.str("kind");
		wb.str("CORO_HOST_CALL");
		wb.str("calls");
		wb.str(calls_json);
		wb.finish(kWireOpCustom, wire_seq.fetch_add(1));
		send_bytes(wb.data.data(), wb.data.size());
	}

	void apply_paint_init_caps(const uint8_t *data, size_t len) {
		PaintInitCaps caps = parse_init_paint_caps(data, len);
		if (!caps.found_init) return;
		if (webapi && (caps.width >= 16 || caps.height >= 16 || caps.fps > 0)) {
			int32_t vw = caps.width >= 16 ? caps.width : 1280;
			int32_t vh = caps.height >= 16 ? caps.height : 720;
			uint32_t vfps = caps.fps > 0 ? static_cast<uint32_t>(std::clamp<int32_t>(caps.fps, 1, 60)) : render_target_fps;
			rw_webapi_set_viewport(webapi, vw, vh, 1.0, vfps);
		}
		rw_render_ctx *rc = render.load();
		if (caps.has_paint_frames) {
			paint_frames_enabled.store(caps.paint_frames);
		}
		if (!rc) return;
		if (caps.width >= 16 && caps.height >= 16) {
			rw_render_resize(rc, static_cast<uint32_t>(caps.width), static_cast<uint32_t>(caps.height));
		}
		if (caps.fps > 0) {
			render_target_fps = static_cast<uint32_t>(std::clamp<int32_t>(caps.fps, 1, 60));
		}
		if (caps.bitrate >= 100000) {
			render_target_bitrate = static_cast<uint32_t>(caps.bitrate);
		}
		if (!caps.codec.empty()) {
			if (caps.codec == "h264") rw_render_set_codec(rc, RW_RENDER_CODEC_H264);
			else if (caps.codec == "png") rw_render_set_codec(rc, RW_RENDER_CODEC_PNG);
			else if (caps.codec == "zlib") rw_render_set_codec(rc, RW_RENDER_CODEC_ZLIB);
			else if (caps.codec == "raw") rw_render_set_codec(rc, RW_RENDER_CODEC_RAW);
		} else if (caps.paint_frames) {
			rw_render_set_codec(rc, RW_RENDER_CODEC_H264);
		}
		rw_render_set_video_options(rc, render_target_fps, render_target_bitrate);
		if (paint_frames_enabled.load()) {
			rw_render_request_keyframe(rc);
			render_dirty.store(true);
		}
	}

	int64_t next_render_due_ms(int64_t now) const {
		if (!paint_frames_enabled.load() || !render_dirty.load()) return -1;
		int64_t interval_ms = std::max<int64_t>(1, 1000 / std::max<uint32_t>(1, render_target_fps));
		int64_t due = last_render_flush_ms + interval_ms;
		return (due <= now) ? now : due;
	}

	void flush_render_if_dirty() {
		if (!paint_frames_enabled.load()) return;
		if (!render_dirty.load()) return;
		int64_t now = monotonic_ms();
		int64_t interval_ms = std::max<int64_t>(1, 1000 / std::max<uint32_t>(1, render_target_fps));
		if (last_render_flush_ms > 0 && (now - last_render_flush_ms) < interval_ms) {
			return;
		}
		if (!render_dirty.exchange(false)) return;
		rw_render_ctx *rc = render.load();
		if (!rc) return;
		last_render_flush_ms = now;
		size_t flen = 0;
		(void)rw_render_flush_frame(rc, 0.0f, &flen);
	}

	void drain_logs() {
		Js2wasmSession *s = js_sess.load();
		if (!s) return;
		uint8_t *ptr = nullptr;
		size_t len = 0;
		if (js2wasm_session_take_logs(s, &ptr, &len) == 0 && ptr && len > 0) {
			/* Logs are already forwarded live by b_rw_log; release buffer here. */
		}
		if (ptr) js2wasm_session_free(ptr, len);
	}

	std::string take_error() {
		Js2wasmSession *s = js_sess.load();
		if (!s) return {};
		uint8_t *ptr = nullptr;
		size_t len = 0;
		std::string err;
		if (js2wasm_session_take_error(s, &ptr, &len) == 0 && ptr && len > 0) {
			err.assign(reinterpret_cast<const char *>(ptr), len);
		}
		if (ptr) js2wasm_session_free(ptr, len);
		return err;
	}

	bool eval_source(const std::string &src, const std::string &label, std::string *err_out = nullptr) {
		Js2wasmSession *s = js_sess.load();
		if (!s) return false;
		int64_t t_start = monotonic_ms();
		int32_t rc = js2wasm_session_eval(
		    s,
		    reinterpret_cast<const uint8_t *>(src.data()),
		    src.size(),
		    reinterpret_cast<const uint8_t *>(label.data()),
		    label.size());
		int64_t elapsed = monotonic_ms() - t_start;
		drain_logs();
		if (rc != 0) {
			std::string err = take_error();
			if (err.empty()) err = "js2wasm eval exited with code " + std::to_string(rc);
			log_msg(3, label + " (" + std::to_string(elapsed) + "ms): " + err);
			if (err_out) *err_out = err;
			return false;
		}
		log_msg(1, "loaded " + label + " (" + std::to_string(src.size()) + "B) in " + std::to_string(elapsed) + "ms");
		if (src.find("__rw_on_binary") != std::string::npos) {
			has_binary_handler.store(true);
		}
		return true;
	}

	bool eval_file(const std::string &path, const char *label) {
		std::vector<uint8_t> bytes;
		if (!read_file_bytes(path, bytes)) {
			log_msg(3, std::string("failed to read ") + path);
			return false;
		}
		std::string src(reinterpret_cast<const char *>(bytes.data()), bytes.size());
		return eval_source(src, label ? label : path);
	}

	void call_global(const char *name, const std::string &arg_json, const char *ctx_label) {
		Js2wasmSession *s = js_sess.load();
		if (!s || !name) return;
		uint8_t *out_ptr = nullptr;
		size_t out_len = 0;
		int32_t rc = js2wasm_session_call_global(
		    s,
		    reinterpret_cast<const uint8_t *>(name),
		    std::strlen(name),
		    reinterpret_cast<const uint8_t *>(arg_json.data()),
		    arg_json.size(),
		    &out_ptr,
		    &out_len);
		if (out_ptr) js2wasm_session_free(out_ptr, out_len);
		drain_logs();
		if (rc != 0) {
			std::string err = take_error();
			log_msg(3, std::string(ctx_label) + " (" + name + "): " + (err.empty() ? ("rc=" + std::to_string(rc)) : err));
			if (std::strcmp(name, "__rw_on_binary") == 0 &&
			    err.find("is not defined") != std::string::npos) {
				has_binary_handler.store(false);
			}
		}
	}

	void pump_coros_and_promises(Js2wasmSession *s) {
		if (!s) return;
		js2wasm_session_drain_promises(s);
		js2wasm_session_step_coros(s);
		js2wasm_session_drain_promises(s);
		drain_and_forward_outbound_coro_calls();
		static constexpr int64_t kRejWindowMs = 1000;
		static constexpr uint32_t kRejMaxPerWindow = 50;
		static constexpr size_t kRejMaxMsgLen = 2048;
		static constexpr uint32_t kRejMaxDrainPerPump = 4096;
		uint8_t *rej_ptr = nullptr;
		size_t rej_len = 0;
		uint32_t drained = 0;
		while (drained < kRejMaxDrainPerPump &&
		       js2wasm_session_take_unhandled(s, &rej_ptr, &rej_len) == 1) {
			drained++;
			std::string msg =
			    (rej_ptr && rej_len > 0)
			        ? std::string(reinterpret_cast<const char *>(rej_ptr), rej_len)
			        : std::string("undefined");
			if (rej_ptr) js2wasm_session_free(rej_ptr, rej_len);
			rej_ptr = nullptr;
			rej_len = 0;

			int64_t now = monotonic_ms();
			if (unhandled_rej_window_start_ms == 0 ||
			    now - unhandled_rej_window_start_ms >= kRejWindowMs) {
				if (unhandled_rej_suppressed > 0) {
					log_msg(3, "unhandled promise rejection: suppressed " +
					               std::to_string(unhandled_rej_suppressed) +
					               " additional rejection(s) in previous " +
					               std::to_string(kRejWindowMs) + "ms window");
					unhandled_rej_suppressed = 0;
				}
				unhandled_rej_window_start_ms = now;
				unhandled_rej_in_window = 0;
			}
			if (unhandled_rej_in_window < kRejMaxPerWindow) {
				unhandled_rej_in_window++;
				if (msg.size() > kRejMaxMsgLen) {
					msg.resize(kRejMaxMsgLen);
					msg += "...[truncated]";
				}
				log_msg(3, "unhandled promise rejection: " + msg);
				if (unhandled_rej_in_window == kRejMaxPerWindow) {
					log_msg(3, "unhandled promise rejection: rate limit reached (" +
					               std::to_string(kRejMaxPerWindow) +
					               "/" + std::to_string(kRejWindowMs) +
					               "ms); suppressing further logs");
				}
			} else {
				unhandled_rej_suppressed++;
			}
		}
	}

	void run_task(Task &t) {
		if (t.kind == Task::BINARY) {
			apply_paint_init_caps(t.bytes.data(), t.bytes.size());
			/* Wrap as a 1-element arg list [[b0,b1,...]] so the callee receives a
			 * single allocated TAG_HI_ARR byte array in __rw_on_binary(u8). Run on a
			 * coroutine so `await g.fetch(...)` suspends without blocking FETCH_DONE. */
			std::string arg = "[" + bytes_to_json_array(t.bytes.data(), t.bytes.size()) + "]";
			if (Js2wasmSession *s = js_sess.load()) {
				const char *fn_name = "__rw_on_binary";
				js2wasm_session_call_global_coro(
				    s,
				    reinterpret_cast<const uint8_t *>(fn_name),
				    std::strlen(fn_name),
				    reinterpret_cast<const uint8_t *>(arg.data()),
				    arg.size());
			}
		} else if (t.kind == Task::FETCH_DONE) {
			/* Pass 2 args (reqId, res) with headers and body matching rw_bootstrap.js:777. */
			std::string hdrs = "[";
			for (size_t i = 0; i < t.fetch_res.header_count; i++) {
				if (i > 0) hdrs.push_back(',');
				hdrs.push_back('[');
				hdrs += json_quote(t.fetch_res.headers[i].name ? t.fetch_res.headers[i].name : "");
				hdrs.push_back(',');
				hdrs += json_quote(t.fetch_res.headers[i].value ? t.fetch_res.headers[i].value : "");
				hdrs.push_back(']');
			}
			hdrs.push_back(']');
			std::string body_arr = bytes_to_json_array(t.fetch_res.body, t.fetch_res.body_len);
			std::string args = "[" + std::to_string(t.req_id) + ",{\"ok\":" +
			                   (t.fetch_rc == 0 ? "true" : "false") +
			                   ",\"status\":" + std::to_string(t.fetch_res.status) +
			                   ",\"statusText\":" + json_quote(t.fetch_res.status_text ? t.fetch_res.status_text : "") +
			                   ",\"url\":" + json_quote(t.fetch_res.final_url ? t.fetch_res.final_url : "") +
			                   ",\"error\":" + json_quote(t.fetch_res.error ? t.fetch_res.error : "") +
			                   ",\"headers\":" + hdrs +
			                   ",\"body\":" + body_arr + "}]";
			call_global("__rw_on_fetch_done", args, "on_fetch_done");
			rw_fetch_result_free(&t.fetch_res);
		} else if (t.kind == Task::EVAL_CODE) {
			eval_source(t.code, t.filename);
		} else if (t.kind == Task::WS_EVENT) {
			std::string data_json = t.is_binary
			                            ? bytes_to_json_array(t.bytes.data(), t.bytes.size())
			                            : json_quote(std::string(reinterpret_cast<const char *>(t.bytes.data()), t.bytes.size()));
			std::string args = "[" + std::to_string(t.target_id) + "," +
			                   json_quote(t.ev_type) + "," +
			                   std::to_string(t.close_code) + "," +
			                   data_json + "," +
			                   (t.is_binary ? "true" : "false") + "]";
			call_global("__rw_on_ws_event", args, "on_ws_event");
		} else if (t.kind == Task::WORKER_EVENT) {
			std::string args = "[" + std::to_string(t.target_id) + "," +
			                   json_quote(t.ev_type) + "," +
			                   json_quote(t.payload_json) + "]";
			call_global("__rw_on_worker_event", args, "on_worker_event");
		}
		if (Js2wasmSession *s = js_sess.load()) {
			pump_coros_and_promises(s);
		}
		flush_render_if_dirty();
	}

	void run_timer(int64_t id) {
		call_global("__rw_on_timer", std::to_string(id), "on_timer");
		if (Js2wasmSession *s = js_sess.load()) {
			pump_coros_and_promises(s);
		}
		flush_render_if_dirty();
	}

	void run_loop();
};

/* --- 17 __rw_* host callbacks bound into Js2wasmHostBindings --- */

void b_rw_log(void *ud, int32_t level, const uint8_t *ptr, size_t len) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess) return;
	std::string msg = (ptr && len > 0) ? std::string(reinterpret_cast<const char *>(ptr), len) : std::string();
	sess->log_msg(level, msg);
}

void on_ws_event_cb(void *ud,
                    int64_t ws_id,
                    const char *event_type,
                    int close_code,
                    const uint8_t *data,
                    size_t data_len,
                    int is_binary) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess) return;
	Task t;
	t.kind = Task::WS_EVENT;
	t.target_id = ws_id;
	t.ev_type = event_type ? event_type : "";
	t.close_code = close_code;
	t.is_binary = (is_binary != 0);
	if (data && data_len > 0) t.bytes.assign(data, data + data_len);
	sess->enqueue(std::move(t));
}

void on_worker_event_cb(void *ud,
                        int64_t worker_id,
                        const char *event_type,
                        const char *payload_json) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess) return;
	Task t;
	t.kind = Task::WORKER_EVENT;
	t.target_id = worker_id;
	t.ev_type = event_type ? event_type : "";
	t.payload_json = payload_json ? payload_json : "";
	sess->enqueue(std::move(t));
}

void handle_canvas_frame_intercept(Js2wasmWorkerSession *sess, const uint8_t *data, size_t len) {
	if (!sess || !data || len < kWireHeaderBytes + 2) return;
	if (data[0] != kWireMagic0 || data[1] != kWireMagic1 || data[2] != kWireVersion) return;
	if (data[3] != 0 || data[4] != kWireOpCanvasFrame) return;
	rw_render_ctx *rc = sess->render.load();
	if (!rc || !rw_render_set_canvas_pixels) return;

	WireReader r{data, len, kWireHeaderBytes, {}};
	if (r.pos >= r.len || r.data[r.pos++] != kWireTagObject) return;
	uint32_t count = 0;
	if (!r.read_varuint(count)) return;
	int64_t node_id = -1;
	int32_t width = 0, height = 0;
	const uint8_t *pixels = nullptr;
	size_t pixels_len = 0;
	auto read_num = [&](int32_t &out) -> bool {
		if (r.pos >= r.len) return false;
		uint8_t tag = r.data[r.pos++];
		if (tag == kWireTagInt32) {
			uint32_t zz = 0;
			if (!r.read_varuint(zz)) return false;
			out = static_cast<int32_t>((zz >> 1) ^ -(zz & 1));
			return true;
		}
		if (tag == kWireTagFloat64) {
			if (r.pos + 8 > r.len) return false;
			double dv = 0.0;
			std::memcpy(&dv, r.data + r.pos, 8);
			r.pos += 8;
			out = static_cast<int32_t>(dv);
			return true;
		}
		r.pos--;
		return r.skip_value();
	};
	for (uint32_t i = 0; i < count && r.pos < r.len; i++) {
		std::string key;
		if (!r.read_str(key)) break;
		if (key == "nodeId") {
			int32_t v = -1;
			if (!read_num(v)) break;
			node_id = v;
		} else if (key == "width") {
			if (!read_num(width)) break;
		} else if (key == "height") {
			if (!read_num(height)) break;
		} else if (key == "pixels" && r.pos < r.len && r.data[r.pos] == kWireTagBytes) {
			r.pos++;
			uint32_t n = 0;
			if (!r.read_varuint(n) || r.pos + n > r.len) break;
			pixels = r.data + r.pos;
			pixels_len = n;
			r.pos += n;
		} else {
			if (!r.skip_value()) break;
		}
	}
	if (node_id >= 0 && width > 0 && height > 0 && pixels && pixels_len > 0) {
		if (rw_render_set_canvas_pixels(rc,
		                                static_cast<uint32_t>(node_id),
		                                static_cast<uint32_t>(width),
		                                static_cast<uint32_t>(height),
		                                pixels,
		                                pixels_len) == 0) {
			sess->render_dirty.store(true);
			sess->cv.notify_one();
		}
	}
}

static uint32_t read_u32_le(const uint8_t *p) {
	return static_cast<uint32_t>(p[0]) |
	       (static_cast<uint32_t>(p[1]) << 8) |
	       (static_cast<uint32_t>(p[2]) << 16) |
	       (static_cast<uint32_t>(p[3]) << 24);
}

static bool lz4_decompress_block(const uint8_t *src,
                                 size_t src_len,
                                 uint32_t raw_len,
                                 std::vector<uint8_t> &out) {
	constexpr size_t kMaxRaw = 64U * 1024U * 1024U;
	if (raw_len > kMaxRaw) return false;
	out.clear();
	out.resize(raw_len);
	size_t sp = 0;
	size_t dp = 0;
	while (sp < src_len) {
		uint8_t token = src[sp++];
		size_t lit_len = token >> 4;
		if (lit_len == 15) {
			uint8_t b = 0;
			do {
				if (sp >= src_len) return false;
				b = src[sp++];
				lit_len += b;
			} while (b == 255);
		}
		if (sp + lit_len > src_len || dp + lit_len > raw_len) return false;
		if (lit_len > 0) {
			std::memcpy(out.data() + dp, src + sp, lit_len);
			sp += lit_len;
			dp += lit_len;
		}
		if (sp >= src_len) break;
		if (sp + 2 > src_len) return false;
		size_t offset = static_cast<size_t>(src[sp]) | (static_cast<size_t>(src[sp + 1]) << 8);
		sp += 2;
		if (offset == 0 || offset > dp) return false;
		size_t match_len = (token & 0x0f) + 4;
		if ((token & 0x0f) == 15) {
			uint8_t b = 0;
			do {
				if (sp >= src_len) return false;
				b = src[sp++];
				match_len += b;
			} while (b == 255);
		}
		if (dp + match_len > raw_len) return false;
		for (size_t i = 0; i < match_len; i++) {
			out[dp + i] = out[dp + i - offset];
		}
		dp += match_len;
	}
	return dp == raw_len;
}

void handle_mutations_intercept(Js2wasmWorkerSession *sess, const uint8_t *data, size_t len) {
	if (!sess || !data || len < kWireHeaderBytes + 4) return;
	if (data[0] != kWireMagic0 || data[1] != kWireMagic1 || data[2] != kWireVersion) return;
	if (data[4] != kWireOpMutations) return;
	rw_render_ctx *rc = sess->render.load();
	if (!rc) return;

	const uint8_t flags = data[3];
	const uint8_t *payload = data + kWireHeaderBytes;
	size_t payload_len = len - kWireHeaderBytes;
	std::vector<uint8_t> decompressed;
	if (flags & kWireFlagLz4) {
		uint32_t raw_len = read_u32_le(data + 8);
		if (!lz4_decompress_block(payload, payload_len, raw_len, decompressed)) {
			std::fprintf(stderr, "[rw-render] failed to LZ4-decompress MUTATIONS frame (%zu -> %u B)\n",
			             payload_len, raw_len);
			return;
		}
		payload = decompressed.data();
		payload_len = decompressed.size();
	}
	if (payload_len < 4) return;
	uint32_t count = read_u32_le(payload);
	size_t off = 4;
	uint32_t applied = 0;
	for (uint32_t i = 0; i < count && off + 4 <= payload_len; i++) {
		uint32_t cmd_len = read_u32_le(payload + off);
		off += 4;
		if (cmd_len > payload_len - off) break;
		const uint8_t *cmd = payload + off;
		off += cmd_len;
		if (cmd_len < 1) continue;
		uint8_t op = cmd[0];
		switch (op) {
			case 1: { /* CREATE_EL */
				if (cmd_len < 9) break;
				uint32_t node_id = read_u32_le(cmd + 1);
				uint32_t tag_len = read_u32_le(cmd + 5);
				if (9U + tag_len > cmd_len) break;
				std::string tag(reinterpret_cast<const char *>(cmd + 9), tag_len);
				if (rw_render_create_element(rc, node_id, tag.c_str()) == 0) applied++;
				break;
			}
			case 2: { /* CREATE_TEXT */
				if (cmd_len < 9) break;
				uint32_t node_id = read_u32_le(cmd + 1);
				uint32_t text_len = read_u32_le(cmd + 5);
				if (9U + text_len > cmd_len) break;
				if (rw_render_create_text(rc, node_id, reinterpret_cast<const char *>(cmd + 9), text_len) == 0) applied++;
				break;
			}
			case 3: { /* SET_ATTR */
				if (cmd_len < 9) break;
				uint32_t node_id = read_u32_le(cmd + 1);
				uint32_t name_len = read_u32_le(cmd + 5);
				if (9U + name_len + 4U > cmd_len) break;
				size_t voff = 9U + name_len;
				uint32_t val_len = read_u32_le(cmd + voff);
				if (voff + 4U + val_len > cmd_len) break;
				std::string name(reinterpret_cast<const char *>(cmd + 9), name_len);
				std::string val(reinterpret_cast<const char *>(cmd + voff + 4), val_len);
				if (rw_render_set_attr(rc, node_id, name.c_str(), val.c_str()) == 0) applied++;
				break;
			}
			case 4: { /* REMOVE_ATTR */
				if (cmd_len < 9) break;
				uint32_t node_id = read_u32_le(cmd + 1);
				uint32_t name_len = read_u32_le(cmd + 5);
				if (9U + name_len > cmd_len) break;
				std::string name(reinterpret_cast<const char *>(cmd + 9), name_len);
				if (rw_render_set_attr(rc, node_id, name.c_str(), "") == 0) applied++;
				break;
			}
			case 5: { /* APPEND */
				if (cmd_len < 9) break;
				uint32_t parent_id = read_u32_le(cmd + 1);
				uint32_t child_id = read_u32_le(cmd + 5);
				if (rw_render_append_child(rc, parent_id, child_id) == 0) applied++;
				break;
			}
			case 6: { /* INSERT_BEFORE */
				if (cmd_len < 13) break;
				uint32_t parent_id = read_u32_le(cmd + 1);
				uint32_t child_id = read_u32_le(cmd + 5);
				uint32_t ref_id = read_u32_le(cmd + 9);
				if (rw_render_insert_before(rc, parent_id, child_id, ref_id) == 0) applied++;
				break;
			}
			case 7: { /* REMOVE */
				if (cmd_len < 9) break;
				uint32_t parent_id = read_u32_le(cmd + 1);
				uint32_t child_id = read_u32_le(cmd + 5);
				if (rw_render_remove_child(rc, parent_id, child_id) == 0) applied++;
				break;
			}
			case 8: { /* SET_TEXT */
				if (cmd_len < 9) break;
				uint32_t node_id = read_u32_le(cmd + 1);
				uint32_t text_len = read_u32_le(cmd + 5);
				if (9U + text_len > cmd_len) break;
				if (rw_render_set_text(rc, node_id, reinterpret_cast<const char *>(cmd + 9), text_len) == 0) applied++;
				break;
			}
			case 10: { /* SET_SHEET */
				if (cmd_len < 9) break;
				uint32_t css_len = read_u32_le(cmd + 5);
				if (9U + css_len > cmd_len) break;
				if (rw_render_add_stylesheet(rc, reinterpret_cast<const char *>(cmd + 9), css_len) == 0) applied++;
				break;
			}
			default:
				break;
		}
	}
	if (applied > 0) {
		sess->render_dirty.store(true);
		sess->cv.notify_one();
	}
}

void b_rw_send_binary(void *ud, const uint8_t *ptr, size_t len) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess) return;
	handle_mutations_intercept(sess, ptr, len);
	handle_canvas_frame_intercept(sess, ptr, len);
	sess->send_bytes(ptr, len);
}

int32_t b_rw_now_ms(void *ud,
                    const uint8_t *, size_t,
                    const uint8_t *, size_t,
                    uint8_t **out_json, size_t *out_len) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess) return -1;
	double ms = std::chrono::duration<double, std::milli>(Clock::now() - sess->start_time).count();
	char buf[64];
	std::snprintf(buf, sizeof(buf), "%.3f", ms);
	write_json_out(buf, out_json, out_len);
	return 0;
}

int32_t b_rw_set_timer(void *ud,
                       const uint8_t *a0, size_t a0_len,
                       const uint8_t *a1, size_t a1_len,
                       uint8_t **, size_t *) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess) return -1;
	int64_t id = arg_to_i64(a0, a0_len, 0);
	int64_t delay_ms = arg_to_i64(a1, a1_len, 0);
	if (delay_ms < 0) delay_ms = 0;
	TimerEntry te;
	te.id = id;
	te.due_ms = monotonic_ms() + delay_ms;
	te.interval_ms = delay_ms > 0 ? delay_ms : 1;
	te.repeat = false;
	{
		std::lock_guard<std::mutex> lk(sess->mu);
		sess->timers.erase(
		    std::remove_if(sess->timers.begin(), sess->timers.end(),
		                   [id](const TimerEntry &e) { return e.id == id; }),
		    sess->timers.end());
		sess->timers.push_back(te);
	}
	sess->cv.notify_one();
	return 0;
}

int32_t b_rw_clear_timer(void *ud,
                         const uint8_t *a0, size_t a0_len,
                         const uint8_t *, size_t,
                         uint8_t **, size_t *) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess) return -1;
	int64_t id = arg_to_i64(a0, a0_len, 0);
	std::lock_guard<std::mutex> lk(sess->mu);
	sess->timers.erase(
	    std::remove_if(sess->timers.begin(), sess->timers.end(),
	                   [id](const TimerEntry &e) { return e.id == id; }),
	    sess->timers.end());
	return 0;
}

int32_t b_rw_read_file(void *ud,
                       const uint8_t *a0, size_t a0_len,
                       const uint8_t *, size_t,
                       uint8_t **out_json, size_t *out_len) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess) return -1;
	std::string rel = arg_to_str(a0, a0_len);
	if (!is_safe_rel_path(rel)) {
		write_json_out("null", out_json, out_len);
		return 0;
	}
	std::vector<uint8_t> bytes;
	if (!read_file_bytes(sess->dist_dir + "/" + rel, bytes)) {
		write_json_out("null", out_json, out_len);
		return 0;
	}
	write_json_out(bytes_to_json_array(bytes.data(), bytes.size()), out_json, out_len);
	return 0;
}

int32_t b_rw_random_bytes(void *,
                          const uint8_t *a0, size_t a0_len,
                          const uint8_t *, size_t,
                          uint8_t **out_json, size_t *out_len) {
	int64_t n = arg_to_i64(a0, a0_len, 0);
	if (n <= 0 || n > 65536) {
		write_json_out("[]", out_json, out_len);
		return 0;
	}
	std::vector<uint8_t> buf(static_cast<size_t>(n));
	RAND_bytes(buf.data(), static_cast<int>(buf.size()));
	write_json_out(bytes_to_json_array(buf.data(), buf.size()), out_json, out_len);
	return 0;
}

int32_t b_rw_cookie_get(void *ud,
                        const uint8_t *a0, size_t a0_len,
                        const uint8_t *, size_t,
                        uint8_t **out_json, size_t *out_len) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess || !sess->store) return -1;
	std::string url = arg_to_str(a0, a0_len);
	char *c = rw_session_store_build_cookie_header(sess->store, url.c_str(), nullptr);
	write_json_out(json_quote(c ? c : ""), out_json, out_len);
	std::free(c);
	return 0;
}

int32_t b_rw_cookie_set(void *ud,
                        const uint8_t *a0, size_t a0_len,
                        const uint8_t *a1, size_t a1_len,
                        uint8_t **, size_t *) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess || !sess->store) return -1;
	std::string url = arg_to_str(a0, a0_len);
	std::string hdr = arg_to_str(a1, a1_len);
	rw_session_store_set_cookie_header(sess->store, url.c_str(), hdr.c_str());
	return 0;
}

int32_t b_rw_storage_get(void *ud,
                         const uint8_t *a0, size_t a0_len,
                         const uint8_t *a1, size_t a1_len,
                         uint8_t **out_json, size_t *out_len) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess || !sess->store) return -1;
	std::string origin = arg_to_str(a0, a0_len);
	std::string key = arg_to_str(a1, a1_len);
	char *v = rw_session_store_storage_get(sess->store, 0, origin.c_str(), key.c_str());
	if (!v) {
		write_json_out("null", out_json, out_len);
	} else {
		write_json_out(json_quote(v), out_json, out_len);
		std::free(v);
	}
	return 0;
}

int32_t b_rw_storage_set(void *ud,
                         const uint8_t *a0, size_t a0_len,
                         const uint8_t *a1, size_t a1_len,
                         uint8_t **, size_t *) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess || !sess->store) return -1;
	std::string origin = arg_to_str(a0, a0_len);
	std::string kv = arg_to_str(a1, a1_len);
	size_t eq = kv.find('=');
	if (eq == std::string::npos) return -1;
	std::string key = kv.substr(0, eq);
	std::string val = kv.substr(eq + 1);
	rw_session_store_storage_set(sess->store, 0, origin.c_str(), key.c_str(), val.c_str());
	return 0;
}

int32_t b_rw_storage_remove(void *ud,
                            const uint8_t *a0, size_t a0_len,
                            const uint8_t *a1, size_t a1_len,
                            uint8_t **, size_t *) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess || !sess->store) return -1;
	std::string origin = arg_to_str(a0, a0_len);
	std::string key = arg_to_str(a1, a1_len);
	rw_session_store_storage_remove(sess->store, 0, origin.c_str(), key.c_str());
	return 0;
}

int32_t b_rw_storage_clear(void *ud,
                           const uint8_t *a0, size_t a0_len,
                           const uint8_t *a1, size_t a1_len,
                           uint8_t **, size_t *) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess || !sess->store) return -1;
	int is_sess = arg_to_i64(a0, a0_len, 0) != 0 ? 1 : 0;
	std::string origin = arg_to_str(a1, a1_len);
	rw_session_store_storage_clear(sess->store, is_sess, origin.c_str());
	return 0;
}

static bool enqueue_async_fetch(Js2wasmWorkerSession *sess,
                                int64_t req_id,
                                std::string url,
                                std::string method,
                                std::vector<uint8_t> body) {
	if (!sess || url.empty()) return false;
	if (method.empty()) method = "GET";
	Js2wasmWorkerSession::PendingFetch initial_fetch;
	initial_fetch.req_id = req_id;
	initial_fetch.url = std::move(url);
	initial_fetch.method = std::move(method);
	initial_fetch.body = std::move(body);
	{
		std::lock_guard<std::mutex> lk(sess->fetch_mu);
		if (sess->stop.load()) return false;
		if (sess->inflight_fetches.load() >= Js2wasmWorkerSession::kMaxConcurrentFetches) {
			if (sess->pending_fetches.size() >= Js2wasmWorkerSession::kMaxQueuedFetches) {
				Task fail_t;
				fail_t.kind = Task::FETCH_DONE;
				fail_t.req_id = initial_fetch.req_id;
				fail_t.fetch_rc = -1;
				fail_t.fetch_res.error = strdup("fetch queue full");
				sess->enqueue(std::move(fail_t));
				return false;
			}
			sess->pending_fetches.push_back(std::move(initial_fetch));
			return true;
		}
		sess->inflight_fetches.fetch_add(1);
	}
	std::thread([sess, cur = std::move(initial_fetch)]() mutable {
		for (;;) {
			rw_fetch_result res{};
			int rc = rw_fetch(sess->store, cur.method.c_str(), cur.url.c_str(), nullptr, 0,
			                  cur.body.empty() ? nullptr : cur.body.data(),
			                  cur.body.size(), &res);
			Task t;
			t.kind = Task::FETCH_DONE;
			t.req_id = cur.req_id;
			t.fetch_rc = rc;
			t.fetch_res = res;
			sess->enqueue(std::move(t));

			// Reuse this thread for queued fetches to cap concurrency at kMaxConcurrentFetches.
			std::lock_guard<std::mutex> lk(sess->fetch_mu);
			if (sess->stop.load() || sess->pending_fetches.empty()) {
				sess->inflight_fetches.fetch_sub(1);
				return;
			}
			cur = std::move(sess->pending_fetches.front());
			sess->pending_fetches.pop_front();
		}
	}).detach();
	return true;
}

int32_t b_rw_fetch_async(void *ud,
                         const uint8_t *a0, size_t a0_len,
                         const uint8_t *a1, size_t a1_len,
                         uint8_t **out_json, size_t *out_len) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess) return -1;
	int64_t req_id = arg_to_i64(a0, a0_len, 0);
	std::string url = arg_to_str(a1, a1_len);
	bool ok = enqueue_async_fetch(sess, req_id, std::move(url), "GET", {});
	write_json_out(ok ? "true" : "false", out_json, out_len);
	return 0;
}

int32_t b_rw_crypto_digest(void *,
                           const uint8_t *a0, size_t a0_len,
                           const uint8_t *a1, size_t a1_len,
                           uint8_t **out_json, size_t *out_len) {
	const EVP_MD *md = resolve_evp_md(arg_to_str(a0, a0_len));
	if (!md) return -1;
	std::vector<uint8_t> data;
	if (!parse_json_bytes_array(a1, a1_len, data)) return -1;
	uint8_t digest[EVP_MAX_MD_SIZE];
	unsigned int dlen = 0;
	if (EVP_Digest(data.data(), data.size(), digest, &dlen, md, nullptr) != 1) return -1;
	write_json_out(bytes_to_json_array(digest, dlen), out_json, out_len);
	return 0;
}

int32_t b_rw_crypto_hmac(void *,
                         const uint8_t *a0, size_t a0_len,
                         const uint8_t *a1, size_t a1_len,
                         uint8_t **out_json, size_t *out_len) {
	/* 2-arg binding limit in current Js2wasmHostBindings: a0="alg", a1="key:data" or bytes. */
	const EVP_MD *md = resolve_evp_md(arg_to_str(a0, a0_len));
	if (!md) return -1;
	std::string combined = arg_to_str(a1, a1_len);
	size_t sep = combined.find(':');
	if (sep == std::string::npos) return -1;
	std::string key = combined.substr(0, sep);
	std::string msg = combined.substr(sep + 1);
	uint8_t mac[EVP_MAX_MD_SIZE];
	unsigned int mlen = 0;
	if (!HMAC(md, key.data(), static_cast<int>(key.size()),
	          reinterpret_cast<const unsigned char *>(msg.data()), msg.size(), mac, &mlen)) {
		return -1;
	}
	write_json_out(bytes_to_json_array(mac, mlen), out_json, out_len);
	return 0;
}

int32_t b_rw_zlib(void *,
                  const uint8_t *a0, size_t a0_len,
                  const uint8_t *a1, size_t a1_len,
                  uint8_t **out_json, size_t *out_len) {
	std::string mode = arg_to_str(a0, a0_len);
	bool decompress = (mode == "true" || mode == "1" || mode == "decompress");
	int wbits = 15 + 16; /* gzip default */
	std::vector<uint8_t> in;
	if (!parse_json_bytes_array(a1, a1_len, in)) return -1;
	constexpr size_t kMaxOut = 64 * 1024 * 1024;
	z_stream strm{};
	strm.next_in = in.empty() ? Z_NULL : in.data();
	strm.avail_in = static_cast<uInt>(in.size());
	int init_rc = decompress
	                  ? inflateInit2(&strm, wbits)
	                  : deflateInit2(&strm, Z_DEFAULT_COMPRESSION, Z_DEFLATED, wbits, 8, Z_DEFAULT_STRATEGY);
	if (init_rc != Z_OK) return -1;
	std::vector<uint8_t> out;
	uint8_t chunk[32768];
	int rc = Z_OK;
	while (true) {
		strm.next_out = chunk;
		strm.avail_out = sizeof(chunk);
		rc = decompress ? inflate(&strm, Z_FINISH) : deflate(&strm, Z_FINISH);
		size_t got = sizeof(chunk) - strm.avail_out;
		if (got > 0) {
			if (out.size() + got > kMaxOut) {
				if (decompress) inflateEnd(&strm);
				else deflateEnd(&strm);
				return -1;
			}
			out.insert(out.end(), chunk, chunk + got);
		}
		if (rc == Z_STREAM_END) break;
		if (rc != Z_OK && rc != Z_BUF_ERROR) {
			if (decompress) inflateEnd(&strm);
			else deflateEnd(&strm);
			return -1;
		}
		if (got == 0 && rc == Z_BUF_ERROR) break;
	}
	if (decompress) inflateEnd(&strm);
	else deflateEnd(&strm);
	write_json_out(bytes_to_json_array(out.data(), out.size()), out_json, out_len);
	return 0;
}

/* --- N-arg JSON dispatch handler (js2wasm_session_set_call_handler) --- */

struct JsonSlice {
	const uint8_t *ptr = nullptr;
	size_t len = 0;
};

static std::vector<JsonSlice> split_json_array(const uint8_t *ptr, size_t len) {
	std::vector<JsonSlice> out;
	if (!ptr || len == 0) return out;
	size_t i = 0;
	while (i < len && std::isspace(ptr[i])) i++;
	if (i >= len || ptr[i] != '[') return out;
	i++;
	while (i < len) {
		while (i < len && std::isspace(ptr[i])) i++;
		if (i >= len || ptr[i] == ']') break;
		size_t start = i;
		int depth = 0;
		bool in_str = false;
		while (i < len) {
			uint8_t c = ptr[i];
			if (in_str) {
				if (c == '\\' && i + 1 < len) {
					i += 2;
					continue;
				}
				if (c == '"') in_str = false;
			} else {
				if (c == '"') in_str = true;
				else if (c == '[' || c == '{') depth++;
				else if (c == ']' || c == '}') {
					if (depth == 0) break;
					depth--;
				} else if (c == ',' && depth == 0) {
					break;
				}
			}
			i++;
		}
		size_t end = i;
		while (end > start && std::isspace(ptr[end - 1])) end--;
		out.push_back({ptr + start, end - start});
		if (i < len && ptr[i] == ',') i++;
	}
	return out;
}

static std::string base64_encode_bytes(const uint8_t *data, size_t len) {
	static const char kTbl[] =
	    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	std::string out;
	out.reserve(((len + 2) / 3) * 4);
	for (size_t i = 0; i < len; i += 3) {
		uint32_t b0 = data[i];
		uint32_t b1 = (i + 1 < len) ? data[i + 1] : 0;
		uint32_t b2 = (i + 2 < len) ? data[i + 2] : 0;
		uint32_t tri = (b0 << 16) | (b1 << 8) | b2;
		out.push_back(kTbl[(tri >> 18) & 0x3f]);
		out.push_back(kTbl[(tri >> 12) & 0x3f]);
		out.push_back((i + 1 < len) ? kTbl[(tri >> 6) & 0x3f] : '=');
		out.push_back((i + 2 < len) ? kTbl[tri & 0x3f] : '=');
	}
	return out;
}

int32_t b_rw_call_args(void *ud,
                       const uint8_t *name_ptr, size_t name_len,
                       const uint8_t *args_json, size_t args_len,
                       uint8_t **out_json, size_t *out_len) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess || !name_ptr || name_len == 0) return -1;
	std::string name(reinterpret_cast<const char *>(name_ptr), name_len);
	auto args = split_json_array(args_json, args_len);
	auto arg = [&](size_t idx) -> JsonSlice {
		return idx < args.size() ? args[idx] : JsonSlice{};
	};

	if (name == "__rw_set_timer" && args.size() >= 2) {
		int64_t id = arg_to_i64(arg(0).ptr, arg(0).len, 0);
		int64_t delay_ms = arg_to_i64(arg(1).ptr, arg(1).len, 0);
		std::string rep_s = arg_to_str(arg(2).ptr, arg(2).len);
		bool repeat = (rep_s == "true" || rep_s == "1");
		if (delay_ms < 0) delay_ms = 0;
		TimerEntry te;
		te.id = id;
		te.due_ms = monotonic_ms() + delay_ms;
		te.interval_ms = delay_ms > 0 ? delay_ms : 1;
		te.repeat = repeat;
		{
			std::lock_guard<std::mutex> lk(sess->mu);
			sess->timers.erase(
			    std::remove_if(sess->timers.begin(), sess->timers.end(),
			                   [id](const TimerEntry &e) { return e.id == id; }),
			    sess->timers.end());
			sess->timers.push_back(te);
		}
		sess->cv.notify_one();
		return 0;
	}
	if (name == "__rw_fetch_async" && args.size() >= 2) {
		int64_t req_id = arg_to_i64(arg(0).ptr, arg(0).len, 0);
		std::string url = arg_to_str(arg(1).ptr, arg(1).len);
		std::string method = args.size() >= 3 ? arg_to_str(arg(2).ptr, arg(2).len) : "GET";
		std::vector<uint8_t> body;
		if (args.size() >= 5) parse_json_bytes_array(arg(4).ptr, arg(4).len, body);
		bool ok = enqueue_async_fetch(sess, req_id, std::move(url), std::move(method), std::move(body));
		write_json_out(ok ? "true" : "false", out_json, out_len);
		return 0;
	}
	if (name == "__rw_storage_set" && args.size() >= 3) {
		if (!sess->store) return -1;
		std::string origin = arg_to_str(arg(0).ptr, arg(0).len);
		std::string key = arg_to_str(arg(1).ptr, arg(1).len);
		std::string val = arg_to_str(arg(2).ptr, arg(2).len);
		int is_sess = (args.size() >= 4 && arg_to_str(arg(3).ptr, arg(3).len) == "true") ? 1 : 0;
		rw_session_store_storage_set(sess->store, is_sess, origin.c_str(), key.c_str(), val.c_str());
		return 0;
	}
	if (name == "__rw_storage_keys" && args.size() >= 1) {
		if (!sess->store) return -1;
		std::string origin = arg_to_str(arg(0).ptr, arg(0).len);
		int is_sess = (args.size() >= 2 && arg_to_str(arg(1).ptr, arg(1).len) == "true") ? 1 : 0;
		char *kj = rw_session_store_storage_keys_json(sess->store, is_sess, origin.c_str());
		if (!kj) {
			write_json_out("[]", out_json, out_len);
		} else {
			write_json_out(kj, out_json, out_len);
			std::free(kj);
		}
		return 0;
	}
	if (name == "__rw_storage_get" && args.size() >= 2) {
		if (!sess->store) return -1;
		std::string origin = arg_to_str(arg(0).ptr, arg(0).len);
		std::string key = arg_to_str(arg(1).ptr, arg(1).len);
		int is_sess = (args.size() >= 3 && arg_to_str(arg(2).ptr, arg(2).len) == "true") ? 1 : 0;
		if (key == "\x01__rw_storage_keys__") {
			char *kj = rw_session_store_storage_keys_json(sess->store, is_sess, origin.c_str());
			if (!kj) write_json_out(json_quote("[]"), out_json, out_len);
			else {
				write_json_out(json_quote(kj), out_json, out_len);
				std::free(kj);
			}
			return 0;
		}
		char *v = rw_session_store_storage_get(sess->store, is_sess, origin.c_str(), key.c_str());
		if (!v) write_json_out("null", out_json, out_len);
		else {
			write_json_out(json_quote(v), out_json, out_len);
			std::free(v);
		}
		return 0;
	}
	if (name == "__rw_viewport_get") {
		if (!sess->webapi) return -1;
		char buf[256];
		int n = rw_webapi_viewport_json(sess->webapi, buf, sizeof(buf));
		write_json_out(n > 0 ? std::string(buf, static_cast<size_t>(n)) : std::string("{}"), out_json, out_len);
		return 0;
	}
	if (name == "__rw_raf_request" && args.size() >= 1) {
		if (!sess->webapi) return -1;
		int64_t id = arg_to_i64(arg(0).ptr, arg(0).len, 0);
		int rc = rw_webapi_raf_request(sess->webapi, id);
		sess->cv.notify_one();
		write_json_out(rc == 0 ? "true" : "false", out_json, out_len);
		return 0;
	}
	if (name == "__rw_raf_cancel" && args.size() >= 1) {
		if (!sess->webapi) return -1;
		int64_t id = arg_to_i64(arg(0).ptr, arg(0).len, 0);
		rw_webapi_raf_cancel(sess->webapi, id);
		return 0;
	}
	if (name == "__rw_ric_request" && args.size() >= 1) {
		if (!sess->webapi) return -1;
		int64_t id = arg_to_i64(arg(0).ptr, arg(0).len, 0);
		int64_t timeout_ms = args.size() >= 2 ? arg_to_i64(arg(1).ptr, arg(1).len, -1) : -1;
		int rc = rw_webapi_ric_request(sess->webapi, id, timeout_ms, monotonic_ms());
		sess->cv.notify_one();
		write_json_out(rc == 0 ? "true" : "false", out_json, out_len);
		return 0;
	}
	if (name == "__rw_ric_cancel" && args.size() >= 1) {
		if (!sess->webapi) return -1;
		int64_t id = arg_to_i64(arg(0).ptr, arg(0).len, 0);
		rw_webapi_ric_cancel(sess->webapi, id);
		return 0;
	}
	if (name == "__rw_ws_open" && args.size() >= 2) {
		if (!sess->ws_mgr) return -1;
		int64_t id = arg_to_i64(arg(0).ptr, arg(0).len, 0);
		std::string url = arg_to_str(arg(1).ptr, arg(1).len);
		std::string protos = args.size() >= 3 ? arg_to_str(arg(2).ptr, arg(2).len) : std::string();
		int rc = rw_ws_open(sess->ws_mgr, id, url.c_str(), protos.empty() ? nullptr : protos.c_str());
		write_json_out(rc == 0 ? "true" : "false", out_json, out_len);
		return 0;
	}
	if (name == "__rw_ws_send" && args.size() >= 3) {
		if (!sess->ws_mgr) return -1;
		int64_t id = arg_to_i64(arg(0).ptr, arg(0).len, 0);
		std::string bin_s = arg_to_str(arg(1).ptr, arg(1).len);
		bool is_bin = (bin_s == "true" || bin_s == "1");
		int rc = -1;
		if (is_bin) {
			std::vector<uint8_t> bytes;
			parse_json_bytes_array(arg(2).ptr, arg(2).len, bytes);
			rc = rw_ws_send(sess->ws_mgr, id, bytes.empty() ? nullptr : bytes.data(), bytes.size(), 1);
		} else {
			std::string txt = arg_to_str(arg(2).ptr, arg(2).len);
			rc = rw_ws_send(sess->ws_mgr, id, reinterpret_cast<const uint8_t *>(txt.data()), txt.size(), 0);
		}
		write_json_out(rc == 0 ? "true" : "false", out_json, out_len);
		return 0;
	}
	if (name == "__rw_ws_close" && args.size() >= 1) {
		if (!sess->ws_mgr) return -1;
		int64_t id = arg_to_i64(arg(0).ptr, arg(0).len, 0);
		int code = static_cast<int>(args.size() >= 2 ? arg_to_i64(arg(1).ptr, arg(1).len, 1000) : 1000);
		std::string reason = args.size() >= 3 ? arg_to_str(arg(2).ptr, arg(2).len) : std::string();
		int rc = rw_ws_close(sess->ws_mgr, id, code, reason.empty() ? nullptr : reason.c_str());
		write_json_out(rc == 0 ? "true" : "false", out_json, out_len);
		return 0;
	}
	if (name == "__rw_worker_spawn" && args.size() >= 2) {
		if (!sess->worker_mgr) return -1;
		int64_t id = arg_to_i64(arg(0).ptr, arg(0).len, 0);
		std::string url = arg_to_str(arg(1).ptr, arg(1).len);
		std::string code = args.size() >= 3 ? arg_to_str(arg(2).ptr, arg(2).len) : std::string();
		int rc = rw_worker_spawn(sess->worker_mgr, id, url.empty() ? nullptr : url.c_str(), code.empty() ? nullptr : code.c_str());
		write_json_out(rc == 0 ? "true" : "false", out_json, out_len);
		return 0;
	}
	if (name == "__rw_worker_post" && args.size() >= 2) {
		if (!sess->worker_mgr) return -1;
		int64_t id = arg_to_i64(arg(0).ptr, arg(0).len, 0);
		std::string msg_json = arg_to_str(arg(1).ptr, arg(1).len);
		int rc = rw_worker_post_message(sess->worker_mgr, id, msg_json.c_str());
		write_json_out(rc == 0 ? "true" : "false", out_json, out_len);
		return 0;
	}
	if (name == "__rw_worker_terminate" && args.size() >= 1) {
		if (!sess->worker_mgr) return -1;
		int64_t id = arg_to_i64(arg(0).ptr, arg(0).len, 0);
		int rc = rw_worker_terminate(sess->worker_mgr, id);
		write_json_out(rc == 0 ? "true" : "false", out_json, out_len);
		return 0;
	}
	if (name == "__rw_gl_create_ctx" && args.size() >= 4) {
		if (!sess->gl_mgr) return -1;
		int version = static_cast<int>(arg_to_i64(arg(0).ptr, arg(0).len, 1));
		int width = static_cast<int>(arg_to_i64(arg(1).ptr, arg(1).len, 300));
		int height = static_cast<int>(arg_to_i64(arg(2).ptr, arg(2).len, 150));
		uint32_t flags = static_cast<uint32_t>(arg_to_i64(arg(3).ptr, arg(3).len, 0));
		int32_t ctx_id = rw_gl_create_ctx(sess->gl_mgr, version, width, height, flags);
		write_json_out(std::to_string(ctx_id), out_json, out_len);
		return 0;
	}
	if (name == "__rw_gl_resize" && args.size() >= 3) {
		if (!sess->gl_mgr) return -1;
		int32_t id = static_cast<int32_t>(arg_to_i64(arg(0).ptr, arg(0).len, 0));
		int width = static_cast<int>(arg_to_i64(arg(1).ptr, arg(1).len, 0));
		int height = static_cast<int>(arg_to_i64(arg(2).ptr, arg(2).len, 0));
		int rc = rw_gl_resize(sess->gl_mgr, id, width, height);
		write_json_out(rc == 0 ? "true" : "false", out_json, out_len);
		return 0;
	}
	if (name == "__rw_gl_destroy_ctx" && args.size() >= 1) {
		if (!sess->gl_mgr) return -1;
		int32_t id = static_cast<int32_t>(arg_to_i64(arg(0).ptr, arg(0).len, 0));
		rw_gl_destroy_ctx(sess->gl_mgr, id);
		write_json_out("true", out_json, out_len);
		return 0;
	}
	if (name == "__rw_gl_exec_batch" && args.size() >= 2) {
		if (!sess->gl_mgr) return -1;
		int32_t id = static_cast<int32_t>(arg_to_i64(arg(0).ptr, arg(0).len, 0));
		std::vector<uint8_t> buf;
		if (!parse_json_bytes_array(arg(1).ptr, arg(1).len, buf)) {
			std::fprintf(stderr, "[rw-gl] exec_batch bad json len=%zu\n", arg(1).len);
			write_json_out("false", out_json, out_len);
			return 0;
		}
		int rc = rw_gl_exec_batch(sess->gl_mgr, id, buf.data(), buf.size());
		if (rc != 0) {
			std::fprintf(stderr, "[rw-gl] exec_batch failed ctx=%d bytes=%zu rc=%d\n",
			             id, buf.size(), rc);
		}
		write_json_out(rc == 0 ? "true" : "false", out_json, out_len);
		return 0;
	}
	if (name == "__rw_gl_query" && args.size() >= 3) {
		if (!sess->gl_mgr) return -1;
		int32_t id = static_cast<int32_t>(arg_to_i64(arg(0).ptr, arg(0).len, 0));
		uint32_t op = static_cast<uint32_t>(arg_to_i64(arg(1).ptr, arg(1).len, 0));
		std::string qargs = arg_to_str(arg(2).ptr, arg(2).len);
		char *qout = nullptr;
		size_t qlen = 0;
		int rc = rw_gl_query(sess->gl_mgr, id, op,
		                     reinterpret_cast<const uint8_t *>(qargs.data()), qargs.size(),
		                     &qout, &qlen);
		if (rc == 0 && qout && qlen > 0) {
			write_json_out(std::string(qout, qlen), out_json, out_len);
			std::free(qout);
		} else {
			if (qout) std::free(qout);
			write_json_out("null", out_json, out_len);
		}
		return 0;
	}
	if (name == "__rw_gl_present" && args.size() >= 2) {
		if (!sess->gl_mgr) return -1;
		int32_t id = static_cast<int32_t>(arg_to_i64(arg(0).ptr, arg(0).len, 0));
		uint64_t node_id = static_cast<uint64_t>(arg_to_i64(arg(1).ptr, arg(1).len, 0));
		int rc = rw_gl_present_to_render(sess->gl_mgr, id, sess->render.load(), node_id);
		if (rc == 0) {
			sess->render_dirty.store(true);
			sess->cv.notify_one();
		}
		write_json_out(rc == 0 ? "true" : "false", out_json, out_len);
		return 0;
	}
	if (name == "__rw_gl_readback" && args.size() >= 1) {
		if (!sess->gl_mgr) return -1;
		int32_t id = static_cast<int32_t>(arg_to_i64(arg(0).ptr, arg(0).len, 0));
		uint8_t *rgba = nullptr;
		int w = 0, h = 0;
		int rc = rw_gl_readback(sess->gl_mgr, id, &rgba, &w, &h);
		if (rc == 0 && rgba && w > 0 && h > 0) {
			size_t nbytes = static_cast<size_t>(w) * static_cast<size_t>(h) * 4U;
			std::string b64 = base64_encode_bytes(rgba, nbytes);
			std::free(rgba);
			std::string json = "{\"width\":" + std::to_string(w) +
			                   ",\"height\":" + std::to_string(h) +
			                   ",\"data\":\"" + b64 + "\"}";
			write_json_out(json, out_json, out_len);
		} else {
			if (rgba) std::free(rgba);
			write_json_out("null", out_json, out_len);
		}
		return 0;
	}
	if (name == "__rw_storage_remove" && args.size() >= 2) {
		if (!sess->store) return -1;
		std::string origin = arg_to_str(arg(0).ptr, arg(0).len);
		std::string key = arg_to_str(arg(1).ptr, arg(1).len);
		int is_sess = (args.size() >= 3 && arg_to_str(arg(2).ptr, arg(2).len) == "true") ? 1 : 0;
		rw_session_store_storage_remove(sess->store, is_sess, origin.c_str(), key.c_str());
		return 0;
	}
	if (name == "__rw_storage_clear" && args.size() >= 1) {
		if (!sess->store) return -1;
		std::string origin = arg_to_str(arg(0).ptr, arg(0).len);
		int is_sess = (args.size() >= 2 && arg_to_str(arg(1).ptr, arg(1).len) == "true") ? 1 : 0;
		rw_session_store_storage_clear(sess->store, is_sess, origin.c_str());
		return 0;
	}
	if (name == "__rw_crypto_hmac" && args.size() >= 3) {
		const EVP_MD *md = resolve_evp_md(arg_to_str(arg(0).ptr, arg(0).len));
		if (!md) return -1;
		std::vector<uint8_t> key, data;
		if (!parse_json_bytes_array(arg(1).ptr, arg(1).len, key)) return -1;
		if (!parse_json_bytes_array(arg(2).ptr, arg(2).len, data)) return -1;
		uint8_t mac[EVP_MAX_MD_SIZE];
		unsigned int mlen = 0;
		if (!HMAC(md, key.data(), static_cast<int>(key.size()),
		          data.data(), data.size(), mac, &mlen)) {
			return -1;
		}
		write_json_out(bytes_to_json_array(mac, mlen), out_json, out_len);
		return 0;
	}
	if (name == "__rw_crypto_rsa_keygen") {
		int bits = static_cast<int>(args.size() >= 1 ? arg_to_i64(arg(0).ptr, arg(0).len, 2048) : 2048);
		if (bits < 512 || bits > 8192) return -1;
		int64_t exp_val = args.size() >= 2 ? arg_to_i64(arg(1).ptr, arg(1).len, 65537) : 65537;
		unsigned long pubexp = (exp_val >= 3 && exp_val <= 4294967295LL) ? static_cast<unsigned long>(exp_val) : 65537UL;
		EVP_PKEY_CTX *ctx = EVP_PKEY_CTX_new_id(EVP_PKEY_RSA, nullptr);
		if (!ctx) return -1;
		EVP_PKEY *pkey = nullptr;
		BIGNUM *e = BN_new();
		bool ok = e && BN_set_word(e, pubexp) == 1 &&
		          EVP_PKEY_keygen_init(ctx) == 1 &&
		          EVP_PKEY_CTX_set_rsa_keygen_bits(ctx, bits) == 1 &&
		          EVP_PKEY_CTX_set1_rsa_keygen_pubexp(ctx, e) == 1 &&
		          EVP_PKEY_keygen(ctx, &pkey) == 1 && pkey;
		BN_free(e);
		EVP_PKEY_CTX_free(ctx);
		if (!ok) {
			EVP_PKEY_free(pkey);
			return -1;
		}
		unsigned char *spki_der = nullptr;
		int spki_len = i2d_PUBKEY(pkey, &spki_der);
		PKCS8_PRIV_KEY_INFO *p8 = EVP_PKEY2PKCS8(pkey);
		unsigned char *p8_der = nullptr;
		int p8_len = p8 ? i2d_PKCS8_PRIV_KEY_INFO(p8, &p8_der) : -1;
		PKCS8_PRIV_KEY_INFO_free(p8);
		EVP_PKEY_free(pkey);
		if (spki_len <= 0 || !spki_der || p8_len <= 0 || !p8_der) {
			OPENSSL_free(spki_der);
			OPENSSL_free(p8_der);
			return -1;
		}
		std::string json = "{\"spki\":" + bytes_to_json_array(spki_der, static_cast<size_t>(spki_len)) +
		                   ",\"pkcs8\":" + bytes_to_json_array(p8_der, static_cast<size_t>(p8_len)) + "}";
		OPENSSL_free(spki_der);
		OPENSSL_free(p8_der);
		write_json_out(json, out_json, out_len);
		return 0;
	}
	if (name == "__rw_crypto_rsa_oaep_decrypt" && args.size() >= 3) {
		const EVP_MD *md = resolve_evp_md(arg_to_str(arg(0).ptr, arg(0).len));
		if (!md) return -1;
		std::vector<uint8_t> pkcs8, cipher, label;
		if (!parse_json_bytes_array(arg(1).ptr, arg(1).len, pkcs8)) return -1;
		if (!parse_json_bytes_array(arg(2).ptr, arg(2).len, cipher)) return -1;
		if (args.size() >= 4) parse_json_bytes_array(arg(3).ptr, arg(3).len, label);
		const unsigned char *p = pkcs8.data();
		PKCS8_PRIV_KEY_INFO *p8 = d2i_PKCS8_PRIV_KEY_INFO(nullptr, &p, static_cast<long>(pkcs8.size()));
		if (!p8) return -1;
		EVP_PKEY *pkey = EVP_PKCS82PKEY(p8);
		PKCS8_PRIV_KEY_INFO_free(p8);
		if (!pkey) return -1;
		EVP_PKEY_CTX *ctx = EVP_PKEY_CTX_new(pkey, nullptr);
		EVP_PKEY_free(pkey);
		if (!ctx) return -1;
		bool ok = EVP_PKEY_decrypt_init(ctx) == 1 &&
		          EVP_PKEY_CTX_set_rsa_padding(ctx, RSA_PKCS1_OAEP_PADDING) == 1 &&
		          EVP_PKEY_CTX_set_rsa_oaep_md(ctx, md) == 1 &&
		          EVP_PKEY_CTX_set_rsa_mgf1_md(ctx, md) == 1;
		if (ok && !label.empty()) {
			unsigned char *lcopy = static_cast<unsigned char *>(OPENSSL_malloc(label.size()));
			if (!lcopy) ok = false;
			else {
				std::memcpy(lcopy, label.data(), label.size());
				if (EVP_PKEY_CTX_set0_rsa_oaep_label(ctx, lcopy, static_cast<int>(label.size())) != 1) {
					OPENSSL_free(lcopy);
					ok = false;
				}
			}
		}
		size_t outlen = 0;
		std::vector<uint8_t> out;
		if (ok && EVP_PKEY_decrypt(ctx, nullptr, &outlen, cipher.data(), cipher.size()) == 1) {
			out.resize(outlen);
			if (EVP_PKEY_decrypt(ctx, out.data(), &outlen, cipher.data(), cipher.size()) == 1) out.resize(outlen);
			else ok = false;
		} else {
			ok = false;
		}
		EVP_PKEY_CTX_free(ctx);
		if (!ok) return -1;
		write_json_out(bytes_to_json_array(out.data(), out.size()), out_json, out_len);
		return 0;
	}
	if (name == "__rw_crypto_rsa_oaep_encrypt" && args.size() >= 3) {
		const EVP_MD *md = resolve_evp_md(arg_to_str(arg(0).ptr, arg(0).len));
		if (!md) return -1;
		std::vector<uint8_t> spki, plain, label;
		if (!parse_json_bytes_array(arg(1).ptr, arg(1).len, spki)) return -1;
		if (!parse_json_bytes_array(arg(2).ptr, arg(2).len, plain)) return -1;
		if (args.size() >= 4) parse_json_bytes_array(arg(3).ptr, arg(3).len, label);
		const unsigned char *p = spki.data();
		EVP_PKEY *pkey = d2i_PUBKEY(nullptr, &p, static_cast<long>(spki.size()));
		if (!pkey) return -1;
		EVP_PKEY_CTX *ctx = EVP_PKEY_CTX_new(pkey, nullptr);
		EVP_PKEY_free(pkey);
		if (!ctx) return -1;
		bool ok = EVP_PKEY_encrypt_init(ctx) == 1 &&
		          EVP_PKEY_CTX_set_rsa_padding(ctx, RSA_PKCS1_OAEP_PADDING) == 1 &&
		          EVP_PKEY_CTX_set_rsa_oaep_md(ctx, md) == 1 &&
		          EVP_PKEY_CTX_set_rsa_mgf1_md(ctx, md) == 1;
		if (ok && !label.empty()) {
			unsigned char *lcopy = static_cast<unsigned char *>(OPENSSL_malloc(label.size()));
			if (!lcopy) ok = false;
			else {
				std::memcpy(lcopy, label.data(), label.size());
				if (EVP_PKEY_CTX_set0_rsa_oaep_label(ctx, lcopy, static_cast<int>(label.size())) != 1) {
					OPENSSL_free(lcopy);
					ok = false;
				}
			}
		}
		size_t outlen = 0;
		std::vector<uint8_t> out;
		if (ok && EVP_PKEY_encrypt(ctx, nullptr, &outlen, plain.data(), plain.size()) == 1) {
			out.resize(outlen);
			if (EVP_PKEY_encrypt(ctx, out.data(), &outlen, plain.data(), plain.size()) == 1) out.resize(outlen);
			else ok = false;
		} else {
			ok = false;
		}
		EVP_PKEY_CTX_free(ctx);
		if (!ok) return -1;
		write_json_out(bytes_to_json_array(out.data(), out.size()), out_json, out_len);
		return 0;
	}
	if (name == "__rw_zlib" && args.size() >= 3) {
		std::string d_s = arg_to_str(arg(0).ptr, arg(0).len);
		bool decompress = (d_s == "true" || d_s == "1");
		std::string fmt = arg_to_str(arg(1).ptr, arg(1).len);
		int wbits = 15 + 16;
		if (fmt == "deflate") wbits = 15;
		else if (fmt == "deflate-raw") wbits = -15;
		std::vector<uint8_t> in;
		if (!parse_json_bytes_array(arg(2).ptr, arg(2).len, in)) return -1;
		constexpr size_t kMaxOut = 64 * 1024 * 1024;
		z_stream strm{};
		strm.next_in = in.empty() ? Z_NULL : in.data();
		strm.avail_in = static_cast<uInt>(in.size());
		int init_rc = decompress
		                  ? inflateInit2(&strm, wbits)
		                  : deflateInit2(&strm, Z_DEFAULT_COMPRESSION, Z_DEFLATED, wbits, 8, Z_DEFAULT_STRATEGY);
		if (init_rc != Z_OK) return -1;
		std::vector<uint8_t> out;
		uint8_t chunk[32768];
		int rc = Z_OK;
		while (true) {
			strm.next_out = chunk;
			strm.avail_out = sizeof(chunk);
			rc = decompress ? inflate(&strm, Z_FINISH) : deflate(&strm, Z_FINISH);
			size_t got = sizeof(chunk) - strm.avail_out;
			if (got > 0) {
				if (out.size() + got > kMaxOut) {
					if (decompress) inflateEnd(&strm);
					else deflateEnd(&strm);
					return -1;
				}
				out.insert(out.end(), chunk, chunk + got);
			}
			if (rc == Z_STREAM_END) break;
			if (rc != Z_OK && rc != Z_BUF_ERROR) {
				if (decompress) inflateEnd(&strm);
				else deflateEnd(&strm);
				return -1;
			}
			if (got == 0 && rc == Z_BUF_ERROR) break;
		}
		if (decompress) inflateEnd(&strm);
		else deflateEnd(&strm);
		write_json_out(bytes_to_json_array(out.data(), out.size()), out_json, out_len);
		return 0;
	}
	/* Fallback: route 0..2 arg calls through the existing per-slot bindings. */
	auto a0 = arg(0), a1 = arg(1);
	if (name == "__rw_now_ms") return b_rw_now_ms(ud, a0.ptr, a0.len, a1.ptr, a1.len, out_json, out_len);
	if (name == "__rw_clear_timer") return b_rw_clear_timer(ud, a0.ptr, a0.len, a1.ptr, a1.len, out_json, out_len);
	if (name == "__rw_read_file") return b_rw_read_file(ud, a0.ptr, a0.len, a1.ptr, a1.len, out_json, out_len);
	if (name == "__rw_random_bytes") return b_rw_random_bytes(ud, a0.ptr, a0.len, a1.ptr, a1.len, out_json, out_len);
	if (name == "__rw_cookie_get") return b_rw_cookie_get(ud, a0.ptr, a0.len, a1.ptr, a1.len, out_json, out_len);
	if (name == "__rw_cookie_set") return b_rw_cookie_set(ud, a0.ptr, a0.len, a1.ptr, a1.len, out_json, out_len);
	if (name == "__rw_crypto_digest") return b_rw_crypto_digest(ud, a0.ptr, a0.len, a1.ptr, a1.len, out_json, out_len);
	if (name == "__rw_log") {
		int32_t lvl = static_cast<int32_t>(arg_to_i64(a0.ptr, a0.len, 1));
		std::string msg = arg_to_str(a1.ptr, a1.len);
		b_rw_log(ud, lvl, reinterpret_cast<const uint8_t *>(msg.data()), msg.size());
		return 0;
	}
	if (name == "__rw_send_binary") {
		std::vector<uint8_t> bytes;
		parse_json_bytes_array(a0.ptr, a0.len, bytes);
		b_rw_send_binary(ud, bytes.data(), bytes.size());
		write_json_out(std::to_string(bytes.size()), out_json, out_len);
		return 0;
	}
	return 0;
}

/* --- 8 env::vdom_* host callbacks backed by per-session VDOM registry --- */

int32_t b_vdom_get_by_id(void *ud, const uint8_t *ptr, size_t len) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess || !ptr) return 0;
	std::string id(reinterpret_cast<const char *>(ptr), len);
	std::lock_guard<std::mutex> lk(sess->vdom_mu);
	auto it = sess->id_index.find(id);
	return it == sess->id_index.end() ? 0 : it->second;
}

int32_t b_vdom_create_el(void *ud, const uint8_t *ptr, size_t len) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess) return 0;
	std::string tag = (ptr && len > 0) ? std::string(reinterpret_cast<const char *>(ptr), len) : std::string("div");
	int32_t id = 0;
	{
		std::lock_guard<std::mutex> lk(sess->vdom_mu);
		id = sess->next_node_id++;
		VdomNode node;
		node.id = id;
		node.tag = tag;
		sess->nodes.emplace(id, std::move(node));
	}
	sess->emit_vdom_mutation("createElement", id, tag, "");
	return id;
}

int32_t b_vdom_append_child(void *ud, int32_t parent_id, int32_t child_id) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess) return 0;
	{
		std::lock_guard<std::mutex> lk(sess->vdom_mu);
		auto pit = sess->nodes.find(parent_id);
		if (pit == sess->nodes.end()) {
			VdomNode root;
			root.id = parent_id;
			root.tag = "root";
			pit = sess->nodes.emplace(parent_id, std::move(root)).first;
		}
		pit->second.children.push_back(child_id);
	}
	sess->emit_vdom_mutation("appendChild", parent_id, "", "", child_id);
	return child_id;
}

void b_vdom_set_text(void *ud, int32_t node_id, const uint8_t *ptr, size_t len) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess) return;
	std::string text = (ptr && len > 0) ? std::string(reinterpret_cast<const char *>(ptr), len) : std::string();
	{
		std::lock_guard<std::mutex> lk(sess->vdom_mu);
		auto &node = sess->nodes[node_id];
		node.id = node_id;
		node.text = text;
	}
	sess->emit_vdom_mutation("setText", node_id, text, "");
}

int32_t b_vdom_get_text(void *ud, int32_t node_id, uint8_t *out_ptr, size_t max_len) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess || !out_ptr || max_len == 0) return 0;
	std::lock_guard<std::mutex> lk(sess->vdom_mu);
	auto it = sess->nodes.find(node_id);
	if (it == sess->nodes.end()) return 0;
	size_t n = std::min(it->second.text.size(), max_len);
	if (n > 0) std::memcpy(out_ptr, it->second.text.data(), n);
	return static_cast<int32_t>(n);
}

void b_vdom_set_attr(void *ud,
                     int32_t node_id,
                     const uint8_t *k_ptr, size_t k_len,
                     const uint8_t *v_ptr, size_t v_len) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess || !k_ptr) return;
	std::string key(reinterpret_cast<const char *>(k_ptr), k_len);
	std::string val = (v_ptr && v_len > 0) ? std::string(reinterpret_cast<const char *>(v_ptr), v_len) : std::string();
	{
		std::lock_guard<std::mutex> lk(sess->vdom_mu);
		auto &node = sess->nodes[node_id];
		node.id = node_id;
		node.attrs[key] = val;
		if (key == "id") {
			sess->id_index[val] = node_id;
		}
	}
	sess->emit_vdom_mutation("setAttr", node_id, key, val);
}

int32_t b_vdom_get_attr(void *ud,
                        int32_t node_id,
                        const uint8_t *k_ptr, size_t k_len,
                        uint8_t *out_ptr, size_t max_len) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess || !k_ptr || !out_ptr || max_len == 0) return 0;
	std::string key(reinterpret_cast<const char *>(k_ptr), k_len);
	std::lock_guard<std::mutex> lk(sess->vdom_mu);
	auto it = sess->nodes.find(node_id);
	if (it == sess->nodes.end()) return 0;
	auto ait = it->second.attrs.find(key);
	if (ait == it->second.attrs.end()) return 0;
	size_t n = std::min(ait->second.size(), max_len);
	if (n > 0) std::memcpy(out_ptr, ait->second.data(), n);
	return static_cast<int32_t>(n);
}

void b_vdom_add_listener(void *ud,
                         int32_t node_id,
                         const uint8_t *ev_ptr, size_t ev_len,
                         int32_t cb_idx) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (!sess || !ev_ptr) return;
	std::string ev(reinterpret_cast<const char *>(ev_ptr), ev_len);
	{
		std::lock_guard<std::mutex> lk(sess->vdom_mu);
		auto &node = sess->nodes[node_id];
		node.id = node_id;
		node.listeners.emplace_back(std::move(ev), cb_idx);
	}
}

static void render_send_trampoline(void *ud, const uint8_t *data, size_t len) {
	auto *sess = static_cast<Js2wasmWorkerSession *>(ud);
	if (sess) sess->send_bytes(data, len);
}

void Js2wasmWorkerSession::run_loop() {
	start_time = Clock::now();
	Js2wasmSession *local_js = js2wasm_session_create(b_rw_send_binary, b_rw_log, this);
	rw_render_ctx *local_render = rw_render_create(1280, 720, render_send_trampoline, this);
	if (const char *fps_env = std::getenv("STOMP_RENDER_FPS"); fps_env && *fps_env) {
		int v = std::atoi(fps_env);
		if (v >= 1 && v <= 60) render_target_fps = static_cast<uint32_t>(v);
	}
	if (const char *br_env = std::getenv("STOMP_RENDER_BITRATE"); br_env && *br_env) {
		int v = std::atoi(br_env);
		if (v >= 100000) render_target_bitrate = static_cast<uint32_t>(v);
	}
	if (const char *force_env = std::getenv("STOMP_RENDER_FORCE_ENABLE"); force_env && std::strcmp(force_env, "1") == 0) {
		paint_frames_enabled.store(true);
	}
	if (local_render) {
		rw_render_set_codec(local_render, RW_RENDER_CODEC_H264);
		rw_render_set_video_options(local_render, render_target_fps, render_target_bitrate);
	}
	webapi = rw_webapi_state_create();
	if (webapi) rw_webapi_set_viewport(webapi, 1280, 720, 1.0, render_target_fps);
	ws_mgr = rw_ws_manager_create(store, on_ws_event_cb, this);
	worker_mgr = rw_worker_manager_create(store, native_dir.c_str(), on_worker_event_cb, this);
	gl_mgr = rw_gl_mgr_create();
	{
		std::lock_guard<std::mutex> lk(coro_mu);
		js_sess.store(local_js);
		render.store(local_render);
	}
	if (!local_js) {
		log_msg(3, "failed to create js2wasm session");
		return;
	}

	Js2wasmHostBindings bindings{};
	bindings.user_data = this;
	bindings.free_buf = rw_free_buf;

	bindings.rw_log = b_rw_log;
	bindings.rw_send_binary = b_rw_send_binary;
	bindings.rw_fetch_async = b_rw_fetch_async;
	bindings.rw_set_timer = b_rw_set_timer;
	bindings.rw_clear_timer = b_rw_clear_timer;
	bindings.rw_now_ms = b_rw_now_ms;
	bindings.rw_read_file = b_rw_read_file;
	bindings.rw_random_bytes = b_rw_random_bytes;
	bindings.rw_cookie_get = b_rw_cookie_get;
	bindings.rw_cookie_set = b_rw_cookie_set;
	bindings.rw_storage_get = b_rw_storage_get;
	bindings.rw_storage_set = b_rw_storage_set;
	bindings.rw_storage_remove = b_rw_storage_remove;
	bindings.rw_storage_clear = b_rw_storage_clear;
	bindings.rw_crypto_digest = b_rw_crypto_digest;
	bindings.rw_crypto_hmac = b_rw_crypto_hmac;
	bindings.rw_zlib = b_rw_zlib;

	bindings.vdom_get_by_id = b_vdom_get_by_id;
	bindings.vdom_create_el = b_vdom_create_el;
	bindings.vdom_append_child = b_vdom_append_child;
	bindings.vdom_set_text = b_vdom_set_text;
	bindings.vdom_get_text = b_vdom_get_text;
	bindings.vdom_set_attr = b_vdom_set_attr;
	bindings.vdom_get_attr = b_vdom_get_attr;
	bindings.vdom_add_listener = b_vdom_add_listener;

	js2wasm_session_set_bindings(local_js, &bindings);
	js2wasm_session_set_call_handler(local_js, b_rw_call_args);

	if (!stop.load()) eval_file(native_dir + "/rw_bootstrap.js", "rw_bootstrap.js");
	if (!stop.load()) eval_file(native_dir + "/rw_polyfills.js", "rw_polyfills.js");
	if (!stop.load() && gl_mgr) {
		js2wasm_session_eval(local_js,
		                     reinterpret_cast<const uint8_t *>(kGlShim),
		                     std::strlen(kGlShim),
		                     reinterpret_cast<const uint8_t *>(kGlShimUrl),
		                     std::strlen(kGlShimUrl));
	}
	if (!stop.load()) eval_file(native_dir + "/rw_gl_polyfill.js", "rw_gl_polyfill.js");
	if (!stop.load()) eval_file(dist_dir + "/vdomWorker.js", "vdomWorker.js");
	flush_render_if_dirty();

	while (!stop.load()) {
		Task task;
		bool has_task = false;
		std::vector<int64_t> due_timers;
		{
			std::unique_lock<std::mutex> lk(mu);
			while (!stop.load() && queue.empty()) {
				int64_t now = monotonic_ms();
				int64_t next_due = -1;
				for (const auto &te : timers) {
					if (te.due_ms <= now) {
						next_due = now;
						break;
					}
					if (next_due < 0 || te.due_ms < next_due) next_due = te.due_ms;
				}
				int64_t render_due = next_render_due_ms(now);
				if (render_due >= 0 && (next_due < 0 || render_due < next_due)) {
					next_due = render_due;
				}
				if (webapi) {
					int64_t raf_due = rw_webapi_raf_next_due_ms(webapi, now);
					if (raf_due >= 0 && (next_due < 0 || raf_due < next_due)) {
						next_due = raf_due;
					}
					int64_t ric_due = rw_webapi_ric_next_timeout_ms(webapi, now);
					if (ric_due >= 0 && (next_due < 0 || ric_due < next_due)) {
						next_due = ric_due;
					}
				}
				if (Js2wasmSession *s = js_sess.load()) {
					int64_t coro_wait = js2wasm_session_next_coro_wait_ms(s);
					if (coro_wait >= 0) {
						int64_t coro_due = now + coro_wait;
						if (next_due < 0 || coro_due < next_due) next_due = coro_due;
					}
				}
				if (next_due == now) break;
				if (next_due < 0) {
					cv.wait(lk);
				} else {
					int64_t wait_ms = std::min<int64_t>(next_due - now, 100);
					cv.wait_for(lk, std::chrono::milliseconds(wait_ms));
				}
			}
			if (stop.load()) break;
			if (!queue.empty()) {
				task = std::move(queue.front());
				queue.pop_front();
				has_task = true;
			} else {
				int64_t now = monotonic_ms();
				for (size_t i = 0; i < timers.size();) {
					if (timers[i].due_ms <= now) {
						due_timers.push_back(timers[i].id);
						if (timers[i].repeat) {
							timers[i].due_ms = now + timers[i].interval_ms;
							i++;
						} else {
							timers.erase(timers.begin() + static_cast<long>(i));
						}
					} else {
						i++;
					}
				}
			}
		}
		if (has_task && !stop.load()) {
			run_task(task);
		}
		for (int64_t tid : due_timers) {
			if (stop.load()) break;
			run_timer(tid);
		}
		if (webapi && !stop.load()) {
			int64_t now = monotonic_ms();
			int64_t raf_ids[64];
			size_t n_raf = rw_webapi_raf_drain_due(webapi, now, raf_ids, 64);
			if (n_raf > 0) {
				double rel_ms = std::chrono::duration<double, std::milli>(Clock::now() - start_time).count();
				char tbuf[64];
				std::snprintf(tbuf, sizeof(tbuf), "%.3f", rel_ms);
				std::string ids_json = "[";
				for (size_t i = 0; i < n_raf; i++) {
					if (i > 0) ids_json.push_back(',');
					ids_json += std::to_string(raf_ids[i]);
				}
				ids_json.push_back(']');
				call_global("__rw_on_raf", std::string("[") + tbuf + "," + ids_json + "]", "on_raf");
			} else if (!has_task && due_timers.empty()) {
				int64_t ric_id = 0;
				int did_timeout = 0;
				if (rw_webapi_ric_take_idle(webapi, now, &ric_id, &did_timeout) == 1) {
					std::string args = "[" + std::to_string(ric_id) + "," +
					                   (did_timeout ? "true" : "false") + ",16]";
					call_global("__rw_on_ric", args, "on_ric");
				}
			}
		}
		if (Js2wasmSession *s = js_sess.load(); s && !stop.load()) {
			pump_coros_and_promises(s);
		}
		if (!stop.load()) {
			flush_render_if_dirty();
		}
	}

	if (gl_mgr) {
		rw_gl_mgr_destroy(gl_mgr);
		gl_mgr = nullptr;
	}
	if (ws_mgr) {
		rw_ws_manager_destroy(ws_mgr);
		ws_mgr = nullptr;
	}
	if (worker_mgr) {
		rw_worker_manager_destroy(worker_mgr);
		worker_mgr = nullptr;
	}
	if (webapi) {
		rw_webapi_state_destroy(webapi);
		webapi = nullptr;
	}
	{
		std::lock_guard<std::mutex> lk(coro_mu);
		rw_render_ctx *rc = render.exchange(nullptr);
		Js2wasmSession *js = js_sess.exchange(nullptr);
		if (rc) rw_render_destroy(rc);
		if (js) js2wasm_session_destroy(js);
	}
	malloc_trim(0);
	std::lock_guard<std::mutex> lk(mu);
	while (!queue.empty()) {
		Task &t = queue.front();
		if (t.kind == Task::FETCH_DONE) rw_fetch_result_free(&t.fetch_res);
		queue.pop_front();
	}
}

} /* namespace */

struct rw_v8_session {
	bool is_v8 = false;
	rw_v8_session *v8_impl = nullptr;
	Js2wasmWorkerSession *j2w = nullptr;
};

extern "C" {

std::mutex g_warm_mu;
std::thread g_warm_thread;
std::atomic<bool> g_warm_started{false};
std::atomic<Js2wasmSession *> g_warm_sess{nullptr};

void run_cache_prewarm() {
	int64_t t0 = monotonic_ms();
	std::string native_dir = resolve_native_dir();
	std::string dist_dir = resolve_dist_dir(native_dir);
	Js2wasmSession *s = js2wasm_session_create(nullptr, nullptr, nullptr);
	if (!s) return;
	g_warm_sess.store(s);
	rw_gl_mgr *probe_gl = rw_gl_mgr_create();
	bool has_gl = (probe_gl != nullptr);
	if (probe_gl) rw_gl_mgr_destroy(probe_gl);
	const char *labels[4] = {
	    "rw_bootstrap.js",
	    "rw_polyfills.js",
	    "rw_gl_polyfill.js",
	    "vdomWorker.js",
	};
	std::string paths[4] = {
	    native_dir + "/rw_bootstrap.js",
	    native_dir + "/rw_polyfills.js",
	    native_dir + "/rw_gl_polyfill.js",
	    dist_dir + "/vdomWorker.js",
	};
	int warmed = 0;
	for (int i = 0; i < 4; i++) {
		if (i == 2 && has_gl) {
			js2wasm_session_eval(
			    s,
			    reinterpret_cast<const uint8_t *>(kGlShim),
			    std::strlen(kGlShim),
			    reinterpret_cast<const uint8_t *>(kGlShimUrl),
			    std::strlen(kGlShimUrl));
		}
		std::vector<uint8_t> bytes;
		if (!read_file_bytes(paths[i], bytes)) continue;
		int64_t bt0 = monotonic_ms();
		int32_t rc = js2wasm_session_eval(
		    s, bytes.data(), bytes.size(),
		    reinterpret_cast<const uint8_t *>(labels[i]), std::strlen(labels[i]));
		int64_t bms = monotonic_ms() - bt0;
		if (rc == 0) {
			warmed++;
			std::fprintf(stderr, "[rw-server] module cache warm: %d/4 %s (%lld ms)\n",
			             warmed, labels[i], static_cast<long long>(bms));
			std::fflush(stderr);
		} else {
			std::fprintf(stderr, "[rw-server] module cache warm FAILED: %s rc=%d (%lld ms)\n",
			             labels[i], rc, static_cast<long long>(bms));
			std::fflush(stderr);
			break;
		}
	}
	g_warm_sess.store(nullptr);
	js2wasm_session_destroy(s);
	size_t rss_before = rw_fetch_get_rss_mb();
	malloc_trim(0);
	size_t rss_after = rw_fetch_get_rss_mb();
	int64_t elapsed = monotonic_ms() - t0;
	std::fprintf(stderr,
	             "[rw-server] module cache warm: %d/4 bundles, %lld ms (rss %zu MB -> %zu MB after malloc_trim)\n",
	             warmed, static_cast<long long>(elapsed), rss_before, rss_after);
	std::fflush(stderr);
}

int rw_v8_init(void) {
	if (use_v8_engine()) {
#ifdef RW_WITH_V8
		return rw_v8_impl_init();
#else
		std::fprintf(stderr,
		             "[rw-engine] STOMP_RW_ENGINE=v8 requested, but this binary was built without libnode (rebuild with `make v8`)\n");
		return -1;
#endif
	}
	bool expected = false;
	if (g_warm_started.compare_exchange_strong(expected, true)) {
		const char *skip = std::getenv("STOMP_RW_NO_PREWARM");
		if (!skip || std::strcmp(skip, "1") != 0) {
			std::lock_guard<std::mutex> lk(g_warm_mu);
			g_warm_thread = std::thread(run_cache_prewarm);
		}
	}
	return 0;
}

void rw_v8_shutdown(void) {
	if (use_v8_engine()) {
#ifdef RW_WITH_V8
		rw_v8_impl_shutdown();
#endif
		return;
	}
	if (Js2wasmSession *ws = g_warm_sess.load()) {
		js2wasm_session_terminate(ws);
	}
	std::lock_guard<std::mutex> lk(g_warm_mu);
	if (g_warm_thread.joinable()) g_warm_thread.join();
}

rw_v8_session *rw_v8_session_create(rw_session_store *store,
                                    rw_v8_send_fn send_fn,
                                    rw_v8_log_fn log_fn,
                                    void *user_data) {
	if (use_v8_engine()) {
#ifdef RW_WITH_V8
		rw_v8_session *impl = rw_v8_impl_session_create(store, send_fn, log_fn, user_data);
		if (!impl) return nullptr;
		auto *w = new rw_v8_session();
		w->is_v8 = true;
		w->v8_impl = impl;
		return w;
#else
		if (log_fn) {
			log_fn(user_data, 3,
			       "STOMP_RW_ENGINE=v8 requested, but this binary was built without libnode");
		}
		return nullptr;
#endif
	}
	auto *j2w = new Js2wasmWorkerSession();
	j2w->store = store;
	j2w->send_fn = send_fn;
	j2w->log_fn = log_fn;
	j2w->user_data = user_data;
	j2w->native_dir = resolve_native_dir();
	j2w->dist_dir = resolve_dist_dir(j2w->native_dir);
	j2w->thread = std::thread([j2w]() { j2w->run_loop(); });

	auto *w = new rw_v8_session();
	w->is_v8 = false;
	w->j2w = j2w;
	return w;
}

void rw_v8_session_destroy(rw_v8_session *sess) {
	if (!sess) return;
	if (sess->is_v8) {
#ifdef RW_WITH_V8
		rw_v8_impl_session_destroy(sess->v8_impl);
#endif
		delete sess;
		return;
	}
	Js2wasmWorkerSession *j2w = sess->j2w;
	if (j2w) {
		{
			std::lock_guard<std::mutex> lk(j2w->cb_mu);
			j2w->send_fn = nullptr;
			j2w->log_fn = nullptr;
			j2w->user_data = nullptr;
		}
		j2w->stop.store(true);
		{
			std::lock_guard<std::mutex> lk(j2w->fetch_mu);
			j2w->pending_fetches.clear();
		}
		{
			std::lock_guard<std::mutex> lk(j2w->coro_mu);
			if (Js2wasmSession *js = j2w->js_sess.load()) {
				js2wasm_session_terminate(js);
				for (uint64_t h : j2w->active_coros) {
					js2wasm_session_kill_coro(js, h);
				}
			}
		}
		j2w->cv.notify_all();
		if (j2w->thread.joinable()) j2w->thread.join();
		for (int i = 0; i < 50 && j2w->inflight_fetches.load() > 0; i++) {
			std::this_thread::sleep_for(std::chrono::milliseconds(20));
		}
		delete j2w;
	}
	delete sess;
}

void rw_v8_session_set_callbacks(rw_v8_session *sess,
                                 rw_v8_send_fn send_fn,
                                 rw_v8_log_fn log_fn,
                                 void *user_data) {
	if (!sess) return;
	if (sess->is_v8) {
#ifdef RW_WITH_V8
		rw_v8_impl_session_set_callbacks(sess->v8_impl, send_fn, log_fn, user_data);
#endif
		return;
	}
	std::lock_guard<std::mutex> lk(sess->j2w->cb_mu);
	sess->j2w->send_fn = send_fn;
	sess->j2w->log_fn = log_fn;
	sess->j2w->user_data = user_data;
}

int rw_v8_eval_script(rw_v8_session *sess,
                      const char *code,
                      const char *filename,
                      char *err_buf,
                      size_t err_buf_len) {
	if (!sess || !code) return -1;
	if (err_buf && err_buf_len > 0) err_buf[0] = '\0';
	if (sess->is_v8) {
#ifdef RW_WITH_V8
		return rw_v8_impl_eval_script(sess->v8_impl, code, filename, err_buf, err_buf_len);
#else
		return -1;
#endif
	}
	Task t;
	t.kind = Task::EVAL_CODE;
	t.code = code;
	t.filename = filename ? filename : "eval.js";
	sess->j2w->enqueue(std::move(t));
	return 0;
}

int rw_v8_dispatch_binary(rw_v8_session *sess,
                          const uint8_t *data,
                          size_t len,
                          int *handled) {
	if (!sess) {
		if (handled) *handled = 0;
		return -1;
	}
	if (sess->is_v8) {
#ifdef RW_WITH_V8
		return rw_v8_impl_dispatch_binary(sess->v8_impl, data, len, handled);
#else
		if (handled) *handled = 0;
		return -1;
#endif
	}
	if (!sess->j2w->has_binary_handler.load()) {
		/* Queue pre-ready frames (e.g. INIT arriving before bootstrap finishes) instead
		 * of silently dropping them; run_loop will replay them after bundles load. */
		sess->j2w->log_msg(1, "queued pre-ready binary frame (" + std::to_string(len) + "B)");
	}
	if (handled) *handled = 1;
	Task t;
	t.kind = Task::BINARY;
	if (len > 0 && data) t.bytes.assign(data, data + len);
	sess->j2w->enqueue(std::move(t));
	return 0;
}

} /* extern "C" */
