#include "rw_v8.h"

#include <libplatform/libplatform.h>
#include <openssl/bn.h>
#include <openssl/evp.h>
#include <openssl/hmac.h>
#include <openssl/rand.h>
#include <openssl/rsa.h>
#include <openssl/x509.h>
#include <v8.h>
#include <zlib.h>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <fstream>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace {

std::mutex g_v8_init_mu;
bool g_v8_initialized = false;
std::unique_ptr<v8::Platform> g_v8_platform;

using Clock = std::chrono::steady_clock;

int64_t monotonic_ms() {
	return std::chrono::duration_cast<std::chrono::milliseconds>(
	           Clock::now().time_since_epoch())
	    .count();
}

std::string get_env_dir(const char *name, const char *fallback) {
	const char *v = std::getenv(name);
	if (v && *v) return std::string(v);
	return std::string(fallback);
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

struct TimerEntry {
	int64_t id;
	int64_t due_ms;
	int64_t interval_ms;
	bool repeat;
};

struct Task {
	enum Kind { BINARY, FETCH_DONE, EVAL_CODE } kind;
	std::vector<uint8_t> bytes;
	int64_t req_id = 0;
	int fetch_rc = 0;
	rw_fetch_result fetch_res{};
	std::string code;
	std::string filename;
};

static std::string v8_to_std_string(v8::Isolate *isolate, v8::Local<v8::Value> val) {
	v8::String::Utf8Value utf8(isolate, val);
	return *utf8 ? std::string(*utf8, utf8.length()) : std::string();
}

static v8::Local<v8::String> v8_str(v8::Isolate *isolate, const char *s) {
	return v8::String::NewFromUtf8(isolate, s ? s : "", v8::NewStringType::kNormal)
	    .ToLocalChecked();
}

static v8::Local<v8::String> v8_str_len(v8::Isolate *isolate, const char *s, size_t len) {
	return v8::String::NewFromUtf8(isolate, s ? s : "", v8::NewStringType::kNormal,
	                               static_cast<int>(len))
	    .ToLocalChecked();
}

static bool parse_headers_json(const std::string &json, std::vector<rw_header> &out) {
	size_t i = 0;
	auto skip_ws = [&]() {
		while (i < json.size() && (json[i] == ' ' || json[i] == '\t' || json[i] == '\r' || json[i] == '\n')) i++;
	};
	auto parse_str = [&](std::string &res) -> bool {
		skip_ws();
		if (i >= json.size() || json[i] != '"') return false;
		i++;
		res.clear();
		while (i < json.size()) {
			char c = json[i++];
			if (c == '"') return true;
			if (c == '\\' && i < json.size()) {
				char e = json[i++];
				if (e == '"' || e == '\\' || e == '/') res.push_back(e);
				else if (e == 'b') res.push_back('\b');
				else if (e == 'f') res.push_back('\f');
				else if (e == 'n') res.push_back('\n');
				else if (e == 'r') res.push_back('\r');
				else if (e == 't') res.push_back('\t');
				else if (e == 'u' && i + 4 <= json.size()) {
					unsigned int code = 0;
					std::sscanf(json.c_str() + i, "%4x", &code);
					i += 4;
					if (code < 0x80) res.push_back(static_cast<char>(code));
					else if (code < 0x800) {
						res.push_back(static_cast<char>(0xC0 | (code >> 6)));
						res.push_back(static_cast<char>(0x80 | (code & 0x3F)));
					} else {
						res.push_back(static_cast<char>(0xE0 | (code >> 12)));
						res.push_back(static_cast<char>(0x80 | ((code >> 6) & 0x3F)));
						res.push_back(static_cast<char>(0x80 | (code & 0x3F)));
					}
				} else {
					res.push_back(e);
				}
			} else {
				res.push_back(c);
			}
		}
		return false;
	};
	skip_ws();
	if (i >= json.size() || json[i] != '[') return false;
	i++;
	skip_ws();
	if (i < json.size() && json[i] == ']') return true;
	while (i < json.size()) {
		skip_ws();
		if (i >= json.size() || json[i] != '[') break;
		i++;
		std::string k, v;
		if (!parse_str(k)) break;
		skip_ws();
		if (i >= json.size() || json[i] != ',') break;
		i++;
		if (!parse_str(v)) break;
		skip_ws();
		if (i >= json.size() || json[i] != ']') break;
		i++;
		rw_header h;
		h.name = strdup(k.c_str());
		h.value = strdup(v.c_str());
		out.push_back(h);
		skip_ws();
		if (i < json.size() && json[i] == ',') {
			i++;
			continue;
		}
		break;
	}
	return true;
}

static void free_headers(std::vector<rw_header> &headers) {
	for (auto &h : headers) {
		free(h.name);
		free(h.value);
	}
	headers.clear();
}

} // namespace

struct rw_v8_session {
	rw_session_store *store = nullptr;
	std::mutex cb_mu;
	rw_v8_send_fn send_fn = nullptr;
	rw_v8_log_fn log_fn = nullptr;
	void *user_data = nullptr;

	std::mutex mu;
	std::condition_variable cv;
	std::deque<Task> queue;
	std::vector<TimerEntry> timers;
	std::atomic<bool> stop{false};
	std::atomic<int> inflight_fetches{0};
	struct PendingFetch {
		int64_t req_id = 0;
		std::string url;
		std::string method;
		std::string hdr_json;
		std::vector<uint8_t> body;
	};
	static constexpr int kMaxConcurrentFetches = 64;
	static constexpr size_t kMaxQueuedFetches = 1024;
	std::mutex fetch_mu;
	std::deque<PendingFetch> pending_fetches;
	std::thread thread;

