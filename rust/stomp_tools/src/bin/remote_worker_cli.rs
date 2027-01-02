use std::env;
use std::fs;
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitCode, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde::Serialize;
use stomp_tools::wire::{
	decode_wire_message, is_wire_frame, wire_opcode_name, ws_encode_frame, ws_parse_frame,
};

static STOP_REQUESTED: AtomicBool = AtomicBool::new(false);

extern "C" fn handle_signal(_sig: libc::c_int) {
	STOP_REQUESTED.store(true, Ordering::SeqCst);
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Config {
	host: String,
	port: u16,
	max_connections: usize,
	soft_rss_mb: usize,
	hard_rss_mb: usize,
	loop_lag_ms: u64,
	hairpin_ip: Option<String>,
	engine: String,
	native_dir: Option<String>,
	dist_dir: Option<String>,
	binary_path: Option<String>,
}

#[derive(Debug, Clone)]
struct TraceOpts {
	ws_url: String,
	count: Option<usize>,
	timeout_ms: u64,
	json: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TraceFrame {
	index: usize,
	opcode: u8,
	opcode_name: &'static str,
	#[serde(skip_serializing_if = "Option::is_none")]
	kind: Option<String>,
	flags: u8,
	compressed: bool,
	seq: u16,
	wire_bytes: usize,
	raw_bytes: u32,
	elapsed_ms: u64,
	delta_ms: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TraceResult {
	ok: bool,
	url: String,
	frame_count: usize,
	#[serde(skip_serializing_if = "Option::is_none")]
	error: Option<String>,
	frames: Vec<TraceFrame>,
}

enum Mode {
	Serve,
	Health,
	PrintConfig,
	Trace(TraceOpts),
	Help,
	Version,
}

fn env_str(key: &str) -> Option<String> {
	env::var(key)
		.ok()
		.map(|s| s.trim().to_string())
		.filter(|s| !s.is_empty())
}

fn env_usize(key: &str, default: usize) -> usize {
	env_str(key)
		.and_then(|s| s.parse::<usize>().ok())
		.unwrap_or(default)
}

fn env_u64(key: &str, default: u64) -> u64 {
	env_str(key)
		.and_then(|s| s.parse::<u64>().ok())
		.unwrap_or(default)
}

fn print_help() {
	println!(
		"remote-worker-cli v{} - STomp native remote worker launcher and supervisor\n\
		\n\
		Usage:\n\
		  remote-worker-cli [options]           Start and supervise stomp-remote-worker\n\
		  remote-worker-cli health [options]    Probe http://<host>:<port>/health\n\
		  remote-worker-cli config [options]    Print resolved configuration as JSON\n\
		  remote-worker-cli trace <ws_url> [trace-options]\n\
		                                        Connect to WS and trace WireProtocol v1 frames\n\
		\n\
		Trace options:\n\
		  --count <N>                 Exit after receiving N WireProtocol v1 frames\n\
		  --timeout-ms <MS>           Trace timeout in milliseconds (default: 10000)\n\
		  --json                      Output trace summary as JSON\n\
		\n\
		Options:\n\
		  --host <HOST>               Bind/target host (env: HOST, default: 127.0.0.1)\n\
		  --port <PORT>               Bind/target port (env: PORT, STOMP_REMOTE_WORKER_PORT, default: 8091)\n\
		  --max-connections <N>       Max WS connections (env: STOMP_RW_MAX_CONNECTIONS, default: 48)\n\
		  --soft-rss-mb <MB>          Soft RSS warning threshold (env: STOMP_RW_SOFT_RSS_MB, default: 1536)\n\
		  --hard-rss-mb <MB>          Hard RSS exit threshold (env: STOMP_RW_HARD_RSS_MB, default: 2048)\n\
		  --loop-lag-ms <MS>          Loop lag threshold (env: STOMP_RW_LOOP_LAG_MS, default: 4000)\n\
		  --hairpin-ip <IPS>          Comma-separated hairpin IPs (env: STOMP_REMOTE_HAIRPIN_IP)\n\
		  --engine <v8|js2wasm>       Runtime engine (env: STOMP_RW_ENGINE, default: v8)\n\
		  --native-dir <DIR>          Native assets dir (env: STOMP_RW_NATIVE_DIR)\n\
		  --dist-dir <DIR>            Dist bundles dir (env: STOMP_RW_DIST_DIR)\n\
		  --bin <PATH>                Explicit stomp-remote-worker binary (env: STOMP_RW_BIN)\n\
		  --health                    Alias for 'health'\n\
		  --print-config              Alias for 'config'\n\
		  --version, -v               Print version\n\
		  --help, -h                  Print this help",
		env!("CARGO_PKG_VERSION")
	);
}

fn resolve_binary_path(
	explicit_bin: Option<&str>,
	native_dir: Option<&str>,
	engine: &str,
) -> Option<PathBuf> {
	if let Some(p) = explicit_bin {
		return Some(PathBuf::from(p));
	}

	let names: &[&str] = if engine == "v8" {
		&["stomp-remote-worker-v8", "stomp-remote-worker"]
	} else {
		&["stomp-remote-worker"]
	};

	let mut dirs: Vec<PathBuf> = Vec::new();
	if let Some(nd) = native_dir {
		dirs.push(PathBuf::from(nd));
	}
	if let Ok(exe) = env::current_exe() {
		if let Some(dir) = exe.parent() {
			dirs.push(dir.to_path_buf());
			dirs.push(dir.join(".."));
			dirs.push(dir.join("../native/stomp-remote-worker"));
			dirs.push(dir.join("../../native/stomp-remote-worker"));
			dirs.push(dir.join("../../../native/stomp-remote-worker"));
		}
	}
	if let Ok(cwd) = env::current_dir() {
		dirs.push(cwd.clone());
		dirs.push(cwd.join("native/stomp-remote-worker"));
	}

	for name in names {
		for d in &dirs {
			let c = d.join(name);
			if c.is_file() {
				return Some(fs::canonicalize(&c).unwrap_or(c));
			}
		}
	}
	None
}

fn resolve_native_dir(explicit: Option<String>, bin_path: Option<&Path>) -> Option<String> {
	if explicit.is_some() {
		return explicit;
	}
	if let Some(bin) = bin_path {
		if let Some(parent) = bin.parent() {
			if parent.join("rw_bootstrap.js").is_file() {
				return Some(parent.to_string_lossy().into_owned());
			}
		}
	}
	if let Ok(cwd) = env::current_dir() {
		let repo_native = cwd.join("native/stomp-remote-worker");
		if repo_native.join("rw_bootstrap.js").is_file() {
			return Some(repo_native.to_string_lossy().into_owned());
		}
		if cwd.join("rw_bootstrap.js").is_file() {
			return Some(cwd.to_string_lossy().into_owned());
		}
	}
	None
}

fn resolve_dist_dir(explicit: Option<String>, native_dir: Option<&str>) -> Option<String> {
	if explicit.is_some() {
		return explicit;
	}
	if let Some(nd) = native_dir {
		let p = Path::new(nd);
		let nested = p.join("dist");
		if nested.is_dir() {
			return Some(nested.to_string_lossy().into_owned());
		}
		let repo_dist = p.join("../../dist");
		if repo_dist.is_dir() {
			let canon = fs::canonicalize(&repo_dist).unwrap_or(repo_dist);
			return Some(canon.to_string_lossy().into_owned());
		}
	}
	if let Ok(cwd) = env::current_dir() {
		let d = cwd.join("dist");
		if d.is_dir() {
			return Some(d.to_string_lossy().into_owned());
		}
	}
	None
}

fn parse_args() -> Result<(Mode, Config), String> {
	let port_default = env_str("PORT")
		.or_else(|| env_str("STOMP_REMOTE_WORKER_PORT"))
		.and_then(|s| s.parse::<u16>().ok())
		.unwrap_or(8091);

	let mut cfg = Config {
		host: env_str("HOST").unwrap_or_else(|| "127.0.0.1".to_string()),
		port: port_default,
		max_connections: env_usize("STOMP_RW_MAX_CONNECTIONS", 48),
		soft_rss_mb: env_usize("STOMP_RW_SOFT_RSS_MB", 1536),
		hard_rss_mb: env_usize("STOMP_RW_HARD_RSS_MB", 2048),
		loop_lag_ms: env_u64("STOMP_RW_LOOP_LAG_MS", 4000),
		hairpin_ip: env_str("STOMP_REMOTE_HAIRPIN_IP"),
		engine: env_str("STOMP_RW_ENGINE").unwrap_or_else(|| "v8".to_string()),
		native_dir: env_str("STOMP_RW_NATIVE_DIR"),
		dist_dir: env_str("STOMP_RW_DIST_DIR"),
		binary_path: env_str("STOMP_RW_BIN"),
	};

	let mut mode = Mode::Serve;
	let args: Vec<String> = env::args().skip(1).collect();
	if args.first().map(|s| s.as_str()) == Some("trace") {
		let mut ws_url: Option<String> = None;
		let mut count: Option<usize> = None;
		let mut timeout_ms: u64 = 10_000;
		let mut json = false;
		let mut i = 1;
		while i < args.len() {
			let a = args[i].as_str();
			let next_val = |idx: &mut usize, flag: &str| -> Result<String, String> {
				*idx += 1;
				args.get(*idx)
					.cloned()
					.ok_or_else(|| {
						let mut msg = String::with_capacity(18 + flag.len());
						msg.push_str("missing value for ");
						msg.push_str(flag);
						msg
					})
			};
			match a {
				"--help" | "-h" => return Ok((Mode::Help, cfg)),
				"--version" | "-v" => return Ok((Mode::Version, cfg)),
				"--count" => {
					let v = next_val(&mut i, "--count")?;
					count = Some(
						v.parse::<usize>()
							.map_err(|_| invalid_flag_value("invalid --count value: ", &v))?,
					);
				}
				"--timeout-ms" => {
					let v = next_val(&mut i, "--timeout-ms")?;
					timeout_ms = v
						.parse::<u64>()
						.map_err(|_| invalid_flag_value("invalid --timeout-ms value: ", &v))?;
				}
				"--json" => json = true,
				s if s.starts_with('-') => return Err(prefixed_err("unknown argument: ", s)),
				s => {
					if ws_url.is_none() {
						ws_url = Some(s.to_string());
					} else {
						return Err(prefixed_err("unexpected argument: ", s));
					}
				}
			}
			i += 1;
		}
		let url = ws_url.ok_or_else(|| "missing <ws_url> for trace subcommand".to_string())?;
		return Ok((
			Mode::Trace(TraceOpts {
				ws_url: url,
				count,
				timeout_ms,
				json,
			}),
			cfg,
		));
	}

	let mut i = 0;
	while i < args.len() {
		let a = args[i].as_str();
		let next_val = |idx: &mut usize, flag: &str| -> Result<String, String> {
			*idx += 1;
			args.get(*idx)
				.cloned()
				.ok_or_else(|| {
					let mut msg = String::with_capacity(18 + flag.len());
					msg.push_str("missing value for ");
					msg.push_str(flag);
					msg
				})
		};
		match a {
			"--help" | "-h" => return Ok((Mode::Help, cfg)),
			"--version" | "-v" => return Ok((Mode::Version, cfg)),
			"health" | "--health" => mode = Mode::Health,
			"config" | "--print-config" => mode = Mode::PrintConfig,
			"--host" => cfg.host = next_val(&mut i, "--host")?,
			"--port" => {
				let v = next_val(&mut i, "--port")?;
				cfg.port = v
					.parse::<u16>()
					.map_err(|_| invalid_flag_value("invalid --port value: ", &v))?;
			}
			"--max-connections" => {
				let v = next_val(&mut i, "--max-connections")?;
				cfg.max_connections = v
					.parse::<usize>()
					.map_err(|_| invalid_flag_value("invalid --max-connections value: ", &v))?;
			}
			"--soft-rss-mb" => {
				let v = next_val(&mut i, "--soft-rss-mb")?;
				cfg.soft_rss_mb = v
					.parse::<usize>()
					.map_err(|_| invalid_flag_value("invalid --soft-rss-mb value: ", &v))?;
			}
			"--hard-rss-mb" => {
				let v = next_val(&mut i, "--hard-rss-mb")?;
				cfg.hard_rss_mb = v
					.parse::<usize>()
					.map_err(|_| invalid_flag_value("invalid --hard-rss-mb value: ", &v))?;
			}
			"--loop-lag-ms" => {
				let v = next_val(&mut i, "--loop-lag-ms")?;
				cfg.loop_lag_ms = v
					.parse::<u64>()
					.map_err(|_| invalid_flag_value("invalid --loop-lag-ms value: ", &v))?;
			}
			"--hairpin-ip" => cfg.hairpin_ip = Some(next_val(&mut i, "--hairpin-ip")?),
			"--engine" => cfg.engine = next_val(&mut i, "--engine")?,
			"--native-dir" => cfg.native_dir = Some(next_val(&mut i, "--native-dir")?),
			"--dist-dir" => cfg.dist_dir = Some(next_val(&mut i, "--dist-dir")?),
			"--bin" => cfg.binary_path = Some(next_val(&mut i, "--bin")?),
			other => return Err(prefixed_err("unknown argument: ", other)),
		}
		i += 1;
	}

	let resolved_bin = resolve_binary_path(
		cfg.binary_path.as_deref(),
		cfg.native_dir.as_deref(),
		&cfg.engine,
	);
	let resolved_native = resolve_native_dir(cfg.native_dir.take(), resolved_bin.as_deref());
	let resolved_dist = resolve_dist_dir(cfg.dist_dir.take(), resolved_native.as_deref());
	cfg.binary_path = resolved_bin.map(|p| p.to_string_lossy().into_owned());
	cfg.native_dir = resolved_native;
	cfg.dist_dir = resolved_dist;

	Ok((mode, cfg))
}

fn prefixed_err(prefix: &str, val: &str) -> String {
	let mut msg = String::with_capacity(prefix.len() + val.len());
	msg.push_str(prefix);
	msg.push_str(val);
	msg
}

fn invalid_flag_value(prefix: &str, val: &str) -> String {
	prefixed_err(prefix, val)
}

fn push_u32_dec(out: &mut String, mut n: u32) {
	let mut buf = [0u8; 10];
	let mut i = buf.len();
	if n == 0 {
		i -= 1;
		buf[i] = b'0';
	} else {
		while n > 0 {
			i -= 1;
			buf[i] = b'0' + (n % 10) as u8;
			n /= 10;
		}
	}
	out.push_str(std::str::from_utf8(&buf[i..]).unwrap());
}

fn read_proc_rss_mb(pid: u32) -> Option<usize> {
	let mut path = String::with_capacity(22);
	path.push_str("/proc/");
	push_u32_dec(&mut path, pid);
	path.push_str("/statm");
	let content = fs::read_to_string(path).ok()?;
	let resident_pages: usize = content.split_whitespace().nth(1)?.parse().ok()?;
	let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
	if page_size <= 0 {
		return None;
	}
	Some(resident_pages.saturating_mul(page_size as usize) / (1024 * 1024))
}

fn resolve_addr(host: &str, port: u16) -> Result<SocketAddr, String> {
	(host, port)
		.to_socket_addrs()
		.map_err(|e| {
			let es = e.to_string();
			let mut msg = String::with_capacity(26 + host.len() + es.len());
			msg.push_str("failed to resolve ");
			msg.push_str(host);
			msg.push(':');
			push_u32_dec(&mut msg, u32::from(port));
			msg.push_str(": ");
			msg.push_str(&es);
			msg
		})?
		.next()
		.ok_or_else(|| {
			let mut msg = String::with_capacity(30 + host.len());
			msg.push_str("no address resolved for ");
			msg.push_str(host);
			msg.push(':');
			push_u32_dec(&mut msg, u32::from(port));
			msg
		})
}

const MAX_HEALTH_BYTES: usize = 256 * 1024;
const MAX_WS_RX_BYTES: usize = stomp_tools::wire::MAX_WIRE_DECOMPRESSED_BYTES + 1024 * 1024;

fn probe_health(host: &str, port: u16) -> Result<(u16, String), String> {
	let addr = resolve_addr(host, port)?;
	let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(3))
		.map_err(|e| {
			let es = e.to_string();
			let mut msg = String::with_capacity(24 + host.len() + es.len());
			msg.push_str("connect ");
			msg.push_str(host);
			msg.push(':');
			push_u32_dec(&mut msg, u32::from(port));
			msg.push_str(" failed: ");
			msg.push_str(&es);
			msg
		})?;
	let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
	let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));

	let req = format!(
		"GET /health HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n"
	);
	stream
		.write_all(req.as_bytes())
		.map_err(|e| prefixed_err("write failed: ", &e.to_string()))?;

	let mut buf = Vec::new();
	let limit = (MAX_HEALTH_BYTES as u64) + 1;
	stream
		.take(limit)
		.read_to_end(&mut buf)
		.map_err(|e| prefixed_err("read failed: ", &e.to_string()))?;
	if buf.len() > MAX_HEALTH_BYTES {
		return Err("health response exceeds 256 KiB limit".to_string());
	}
	let text = String::from_utf8_lossy(&buf);
	let (headers, body) = text
		.split_once("\r\n\r\n")
		.ok_or_else(|| "malformed HTTP response".to_string())?;
	let status = headers
		.lines()
		.next()
		.and_then(|line| line.split_whitespace().nth(1))
		.and_then(|code| code.parse::<u16>().ok())
		.ok_or_else(|| "missing HTTP status code".to_string())?;
	Ok((status, body.trim().to_string()))
}

