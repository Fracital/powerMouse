#include "rw_v8.h"

#include <libplatform/libplatform.h>
#include <v8.h>

#include <atomic>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

static std::mutex g_v8_init_mu;
static bool g_v8_initialized = false;
static std::unique_ptr<v8::Platform> g_v8_platform;

struct rw_v8_session {
	rw_session_store *store;
	std::mutex cb_mu;
	rw_v8_send_fn send_fn;
	rw_v8_log_fn log_fn;
	void *user_data;

	std::unique_ptr<v8::ArrayBuffer::Allocator> allocator;
	v8::Isolate *isolate;
	v8::Global<v8::Context> context;
};

static std::string v8_to_std_string(v8::Isolate *isolate, v8::Local<v8::Value> val) {
	v8::String::Utf8Value utf8(isolate, val);
	return *utf8 ? std::string(*utf8, utf8.length()) : std::string();
}

static v8::Local<v8::String> v8_str(v8::Isolate *isolate, const char *s) {
	return v8::String::NewFromUtf8(isolate, s ? s : "", v8::NewStringType::kNormal)
	    .ToLocalChecked();
}

static void log_try_catch(rw_v8_session *sess,
                          v8::Isolate *isolate,
                          v8::TryCatch &try_catch,
                          char *err_buf,
                          size_t err_buf_len) {
	std::string msg = "V8 exception";
	if (try_catch.HasCaught()) {
		msg = v8_to_std_string(isolate, try_catch.Exception());
		v8::Local<v8::Message> m = try_catch.Message();
		if (!m.IsEmpty()) {
			std::string file = v8_to_std_string(isolate, m->GetScriptOrigin().ResourceName());
			int line = 0;
			v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
			if (!ctx.IsEmpty()) {
				line = m->GetLineNumber(ctx).FromMaybe(0);
			}
			msg = file + ":" + std::to_string(line) + ": " + msg;
		}
	}
	if (err_buf && err_buf_len > 0) {
		std::snprintf(err_buf, err_buf_len, "%s", msg.c_str());
	}
	rw_v8_log_fn log_fn = nullptr;
	void *ud = nullptr;
	{
		std::lock_guard<std::mutex> lk(sess->cb_mu);
		log_fn = sess->log_fn;
		ud = sess->user_data;
	}
	if (log_fn) {
		log_fn(ud, 3, msg.c_str());
	} else {
		std::fprintf(stderr, "[rw-v8] %s\n", msg.c_str());
	}
}

static void binding_log(const v8::FunctionCallbackInfo<v8::Value> &args) {
	v8::Isolate *isolate = args.GetIsolate();
	auto *sess = static_cast<rw_v8_session *>(args.Data().As<v8::External>()->Value());
	if (!sess) return;

	int level = 1;
	std::string msg;
	if (args.Length() >= 2) {
		level = args[0]->Int32Value(isolate->GetCurrentContext()).FromMaybe(1);
		msg = v8_to_std_string(isolate, args[1]);
	} else if (args.Length() == 1) {
		msg = v8_to_std_string(isolate, args[0]);
	}

	rw_v8_log_fn log_fn = nullptr;
	void *ud = nullptr;
	{
		std::lock_guard<std::mutex> lk(sess->cb_mu);
		log_fn = sess->log_fn;
		ud = sess->user_data;
	}
	if (log_fn) {
		log_fn(ud, level, msg.c_str());
	} else {
		std::fprintf(stderr, "[rw-v8:%d] %s\n", level, msg.c_str());
	}
}

static void binding_send_binary(const v8::FunctionCallbackInfo<v8::Value> &args) {
	v8::Isolate *isolate = args.GetIsolate();
	auto *sess = static_cast<rw_v8_session *>(args.Data().As<v8::External>()->Value());
	if (!sess || args.Length() < 1) {
		args.GetReturnValue().Set(v8::Boolean::New(isolate, false));
		return;
	}

	const uint8_t *data = nullptr;
	size_t len = 0;

	if (args[0]->IsArrayBufferView()) {
		auto view = args[0].As<v8::ArrayBufferView>();
		auto backing = view->Buffer()->GetBackingStore();
		if (backing && backing->Data()) {
			data = static_cast<const uint8_t *>(backing->Data()) + view->ByteOffset();
			len = view->ByteLength();
		}
	} else if (args[0]->IsArrayBuffer()) {
		auto ab = args[0].As<v8::ArrayBuffer>();
		auto backing = ab->GetBackingStore();
		if (backing && backing->Data()) {
			data = static_cast<const uint8_t *>(backing->Data());
			len = ab->ByteLength();
		}
	} else {
		isolate->ThrowException(
		    v8::Exception::TypeError(v8_str(isolate, "__rw_send_binary expects Uint8Array or ArrayBuffer")));
		return;
	}

	rw_v8_send_fn send_fn = nullptr;
	void *ud = nullptr;
	{
		std::lock_guard<std::mutex> lk(sess->cb_mu);
		send_fn = sess->send_fn;
		ud = sess->user_data;
	}
	if (send_fn && len > 0) {
		send_fn(ud, data, len);
	}
	args.GetReturnValue().Set(v8::Boolean::New(isolate, send_fn != nullptr));
}