	std::unique_ptr<v8::ArrayBuffer::Allocator> allocator;
	v8::Isolate *isolate = nullptr;
	std::atomic<v8::Isolate *> live_isolate{nullptr};
	std::mutex isolate_mu;
	v8::Global<v8::Context> context;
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
		else std::fprintf(stderr, "[rw-v8] %s\n", msg.c_str());
	}

	void log_try_catch(v8::TryCatch &tc, const char *ctx_label) {
		if (!tc.HasCaught()) return;
		std::string msg = v8_to_std_string(isolate, tc.Exception());
		v8::Local<v8::Message> m = tc.Message();
		if (!m.IsEmpty()) {
			std::string file = v8_to_std_string(isolate, m->GetScriptOrigin().ResourceName());
			v8::Local<v8::Context> c = isolate->GetCurrentContext();
			int line = c.IsEmpty() ? 0 : m->GetLineNumber(c).FromMaybe(0);
			msg = std::string(ctx_label) + " " + file + ":" + std::to_string(line) + ": " + msg;
		}
		log_msg(3, msg);
	}

	void run_loop();
	void run_task(Task &t, v8::Local<v8::Context> ctx);
	void run_timer(int64_t id, v8::Local<v8::Context> ctx);
	bool eval_file(const std::string &path, const char *label, v8::Local<v8::Context> ctx);
};

static rw_v8_session *sess_from_args(const v8::FunctionCallbackInfo<v8::Value> &args) {
	return static_cast<rw_v8_session *>(args.Data().As<v8::External>()->Value());
}

static void b_log(const v8::FunctionCallbackInfo<v8::Value> &args) {
	auto *sess = sess_from_args(args);
	if (!sess) return;
	v8::Isolate *iso = args.GetIsolate();
	int level = 1;
	std::string msg;
	if (args.Length() >= 2) {
		level = args[0]->Int32Value(iso->GetCurrentContext()).FromMaybe(1);
		msg = v8_to_std_string(iso, args[1]);
	} else if (args.Length() == 1) {
		msg = v8_to_std_string(iso, args[0]);
	}
	sess->log_msg(level, msg);
}

static void b_send_binary(const v8::FunctionCallbackInfo<v8::Value> &args) {
	auto *sess = sess_from_args(args);
	if (!sess || args.Length() < 1) return;
	const uint8_t *ptr = nullptr;
	size_t len = 0;
	if (args[0]->IsArrayBufferView()) {
		auto view = args[0].As<v8::ArrayBufferView>();
		auto bs = view->Buffer()->GetBackingStore();
		ptr = static_cast<const uint8_t *>(bs->Data()) + view->ByteOffset();
		len = view->ByteLength();
	} else if (args[0]->IsArrayBuffer()) {
		auto ab = args[0].As<v8::ArrayBuffer>();
		auto bs = ab->GetBackingStore();
		ptr = static_cast<const uint8_t *>(bs->Data());
		len = bs->ByteLength();
	} else {
		return;
	}
	rw_v8_send_fn fn = nullptr;
	void *ud = nullptr;
	{
		std::lock_guard<std::mutex> lk(sess->cb_mu);
		fn = sess->send_fn;
		ud = sess->user_data;
	}
	if (fn && len > 0 && ptr) fn(ud, ptr, len);
}

static void b_now_ms(const v8::FunctionCallbackInfo<v8::Value> &args) {
	auto *sess = sess_from_args(args);
	if (!sess) return;
	double ms = std::chrono::duration<double, std::milli>(
	                Clock::now() - sess->start_time)
	                .count();
	args.GetReturnValue().Set(ms);
}

static void b_set_timer(const v8::FunctionCallbackInfo<v8::Value> &args) {
	auto *sess = sess_from_args(args);
	if (!sess || args.Length() < 3) return;
	v8::Isolate *iso = args.GetIsolate();
	v8::Local<v8::Context> ctx = iso->GetCurrentContext();
	int64_t id = static_cast<int64_t>(args[0]->NumberValue(ctx).FromMaybe(0));
	int64_t delay_ms = static_cast<int64_t>(args[1]->NumberValue(ctx).FromMaybe(0));
	if (delay_ms < 0) delay_ms = 0;
	bool repeat = args[2]->BooleanValue(iso);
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
}

static void b_clear_timer(const v8::FunctionCallbackInfo<v8::Value> &args) {
	auto *sess = sess_from_args(args);
	if (!sess || args.Length() < 1) return;
	v8::Isolate *iso = args.GetIsolate();
	int64_t id = static_cast<int64_t>(args[0]->NumberValue(iso->GetCurrentContext()).FromMaybe(0));
	std::lock_guard<std::mutex> lk(sess->mu);
	sess->timers.erase(
	    std::remove_if(sess->timers.begin(), sess->timers.end(),
	                   [id](const TimerEntry &e) { return e.id == id; }),
	    sess->timers.end());
}

static void b_read_file(const v8::FunctionCallbackInfo<v8::Value> &args) {
	auto *sess = sess_from_args(args);
	if (!sess || args.Length() < 1) return;
	v8::Isolate *iso = args.GetIsolate();
	std::string rel = v8_to_std_string(iso, args[0]);
	if (!is_safe_rel_path(rel)) {
		args.GetReturnValue().SetNull();
		return;
	}
	std::string full = sess->dist_dir + "/" + rel;
	std::vector<uint8_t> bytes;
	if (!read_file_bytes(full, bytes)) {
		args.GetReturnValue().SetNull();
		return;
	}
	auto ab = v8::ArrayBuffer::New(iso, bytes.size());
	if (!bytes.empty()) {
		std::memcpy(ab->GetBackingStore()->Data(), bytes.data(), bytes.size());
	}
	args.GetReturnValue().Set(v8::Uint8Array::New(ab, 0, bytes.size()));
}

static void b_random_bytes(const v8::FunctionCallbackInfo<v8::Value> &args) {
	if (args.Length() < 1 || !args[0]->IsArrayBufferView()) return;
	auto view = args[0].As<v8::ArrayBufferView>();
	auto bs = view->Buffer()->GetBackingStore();
	uint8_t *ptr = static_cast<uint8_t *>(bs->Data()) + view->ByteOffset();
	size_t len = view->ByteLength();
	if (len > 0 && ptr) RAND_bytes(ptr, static_cast<int>(len));
}

static void b_cookie_get(const v8::FunctionCallbackInfo<v8::Value> &args) {
	auto *sess = sess_from_args(args);
	if (!sess || !sess->store || args.Length() < 1) return;
	v8::Isolate *iso = args.GetIsolate();
	std::string url = v8_to_std_string(iso, args[0]);
	char *c = rw_session_store_build_cookie_header(sess->store, url.c_str(), nullptr);
	args.GetReturnValue().Set(v8_str(iso, c ? c : ""));
	free(c);
}