fn wait_for_ready(child: &mut Child, host: &str, port: u16) -> Result<bool, String> {
	let deadline = Instant::now() + Duration::from_secs(5);
	while Instant::now() < deadline {
		if STOP_REQUESTED.load(Ordering::SeqCst) {
			return Ok(false);
		}
		if let Some(status) = child
			.try_wait()
			.map_err(|e| prefixed_err("wait child failed: ", &e.to_string()))?
		{
			return Err(format!(
				"stomp-remote-worker exited before listening (status: {status})"
			));
		}
		if let Ok(addr) = resolve_addr(host, port) {
			if TcpStream::connect_timeout(&addr, Duration::from_millis(100)).is_ok() {
				return Ok(true);
			}
		}
		thread::sleep(Duration::from_millis(25));
	}
	Ok(false)
}

fn stop_child(child: &mut Child) {
	let pid = child.id() as libc::pid_t;
	unsafe {
		libc::kill(pid, libc::SIGTERM);
	}
	let deadline = Instant::now() + Duration::from_secs(3);
	while Instant::now() < deadline {
		if let Ok(Some(_)) = child.try_wait() {
			return;
		}
		thread::sleep(Duration::from_millis(25));
	}
	let _ = child.kill();
	let _ = child.wait();
}

fn run_serve(cfg: &Config) -> ExitCode {
	let Some(bin_path) = cfg.binary_path.as_deref() else {
		eprintln!(
			"[remote-worker] stomp-remote-worker binary not found. Set STOMP_RW_BIN or STOMP_RW_NATIVE_DIR."
		);
		return ExitCode::from(1);
	};
	if !Path::new(bin_path).is_file() {
		eprintln!("[remote-worker] binary does not exist: {bin_path}");
		return ExitCode::from(1);
	}

	unsafe {
		libc::signal(libc::SIGINT, handle_signal as *const () as libc::sighandler_t);
		libc::signal(
			libc::SIGTERM,
			handle_signal as *const () as libc::sighandler_t,
		);
	}

	let mut cmd = Command::new(bin_path);
	cmd.env("HOST", &cfg.host)
		.env("PORT", cfg.port.to_string())
		.env("STOMP_REMOTE_WORKER_PORT", cfg.port.to_string())
		.env("STOMP_RW_MAX_CONNECTIONS", cfg.max_connections.to_string())
		.env("STOMP_RW_SOFT_RSS_MB", cfg.soft_rss_mb.to_string())
		.env("STOMP_RW_HARD_RSS_MB", cfg.hard_rss_mb.to_string())
		.env("STOMP_RW_LOOP_LAG_MS", cfg.loop_lag_ms.to_string())
		.env("STOMP_RW_ENGINE", &cfg.engine)
		.stdin(Stdio::null())
		.stdout(Stdio::inherit())
		.stderr(Stdio::inherit());

	if let Some(ref nd) = cfg.native_dir {
		cmd.env("STOMP_RW_NATIVE_DIR", nd);
	}
	if let Some(ref dd) = cfg.dist_dir {
		cmd.env("STOMP_RW_DIST_DIR", dd);
	}
	if let Some(ref hp) = cfg.hairpin_ip {
		cmd.env("STOMP_REMOTE_HAIRPIN_IP", hp);
	}

	let mut child = match cmd.spawn() {
		Ok(c) => c,
		Err(e) => {
			eprintln!("[remote-worker] failed to spawn {bin_path}: {e}");
			return ExitCode::from(1);
		}
	};

	match wait_for_ready(&mut child, &cfg.host, cfg.port) {
		Ok(true) => {
			println!(
				"stomp remote worker listening on http://{}:{}/_rw",
				cfg.host, cfg.port
			);
			let _ = io::stdout().flush();
		}
		Ok(false) => {
			if STOP_REQUESTED.load(Ordering::SeqCst) {
				stop_child(&mut child);
				return ExitCode::SUCCESS;
			}
			eprintln!(
				"[remote-worker] timed out waiting for {}:{} to listen",
				cfg.host, cfg.port
			);
		}
		Err(msg) => {
			eprintln!("[remote-worker] {msg}");
			return ExitCode::from(1);
		}
	}

	let mut last_watchdog = Instant::now();
	loop {
		if STOP_REQUESTED.load(Ordering::SeqCst) {
			stop_child(&mut child);
			return ExitCode::SUCCESS;
		}
		match child.try_wait() {
			Ok(Some(status)) => {
				return ExitCode::from(status.code().unwrap_or(1) as u8);
			}
			Ok(None) => {}
			Err(e) => {
				eprintln!("[remote-worker] wait failed: {e}");
				return ExitCode::from(1);
			}
		}

		if last_watchdog.elapsed() >= Duration::from_secs(5) {
			last_watchdog = Instant::now();
			if let Some(rss_mb) = read_proc_rss_mb(child.id()) {
				if rss_mb >= cfg.hard_rss_mb {
					eprintln!(
						"[remote-worker-watchdog] hard RSS {rss_mb}MB >= {}MB; exiting for systemd restart",
						cfg.hard_rss_mb
					);
					stop_child(&mut child);
					return ExitCode::from(1);
				}
				if rss_mb >= cfg.soft_rss_mb {
					eprintln!(
						"[remote-worker-watchdog] soft RSS {rss_mb}MB >= {}MB",
						cfg.soft_rss_mb
					);
				}
			}
		}

		thread::sleep(Duration::from_millis(100));
	}
}

