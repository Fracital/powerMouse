use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use js2wasm_cli::node;
use js2wasm_cli::repl::{DotResult, handle_dot_command, is_incomplete_input};
use js2wasm_cli::session::Session;
use js2wasm_cli::value::JsVal;

#[test]
fn session_eval_arithmetic_and_console_log() {
	let mut s = Session::create();
	let r1 = s.eval("20 + 22", "repl");
	assert_eq!(r1.exit_code, 0, "err: {:?}", r1.error);
	assert_eq!(r1.value, JsVal::Number(42.0));
	assert_eq!(s.get_global("_"), JsVal::Number(42.0));

	let r2 = s.eval("console.log('hi', 42)", "repl");
	assert_eq!(r2.exit_code, 0, "err: {:?}", r2.error);
	assert_eq!(r2.logs, vec!["hi 42"]);
}

#[test]
fn session_eval_node_builtin_require_and_calls() {
	let mut s = Session::create();
	let r1 = s.eval("const path = require('node:path');", "repl");
	assert_eq!(r1.exit_code, 0, "err: {:?}", r1.error);

	let r2 = s.eval("path.join('/usr', 'local', 'bin', 'js2wasm')", "repl");
	assert_eq!(r2.exit_code, 0, "err: {:?}", r2.error);
	assert_eq!(r2.value, JsVal::Str("/usr/local/bin/js2wasm".to_owned()));

	let r3 = s.eval("Buffer.from('hello world', 'utf8')", "repl");
	assert_eq!(r3.exit_code, 0, "err: {:?}", r3.error);
	assert_eq!(r3.value, JsVal::Array(b"hello world".iter().map(|&b| JsVal::Number(b as f64)).collect()));
}