static void b_cookie_set(const v8::FunctionCallbackInfo<v8::Value> &args) {
	auto *sess = sess_from_args(args);
	if (!sess || !sess->store || args.Length() < 2) return;
	v8::Isolate *iso = args.GetIsolate();
	std::string url = v8_to_std_string(iso, args[0]);
	std::string set_cookie = v8_to_std_string(iso, args[1]);
	rw_session_store_set_cookie_header(sess->store, url.c_str(), set_cookie.c_str());
}

static void b_storage_get(const v8::FunctionCallbackInfo<v8::Value> &args) {
	auto *sess = sess_from_args(args);
	if (!sess || !sess->store || args.Length() < 3) return;
	v8::Isolate *iso = args.GetIsolate();
	int is_sess = args[0]->BooleanValue(iso) ? 1 : 0;
	std::string origin = v8_to_std_string(iso, args[1]);
	std::string key = v8_to_std_string(iso, args[2]);
	char *v = rw_session_store_storage_get(sess->store, is_sess, origin.c_str(), key.c_str());
	if (!v) args.GetReturnValue().SetNull();
	else {
		args.GetReturnValue().Set(v8_str(iso, v));
		free(v);
	}
}

static void b_storage_set(const v8::FunctionCallbackInfo<v8::Value> &args) {
	auto *sess = sess_from_args(args);
	if (!sess || !sess->store || args.Length() < 4) return;
	v8::Isolate *iso = args.GetIsolate();
	int is_sess = args[0]->BooleanValue(iso) ? 1 : 0;
	std::string origin = v8_to_std_string(iso, args[1]);
	std::string key = v8_to_std_string(iso, args[2]);
	std::string val = v8_to_std_string(iso, args[3]);
	rw_session_store_storage_set(sess->store, is_sess, origin.c_str(), key.c_str(), val.c_str());
}

static void b_storage_remove(const v8::FunctionCallbackInfo<v8::Value> &args) {
	auto *sess = sess_from_args(args);
	if (!sess || !sess->store || args.Length() < 3) return;
	v8::Isolate *iso = args.GetIsolate();
	int is_sess = args[0]->BooleanValue(iso) ? 1 : 0;
	std::string origin = v8_to_std_string(iso, args[1]);
	std::string key = v8_to_std_string(iso, args[2]);
	rw_session_store_storage_remove(sess->store, is_sess, origin.c_str(), key.c_str());
}

static void b_storage_clear(const v8::FunctionCallbackInfo<v8::Value> &args) {
	auto *sess = sess_from_args(args);
	if (!sess || !sess->store || args.Length() < 2) return;
	v8::Isolate *iso = args.GetIsolate();
	int is_sess = args[0]->BooleanValue(iso) ? 1 : 0;
	std::string origin = v8_to_std_string(iso, args[1]);
	rw_session_store_storage_clear(sess->store, is_sess, origin.c_str());
}

static void b_fetch_async(const v8::FunctionCallbackInfo<v8::Value> &args) {
	auto *sess = sess_from_args(args);
	if (!sess || args.Length() < 4) return;
	v8::Isolate *iso = args.GetIsolate();
	v8::Local<v8::Context> ctx = iso->GetCurrentContext();
	int64_t req_id = static_cast<int64_t>(args[0]->NumberValue(ctx).FromMaybe(0));
	std::string url = v8_to_std_string(iso, args[1]);
	std::string method = v8_to_std_string(iso, args[2]);
	std::string hdr_json = v8_to_std_string(iso, args[3]);
	std::vector<uint8_t> body;
	if (args.Length() >= 5 && args[4]->IsArrayBufferView()) {
		auto view = args[4].As<v8::ArrayBufferView>();
		auto bs = view->Buffer()->GetBackingStore();
		const uint8_t *p = static_cast<const uint8_t *>(bs->Data()) + view->ByteOffset();
		body.assign(p, p + view->ByteLength());
	} else if (args.Length() >= 5 && args[4]->IsArrayBuffer()) {
		auto ab = args[4].As<v8::ArrayBuffer>();
		auto bs = ab->GetBackingStore();
		const uint8_t *p = static_cast<const uint8_t *>(bs->Data());
		body.assign(p, p + bs->ByteLength());
	}

	rw_v8_session::PendingFetch initial_fetch;
	initial_fetch.req_id = req_id;
	initial_fetch.url = std::move(url);
	initial_fetch.method = std::move(method);
	initial_fetch.hdr_json = std::move(hdr_json);
	initial_fetch.body = std::move(body);

	{
		std::lock_guard<std::mutex> lk(sess->fetch_mu);
		if (sess->stop.load()) return;
		if (sess->inflight_fetches.load() >= rw_v8_session::kMaxConcurrentFetches) {
			if (sess->pending_fetches.size() >= rw_v8_session::kMaxQueuedFetches) {
				Task fail_t;
				fail_t.kind = Task::FETCH_DONE;
				fail_t.req_id = initial_fetch.req_id;
				fail_t.fetch_rc = -1;
				fail_t.fetch_res.error = strdup("fetch queue full");
				sess->enqueue(std::move(fail_t));
				return;
			}
			sess->pending_fetches.push_back(std::move(initial_fetch));
			return;
		}
		sess->inflight_fetches.fetch_add(1);
	}

	std::thread([sess, cur = std::move(initial_fetch)]() mutable {
		for (;;) {
			std::vector<rw_header> req_headers;
			parse_headers_json(cur.hdr_json, req_headers);
			rw_fetch_result res{};
			int rc = rw_fetch(sess->store, cur.method.c_str(), cur.url.c_str(),
			                  req_headers.empty() ? nullptr : req_headers.data(),
			                  req_headers.size(),
			                  cur.body.empty() ? nullptr : cur.body.data(),
			                  cur.body.size(), &res);
			free_headers(req_headers);
			Task t;
			t.kind = Task::FETCH_DONE;
			t.req_id = cur.req_id;
			t.fetch_rc = rc;
			t.fetch_res = res;
			sess->enqueue(std::move(t));

			// Reuse this thread for the next queued fetch to avoid extra spawns
			// and keep concurrency capped at kMaxConcurrentFetches.
			std::lock_guard<std::mutex> lk(sess->fetch_mu);
			if (sess->stop.load() || sess->pending_fetches.empty()) {
				sess->inflight_fetches.fetch_sub(1);
				return;
			}
			cur = std::move(sess->pending_fetches.front());
			sess->pending_fetches.pop_front();
		}
	}).detach();
}