fn parse_ws_url(url: &str) -> Result<(String, u16, String), String> {
	let rest = if let Some(r) = url.strip_prefix("ws://") {
		r
	} else if url.starts_with("wss://") {
		return Err("wss:// is not supported (plain ws:// only)".to_string());
	} else {
		return Err(prefixed_err("invalid ws URL (expected ws://...): ", url));
	};

	let (authority, path) = match rest.find('/') {
		Some(idx) => (&rest[..idx], rest[idx..].to_string()),
		None => (rest, "/".to_string()),
	};
	if authority.is_empty() {
		let mut msg = String::with_capacity(24 + url.len());
		msg.push_str("missing host in ws URL: ");
		msg.push_str(url);
		return Err(msg);
	}

	let (host, port) = if let Some(stripped) = authority.strip_prefix('[') {
		let end = stripped
			.find(']')
			.ok_or_else(|| {
				let mut msg = String::with_capacity(30 + url.len());
				msg.push_str("unclosed IPv6 host in ws URL: ");
				msg.push_str(url);
				msg
			})?;
		let h = stripped[..end].to_string();
		let tail = &stripped[end + 1..];
		if tail.is_empty() {
			(h, 80u16)
		} else if let Some(p) = tail.strip_prefix(':') {
			let port = p
				.parse::<u16>()
				.map_err(|_| {
					let mut msg = String::with_capacity(24 + url.len());
					msg.push_str("invalid port in ws URL: ");
					msg.push_str(url);
					msg
				})?;
			(h, port)
		} else {
			let mut msg = String::with_capacity(29 + url.len());
			msg.push_str("invalid authority in ws URL: ");
			msg.push_str(url);
			return Err(msg);
		}
	} else if let Some((h, p)) = authority.rsplit_once(':') {
		if h.is_empty() {
			let mut msg = String::with_capacity(24 + url.len());
			msg.push_str("missing host in ws URL: ");
			msg.push_str(url);
			return Err(msg);
		}
		let port = p
			.parse::<u16>()
			.map_err(|_| {
				let mut msg = String::with_capacity(24 + url.len());
				msg.push_str("invalid port in ws URL: ");
				msg.push_str(url);
				msg
			})?;
		(h.to_string(), port)
	} else {
		(authority.to_string(), 80u16)
	};

	Ok((host, port, path))
}

