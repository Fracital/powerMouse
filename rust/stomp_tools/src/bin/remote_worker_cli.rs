use std::env;
use std::fs;
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitCode, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;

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

enum Mode {
	Serve,
	Health,
	PrintConfig,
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
	let mut i = 0;
	while i < args.len() {
		let a = args[i].as_str();
		let next_val = |idx: &mut usize, flag: &str| -> Result<String, String> {
			*idx += 1;
			args.get(*idx)
				.cloned()
				.ok_or_else(|| format!("missing value for {flag}"))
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
					.map_err(|_| format!("invalid --port value: {v}"))?;
			}
			"--max-connections" => {
				let v = next_val(&mut i, "--max-connections")?;
				cfg.max_connections = v
					.parse::<usize>()
					.map_err(|_| format!("invalid --max-connections value: {v}"))?;
			}
			"--soft-rss-mb" => {
				let v = next_val(&mut i, "--soft-rss-mb")?;
				cfg.soft_rss_mb = v
					.parse::<usize>()
					.map_err(|_| format!("invalid --soft-rss-mb value: {v}"))?;
			}
			"--hard-rss-mb" => {
				let v = next_val(&mut i, "--hard-rss-mb")?;
				cfg.hard_rss_mb = v
					.parse::<usize>()
					.map_err(|_| format!("invalid --hard-rss-mb value: {v}"))?;
			}
			"--loop-lag-ms" => {
				let v = next_val(&mut i, "--loop-lag-ms")?;
				cfg.loop_lag_ms = v
					.parse::<u64>()
					.map_err(|_| format!("invalid --loop-lag-ms value: {v}"))?;
			}
			"--hairpin-ip" => cfg.hairpin_ip = Some(next_val(&mut i, "--hairpin-ip")?),
			"--engine" => cfg.engine = next_val(&mut i, "--engine")?,
			"--native-dir" => cfg.native_dir = Some(next_val(&mut i, "--native-dir")?),
			"--dist-dir" => cfg.dist_dir = Some(next_val(&mut i, "--dist-dir")?),
			"--bin" => cfg.binary_path = Some(next_val(&mut i, "--bin")?),
			other => return Err(format!("unknown argument: {other}")),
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

fn read_proc_rss_mb(pid: u32) -> Option<usize> {
	let content = fs::read_to_string(format!("/proc/{pid}/statm")).ok()?;
	let resident_pages: usize = content.split_whitespace().nth(1)?.parse().ok()?;
	let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
	if page_size <= 0 {
		return None;
	}
	Some((resident_pages * (page_size as usize)) / (1024 * 1024))
}

fn resolve_addr(host: &str, port: u16) -> Result<SocketAddr, String> {
	(host, port)
		.to_socket_addrs()
		.map_err(|e| format!("failed to resolve {host}:{port}: {e}"))?
		.next()
		.ok_or_else(|| format!("no address resolved for {host}:{port}"))
}

fn probe_health(host: &str, port: u16) -> Result<(u16, String), String> {
	let addr = resolve_addr(host, port)?;
	let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(3))
		.map_err(|e| format!("connect {host}:{port} failed: {e}"))?;
	let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
	let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));

	let req = format!(
		"GET /health HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n"
	);
	stream
		.write_all(req.as_bytes())
		.map_err(|e| format!("write failed: {e}"))?;

	let mut buf = Vec::new();
	stream
		.read_to_end(&mut buf)
		.map_err(|e| format!("read failed: {e}"))?;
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
			.map_err(|e| format!("wait child failed: {e}"))?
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
		Mode::Serve => run_serve(&cfg),
	}
}