static bool read_bytes_arg(v8::Local<v8::Value> val, std::vector<uint8_t> &out) {
	if (val->IsArrayBufferView()) {
		auto view = val.As<v8::ArrayBufferView>();
		auto bs = view->Buffer()->GetBackingStore();
		const uint8_t *p = static_cast<const uint8_t *>(bs->Data()) + view->ByteOffset();
		out.assign(p, p + view->ByteLength());
		return true;
	}
	if (val->IsArrayBuffer()) {
		auto ab = val.As<v8::ArrayBuffer>();
		auto bs = ab->GetBackingStore();
		const uint8_t *p = static_cast<const uint8_t *>(bs->Data());
		out.assign(p, p + bs->ByteLength());
		return true;
	}
	return false;
}

static const EVP_MD *resolve_evp_md(const std::string &alg) {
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

static v8::Local<v8::Uint8Array> make_u8(v8::Isolate *iso, const uint8_t *data, size_t len) {
	auto ab = v8::ArrayBuffer::New(iso, len);
	if (len > 0 && data) {
		std::memcpy(ab->GetBackingStore()->Data(), data, len);
	}
	return v8::Uint8Array::New(ab, 0, len);
}

void b_crypto_digest(const v8::FunctionCallbackInfo<v8::Value> &args) {
	v8::Isolate *iso = args.GetIsolate();
	if (args.Length() < 2) {
		iso->ThrowException(v8::Exception::TypeError(v8_str(iso, "crypto_digest requires (alg, data)")));
		return;
	}
	const EVP_MD *md = resolve_evp_md(v8_to_std_string(iso, args[0]));
	if (!md) {
		iso->ThrowException(v8::Exception::TypeError(v8_str(iso, "unsupported digest algorithm")));
		return;
	}
	std::vector<uint8_t> data;
	if (!read_bytes_arg(args[1], data)) {
		iso->ThrowException(v8::Exception::TypeError(v8_str(iso, "data must be BufferSource")));
		return;
	}
	uint8_t digest[EVP_MAX_MD_SIZE];
	unsigned int dlen = 0;
	if (EVP_Digest(data.data(), data.size(), digest, &dlen, md, nullptr) != 1) {
		iso->ThrowException(v8::Exception::Error(v8_str(iso, "EVP_Digest failed")));
		return;
	}
	args.GetReturnValue().Set(make_u8(iso, digest, dlen));
}

void b_crypto_hmac(const v8::FunctionCallbackInfo<v8::Value> &args) {
	v8::Isolate *iso = args.GetIsolate();
	if (args.Length() < 3) {
		iso->ThrowException(v8::Exception::TypeError(v8_str(iso, "crypto_hmac requires (alg, key, data)")));
		return;
	}
	const EVP_MD *md = resolve_evp_md(v8_to_std_string(iso, args[0]));
	if (!md) {
		iso->ThrowException(v8::Exception::TypeError(v8_str(iso, "unsupported HMAC algorithm")));
		return;
	}
	std::vector<uint8_t> key, data;
	if (!read_bytes_arg(args[1], key) || !read_bytes_arg(args[2], data)) {
		iso->ThrowException(v8::Exception::TypeError(v8_str(iso, "key and data must be BufferSource")));
		return;
	}
	uint8_t mac[EVP_MAX_MD_SIZE];
	unsigned int mlen = 0;
	if (!HMAC(md, key.data(), static_cast<int>(key.size()),
	          data.data(), data.size(), mac, &mlen)) {
		iso->ThrowException(v8::Exception::Error(v8_str(iso, "HMAC failed")));
		return;
	}
	args.GetReturnValue().Set(make_u8(iso, mac, mlen));
}

void b_crypto_rsa_keygen(const v8::FunctionCallbackInfo<v8::Value> &args) {
	v8::Isolate *iso = args.GetIsolate();
	int bits = 2048;
	if (args.Length() >= 1 && args[0]->IsNumber()) {
		bits = static_cast<int>(args[0]->Int32Value(iso->GetCurrentContext()).FromMaybe(2048));
	}
	if (bits < 512 || bits > 8192) {
		iso->ThrowException(v8::Exception::RangeError(v8_str(iso, "modulusLength out of range")));
		return;
	}
	unsigned long pubexp = 65537;
	if (args.Length() >= 2 && args[1]->IsNumber()) {
		double d = args[1]->NumberValue(iso->GetCurrentContext()).FromMaybe(65537.0);
		if (d >= 3.0 && d <= 4294967295.0) pubexp = static_cast<unsigned long>(d);
	}

	EVP_PKEY_CTX *ctx = EVP_PKEY_CTX_new_id(EVP_PKEY_RSA, nullptr);
	if (!ctx) {
		iso->ThrowException(v8::Exception::Error(v8_str(iso, "EVP_PKEY_CTX_new_id failed")));
		return;
	}
	EVP_PKEY *pkey = nullptr;
	BIGNUM *e = BN_new();
	bool ok = false;
	if (e && BN_set_word(e, pubexp) == 1 &&
	    EVP_PKEY_keygen_init(ctx) == 1 &&
	    EVP_PKEY_CTX_set_rsa_keygen_bits(ctx, bits) == 1 &&
	    EVP_PKEY_CTX_set1_rsa_keygen_pubexp(ctx, e) == 1 &&
	    EVP_PKEY_keygen(ctx, &pkey) == 1 && pkey) {
		ok = true;
	}
	BN_free(e);
	EVP_PKEY_CTX_free(ctx);
	if (!ok) {
		EVP_PKEY_free(pkey);
		iso->ThrowException(v8::Exception::Error(v8_str(iso, "RSA keygen failed")));
		return;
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
		iso->ThrowException(v8::Exception::Error(v8_str(iso, "RSA key serialization failed")));
		return;
	}

	v8::Local<v8::Context> vctx = iso->GetCurrentContext();
	v8::Local<v8::Object> res = v8::Object::New(iso);
	(void)res->Set(vctx, v8_str(iso, "spki"), make_u8(iso, spki_der, static_cast<size_t>(spki_len)));
	(void)res->Set(vctx, v8_str(iso, "pkcs8"), make_u8(iso, p8_der, static_cast<size_t>(p8_len)));
	OPENSSL_free(spki_der);
	OPENSSL_free(p8_der);
	args.GetReturnValue().Set(res);
}

void b_crypto_rsa_oaep_decrypt(const v8::FunctionCallbackInfo<v8::Value> &args) {
	v8::Isolate *iso = args.GetIsolate();
	if (args.Length() < 3) {
		iso->ThrowException(v8::Exception::TypeError(v8_str(iso, "rsa_oaep_decrypt requires (hash, pkcs8, data[, label])")));
		return;
	}
	const EVP_MD *md = resolve_evp_md(v8_to_std_string(iso, args[0]));
	if (!md) {
		iso->ThrowException(v8::Exception::TypeError(v8_str(iso, "unsupported OAEP hash algorithm")));
		return;
	}
	std::vector<uint8_t> pkcs8, cipher, label;
	if (!read_bytes_arg(args[1], pkcs8) || !read_bytes_arg(args[2], cipher)) {
		iso->ThrowException(v8::Exception::TypeError(v8_str(iso, "pkcs8 and data must be BufferSource")));
		return;
	}
	if (args.Length() >= 4 && !args[3]->IsUndefined() && !args[3]->IsNull()) {
		read_bytes_arg(args[3], label);
	}

	const unsigned char *p = pkcs8.data();
	PKCS8_PRIV_KEY_INFO *p8 = d2i_PKCS8_PRIV_KEY_INFO(nullptr, &p, static_cast<long>(pkcs8.size()));
	if (!p8) {
		iso->ThrowException(v8::Exception::Error(v8_str(iso, "invalid PKCS8 private key")));
		return;
	}
	EVP_PKEY *pkey = EVP_PKCS82PKEY(p8);
	PKCS8_PRIV_KEY_INFO_free(p8);
	if (!pkey) {
		iso->ThrowException(v8::Exception::Error(v8_str(iso, "EVP_PKCS82PKEY failed")));
		return;
	}

	EVP_PKEY_CTX *ctx = EVP_PKEY_CTX_new(pkey, nullptr);
	EVP_PKEY_free(pkey);
	if (!ctx) {
		iso->ThrowException(v8::Exception::Error(v8_str(iso, "EVP_PKEY_CTX_new failed")));
		return;
	}
	bool ok = EVP_PKEY_decrypt_init(ctx) == 1 &&
	          EVP_PKEY_CTX_set_rsa_padding(ctx, RSA_PKCS1_OAEP_PADDING) == 1 &&
	          EVP_PKEY_CTX_set_rsa_oaep_md(ctx, md) == 1 &&
	          EVP_PKEY_CTX_set_rsa_mgf1_md(ctx, md) == 1;
	if (ok && !label.empty()) {
		unsigned char *lcopy = static_cast<unsigned char *>(OPENSSL_malloc(label.size()));
		if (!lcopy) {
			ok = false;
		} else {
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
		if (EVP_PKEY_decrypt(ctx, out.data(), &outlen, cipher.data(), cipher.size()) == 1) {
			out.resize(outlen);
		} else {
			ok = false;
		}
	} else {
		ok = false;
	}
	EVP_PKEY_CTX_free(ctx);
	if (!ok) {
		iso->ThrowException(v8::Exception::Error(v8_str(iso, "RSA-OAEP decrypt failed")));
		return;
	}
	args.GetReturnValue().Set(make_u8(iso, out.data(), out.size()));
}

void b_crypto_rsa_oaep_encrypt(const v8::FunctionCallbackInfo<v8::Value> &args) {
	v8::Isolate *iso = args.GetIsolate();
	if (args.Length() < 3) {
		iso->ThrowException(v8::Exception::TypeError(v8_str(iso, "rsa_oaep_encrypt requires (hash, spki, data[, label])")));
		return;
	}
	const EVP_MD *md = resolve_evp_md(v8_to_std_string(iso, args[0]));
	if (!md) {
		iso->ThrowException(v8::Exception::TypeError(v8_str(iso, "unsupported OAEP hash algorithm")));
		return;
	}
	std::vector<uint8_t> spki, plain, label;
	if (!read_bytes_arg(args[1], spki) || !read_bytes_arg(args[2], plain)) {
		iso->ThrowException(v8::Exception::TypeError(v8_str(iso, "spki and data must be BufferSource")));
		return;
	}
	if (args.Length() >= 4 && !args[3]->IsUndefined() && !args[3]->IsNull()) {
		read_bytes_arg(args[3], label);
	}

	const unsigned char *p = spki.data();
	EVP_PKEY *pkey = d2i_PUBKEY(nullptr, &p, static_cast<long>(spki.size()));
	if (!pkey) {
		iso->ThrowException(v8::Exception::Error(v8_str(iso, "invalid SPKI public key")));
		return;
	}
	EVP_PKEY_CTX *ctx = EVP_PKEY_CTX_new(pkey, nullptr);
	EVP_PKEY_free(pkey);
	if (!ctx) {
		iso->ThrowException(v8::Exception::Error(v8_str(iso, "EVP_PKEY_CTX_new failed")));
		return;
	}
	bool ok = EVP_PKEY_encrypt_init(ctx) == 1 &&
	          EVP_PKEY_CTX_set_rsa_padding(ctx, RSA_PKCS1_OAEP_PADDING) == 1 &&
	          EVP_PKEY_CTX_set_rsa_oaep_md(ctx, md) == 1 &&
	          EVP_PKEY_CTX_set_rsa_mgf1_md(ctx, md) == 1;
	if (ok && !label.empty()) {
		unsigned char *lcopy = static_cast<unsigned char *>(OPENSSL_malloc(label.size()));
		if (!lcopy) {
			ok = false;
		} else {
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
		if (EVP_PKEY_encrypt(ctx, out.data(), &outlen, plain.data(), plain.size()) == 1) {
			out.resize(outlen);
		} else {
			ok = false;
		}
	} else {
		ok = false;
	}
	EVP_PKEY_CTX_free(ctx);
	if (!ok) {
		iso->ThrowException(v8::Exception::Error(v8_str(iso, "RSA-OAEP encrypt failed")));
		return;
	}
	args.GetReturnValue().Set(make_u8(iso, out.data(), out.size()));
}

void b_zlib(const v8::FunctionCallbackInfo<v8::Value> &args) {
	v8::Isolate *iso = args.GetIsolate();
	if (args.Length() < 3) {
		iso->ThrowException(v8::Exception::TypeError(v8_str(iso, "zlib requires (isDecompress, format, data)")));
		return;
	}
	bool decompress = args[0]->BooleanValue(iso);
	std::string fmt = v8_to_std_string(iso, args[1]);
	int wbits = 15 + 16; // gzip default
	if (fmt == "deflate") wbits = 15;
	else if (fmt == "deflate-raw") wbits = -15;
	else if (fmt != "gzip") {
		iso->ThrowException(v8::Exception::TypeError(v8_str(iso, "unsupported compression format")));
		return;
	}
	std::vector<uint8_t> in;
	if (!read_bytes_arg(args[2], in)) {
		iso->ThrowException(v8::Exception::TypeError(v8_str(iso, "data must be BufferSource")));
		return;
	}
	constexpr size_t kMaxOut = 64 * 1024 * 1024;
	z_stream strm{};
	strm.next_in = in.empty() ? Z_NULL : in.data();
	strm.avail_in = static_cast<uInt>(in.size());
	int init_rc = decompress ? inflateInit2(&strm, wbits) : deflateInit2(&strm, Z_DEFAULT_COMPRESSION, Z_DEFLATED, wbits, 8, Z_DEFAULT_STRATEGY);
	if (init_rc != Z_OK) {
		iso->ThrowException(v8::Exception::Error(v8_str(iso, "zlib init failed")));
		return;
	}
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
				if (decompress) inflateEnd(&strm); else deflateEnd(&strm);
				iso->ThrowException(v8::Exception::RangeError(v8_str(iso, "zlib output exceeds 64 MiB limit")));
				return;
			}
			out.insert(out.end(), chunk, chunk + got);
		}
		if (rc == Z_STREAM_END) break;
		if (rc != Z_OK && rc != Z_BUF_ERROR) {
			if (decompress) inflateEnd(&strm); else deflateEnd(&strm);
			iso->ThrowException(v8::Exception::TypeError(v8_str(iso, "zlib processing error")));
			return;
		}
		if (got == 0 && rc == Z_BUF_ERROR) break;
	}
	if (decompress) inflateEnd(&strm); else deflateEnd(&strm);
	args.GetReturnValue().Set(make_u8(iso, out.data(), out.size()));
}

