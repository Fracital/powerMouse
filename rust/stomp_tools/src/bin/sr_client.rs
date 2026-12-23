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
	DirtyRect, WIRE_HEADER_BYTES, WIRE_MAGIC_0, WIRE_MAGIC_1, WIRE_OP_CUSTOM, WIRE_VERSION,
	decode_wire_message, encode_png_rgba, inflate_zlib, parse_dirty_rects,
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
				.ok_or_else(|| format!("missing value for {flag}"))
		};
		match a {
			"--help" | "-h" => return Ok(ParseOutcome::Help),
			"--version" | "-v" => return Ok(ParseOutcome::Version),
			"--host" => opts.host = next_val(&mut i, "--host")?,
			"--port" => {
				let v = next_val(&mut i, "--port")?;
				opts.port = v
					.parse::<u16>()
					.map_err(|_| format!("invalid --port value: {v}"))?;
			}
			"--path" => opts.path = next_val(&mut i, "--path")?,
			"--out-dir" => opts.out_dir = PathBuf::from(next_val(&mut i, "--out-dir")?),
			"--prefix" => opts.prefix = next_val(&mut i, "--prefix")?,
			"--expect" => {
				let v = next_val(&mut i, "--expect")?;
				opts.expect = v
					.parse::<usize>()
					.map_err(|_| format!("invalid --expect value: {v}"))?;
			}
			"--timeout-ms" => {
				let v = next_val(&mut i, "--timeout-ms")?;
				opts.timeout_ms = v
					.parse::<u64>()
					.map_err(|_| format!("invalid --timeout-ms value: {v}"))?;
			}
			"--scroll" => opts.send_scroll = true,
			"--mutate" => opts.send_mutate = true,
			other => return Err(format!("unknown argument: {other}")),
		}
		i += 1;
	}
	Ok(ParseOutcome::Run(opts))
}

fn ws_send_frame(stream: &mut TcpStream, opcode: u8, payload: &[u8]) -> io::Result<()> {
	let mut mask = [0u8; 4];
	getrandom::getrandom(&mut mask).map_err(|e| io::Error::other(e.to_string()))?;

	let mut frame = Vec::with_capacity(14 + payload.len());
	frame.push(0x80 | (opcode & 0x0f));
	if payload.len() < 126 {
		frame.push(0x80 | (payload.len() as u8));
	} else if payload.len() <= 0xffff {
		frame.push(0x80 | 126);
		frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
	} else {
		frame.push(0x80 | 127);
		frame.extend_from_slice(&(payload.len() as u64).to_be_bytes());
	}
	frame.extend_from_slice(&mask);
	for (idx, &b) in payload.iter().enumerate() {
		frame.push(b ^ mask[idx & 3]);
	}
	stream.write_all(&frame)?;
	stream.flush()
}

fn ws_send_text(stream: &mut TcpStream, text: &str) -> io::Result<()> {
	ws_send_frame(stream, 0x01, text.as_bytes())
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
	buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn run(opts: &Opts) -> Result<ClientResult, String> {
	let deadline = Instant::now() + Duration::from_millis(opts.timeout_ms);
	let addr = (opts.host.as_str(), opts.port)
		.to_socket_addrs()
		.map_err(|e| format!("resolve {}:{} failed: {e}", opts.host, opts.port))?
		.next()
		.ok_or_else(|| format!("no address for {}:{}", opts.host, opts.port))?;

	let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(opts.timeout_ms))
		.map_err(|e| format!("connect {}:{} failed: {e}", opts.host, opts.port))?;
	stream
		.set_read_timeout(Some(Duration::from_millis(250)))
		.map_err(|e| format!("set_read_timeout failed: {e}"))?;
	stream
		.set_write_timeout(Some(Duration::from_secs(5)))
		.map_err(|e| format!("set_write_timeout failed: {e}"))?;

	let mut key_raw = [0u8; 16];
	getrandom::getrandom(&mut key_raw).map_err(|e| format!("getrandom failed: {e}"))?;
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
		.map_err(|e| format!("handshake write failed: {e}"))?;
	stream
		.flush()
		.map_err(|e| format!("handshake flush failed: {e}"))?;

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
			Ok(n) => rx.extend_from_slice(&tmp[..n]),
			Err(e)
				if e.kind() == io::ErrorKind::WouldBlock
					|| e.kind() == io::ErrorKind::TimedOut =>
			{
				continue;
			}
			Err(e) => return Err(format!("socket read failed: {e}")),
		}

		if !upgraded {
			if let Some(idx) = find_header_end(&rx) {
				let hdr = String::from_utf8_lossy(&rx[..idx]).into_owned();
				if !hdr.contains("101") {
					return Err(format!("Handshake failed: {hdr}"));
				}
				rx.drain(..idx + 4);
				upgraded = true;
			} else {
				continue;
			}
		}

		while rx.len() >= 2 {
			let op = rx[0] & 0x0f;
			let masked = (rx[1] & 0x80) != 0;
			let mut plen = (rx[1] & 0x7f) as usize;
			let mut off = 2usize;

			if plen == 126 {
				if rx.len() < 4 {
					break;
				}
				plen = u16::from_be_bytes([rx[2], rx[3]]) as usize;
				off = 4;
			} else if plen == 127 {
				if rx.len() < 10 {
					break;
				}
				let mut arr = [0u8; 8];
				arr.copy_from_slice(&rx[2..10]);
				plen = u64::from_be_bytes(arr) as usize;
				off = 10;
			}

			let mask_len = if masked { 4 } else { 0 };
			let total = off + mask_len + plen;
			if rx.len() < total {
				break;
			}

			let mut body = rx[off + mask_len..total].to_vec();
			if masked {
				let m = &rx[off..off + 4];
				for (idx, b) in body.iter_mut().enumerate() {
					*b ^= m[idx & 3];
				}
			}
			rx.drain(..total);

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
			if op == 0x02
				&& body.len() >= WIRE_HEADER_BYTES
				&& body[0] == WIRE_MAGIC_0
				&& body[1] == WIRE_MAGIC_1
				&& body[2] == WIRE_VERSION
			{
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
				let width = obj.get("width").and_then(|v| v.as_i32()).unwrap_or(0) as u32;
				let height = obj.get("height").and_then(|v| v.as_i32()).unwrap_or(0) as u32;
				let stride = obj
					.get("stride")
					.and_then(|v| v.as_i32())
					.map(|v| v as u32)
					.unwrap_or(width * 4);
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
					other => return Err(format!("unsupported PAINT_FRAME codec: {other}")),
				};

				fs::create_dir_all(&opts.out_dir)
					.map_err(|e| format!("create_dir_all {:?} failed: {e}", opts.out_dir))?;
				let out_path = opts
					.out_dir
					.join(format!("{}-{}.png", opts.prefix, frame_id));
				fs::write(&out_path, &png_bytes)
					.map_err(|e| format!("write {:?} failed: {e}", out_path))?;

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
						.map_err(|e| format!("send scroll failed: {e}"))?;
				} else if frames.len() == 2 && opts.send_mutate {
					ws_send_text(&mut stream, r#"{"cmd":"mutate"}"#)
						.map_err(|e| format!("send mutate failed: {e}"))?;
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