fn ws_send_client_frame(stream: &mut TcpStream, opcode: u8, payload: &[u8]) -> io::Result<()> {
	let mut mask = [0u8; 4];
	getrandom::getrandom(&mut mask).map_err(|e| io::Error::other(e.to_string()))?;
	let frame = ws_encode_frame(true, opcode, payload, Some(mask));
	stream.write_all(&frame)?;
	stream.flush()
}

const MAX_WS_HANDSHAKE_BYTES: usize = 64 * 1024;

fn find_header_end(buf: &[u8]) -> Option<usize> {
	if buf.len() < 4 {
		return None;
	}
	let limit = buf.len() - 4;
	let mut i = 0usize;
	while i <= limit {
		let Some(rel) = buf[i..=limit].iter().position(|&b| b == b'\r') else {
			return None;
		};
		let pos = i + rel;
		if buf[pos + 1] == b'\n' && buf[pos + 2] == b'\r' && buf[pos + 3] == b'\n' {
			return Some(pos);
		}
		i = pos + 1;
	}
	None
}

fn run_trace(opts: &TraceOpts) -> ExitCode {
	unsafe {
		libc::signal(libc::SIGINT, handle_signal as *const () as libc::sighandler_t);
		libc::signal(
			libc::SIGTERM,
			handle_signal as *const () as libc::sighandler_t,
		);
	}

	let (host, port, path) = match parse_ws_url(&opts.ws_url) {
		Ok(v) => v,
		Err(e) => {
			eprintln!("Error: {e}");
			return ExitCode::from(2);
		}
	};

	let start = Instant::now();
	let deadline = start + Duration::from_millis(opts.timeout_ms);
	let mut last_frame = start;
	let mut frames: Vec<TraceFrame> = Vec::new();
	let mut error: Option<String> = None;

	let addr = match resolve_addr(&host, port) {
		Ok(a) => a,
		Err(e) => {
			eprintln!("Error: {e}");
			return ExitCode::from(1);
		}
	};

	let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(opts.timeout_ms)) {
		Ok(s) => s,
		Err(e) => {
			eprintln!("Error: connect {host}:{port} failed: {e}");
			return ExitCode::from(1);
		}
	};
	let _ = stream.set_read_timeout(Some(Duration::from_millis(200)));
	let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));

	let mut key_raw = [0u8; 16];
	if let Err(e) = getrandom::getrandom(&mut key_raw) {
		eprintln!("Error: getrandom failed: {e}");
		return ExitCode::from(1);
	}
	let key_b64 = base64::engine::general_purpose::STANDARD.encode(key_raw);
	let handshake = format!(
		"GET {path} HTTP/1.1\r\n\
		Host: {host}:{port}\r\n\
		Upgrade: websocket\r\n\
		Connection: Upgrade\r\n\
		Sec-WebSocket-Key: {key_b64}\r\n\
		Sec-WebSocket-Version: 13\r\n\r\n"
	);
	if let Err(e) = stream.write_all(handshake.as_bytes()).and_then(|_| stream.flush()) {
		eprintln!("Error: handshake write failed: {e}");
		return ExitCode::from(1);
	}

	let mut rx: Vec<u8> = Vec::with_capacity(65536);
	let mut tmp = [0u8; 65536];
	let mut upgraded = false;
	let mut done = false;

	while !done {
		if STOP_REQUESTED.load(Ordering::SeqCst) {
			let _ = ws_send_client_frame(&mut stream, 0x08, &[0x03, 0xe8]);
			break;
		}
		if Instant::now() >= deadline {
			if let Some(target) = opts.count {
				if frames.len() < target {
					error = Some(format!(
						"timeout after {}ms ({}/{} frames)",
						opts.timeout_ms,
						frames.len(),
						target
					));
				}
			}
			let _ = ws_send_client_frame(&mut stream, 0x08, &[0x03, 0xe8]);
			break;
		}

		match stream.read(&mut tmp) {
			Ok(0) => {
				if let Some(target) = opts.count {
					if frames.len() < target {
						error = Some(format!(
							"connection closed before target ({}/{} frames)",
							frames.len(),
							target
						));
					}
				}
				break;
			}
			Ok(n) => {
				rx.extend_from_slice(&tmp[..n]);
				if upgraded && rx.len() > MAX_WS_RX_BYTES {
					error = Some("websocket receive buffer exceeds limit".to_string());
					break;
				}
			}
			Err(e)
				if e.kind() == io::ErrorKind::WouldBlock
					|| e.kind() == io::ErrorKind::TimedOut =>
			{
				continue;
			}
			Err(e) => {
				use std::fmt::Write as _;
				let mut msg = String::with_capacity(20 + 48);
				msg.push_str("socket read failed: ");
				let _ = write!(msg, "{e}");
				error = Some(msg);
				break;
			}
		}

		if !upgraded {
			if let Some(idx) = find_header_end(&rx) {
				let hdr = String::from_utf8_lossy(&rx[..idx]).into_owned();
				let status_line = hdr.lines().next().unwrap_or("");
				if !status_line.contains(" 101") {
					let mut msg = String::with_capacity(26 + status_line.len());
					msg.push_str("websocket upgrade failed: ");
					msg.push_str(status_line);
					error = Some(msg);
					break;
				}
				rx.drain(..idx + 4);
				upgraded = true;
			} else if rx.len() > MAX_WS_HANDSHAKE_BYTES {
				error = Some("websocket handshake header exceeds 64 KiB limit".to_string());
				break;
			} else {
				continue;
			}
		}

		loop {
			match ws_parse_frame(&rx) {
				Ok(None) => break,
				Err(e) => {
					error = Some(e);
					done = true;
					break;
				}
				Ok(Some((ws_frame, consumed))) => {
					rx.drain(..consumed);
					match ws_frame.opcode {
						0x08 => {
							let _ = ws_send_client_frame(&mut stream, 0x08, &[0x03, 0xe8]);
							done = true;
							break;
						}
						0x09 => {
							let _ = ws_send_client_frame(&mut stream, 0x0a, &ws_frame.payload);
						}
						0x02 if is_wire_frame(&ws_frame.payload) => {
							let now = Instant::now();
							let elapsed_ms = now.duration_since(start).as_millis() as u64;
							let delta_ms = now.duration_since(last_frame).as_millis() as u64;
							last_frame = now;

							match decode_wire_message(&ws_frame.payload) {
								Ok(msg) => {
									let kind = msg
										.payload
										.as_object()
										.and_then(|o| o.get("kind"))
										.and_then(|v| v.as_str())
										.map(|s| s.to_string());
									let tf = TraceFrame {
										index: frames.len(),
										opcode: msg.opcode,
										opcode_name: wire_opcode_name(msg.opcode),
										kind,
										flags: msg.flags,
										compressed: msg.is_compressed(),
										seq: msg.seq,
										wire_bytes: msg.wire_len,
										raw_bytes: msg.raw_len,
										elapsed_ms,
										delta_ms,
									};
									if !opts.json {
										let kind_str = tf
											.kind
											.as_deref()
											.map(|k| {
												let mut s = String::with_capacity(6 + k.len());
												s.push_str(" kind=");
												s.push_str(k);
												s
											})
											.unwrap_or_default();
										let lz4_str = if tf.compressed { " lz4" } else { "" };
										println!(
											"#{} op=0x{:02x}({}){} flags=0x{:02x}{} raw={}B wire={}B seq={} elapsed={}ms delta={}ms",
											tf.index,
											tf.opcode,
											tf.opcode_name,
											kind_str,
											tf.flags,
											lz4_str,
											tf.raw_bytes,
											tf.wire_bytes,
											tf.seq,
											tf.elapsed_ms,
											tf.delta_ms
										);
									}
									frames.push(tf);
									if let Some(target) = opts.count {
										if frames.len() >= target {
											let _ = ws_send_client_frame(
												&mut stream,
												0x08,
												&[0x03, 0xe8],
											);
											done = true;
											break;
										}
									}
								}
								Err(e) => {
									if !opts.json {
										eprintln!(
											"warn: failed to decode wire frame ({}B): {e}",
											ws_frame.payload.len()
										);
									}
								}
							}
						}
						_ => {}
					}
				}
			}
		}
	}

	let ok = error.is_none();
	if opts.json {
		let res = TraceResult {
			ok,
			url: opts.ws_url.clone(),
			frame_count: frames.len(),
			error,
			frames,
		};
		match serde_json::to_string_pretty(&res) {
			Ok(s) => println!("{s}"),
			Err(e) => {
				eprintln!("Error: failed to serialize trace result: {e}");
				return ExitCode::from(1);
			}
		}
	} else if let Some(e) = error {
		eprintln!("Error: {e}");
	}

	if ok {
		ExitCode::SUCCESS
	} else {
		ExitCode::from(1)
	}
}

fn main() -> ExitCode {
	let (mode, cfg) = match parse_args() {
		Ok(v) => v,
		Err(e) => {
			eprintln!("Error: {e}");
			return ExitCode::from(2);
		}
	};

	match mode {
		Mode::Help => {
			print_help();
			ExitCode::SUCCESS
		}
		Mode::Version => {
			println!("remote-worker-cli {}", env!("CARGO_PKG_VERSION"));
			ExitCode::SUCCESS
		}
		Mode::PrintConfig => {
			match serde_json::to_string_pretty(&cfg) {
				Ok(s) => {
					println!("{s}");
					ExitCode::SUCCESS
				}
				Err(e) => {
					eprintln!("Error: failed to serialize config: {e}");
					ExitCode::from(1)
				}
			}
		}
		Mode::Health => match probe_health(&cfg.host, cfg.port) {
			Ok((status, body)) => {
				println!("{body}");
				if status == 200 {
					ExitCode::SUCCESS
				} else {
					ExitCode::from(1)
				}
			}
			Err(e) => {
				eprintln!("Error: {e}");
				ExitCode::from(1)
			}
		},
		Mode::Trace(ref opts) => run_trace(opts),
		Mode::Serve => run_serve(&cfg),
	}
}