bool rw_v8_session::eval_file(const std::string &path, const char *label, v8::Local<v8::Context> ctx) {
	std::vector<uint8_t> bytes;
	if (!read_file_bytes(path, bytes)) {
		log_msg(3, std::string("failed to read ") + path);
		return false;
	}
	std::string src(reinterpret_cast<const char *>(bytes.data()), bytes.size());
	v8::TryCatch tc(isolate);
	v8::ScriptOrigin origin(isolate, v8_str(isolate, label));
	v8::Local<v8::Script> script;
	if (!v8::Script::Compile(ctx, v8_str_len(isolate, src.data(), src.size()), &origin).ToLocal(&script)) {
		log_try_catch(tc, "compile");
		return false;
	}
	v8::Local<v8::Value> ret;
	if (!script->Run(ctx).ToLocal(&ret)) {
		log_try_catch(tc, "eval");
		return false;
	}
	isolate->PerformMicrotaskCheckpoint();
	return true;
}

void rw_v8_session::run_task(Task &t, v8::Local<v8::Context> ctx) {
	v8::TryCatch tc(isolate);
	if (t.kind == Task::BINARY) {
		v8::Local<v8::Value> fn_val;
		if (ctx->Global()->Get(ctx, v8_str(isolate, "__rw_on_binary")).ToLocal(&fn_val) &&
		    fn_val->IsFunction()) {
			auto ab = v8::ArrayBuffer::New(isolate, t.bytes.size());
			if (!t.bytes.empty()) {
				std::memcpy(ab->GetBackingStore()->Data(), t.bytes.data(), t.bytes.size());
			}
			v8::Local<v8::Value> argv[1] = {v8::Uint8Array::New(ab, 0, t.bytes.size())};
			v8::Local<v8::Value> ret;
			if (!fn_val.As<v8::Function>()->Call(ctx, ctx->Global(), 1, argv).ToLocal(&ret)) {
				log_try_catch(tc, "on_binary");
			}
		}
	} else if (t.kind == Task::FETCH_DONE) {
		v8::Local<v8::Value> fn_val;
		if (ctx->Global()->Get(ctx, v8_str(isolate, "__rw_on_fetch_done")).ToLocal(&fn_val) &&
		    fn_val->IsFunction()) {
			v8::Local<v8::Object> obj = v8::Object::New(isolate);
			(void)obj->Set(ctx, v8_str(isolate, "ok"), v8::Boolean::New(isolate, t.fetch_rc == 0));
			(void)obj->Set(ctx, v8_str(isolate, "status"), v8::Integer::New(isolate, static_cast<int32_t>(t.fetch_res.status)));
			(void)obj->Set(ctx, v8_str(isolate, "statusText"), v8_str(isolate, t.fetch_res.status_text ? t.fetch_res.status_text : ""));
			(void)obj->Set(ctx, v8_str(isolate, "url"), v8_str(isolate, t.fetch_res.final_url ? t.fetch_res.final_url : ""));
			(void)obj->Set(ctx, v8_str(isolate, "error"), v8_str(isolate, t.fetch_res.error ? t.fetch_res.error : ""));
			v8::Local<v8::Array> hdrs = v8::Array::New(isolate, static_cast<int>(t.fetch_res.header_count));
			for (size_t i = 0; i < t.fetch_res.header_count; i++) {
				v8::Local<v8::Array> pair = v8::Array::New(isolate, 2);
				(void)pair->Set(ctx, 0, v8_str(isolate, t.fetch_res.headers[i].name ? t.fetch_res.headers[i].name : ""));
				(void)pair->Set(ctx, 1, v8_str(isolate, t.fetch_res.headers[i].value ? t.fetch_res.headers[i].value : ""));
				(void)hdrs->Set(ctx, static_cast<uint32_t>(i), pair);
			}
			(void)obj->Set(ctx, v8_str(isolate, "headers"), hdrs);
			auto ab = v8::ArrayBuffer::New(isolate, t.fetch_res.body_len);
			if (t.fetch_res.body_len > 0 && t.fetch_res.body) {
				std::memcpy(ab->GetBackingStore()->Data(), t.fetch_res.body, t.fetch_res.body_len);
			}
			(void)obj->Set(ctx, v8_str(isolate, "body"), v8::Uint8Array::New(ab, 0, t.fetch_res.body_len));
			v8::Local<v8::Value> argv[2] = {v8::Number::New(isolate, static_cast<double>(t.req_id)), obj};
			v8::Local<v8::Value> ret;
			if (!fn_val.As<v8::Function>()->Call(ctx, ctx->Global(), 2, argv).ToLocal(&ret)) {
				log_try_catch(tc, "on_fetch_done");
			}
		}
		rw_fetch_result_free(&t.fetch_res);
	} else if (t.kind == Task::EVAL_CODE) {
		v8::ScriptOrigin origin(isolate, v8_str(isolate, t.filename.c_str()));
		v8::Local<v8::Script> script;
		if (!v8::Script::Compile(ctx, v8_str_len(isolate, t.code.data(), t.code.size()), &origin).ToLocal(&script)) {
			log_try_catch(tc, "eval_compile");
		} else {
			v8::Local<v8::Value> ret;
			if (!script->Run(ctx).ToLocal(&ret)) {
				log_try_catch(tc, "eval_run");
			}
		}
	}
	isolate->PerformMicrotaskCheckpoint();
}

