//! Node core module registry and dispatch (supports both `node:<name>` and bare `<name>`).

pub mod assert;
pub mod async_hooks;
pub mod buffer;
pub mod child_process;
pub mod cluster;
pub mod console_mod;
pub mod crypto;
pub mod dgram;
pub mod diagnostics_channel;
pub mod dns;
pub mod events;
pub mod fs;
pub mod http;
pub mod https;
pub mod inspector;
pub mod module_mod;
pub mod net;
pub mod os;
pub mod path;
pub mod perf_hooks;
pub mod process_mod;
pub mod querystring;
pub mod readline;
pub mod repl_mod;
pub mod string_decoder;
pub mod timers;
pub mod tls;
pub mod tty;
pub mod url;
pub mod util;
pub mod v8;
pub mod vm;
pub mod worker_threads;
pub mod zlib;

use crate::value::JsVal;

pub(crate) fn method_not_a_function(module: &str, method: &str) -> String {
	let mut msg = String::with_capacity(30 + module.len() + method.len());
	msg.push_str("TypeError: ");
	msg.push_str(module);
	msg.push('.');
	msg.push_str(method);
	msg.push_str(" is not a function");
	msg
}

pub(crate) fn not_yet_supported(module: &str, method: &str) -> String {
	let mut msg = String::with_capacity(33 + module.len() + method.len());
	msg.push_str("TypeError: ");
	msg.push_str(module);
	msg.push('.');
	msg.push_str(method);
	msg.push_str(" is not yet supported");
	msg
}

/// Dispatch a `"<module>.<method>"` call into the real Rust Node core implementation.
pub fn dispatch(
	target: &str,
	args: &[JsVal],
	logs: &mut Vec<String>,
	errors: &mut Vec<String>,
) -> Result<JsVal, String> {
	let Some((raw_mod, method)) = target.split_once('.') else {
		let mut msg = String::with_capacity(38 + target.len());
		msg.push_str("TypeError: invalid node call target '");
		msg.push_str(target);
		msg.push('\'');
		return Err(msg);
	};
	let module = module_mod::normalize_specifier(raw_mod);
	match module {
		"fs" => fs::call(method, args),
		"path" => path::call(method, args),
		"os" => os::call(method, args),
		"util" => util::call(method, args),
		"events" => events::call(method, args),
		"buffer" | "Buffer" => buffer::call(method, args),
		"crypto" => crypto::call(method, args),
		"string_decoder" => string_decoder::call(method, args),
		"querystring" => querystring::call(method, args),
		"url" => url::call(method, args),
		"zlib" => zlib::call(method, args),
		"assert" => assert::call(method, args),
		"timers" => timers::call(method, args),
		"process" => process_mod::call(method, args),
		"tty" => tty::call(method, args),
		"readline" => readline::call(method, args),
		"module" => module_mod::call(method, args),
		"vm" => vm::call(method, args),
		"v8" => v8::call(method, args),
		"child_process" => child_process::call(method, args),
		"worker_threads" => worker_threads::call(method, args),
		"http" => http::call(method, args),
		"https" => https::call(method, args),
		"net" => net::call(method, args),
		"tls" => tls::call(method, args),
		"async_hooks" => async_hooks::call(method, args),
		"diagnostics_channel" => diagnostics_channel::call(method, args),
		"perf_hooks" | "performance" => perf_hooks::call(method, args),
		"repl" => repl_mod::call(method, args),
		"inspector" => inspector::call(method, args),
		"cluster" => cluster::call(method, args),
		"dgram" => dgram::call(method, args),
		"dns" => dns::call(method, args),
		"console" => console_mod::call(method, args, logs, errors),
		other => {
			let mut msg = String::with_capacity(28 + other.len());
			msg.push_str("Error: Cannot find module '");
			msg.push_str(other);
			msg.push('\'');
			Err(msg)
		}
	}
}