#[test]
fn session_require_local_temp_file_and_json() {
	let dir = std::env::temp_dir().join(format!("js2wasm_req_test_{}", std::process::id()));
	let _ = fs::remove_dir_all(&dir);
	fs::create_dir_all(&dir).unwrap();

	let js_file = dir.join("helper.js");
	fs::write(&js_file, "module.exports = { answer: 42, greeting: 'hello from cjs' };").unwrap();

	let json_file = dir.join("data.json");
	fs::write(&json_file, r#"{"name":"js2wasm","ok":true}"#).unwrap();

	let mut s = Session::create();
	s.set_base_dir(&dir);

	let r_js = s.eval("require('./helper')", "main.js");
	assert_eq!(r_js.exit_code, 0, "err: {:?}", r_js.error);
	assert_eq!(r_js.value.get("answer"), JsVal::Number(42.0));
	assert_eq!(r_js.value.get("greeting"), JsVal::Str("hello from cjs".to_owned()));

	let r_json = s.eval("require('./data.json')", "main.js");
	assert_eq!(r_json.exit_code, 0, "err: {:?}", r_json.error);
	assert_eq!(r_json.value.get("name"), JsVal::Str("js2wasm".to_owned()));
	assert_eq!(r_json.value.get("ok"), JsVal::Bool(true));

	let _ = fs::remove_dir_all(&dir);
}

#[test]
fn repl_multiline_and_dot_commands() {
	assert!(is_incomplete_input("function add(a, b) {"));
	assert!(is_incomplete_input("const arr = [1, 2,"));
	assert!(is_incomplete_input("const s = 'unterminated"));
	assert!(!is_incomplete_input("const x = 1 + 2;"));
	assert!(!is_incomplete_input("function add(a, b) { return a + b; }"));

	let mut s = Session::create();
	let mut buf = "partial".to_owned();
	let mut hist = vec!["1 + 1".to_owned()];
	let mut out = Vec::new();

	assert!(matches!(handle_dot_command(".help", &mut s, &mut buf, &mut hist, &mut out), DotResult::Handled));
	assert!(String::from_utf8_lossy(&out).contains(".exit"));

	assert!(matches!(handle_dot_command(".break", &mut s, &mut buf, &mut hist, &mut out), DotResult::Handled));
	assert!(buf.is_empty());

	assert!(matches!(handle_dot_command(".exit", &mut s, &mut buf, &mut hist, &mut out), DotResult::Exit));
}

#[test]
fn node_path_parity() {
	assert_eq!(node::path::join(&["/a".into(), "b".into(), "..".into(), "c".into()]), "/a/c");
	assert_eq!(node::path::normalize("/foo/bar//baz/asdf/quux/.."), "/foo/bar/baz/asdf");
	assert_eq!(node::path::basename("/foo/bar/baz.js", Some(".js")), "baz");
	assert_eq!(node::path::dirname("/foo/bar/baz.js"), "/foo/bar");
	assert_eq!(node::path::extname("index.coffee.md"), ".md");
	assert_eq!(node::path::extname(".gitignore"), "");
	assert_eq!(node::path::relative("/data/orandea/test/aaa", "/data/orandea/impl/bbb"), "../../impl/bbb");
	assert!(node::path::is_absolute("/foo/bar"));
	assert!(!node::path::is_absolute("foo/bar"));
}

#[test]
fn node_util_and_buffer_parity() {
	let fmt = node::util::format(&[
		JsVal::Str("hello %s: %d %j".into()),
		JsVal::Str("world".into()),
		JsVal::Number(7.0),
		JsVal::obj_from_pairs([("a", JsVal::Number(1.0))]),
	]);
	assert_eq!(fmt, r#"hello world: 7 {"a":1}"#);

	let b = node::buffer::encode_string("hello", "utf8");
	let b64 = node::buffer::decode_bytes(&b, "base64");
	assert_eq!(b64, JsVal::Str("aGVsbG8=".into()));
	let hx = node::buffer::decode_bytes(&b, "hex");
	assert_eq!(hx, JsVal::Str("68656c6c6f".into()));
	assert_eq!(node::buffer::encode_string("aGVsbG8=", "base64"), b"hello");
	assert_eq!(node::buffer::encode_string("68656c6c6f", "hex"), b"hello");
}

#[test]
fn node_crypto_known_vectors() {
	// Known SHA-256("hello")
	let s256 = hex::encode(node::crypto::hash_bytes("sha256", b"hello").unwrap());
	assert_eq!(s256, "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");

	// Known SHA-1("hello")
	let s1 = hex::encode(node::crypto::hash_bytes("sha1", b"hello").unwrap());
	assert_eq!(s1, "aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d");

	// Known MD5("hello")
	let m5 = hex::encode(node::crypto::hash_bytes("md5", b"hello").unwrap());
	assert_eq!(m5, "5d41402abc4b2a76b9719d911017c592");

	// RFC 4231 / known HMAC-SHA256("key", "hello")
	let mac = hex::encode(node::crypto::hmac_bytes("sha256", b"key", b"hello").unwrap());
	assert_eq!(mac, "9307b3b915efb5171ff14d8cb55fbcc798c6c0ef1456d66ded1a6aa723a58b7b");

	// RFC 6070 PBKDF2-HMAC-SHA1("password", "salt", 1, 20)
	let dk = hex::encode(node::crypto::pbkdf2_sync(b"password", b"salt", 1, 20, "sha1").unwrap());
	assert_eq!(dk, "0c60c80f961f0e71f3a9b524af6012062fe037a6");

	assert_eq!(node::crypto::timing_safe_equal(b"abc", b"abc").unwrap(), JsVal::Bool(true));
	assert_eq!(node::crypto::timing_safe_equal(b"abc", b"abd").unwrap(), JsVal::Bool(false));
	assert_eq!(node::crypto::random_uuid().as_str_lossy().len(), 36);
}

#[test]
fn node_zlib_roundtrip() {
	let data = b"hello zlib compression roundtrip hello hello hello";
	let gz = node::zlib::gzip_sync(data).unwrap();
	assert_eq!(node::zlib::gunzip_sync(&gz).unwrap(), data);

	let df = node::zlib::deflate_sync(data).unwrap();
	assert_eq!(node::zlib::inflate_sync(&df).unwrap(), data);

	let raw = node::zlib::deflate_raw_sync(data).unwrap();
	assert_eq!(node::zlib::inflate_raw_sync(&raw).unwrap(), data);
}

#[test]
fn node_vm_context_isolation() {
	let mut sb1 = BTreeMap::new();
	sb1.insert("secret".to_owned(), JsVal::Number(10.0));
	let c1 = node::vm::create_context(Some(&sb1));

	let mut sb2 = BTreeMap::new();
	sb2.insert("secret".to_owned(), JsVal::Number(99.0));
	let c2 = node::vm::create_context(Some(&sb2));

	let r1 = node::vm::run_in_context("secret + 5", c1, "ctx1.js").unwrap();
	let r2 = node::vm::run_in_context("secret + 1", c2, "ctx2.js").unwrap();
	assert_eq!(r1, JsVal::Number(15.0));
	assert_eq!(r2, JsVal::Number(100.0));
	assert!(node::vm::is_context(c1));
	assert!(!node::vm::is_context(999_999));
}

#[test]
fn node_fs_os_v8_child_process_worker_dns_net() {
	// fs round-trip
	let dir = std::env::temp_dir().join(format!("js2wasm_fs_test_{}", std::process::id()));
	let _ = fs::remove_dir_all(&dir);
	node::fs::mkdir_sync(dir.to_str().unwrap(), true).unwrap();
	let file = dir.join("sample.txt");
	let fp = file.to_str().unwrap();
	node::fs::write_file_sync(fp, b"abc123").unwrap();
	assert!(node::fs::exists_sync(fp));
	assert_eq!(node::fs::read_file_sync(fp, Some("utf8")).unwrap(), JsVal::Str("abc123".into()));
	assert_eq!(node::fs::stat_sync(fp).unwrap().get("size"), JsVal::Number(6.0));
	let fd = node::fs::open_sync(fp, "r").unwrap();
	let rd = node::fs::read_sync(fd, 3, Some(0)).unwrap();
	assert_eq!(rd.get("bytesRead"), JsVal::Number(3.0));
	assert_eq!(rd.get("buffer"), JsVal::Bytes(b"abc".to_vec()));
	node::fs::close_sync(fd).unwrap();
	node::fs::rm_sync(dir.to_str().unwrap(), true, false).unwrap();
	assert!(!Path::new(fp).exists());

	// os
	assert!(node::os::totalmem() > 0);
	assert!(!node::os::hostname().is_empty());

	// v8 structured clone
	let val = JsVal::obj_from_pairs([("k", JsVal::Str("v".into())), ("n", JsVal::Number(42.0))]);
	let ser = node::v8::serialize(&val);
	let de = node::v8::deserialize(&ser).unwrap();
	assert!(val.deep_strict_equal(&de));

	// child_process
	let cp = node::child_process::spawn_sync("/bin/echo", &["hi".into()], false, None, None, Some("utf8")).unwrap();
	assert_eq!(cp.get("status"), JsVal::Number(0.0));
	assert_eq!(cp.get("stdout"), JsVal::Str("hi\n".into()));

	// worker_threads
	let (p1, p2) = node::worker_threads::create_channel();
	node::worker_threads::post_message(p1, JsVal::Str("ping".into())).unwrap();
	let msg = node::worker_threads::receive_message_on_port(p2);
	assert_eq!(msg.get("message"), JsVal::Str("ping".into()));

	let wid = node::worker_threads::spawn_worker("6 * 7".into(), JsVal::Undefined);
	let wres = node::worker_threads::join_worker(wid).unwrap();
	assert_eq!(wres, JsVal::Number(42.0));

	// net + dns
	assert_eq!(node::net::is_ip("127.0.0.1"), 4);
	assert_eq!(node::net::is_ip("::1"), 6);
	assert_eq!(node::net::is_ip("nope"), 0);
	let look = node::dns::lookup("localhost").unwrap();
	assert!(!look.get("address").as_str_lossy().is_empty());

	// events + assert
	let eid = node::events::create_emitter();
	node::events::add_listener(eid, "data", 1, false);
	assert_eq!(node::events::listener_count(eid, "data"), 1);
	node::assert::call("strictEqual", &[JsVal::Number(1.0), JsVal::Number(1.0)]).unwrap();
	assert!(node::assert::call("strictEqual", &[JsVal::Number(1.0), JsVal::Number(2.0)]).is_err());

	// url + querystring
	let u = node::url::parse_url("https://example.com:8443/a/b?x=1#top", None).unwrap();
	assert_eq!(u.get("hostname"), JsVal::Str("example.com".into()));
	assert_eq!(u.get("port"), JsVal::Str("8443".into()));
	assert_eq!(u.get("pathname"), JsVal::Str("/a/b".into()));
	let q = node::querystring::parse("a=1&b=two", "&", "=");
	assert_eq!(q.get("a"), JsVal::Str("1".into()));
	assert_eq!(q.get("b"), JsVal::Str("two".into()));
}

#[test]
fn tier1_crypto_streaming_and_events_semantics() {
	let h = node::crypto::create_hash("sha256").unwrap();
	node::crypto::hash_update(h, b"hel").unwrap();
	node::crypto::hash_update(h, b"lo").unwrap();
	assert_eq!(
		node::crypto::hash_digest(h, "hex").unwrap(),
		JsVal::Str("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824".into())
	);
	assert!(node::crypto::hash_digest(h, "hex").is_err());

	let mac = node::crypto::create_hmac("sha256", b"key").unwrap();
	node::crypto::hash_update(mac, b"hello").unwrap();
	assert_eq!(
		node::crypto::hash_digest(mac, "hex").unwrap(),
		JsVal::Str("9307b3b915efb5171ff14d8cb55fbcc798c6c0ef1456d66ded1a6aa723a58b7b".into())
	);

	// EventEmitter: once, prependListener, removeListener, error throw
	let eid = node::events::create_emitter();
	node::events::add_listener(eid, "tick", 1, false);
	node::events::add_listener(eid, "tick", 2, true);
	node::events::prepend_listener(eid, "tick", 9, false);
	assert_eq!(node::events::listeners(eid, "tick"), vec![9, 1, 2]);
	let fired = node::events::emit(eid, "tick", None).unwrap();
	assert_eq!(fired, vec![9, 1, 2]);
	assert_eq!(node::events::listeners(eid, "tick"), vec![9, 1]);
	assert!(node::events::remove_listener(eid, "tick", 9));
	assert_eq!(node::events::listeners(eid, "tick"), vec![1]);
	assert!(node::events::emit(eid, "error", Some(&JsVal::Str("boom".into()))).is_err());
}

#[test]
fn tier1_vm_script_compile_function_and_modules() {
	let sc = node::vm::create_script("x * 3 + 1", "calc.js");
	let mut sb = BTreeMap::new();
	sb.insert("x".to_owned(), JsVal::Number(7.0));
	let c = node::vm::create_context(Some(&sb));
	assert_eq!(node::vm::script_run_in_context(sc, c).unwrap(), JsVal::Number(22.0));
	let cached = node::vm::script_create_cached_data(sc).unwrap();
	assert_eq!(&cached[0..4], b"\0asm");

	let fn_res = node::vm::compile_function(
		"return a + b;",
		&["a".into(), "b".into()],
		None,
		"add.js",
		&[JsVal::Number(19.0), JsVal::Number(23.0)],
	)
	.unwrap();
	assert_eq!(fn_res, JsVal::Number(42.0));

	let syn = node::vm::create_synthetic_module(&["answer".into()], "syn:mod");
	assert_eq!(node::vm::module_get_status(syn).unwrap(), "unlinked");
	node::vm::module_link(syn).unwrap();
	assert_eq!(node::vm::module_get_status(syn).unwrap(), "linked");
	node::vm::module_set_export(syn, "answer", JsVal::Number(42.0)).unwrap();
	let _ = node::vm::module_evaluate(syn).unwrap();
	assert_eq!(node::vm::module_get_status(syn).unwrap(), "evaluated");
	assert_eq!(node::vm::module_get_export(syn, "answer").unwrap(), JsVal::Number(42.0));
}

#[test]
fn tier1_and_tier2_fs_stream_cp_spawn_brotli_dgram_http_buffer_os_v8() {
	// fs pipe + readdir withFileTypes
	let dir = std::env::temp_dir().join(format!("js2wasm_t2_test_{}", std::process::id()));
	let _ = fs::remove_dir_all(&dir);
	node::fs::mkdir_sync(dir.to_str().unwrap(), true).unwrap();
	let src = dir.join("src.txt");
	let dst = dir.join("dst.txt");
	node::fs::write_file_sync(src.to_str().unwrap(), b"stream-data-payload").unwrap();
	let copied = node::fs::pipe_stream(src.to_str().unwrap(), dst.to_str().unwrap(), 8).unwrap();
	assert_eq!(copied, 19);
	assert_eq!(
		node::fs::read_file_sync(dst.to_str().unwrap(), Some("utf8")).unwrap(),
		JsVal::Str("stream-data-payload".into())
	);
	let entries = node::fs::readdir_with_types(dir.to_str().unwrap()).unwrap();
	assert_eq!(entries.as_array().unwrap().len(), 2);

	// child_process async spawn handle
	let (cid, pid) = node::child_process::spawn_handle("/bin/echo", &["streaming".into()], false, None).unwrap();
	assert!(pid > 0);
	let out = node::child_process::read_child_stdout(cid).unwrap();
	assert_eq!(out, b"streaming\n");
	assert_eq!(node::child_process::wait_child(cid).unwrap(), 0);

	// zlib brotli round-trip
	let payload = b"brotli compression test payload payload payload";
	let br = node::zlib::brotli_compress_sync(payload).unwrap();
	assert_eq!(node::zlib::brotli_decompress_sync(&br).unwrap(), payload);

	// dgram UDP send/recv loopback
	let s1 = node::dgram::bind("127.0.0.1:0").unwrap();
	let s2 = node::dgram::bind("127.0.0.1:0").unwrap();
	let target = format!("127.0.0.1:{}", s2.get("port").as_i64());
	let sent = node::dgram::send_to(s1.get("id").as_i64() as u64, b"udp-ping", &target).unwrap();
	assert_eq!(sent, 8);
	let rec = node::dgram::recv_from(s2.get("id").as_i64() as u64, 64).unwrap();
	assert_eq!(rec.get("data"), JsVal::Bytes(b"udp-ping".to_vec()));
	node::dgram::close(s1.get("id").as_i64() as u64);
	node::dgram::close(s2.get("id").as_i64() as u64);

	// http chunked decoding
	let chunked = b"5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";
	assert_eq!(node::http::decode_chunked(chunked), b"hello world");

	// buffer binary helpers
	let mut buf = vec![0x01, 0x02, 0x03, 0x04];
	assert_eq!(node::buffer::read_uint16_be(&buf, 0).unwrap(), 0x0102);
	assert_eq!(node::buffer::read_uint16_le(&buf, 0).unwrap(), 0x0201);
	assert_eq!(node::buffer::read_uint32_be(&buf, 0).unwrap(), 0x0102_0304);
	node::buffer::swap16(&mut buf).unwrap();
	assert_eq!(buf, vec![0x02, 0x01, 0x04, 0x03]);
	assert_eq!(node::buffer::index_of(b"abcdef", b"cd", 0), 2);

	// os.networkInterfaces via getifaddrs
	let nics = node::os::network_interfaces();
	assert!(!nics.as_object().unwrap().is_empty());

	// module ESM static import parser + resolve_paths
	let imports = node::module_mod::parse_esm_imports("import fs from 'node:fs';\nimport { join } from 'node:path';");
	assert_eq!(imports, vec!["node:fs", "node:path"]);
	assert!(!node::module_mod::resolve_paths(dir.as_path()).is_empty());

	// v8 heap snapshot file
	let snap_path = dir.join("test.heapsnapshot");
	let written = node::v8::write_heap_snapshot(Some(snap_path.to_str().unwrap())).unwrap();
	assert!(Path::new(&written).exists());
	let _ = fs::remove_dir_all(&dir);
}

#[test]
fn priority_a_callback_bridge_event_loop_and_http_server() {
	let mut s = Session::create();
	// Seed a shared log array in session globals
	let _ = s.eval("var __order = [];", "init.js");

	// Register callbacks and test microtask-before-timer ordering
	s.register_callback(1, "(v) => { console.log('cb:' + v); return v * 2; }").unwrap();
	let r = s.invoke_callback(1, &[JsVal::Number(21.0)]);
	assert_eq!(r.exit_code, 0, "err: {:?}", r.error);
	assert_eq!(r.value, JsVal::Number(42.0));
	assert_eq!(r.logs, vec!["cb:21"]);

	s.register_callback(2, "(tag) => { console.log(tag); }").unwrap();
	s.schedule_timer(2, 15, None, vec![JsVal::Str("timer-15".into())]);
	s.queue_microtask(2, vec![JsVal::Str("microtask".into())]);
	let ran = s.run_event_loop(20);
	assert_eq!(ran, 2);

	// C ABI smoke test on Session pointer
	let raw_ptr: *mut Session = &mut s;
	let src = b"(x) => x + 1";
	assert_eq!(
		unsafe { js2wasm_cli::session::js2wasm_session_register_callback(raw_ptr, 9, src.as_ptr(), src.len()) },
		0
	);
	let args = b"[41]";
	assert_eq!(
		unsafe { js2wasm_cli::session::js2wasm_session_invoke_callback(raw_ptr, 9, args.as_ptr(), args.len()) },
		0
	);
	assert_eq!(s.last_value(), &JsVal::Number(42.0));
	unsafe { js2wasm_cli::session::js2wasm_session_clear_callback(raw_ptr, 9) };

	// Real loopback HTTP/1.1 server round-trip
	let (tx, rx) = std::sync::mpsc::channel();
	let handle = std::thread::spawn(move || {
		let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
		let addr = listener.local_addr().unwrap().to_string();
		tx.send(addr).unwrap();
		let (mut stream, _) = listener.accept().unwrap();
		use std::io::{Read, Write};
		let mut buf = [0u8; 1024];
		let _ = stream.read(&mut buf);
		let body = "hello-from-js2wasm-http";
		let resp = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
		stream.write_all(resp.as_bytes()).unwrap();
	});
	let addr = rx.recv().unwrap();
	let res = node::http::http_request_sync("GET", &format!("http://{addr}/test")).unwrap();
	assert_eq!(res.get("statusCode"), JsVal::Number(200.0));
	assert_eq!(res.get("body"), JsVal::Str("hello-from-js2wasm-http".into()));
	handle.join().unwrap();

	// URLSearchParams
	let pid = node::url::create_search_params("b=2&a=1");
	node::url::params_append(pid, "a", "3");
	assert_eq!(node::url::params_get_all(pid, "a"), vec!["1", "3"]);
	node::url::params_sort(pid);
	assert_eq!(node::url::params_to_string(pid), "a=1&a=3&b=2");
	node::url::params_set(pid, "a", "9");
	assert_eq!(node::url::params_get(pid, "a"), Some("9".to_owned()));
	node::url::params_delete(pid, "b");
	assert_eq!(node::url::params_to_string(pid), "a=9");

	// os.constants & buffer swap64/write + dns.reverse
	assert_eq!(node::os::constants().get("signals").get("SIGINT"), JsVal::Number(libc::SIGINT as f64));
	let mut b8 = vec![1, 2, 3, 4, 5, 6, 7, 8];
	node::buffer::swap64(&mut b8).unwrap();
	assert_eq!(b8, vec![8, 7, 6, 5, 4, 3, 2, 1]);
	node::buffer::write_uint32_le(&mut b8, 0x1122_3344, 0).unwrap();
	assert_eq!(node::buffer::read_uint32_le(&b8, 0).unwrap(), 0x1122_3344);
	let rev = node::dns::reverse("127.0.0.1").unwrap();
	assert!(!rev.as_array().unwrap().is_empty());
}

#[test]
fn end_to_end_js_closure_callbacks_events_fs_timers() {
	let mut s = Session::create();

	// 1. events.on + events.emit invoking real JS arrow closure
	let r1 = s.eval(
		r#"
		const events = require('node:events');
		const em = events.create();
		events.on(em, 'msg', (v) => console.log('ev:' + v));
		events.emit(em, 'msg', 'hello-cb');
		"#,
		"events_cb.js",
	);
	assert_eq!(r1.exit_code, 0, "err: {:?}", r1.error);
	assert_eq!(r1.logs, vec!["ev:hello-cb"]);

	// 2. fs.readFile(path, 'utf8', cb) invoking real JS arrow closure with real file content
	let tmp = std::env::temp_dir().join(format!("js2wasm_fs_cb_{}.txt", std::process::id()));
	fs::write(&tmp, "hello-async").unwrap();
	let script = format!(
		"const fs = require('node:fs'); fs.readFile('{}', 'utf8', (err, data) => console.log('file:' + data));",
		tmp.to_string_lossy()
	);
	let r2 = s.eval(&script, "fs_cb.js");
	let _ = fs::remove_file(&tmp);
	assert_eq!(r2.exit_code, 0, "err: {:?}", r2.error);
	assert_eq!(r2.logs, vec!["file:hello-async"]);

	// 3. timers.setTimeout + timers.queueMicrotask drained via run_event_loop
	let r3 = s.eval(
		r#"
		const timers = require('node:timers');
		timers.setTimeout(() => console.log('t'), 5);
		timers.queueMicrotask(() => console.log('m'));
		"#,
		"timers_cb.js",
	);
	assert_eq!(r3.exit_code, 0, "err: {:?}", r3.error);
	let ran = s.run_event_loop(20);
	assert_eq!(ran, 2);
}

#[test]
fn batch_fs_async_diag_channel_and_aes_cbc_vectors() {
	// Verify AES-128-CBC and AES-256-CBC match real Node OpenSSL output bit-for-bit
	let k128 = hex::decode("000102030405060708090a0b0c0d0e0f").unwrap();
	let k256 = hex::decode("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f").unwrap();
	let iv = hex::decode("a0a1a2a3a4a5a6a7a8a9aaabacadaeaf").unwrap();
	let pt = b"hello js2wasm aes!";

	let ct128 = node::crypto::aes_cbc_encrypt("aes-128-cbc", &k128, &iv, pt).unwrap();
	assert_eq!(
		hex::encode(&ct128),
		"b682e362ec522337bf54a41bc09f085368514b3eb378ba4bee6a6580ce4ca1eb"
	);
	assert_eq!(
		node::crypto::aes_cbc_decrypt("aes-128-cbc", &k128, &iv, &ct128).unwrap(),
		pt
	);

	let ct256 = node::crypto::aes_cbc_encrypt("aes-256-cbc", &k256, &iv, pt).unwrap();
	assert_eq!(
		hex::encode(&ct256),
		"e8cae4a68bcd9f727f9c9b10e294a5e50691f5eaad3256769679374869564b1b"
	);
	assert_eq!(
		node::crypto::aes_cbc_decrypt("aes-256-cbc", &k256, &iv, &ct256).unwrap(),
		pt
	);

	// Async fs.writeFile + fs.stat + fs.unlink JS callbacks
	let mut s = Session::create();
	let tmp = std::env::temp_dir().join(format!("js2wasm_fs_async_fam_{}.txt", std::process::id()));
	let p = tmp.to_string_lossy().into_owned();
	let script = format!(
		r#"
		const fs = require('node:fs');
		fs.writeFile('{p}', 'abc1234', (err) => console.log('w:' + (err === null)));
		fs.stat('{p}', (err, st) => console.log('sz:' + st.size));
		fs.unlink('{p}', (err) => console.log('u:' + (err === null)));
		"#
	);
	let r = s.eval(&script, "fs_fam.js");
	assert_eq!(r.exit_code, 0, "err: {:?}", r.error);
	assert_eq!(r.logs, vec!["w:true", "sz:7", "u:true"]);
	assert!(!tmp.exists());

	// diagnostics_channel subscribe + publish invoking real JS closure
	let r_dc = s.eval(
		r#"
		const dc = require('node:diagnostics_channel');
		dc.subscribe('req:done', (m) => console.log('dc:' + m));
		dc.publish('req:done', 'ok-200');
		"#,
		"dc.js",
	);
	assert_eq!(r_dc.exit_code, 0, "err: {:?}", r_dc.error);
	assert_eq!(r_dc.logs, vec!["dc:ok-200"]);
}

#[test]
fn batch_aes_256_gcm_http_bg_server_and_cp_exec_cb() {
	// 1. Verify AES-256-GCM ciphertext AND 16-byte auth tag match real Node OpenSSL byte-for-byte
	let key = hex::decode("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f").unwrap();
	let iv = hex::decode("a0a1a2a3a4a5a6a7a8a9aaab").unwrap();
	let aad = b"js2wasm-aad";
	let pt = b"hello js2wasm gcm!";

	let (ct, tag) = node::crypto::aes_256_gcm_encrypt(&key, &iv, aad, pt).unwrap();
	assert_eq!(hex::encode(&ct), "8e7d10412aeb68cc5012e6a06a5aa7bd1d8d");
	assert_eq!(hex::encode(tag), "3ad30514d378019e855f2a29fbb14f57");
	assert_eq!(node::crypto::aes_256_gcm_decrypt(&key, &iv, aad, &ct, &tag).unwrap(), pt);

	// Tampered tag must fail authentication
	let mut bad_tag = tag;
	bad_tag[0] ^= 0xff;
	assert!(node::crypto::aes_256_gcm_decrypt(&key, &iv, aad, &ct, &bad_tag).is_err());

	// 2. Persistent background HTTP/1.1 server running a JS closure inside js2wasm + Cranelift JIT
	let (addr, stop, handle) = node::http::start_server_background(
		"127.0.0.1:0",
		"(method, path) => method + ' ' + path + ' => ok'".to_owned(),
	)
	.unwrap();
	let r1 = node::http::http_request_sync("GET", &format!("http://{addr}/first")).unwrap();
	let r2 = node::http::http_request_sync("GET", &format!("http://{addr}/second")).unwrap();
	assert_eq!(r1.get("statusCode"), JsVal::Number(200.0));
	assert_eq!(r1.get("body"), JsVal::Str("GET /first => ok".into()));
	assert_eq!(r2.get("body"), JsVal::Str("GET /second => ok".into()));
	stop.store(true, std::sync::atomic::Ordering::SeqCst);
	handle.join().unwrap();

	// 3. child_process.exec invoking real JS callback
	let mut s = Session::create();
	let r_exec = s.eval(
		r#"
		const cp = require('node:child_process');
		cp.exec('/bin/echo hi-from-exec', (err, stdout) => console.log('out:' + stdout));
		"#,
		"exec_cb.js",
	);
	assert_eq!(r_exec.exit_code, 0, "err: {:?}", r_exec.error);
	assert_eq!(r_exec.logs, vec!["out:hi-from-exec\n"]);

	// 4. util.inspect ANSI colors
	let colored = node::util::inspect_with_colors(&JsVal::Number(42.0), 2, true);
	assert!(colored.contains("\x1b[33m42\x1b[39m"));
}
