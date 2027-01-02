use std::env;
use std::fs;
use std::io::{self, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde::Serialize;
use stomp_tools::wire::{
	DirtyRect, WIRE_OP_CUSTOM, decode_wire_message, encode_png_rgba, inflate_zlib, is_wire_frame,
	parse_dirty_rects, ws_encode_frame, ws_parse_frame,
};

struct Opts {
	host: String,
	port: u16,
	path: String,
	out_dir: PathBuf,
	prefix: String,
	expect: usize,
	send_scroll: bool,
	send_mutate: bool,
	timeout_ms: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FrameSummary {
	frame_id: i32,
	width: u32,
	height: u32,
	stride: u32,
	format: String,
	codec: String,
	full: bool,
	dirty_rects: Vec<DirtyRect>,
	wire_bytes: usize,
	payload_bytes: usize,
	png_path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ClientResult {
	ok: bool,
	frame_count: usize,
	frames: Vec<FrameSummary>,
}

fn print_help() {
	println!(
		"sr-client v{} - STomp server-render PAINT_FRAME WebSocket client\n\
		\n\
		Usage:\n\
		  sr-client [options]\n\
		\n\
		Options:\n\
		  --host <HOST>         Server host (default: 127.0.0.1)\n\
		  --port <PORT>         Server port (default: 18141)\n\
		  --path <PATH>         WebSocket path (default: /_rw)\n\
		  --out-dir <DIR>       Output directory for PNGs (default: /tmp)\n\
		  --prefix <PREFIX>     Output filename prefix (default: sr-client-frame)\n\
		  --expect <N>          Number of PAINT_FRAMEs to receive before exiting (default: 1)\n\
		  --scroll              Send scroll command after frame 1\n\
		  --mutate              Send mutate command after frame 2\n\
		  --timeout-ms <MS>     Overall timeout in milliseconds (default: 10000)\n\
		  --version, -v         Print version\n\
		  --help, -h            Print this help",
		env!("CARGO_PKG_VERSION")
	);
}

enum ParseOutcome {
	Run(Opts),
	Help,
	Version,
}

fn parse_args() -> Result<ParseOutcome, String> {
	let mut opts = Opts {
		host: env::var("STOMP_SR_HOST").unwrap_or_else(|_| "127.0.0.1".to_string()),
		port: env::var("STOMP_SR_PORT")
			.ok()
			.and_then(|s| s.parse::<u16>().ok())
			.unwrap_or(18141),
		path: "/_rw".to_string(),
		out_dir: PathBuf::from(env::var("STOMP_SR_OUT_DIR").unwrap_or_else(|_| "/tmp".to_string())),
		prefix: "sr-client-frame".to_string(),
		expect: 1,
		send_scroll: false,
		send_mutate: false,
		timeout_ms: 10_000,
	};

	let args: Vec<String> = env::args().skip(1).collect();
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
			"--help" | "-h" => return Ok(ParseOutcome::Help),
			"--version" | "-v" => return Ok(ParseOutcome::Version),
			"--host" => opts.host = next_val(&mut i, "--host")?,
			"--port" => {
				let v = next_val(&mut i, "--port")?;
				opts.port = v
					.parse::<u16>()
					.map_err(|_| {
						let mut msg = String::with_capacity(22 + v.len());
						msg.push_str("invalid --port value: ");
						msg.push_str(&v);
						msg
					})?;
			}
			"--path" => opts.path = next_val(&mut i, "--path")?,
			"--out-dir" => opts.out_dir = PathBuf::from(next_val(&mut i, "--out-dir")?),
			"--prefix" => opts.prefix = next_val(&mut i, "--prefix")?,
			"--expect" => {
				let v = next_val(&mut i, "--expect")?;
				opts.expect = v
					.parse::<usize>()
					.map_err(|_| {
						let mut msg = String::with_capacity(24 + v.len());
						msg.push_str("invalid --expect value: ");
						msg.push_str(&v);
						msg
					})?;
			}
			"--timeout-ms" => {
				let v = next_val(&mut i, "--timeout-ms")?;
				opts.timeout_ms = v
					.parse::<u64>()
					.map_err(|_| {
						let mut msg = String::with_capacity(28 + v.len());
						msg.push_str("invalid --timeout-ms value: ");
						msg.push_str(&v);
						msg
					})?;
			}
			"--scroll" => opts.send_scroll = true,
			"--mutate" => opts.send_mutate = true,
			other => {
				let mut msg = String::with_capacity(18 + other.len());
				msg.push_str("unknown argument: ");
				msg.push_str(other);
				return Err(msg);
			}
		}
		i += 1;
	}
	Ok(ParseOutcome::Run(opts))
}

fn ws_send_frame(stream: &mut TcpStream, opcode: u8, payload: &[u8]) -> io::Result<()> {
	let mut mask = [0u8; 4];
	getrandom::getrandom(&mut mask).map_err(|e| io::Error::other(e.to_string()))?;
	let frame = ws_encode_frame(true, opcode, payload, Some(mask));
	stream.write_all(&frame)?;
	stream.flush()
}

fn ws_send_text(stream: &mut TcpStream, text: &str) -> io::Result<()> {
	ws_send_frame(stream, 0x01, text.as_bytes())
}

const MAX_WS_HANDSHAKE_BYTES: usize = 64 * 1024;
const MAX_WS_RX_BYTES: usize = stomp_tools::wire::MAX_WIRE_DECOMPRESSED_BYTES + 1024 * 1024;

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

fn path_err(op: &str, path: &std::path::Path, e: &dyn std::fmt::Display) -> String {
	use std::fmt::Write as _;
	let mut msg = String::with_capacity(op.len() + path.as_os_str().len() + 60);
	let _ = write!(msg, "{op} {path:?} failed: {e}");
	msg
}

fn prefix_err(prefix: &str, e: &dyn std::fmt::Display) -> String {
	use std::fmt::Write as _;
	let mut msg = String::with_capacity(prefix.len() + 2 + 48);
	msg.push_str(prefix);
	msg.push_str(": ");
	let _ = write!(msg, "{e}");
	msg
}

fn push_u16(out: &mut String, mut n: u16) {
	let mut buf = [0u8; 5];
	let mut pos = buf.len();
	if n == 0 {
		pos -= 1;
		buf[pos] = b'0';
	} else {
		while n > 0 {
			pos -= 1;
			buf[pos] = b'0' + (n % 10) as u8;
			n /= 10;
		}
	}
	if let Ok(s) = std::str::from_utf8(&buf[pos..]) {
		out.push_str(s);
	}
}

fn addr_err(prefix: &str, host: &str, port: u16, e: &dyn std::fmt::Display) -> String {
	use std::fmt::Write as _;
	let mut msg = String::with_capacity(prefix.len() + host.len() + 16 + 48);
	msg.push_str(prefix);
	msg.push_str(host);
	msg.push(':');
	push_u16(&mut msg, port);
	msg.push_str(" failed: ");
	let _ = write!(msg, "{e}");
	msg
}

fn no_addr_err(host: &str, port: u16) -> String {
	let mut msg = String::with_capacity(21 + host.len());
	msg.push_str("no address for ");
	msg.push_str(host);
	msg.push(':');
	push_u16(&mut msg, port);
	msg
}

fn run(opts: &Opts) -> Result<ClientResult, String> {
	let deadline = Instant::now() + Duration::from_millis(opts.timeout_ms);
	let addr = (opts.host.as_str(), opts.port)
		.to_socket_addrs()
		.map_err(|e| addr_err("resolve ", &opts.host, opts.port, &e))?
		.next()
		.ok_or_else(|| no_addr_err(&opts.host, opts.port))?;

	let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(opts.timeout_ms))
		.map_err(|e| addr_err("connect ", &opts.host, opts.port, &e))?;
	stream
		.set_read_timeout(Some(Duration::from_millis(250)))
		.map_err(|e| prefix_err("set_read_timeout failed", &e))?;
	stream
		.set_write_timeout(Some(Duration::from_secs(5)))
		.map_err(|e| prefix_err("set_write_timeout failed", &e))?;

	let mut key_raw = [0u8; 16];
	getrandom::getrandom(&mut key_raw).map_err(|e| prefix_err("getrandom failed", &e))?;
	let key_b64 = base64::engine::general_purpose::STANDARD.encode(key_raw);

	let handshake = format!(
		"GET {} HTTP/1.1\r\n\
		Host: {}:{}\r\n\
		Upgrade: websocket\r\n\
		Connection: Upgrade\r\n\
		Sec-WebSocket-Key: {}\r\n\
		Sec-WebSocket-Version: 13\r\n\r\n",
		opts.path, opts.host, opts.port, key_b64
	);
	stream
		.write_all(handshake.as_bytes())
		.map_err(|e| prefix_err("handshake write failed", &e))?;
	stream
		.flush()
		.map_err(|e| prefix_err("handshake flush failed", &e))?;

	let mut rx: Vec<u8> = Vec::with_capacity(65536);
	let mut tmp = [0u8; 65536];
	let mut upgraded = false;
	let mut frames: Vec<FrameSummary> = Vec::new();

	loop {
		if Instant::now() >= deadline {
			let err_json = serde_json::json!({
				"ok": false,
				"error": "timeout",
				"frames": frames,
			});
			return Err(err_json.to_string());
		}

		match stream.read(&mut tmp) {
			Ok(0) => {
				if frames.len() >= opts.expect {
					break;
				}
				return Err("connection closed before expected frames arrived".to_string());
			}
			Ok(n) => {
				rx.extend_from_slice(&tmp[..n]);
				if upgraded && rx.len() > MAX_WS_RX_BYTES {
					return Err("websocket receive buffer exceeds limit".to_string());
				}
			}
			Err(e)
				if e.kind() == io::ErrorKind::WouldBlock
					|| e.kind() == io::ErrorKind::TimedOut =>
			{
				continue;
			}
			Err(e) => return Err(prefix_err("socket read failed", &e)),
		}

		if !upgraded {
			if let Some(idx) = find_header_end(&rx) {
				let hdr = String::from_utf8_lossy(&rx[..idx]).into_owned();
				let status_line = hdr.lines().next().unwrap_or("");
				if !status_line.contains(" 101") {
					let mut msg = String::with_capacity(18 + hdr.len());
					msg.push_str("Handshake failed: ");
					msg.push_str(&hdr);
					return Err(msg);
				}
				rx.drain(..idx + 4);
				upgraded = true;
			} else if rx.len() > MAX_WS_HANDSHAKE_BYTES {
				return Err("websocket handshake header exceeds 64 KiB limit".to_string());
			} else {
				continue;
			}
		}

		while let Some((ws_frame, total)) = ws_parse_frame(&rx)? {
			rx.drain(..total);
			let op = ws_frame.opcode;
			let body = ws_frame.payload;

			if op == 0x08 {
				let _ = ws_send_frame(&mut stream, 0x08, &[0x03, 0xe8]);
				return Ok(ClientResult {
					ok: frames.len() >= opts.expect,
					frame_count: frames.len(),
					frames,
				});
			}
			if op == 0x09 {
				let _ = ws_send_frame(&mut stream, 0x0a, &body);
				continue;
			}
			if op == 0x02 && is_wire_frame(&body) {
				let msg = decode_wire_message(&body)?;
				if msg.opcode != WIRE_OP_CUSTOM {
					continue;
				}
				let Some(obj) = msg.payload.as_object() else {
					continue;
				};
				if obj.get("kind").and_then(|v| v.as_str()) != Some("PAINT_FRAME") {
					continue;
				}

				let frame_id = obj.get("frameId").and_then(|v| v.as_i32()).unwrap_or(0);
				let width = obj.get("width").and_then(|v| v.as_i32()).unwrap_or(0).max(0) as u32;
				let height = obj.get("height").and_then(|v| v.as_i32()).unwrap_or(0).max(0) as u32;
				let stride = obj
					.get("stride")
					.and_then(|v| v.as_i32())
					.map(|v| v.max(0) as u32)
					.unwrap_or_else(|| width.saturating_mul(4));
				let format = obj
					.get("format")
					.and_then(|v| v.as_str())
					.unwrap_or("rgba8")
					.to_string();
				let full = obj.get("full").and_then(|v| v.as_bool()).unwrap_or(true);
				let codec = obj
					.get("codec")
					.and_then(|v| v.as_str())
					.unwrap_or("raw")
					.to_string();
				let dirty_bytes = obj.get("dirty").and_then(|v| v.as_bytes()).unwrap_or(&[]);
				let dirty_rects = parse_dirty_rects(dirty_bytes);
				let data = obj
					.get("data")
					.and_then(|v| v.as_bytes())
					.ok_or_else(|| "PAINT_FRAME missing data bytes".to_string())?;

				// Determine target PNG dimensions from dirty[0] when partial, or full width/height.
				let (png_w, png_h) = if !full && !dirty_rects.is_empty() {
					let r = dirty_rects[0];
					if r.w > 0 && r.h > 0 {
						(r.w as u32, r.h as u32)
					} else {
						(width, height)
					}
				} else {
					(width, height)
				};

				let png_bytes = match codec.as_str() {
					"png" => data.to_vec(),
					"zlib" => {
						let raw = inflate_zlib(data)?;
						encode_png_rgba(png_w, png_h, &raw)?
					}
					"raw" => encode_png_rgba(png_w, png_h, data)?,
					other => {
						let mut msg = String::with_capacity(31 + other.len());
						msg.push_str("unsupported PAINT_FRAME codec: ");
						msg.push_str(other);
						return Err(msg);
					}
				};

				fs::create_dir_all(&opts.out_dir)
					.map_err(|e| path_err("create_dir_all", &opts.out_dir, &e))?;
				let mut fname = String::with_capacity(opts.prefix.len() + 25);
				fname.push_str(&opts.prefix);
				fname.push('-');
				{
					let mut v = frame_id as u64;
					if v == 0 {
						fname.push('0');
					} else {
						let mut buf = [0u8; 20];
						let mut i = 20usize;
						while v > 0 {
							i -= 1;
							buf[i] = b'0' + (v % 10) as u8;
							v /= 10;
						}
						// SAFETY: buf[i..20] contains only ASCII digits.
						fname.push_str(unsafe { std::str::from_utf8_unchecked(&buf[i..20]) });
					}
				}
				fname.push_str(".png");
				let out_path = opts.out_dir.join(fname);
				fs::write(&out_path, &png_bytes)
					.map_err(|e| path_err("write", &out_path, &e))?;

				frames.push(FrameSummary {
					frame_id,
					width,
					height,
					stride,
					format,
					codec,
					full,
					dirty_rects,
					wire_bytes: body.len(),
					payload_bytes: data.len(),
					png_path: out_path.to_string_lossy().into_owned(),
				});

				if frames.len() == 1 && opts.send_scroll {
					ws_send_text(&mut stream, r#"{"cmd":"scroll","y":260}"#)
						.map_err(|e| prefix_err("send scroll failed", &e))?;
				} else if frames.len() == 2 && opts.send_mutate {
					ws_send_text(&mut stream, r#"{"cmd":"mutate"}"#)
						.map_err(|e| prefix_err("send mutate failed", &e))?;
				} else if frames.len() >= opts.expect {
					let _ = ws_send_frame(&mut stream, 0x08, &[0x03, 0xe8]);
					return Ok(ClientResult {
						ok: true,
						frame_count: frames.len(),
						frames,
					});
				}
			}
		}
	}

	Ok(ClientResult {
		ok: frames.len() >= opts.expect,
		frame_count: frames.len(),
		frames,
	})
}

fn main() -> ExitCode {
	let opts = match parse_args() {
		Ok(ParseOutcome::Help) => {
			print_help();
			return ExitCode::SUCCESS;
		}
		Ok(ParseOutcome::Version) => {
			println!("sr-client {}", env!("CARGO_PKG_VERSION"));
			return ExitCode::SUCCESS;
		}
		Ok(ParseOutcome::Run(o)) => o,
		Err(e) => {
			eprintln!("Error: {e}");
			return ExitCode::from(2);
		}
	};

	match run(&opts) {
		Ok(res) => match serde_json::to_string_pretty(&res) {
			Ok(s) => {
				println!("{s}");
				if res.ok {
					ExitCode::SUCCESS
				} else {
					ExitCode::from(1)
				}
			}
			Err(e) => {
				eprintln!("Error: serialize output failed: {e}");
				ExitCode::from(1)
			}
		},
		Err(e) => {
			eprintln!("{e}");
			ExitCode::from(1)
		}
	}
}