static void binding_fetch(const v8::FunctionCallbackInfo<v8::Value> &args) {
	v8::Isolate *isolate = args.GetIsolate();
	v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
	auto *sess = static_cast<rw_v8_session *>(args.Data().As<v8::External>()->Value());
	if (!sess || args.Length() < 2) {
		isolate->ThrowException(
		    v8::Exception::TypeError(v8_str(isolate, "__rw_fetch(method, url, headersObj, bodyBytes) requires method and url")));
		return;
	}

	std::string method = v8_to_std_string(isolate, args[0]);
	std::string url = v8_to_std_string(isolate, args[1]);

	std::vector<std::pair<std::string, std::string>> hdr_storage;
	if (args.Length() >= 3 && args[2]->IsObject() && !args[2]->IsNull()) {
		v8::Local<v8::Object> hobj = args[2].As<v8::Object>();
		v8::Local<v8::Array> keys;
		if (hobj->GetOwnPropertyNames(ctx).ToLocal(&keys)) {
			uint32_t klen = keys->Length();
			for (uint32_t i = 0; i < klen; i++) {
				v8::Local<v8::Value> k, v;
				if (!keys->Get(ctx, i).ToLocal(&k)) continue;
				if (!hobj->Get(ctx, k).ToLocal(&v)) continue;
				if (v->IsUndefined() || v->IsNull()) continue;
				hdr_storage.emplace_back(v8_to_std_string(isolate, k),
				                         v8_to_std_string(isolate, v));
			}
		}
	}

	std::vector<rw_header> req_headers;
	req_headers.reserve(hdr_storage.size());
	for (auto &kv : hdr_storage) {
		rw_header h;
		h.name = const_cast<char *>(kv.first.c_str());
		h.value = const_cast<char *>(kv.second.c_str());
		req_headers.push_back(h);
	}

	const uint8_t *body_ptr = nullptr;
	size_t body_len = 0;
	if (args.Length() >= 4 && !args[3]->IsNullOrUndefined()) {
		if (args[3]->IsArrayBufferView()) {
			auto view = args[3].As<v8::ArrayBufferView>();
			auto backing = view->Buffer()->GetBackingStore();
			if (backing && backing->Data()) {
				body_ptr = static_cast<const uint8_t *>(backing->Data()) + view->ByteOffset();
				body_len = view->ByteLength();
			}
		} else if (args[3]->IsArrayBuffer()) {
			auto ab = args[3].As<v8::ArrayBuffer>();
			auto backing = ab->GetBackingStore();
			if (backing && backing->Data()) {
				body_ptr = static_cast<const uint8_t *>(backing->Data());
				body_len = ab->ByteLength();
			}
		}
	}

	rw_fetch_result res;
	int rc = rw_fetch(sess->store,
	                  method.c_str(),
	                  url.c_str(),
	                  req_headers.empty() ? nullptr : req_headers.data(),
	                  req_headers.size(),
	                  body_ptr,
	                  body_len,
	                  &res);

	v8::Local<v8::Object> out = v8::Object::New(isolate);
	out->Set(ctx, v8_str(isolate, "ok"), v8::Boolean::New(isolate, rc == 0 && res.status >= 200 && res.status < 300)).Check();
	out->Set(ctx, v8_str(isolate, "status"), v8::Integer::New(isolate, (int32_t)res.status)).Check();
	out->Set(ctx, v8_str(isolate, "statusText"), v8_str(isolate, res.status_text)).Check();
	out->Set(ctx, v8_str(isolate, "finalUrl"), v8_str(isolate, res.final_url)).Check();
	out->Set(ctx, v8_str(isolate, "error"), res.error ? v8_str(isolate, res.error).As<v8::Value>() : v8::Null(isolate).As<v8::Value>()).Check();

	v8::Local<v8::Object> headers_obj = v8::Object::New(isolate);
	v8::Local<v8::Array> raw_headers = v8::Array::New(isolate, (int)res.header_count);
	for (size_t i = 0; i < res.header_count; i++) {
		const char *hn = res.headers[i].name ? res.headers[i].name : "";
		const char *hv = res.headers[i].value ? res.headers[i].value : "";
		headers_obj->Set(ctx, v8_str(isolate, hn), v8_str(isolate, hv)).Check();
		v8::Local<v8::Array> pair = v8::Array::New(isolate, 2);
		pair->Set(ctx, 0, v8_str(isolate, hn)).Check();
		pair->Set(ctx, 1, v8_str(isolate, hv)).Check();
		raw_headers->Set(ctx, (uint32_t)i, pair).Check();
	}
	out->Set(ctx, v8_str(isolate, "headers"), headers_obj).Check();
	out->Set(ctx, v8_str(isolate, "rawHeaders"), raw_headers).Check();

	v8::Local<v8::ArrayBuffer> ab = v8::ArrayBuffer::New(isolate, res.body_len);
	if (res.body_len > 0 && res.body) {
		std::memcpy(ab->GetBackingStore()->Data(), res.body, res.body_len);
	}
	v8::Local<v8::Uint8Array> u8 = v8::Uint8Array::New(ab, 0, res.body_len);
	out->Set(ctx, v8_str(isolate, "body"), u8).Check();

	rw_fetch_result_free(&res);
	args.GetReturnValue().Set(out);
}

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
	sess->allocator.reset(v8::ArrayBuffer::Allocator::NewDefaultAllocator());

	v8::Isolate::CreateParams params;
	params.array_buffer_allocator = sess->allocator.get();
	sess->isolate = v8::Isolate::New(params);
	if (!sess->isolate) {
		delete sess;
		return nullptr;
	}

	{
		v8::Locker locker(sess->isolate);
		v8::Isolate::Scope isolate_scope(sess->isolate);
		v8::HandleScope handle_scope(sess->isolate);

		v8::Local<v8::ObjectTemplate> global = v8::ObjectTemplate::New(sess->isolate);
		v8::Local<v8::External> ext = v8::External::New(sess->isolate, sess);

		global->Set(v8_str(sess->isolate, "__rw_send_binary"),
		            v8::FunctionTemplate::New(sess->isolate, binding_send_binary, ext));
		global->Set(v8_str(sess->isolate, "__rw_fetch"),
		            v8::FunctionTemplate::New(sess->isolate, binding_fetch, ext));
		global->Set(v8_str(sess->isolate, "__rw_log"),
		            v8::FunctionTemplate::New(sess->isolate, binding_log, ext));

		v8::Local<v8::Context> ctx = v8::Context::New(sess->isolate, nullptr, global);
		sess->context.Reset(sess->isolate, ctx);
	}

	return sess;
}