void rw_v8_session::run_timer(int64_t id, v8::Local<v8::Context> ctx) {
	v8::TryCatch tc(isolate);
	v8::Local<v8::Value> fn_val;
	if (ctx->Global()->Get(ctx, v8_str(isolate, "__rw_on_timer")).ToLocal(&fn_val) &&
	    fn_val->IsFunction()) {
		v8::Local<v8::Value> argv[1] = {v8::Number::New(isolate, static_cast<double>(id))};
		v8::Local<v8::Value> ret;
		if (!fn_val.As<v8::Function>()->Call(ctx, ctx->Global(), 1, argv).ToLocal(&ret)) {
			log_try_catch(tc, "on_timer");
		}
	}
	isolate->PerformMicrotaskCheckpoint();
}

void rw_v8_session::run_loop() {
	allocator.reset(v8::ArrayBuffer::Allocator::NewDefaultAllocator());
	v8::Isolate::CreateParams params;
	params.array_buffer_allocator = allocator.get();
	params.constraints.ConfigureDefaultsFromHeapSize(0, 768ULL * 1024 * 1024);
	isolate = v8::Isolate::New(params);
	if (!isolate) {
		log_msg(3, "failed to create V8 isolate");
		return;
	}
	live_isolate.store(isolate);
	isolate->SetMicrotasksPolicy(v8::MicrotasksPolicy::kExplicit);
	start_time = Clock::now();
	{
		v8::Isolate::Scope isolate_scope(isolate);
		v8::HandleScope handle_scope(isolate);
		v8::Local<v8::ObjectTemplate> global = v8::ObjectTemplate::New(isolate);
		v8::Local<v8::External> ext = v8::External::New(isolate, this);

		global->Set(v8_str(isolate, "__rw_log"), v8::FunctionTemplate::New(isolate, b_log, ext));
		global->Set(v8_str(isolate, "__rw_send_binary"), v8::FunctionTemplate::New(isolate, b_send_binary, ext));
		global->Set(v8_str(isolate, "__rw_fetch_async"), v8::FunctionTemplate::New(isolate, b_fetch_async, ext));
		global->Set(v8_str(isolate, "__rw_set_timer"), v8::FunctionTemplate::New(isolate, b_set_timer, ext));
		global->Set(v8_str(isolate, "__rw_clear_timer"), v8::FunctionTemplate::New(isolate, b_clear_timer, ext));
		global->Set(v8_str(isolate, "__rw_now_ms"), v8::FunctionTemplate::New(isolate, b_now_ms, ext));
		global->Set(v8_str(isolate, "__rw_read_file"), v8::FunctionTemplate::New(isolate, b_read_file, ext));
		global->Set(v8_str(isolate, "__rw_random_bytes"), v8::FunctionTemplate::New(isolate, b_random_bytes, ext));
		global->Set(v8_str(isolate, "__rw_cookie_get"), v8::FunctionTemplate::New(isolate, b_cookie_get, ext));
		global->Set(v8_str(isolate, "__rw_cookie_set"), v8::FunctionTemplate::New(isolate, b_cookie_set, ext));
		global->Set(v8_str(isolate, "__rw_storage_get"), v8::FunctionTemplate::New(isolate, b_storage_get, ext));
		global->Set(v8_str(isolate, "__rw_storage_set"), v8::FunctionTemplate::New(isolate, b_storage_set, ext));
		global->Set(v8_str(isolate, "__rw_storage_remove"), v8::FunctionTemplate::New(isolate, b_storage_remove, ext));
		global->Set(v8_str(isolate, "__rw_storage_clear"), v8::FunctionTemplate::New(isolate, b_storage_clear, ext));
		global->Set(v8_str(isolate, "__rw_crypto_digest"), v8::FunctionTemplate::New(isolate, b_crypto_digest, ext));
		global->Set(v8_str(isolate, "__rw_crypto_hmac"), v8::FunctionTemplate::New(isolate, b_crypto_hmac, ext));
		global->Set(v8_str(isolate, "__rw_crypto_rsa_keygen"), v8::FunctionTemplate::New(isolate, b_crypto_rsa_keygen, ext));
		global->Set(v8_str(isolate, "__rw_crypto_rsa_oaep_decrypt"), v8::FunctionTemplate::New(isolate, b_crypto_rsa_oaep_decrypt, ext));
		global->Set(v8_str(isolate, "__rw_crypto_rsa_oaep_encrypt"), v8::FunctionTemplate::New(isolate, b_crypto_rsa_oaep_encrypt, ext));
		global->Set(v8_str(isolate, "__rw_zlib"), v8::FunctionTemplate::New(isolate, b_zlib, ext));

		v8::Local<v8::Context> ctx = v8::Context::New(isolate, nullptr, global);
		context.Reset(isolate, ctx);
		v8::Context::Scope ctx_scope(ctx);

		if (!stop.load()) eval_file(native_dir + "/rw_bootstrap.js", "rw_bootstrap.js", ctx);
		if (!stop.load()) eval_file(native_dir + "/rw_polyfills.js", "rw_polyfills.js", ctx);
		if (!stop.load()) eval_file(dist_dir + "/vdomWorker.js", "vdomWorker.js", ctx);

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
					if (next_due == now) break;
					if (next_due < 0) {
						cv.wait(lk);
					} else {
						int64_t wait_ms = next_due - now;
						if (wait_ms > 100) wait_ms = 100;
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
				run_task(task, ctx);
			}
			for (int64_t tid : due_timers) {
				if (stop.load()) break;
				run_timer(tid, ctx);
			}
		}

		context.Reset();
	}
	{
		std::lock_guard<std::mutex> lk(isolate_mu);
		live_isolate.store(nullptr);
		isolate->Dispose();
		isolate = nullptr;
	}
	allocator.reset();
	std::lock_guard<std::mutex> lk(mu);
	while (!queue.empty()) {
		Task &t = queue.front();
		if (t.kind == Task::FETCH_DONE) rw_fetch_result_free(&t.fetch_res);
		queue.pop_front();
	}
}