void rw_v8_session_destroy(rw_v8_session *sess) {
	if (!sess) return;
	if (sess->isolate) {
		{
			v8::Locker locker(sess->isolate);
			sess->context.Reset();
		}
		sess->isolate->Dispose();
		sess->isolate = nullptr;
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
	if (!sess || !sess->isolate || !code) return -1;
	if (err_buf && err_buf_len > 0) err_buf[0] = '\0';

	v8::Locker locker(sess->isolate);
	v8::Isolate::Scope isolate_scope(sess->isolate);
	v8::HandleScope handle_scope(sess->isolate);
	v8::Local<v8::Context> ctx = sess->context.Get(sess->isolate);
	v8::Context::Scope context_scope(ctx);
	v8::TryCatch try_catch(sess->isolate);

	v8::ScriptOrigin origin(sess->isolate, v8_str(sess->isolate, filename ? filename : "eval.js"));
	v8::Local<v8::Script> script;
	if (!v8::Script::Compile(ctx, v8_str(sess->isolate, code), &origin).ToLocal(&script)) {
		log_try_catch(sess, sess->isolate, try_catch, err_buf, err_buf_len);
		return -1;
	}

	v8::Local<v8::Value> result;
	if (!script->Run(ctx).ToLocal(&result)) {
		log_try_catch(sess, sess->isolate, try_catch, err_buf, err_buf_len);
		return -1;
	}
	return 0;
}

int rw_v8_dispatch_binary(rw_v8_session *sess,
                          const uint8_t *data,
                          size_t len,
                          int *handled) {
	if (handled) *handled = 0;
	if (!sess || !sess->isolate) return -1;

	v8::Locker locker(sess->isolate);
	v8::Isolate::Scope isolate_scope(sess->isolate);
	v8::HandleScope handle_scope(sess->isolate);
	v8::Local<v8::Context> ctx = sess->context.Get(sess->isolate);
	v8::Context::Scope context_scope(ctx);
	v8::TryCatch try_catch(sess->isolate);

	v8::Local<v8::Value> fn_val;
	if (!ctx->Global()->Get(ctx, v8_str(sess->isolate, "__rw_on_binary")).ToLocal(&fn_val) ||
	    !fn_val->IsFunction()) {
		return 0;
	}

	v8::Local<v8::ArrayBuffer> ab = v8::ArrayBuffer::New(sess->isolate, len);
	if (len > 0 && data) {
		std::memcpy(ab->GetBackingStore()->Data(), data, len);
	}
	v8::Local<v8::Uint8Array> u8 = v8::Uint8Array::New(ab, 0, len);
	v8::Local<v8::Value> argv[1] = {u8};
	v8::Local<v8::Value> ret;
	if (!fn_val.As<v8::Function>()->Call(ctx, ctx->Global(), 1, argv).ToLocal(&ret)) {
		log_try_catch(sess, sess->isolate, try_catch, nullptr, 0);
		return -1;
	}
	if (handled && ret->BooleanValue(sess->isolate)) {
		*handled = 1;
	}
	return 0;
}