extern "C" {

#ifdef RW_V8_AS_IMPL
#define rw_v8_init rw_v8_impl_init
#define rw_v8_shutdown rw_v8_impl_shutdown
#define rw_v8_session_create rw_v8_impl_session_create
#define rw_v8_session_destroy rw_v8_impl_session_destroy
#define rw_v8_session_set_callbacks rw_v8_impl_session_set_callbacks
#define rw_v8_eval_script rw_v8_impl_eval_script
#define rw_v8_dispatch_binary rw_v8_impl_dispatch_binary
#endif

int rw_v8_init(void) {
	std::lock_guard<std::mutex> lk(g_v8_init_mu);
	if (g_v8_initialized) return 0;
	g_v8_platform = v8::platform::NewDefaultPlatform();
	if (!g_v8_platform) return -1;
	v8::V8::InitializePlatform(g_v8_platform.get());
	v8::V8::Initialize();
	g_v8_initialized = true;
	return 0;
}

void rw_v8_shutdown(void) {
	std::lock_guard<std::mutex> lk(g_v8_init_mu);
	if (!g_v8_initialized) return;
	v8::V8::Dispose();
	v8::V8::DisposePlatform();
	g_v8_platform.reset();
	g_v8_initialized = false;
}

rw_v8_session *rw_v8_session_create(rw_session_store *store,
                                    rw_v8_send_fn send_fn,
                                    rw_v8_log_fn log_fn,
                                    void *user_data) {
	if (rw_v8_init() != 0) return nullptr;
	auto *sess = new rw_v8_session();
	sess->store = store;
	sess->send_fn = send_fn;
	sess->log_fn = log_fn;
	sess->user_data = user_data;
	sess->dist_dir = get_env_dir("STOMP_RW_DIST_DIR", "./dist");
	sess->native_dir = get_env_dir("STOMP_RW_NATIVE_DIR", ".");
	sess->thread = std::thread([sess]() { sess->run_loop(); });
	return sess;
}

void rw_v8_session_destroy(rw_v8_session *sess) {
	if (!sess) return;
	{
		std::lock_guard<std::mutex> lk(sess->cb_mu);
		sess->send_fn = nullptr;
		sess->log_fn = nullptr;
		sess->user_data = nullptr;
	}
	sess->stop.store(true);
	{
		std::lock_guard<std::mutex> lk(sess->fetch_mu);
		sess->pending_fetches.clear();
	}
	{
		std::lock_guard<std::mutex> lk(sess->isolate_mu);
		if (auto *iso = sess->live_isolate.load()) {
			iso->TerminateExecution();
		}
	}
	sess->cv.notify_all();
	if (sess->thread.joinable()) sess->thread.join();
	/* Wait briefly for detached fetch threads to finish before freeing sess. */
	for (int i = 0; i < 50 && sess->inflight_fetches.load() > 0; i++) {
		std::this_thread::sleep_for(std::chrono::milliseconds(20));
	}
	delete sess;
}

void rw_v8_session_set_callbacks(rw_v8_session *sess,
                                 rw_v8_send_fn send_fn,
                                 rw_v8_log_fn log_fn,
                                 void *user_data) {
	if (!sess) return;
	std::lock_guard<std::mutex> lk(sess->cb_mu);
	sess->send_fn = send_fn;
	sess->log_fn = log_fn;
	sess->user_data = user_data;
}

int rw_v8_eval_script(rw_v8_session *sess,
                      const char *code,
                      const char *filename,
                      char *err_buf,
                      size_t err_buf_len) {
	if (!sess || !code) return -1;
	if (err_buf && err_buf_len > 0) err_buf[0] = '\0';
	Task t;
	t.kind = Task::EVAL_CODE;
	t.code = code;
	t.filename = filename ? filename : "eval.js";
	sess->enqueue(std::move(t));
	return 0;
}

int rw_v8_dispatch_binary(rw_v8_session *sess,
                          const uint8_t *data,
                          size_t len,
                          int *handled) {
	if (handled) *handled = 1;
	if (!sess) return -1;
	Task t;
	t.kind = Task::BINARY;
	if (len > 0 && data) t.bytes.assign(data, data + len);
	sess->enqueue(std::move(t));
	return 0;
}

} // extern "C"
