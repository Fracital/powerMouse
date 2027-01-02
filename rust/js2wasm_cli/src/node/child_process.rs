//! `node:child_process` implementation backed by real `std::process::Command`
//! with both sync (`spawnSync`, `execSync`, `execFileSync`) and streaming async
//! handle (`spawn`, `readStdout`, `readStderr`, `wait`) APIs.

use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, OnceLock};

use crate::value::JsVal;

#[derive(Default)]
struct ChildStore {
	next_id: u64,
	children: HashMap<u64, Child>,
}

static STORE: OnceLock<Mutex<ChildStore>> = OnceLock::new();

fn store() -> &'static Mutex<ChildStore> {
	STORE.get_or_init(|| Mutex::new(ChildStore::default()))
}

pub fn spawn_handle(
	cmd: &str,
	args: &[String],
	shell: bool,
	cwd: Option<&str>,
) -> Result<(u64, u32), String> {
	let mut command = if shell {
		let mut c = Command::new("/bin/sh");
		let full = if args.is_empty() {
			cmd.to_owned()
		} else {
			let cap = cmd.len() + args.iter().map(|a| a.len() + 1).sum::<usize>();
			let mut out = String::with_capacity(cap);
			out.push_str(cmd);
			for a in args {
				out.push(' ');
				out.push_str(a);
			}
			out
		};
		c.arg("-c").arg(full);
		c
	} else {
		let mut c = Command::new(cmd);
		c.args(args);
		c
	};
	if let Some(dir) = cwd {
		if !dir.is_empty() {
			command.current_dir(dir);
		}
	}
	command
		.stdin(Stdio::piped())
		.stdout(Stdio::piped())
		.stderr(Stdio::piped());
	let child = command
		.spawn()
		.map_err(|e| spawn_cmd_err(cmd, &e))?;
	let pid = child.id();
	let mut s = store().lock().unwrap();
	s.next_id += 1;
	let id = s.next_id;
	s.children.insert(id, child);
	Ok((id, pid))
}

fn invalid_child_handle(id: u64) -> String {
	let mut msg = String::with_capacity(48);
	msg.push_str("Error: invalid child handle ");
	let mut buf = [0u8; 20];
	let mut i = buf.len();
	let mut v = id;
	if v == 0 {
		i -= 1;
		buf[i] = b'0';
	} else {
		while v > 0 {
			i -= 1;
			buf[i] = b'0' + (v % 10) as u8;
			v /= 10;
		}
	}
	msg.push_str(std::str::from_utf8(&buf[i..]).unwrap());
	msg
}

fn spawn_cmd_err(cmd: &str, e: &std::io::Error) -> String {
	let es = e.to_string();
	let mut msg = String::with_capacity(15 + cmd.len() + es.len());
	msg.push_str("Error: spawn ");
	msg.push_str(cmd);
	msg.push_str(": ");
	msg.push_str(&es);
	msg
}

pub fn read_child_stdout(id: u64) -> Result<Vec<u8>, String> {
	let mut s = store().lock().unwrap();
	let child = s
		.children
		.get_mut(&id)
		.ok_or_else(|| invalid_child_handle(id))?;
	let mut out = Vec::new();
	if let Some(ref mut stdout) = child.stdout {
		stdout.read_to_end(&mut out).map_err(|e| {
			let es = e.to_string();
			let mut msg = String::with_capacity(20 + es.len());
			msg.push_str("Error: read stdout: ");
			msg.push_str(&es);
			msg
		})?;
	}
	Ok(out)
}

pub fn wait_child(id: u64) -> Result<i32, String> {
	let mut child = {
		let mut s = store().lock().unwrap();
		s.children
			.remove(&id)
			.ok_or_else(|| invalid_child_handle(id))?
	};
	let status = child.wait().map_err(|e| {
		let es = e.to_string();
		let mut msg = String::with_capacity(13 + es.len());
		msg.push_str("Error: wait: ");
		msg.push_str(&es);
		msg
	})?;
	Ok(status.code().unwrap_or(-1))
}

pub fn spawn_sync(
	cmd: &str,
	args: &[String],
	shell: bool,
	cwd: Option<&str>,
	input: Option<&[u8]>,
	encoding: Option<&str>,
) -> Result<JsVal, String> {
	let mut command = if shell {
		let mut c = Command::new("/bin/sh");
		let full = if args.is_empty() {
			cmd.to_owned()
		} else {
			let cap = cmd.len() + args.iter().map(|a| a.len() + 1).sum::<usize>();
			let mut out = String::with_capacity(cap);
			out.push_str(cmd);
			for a in args {
				out.push(' ');
				out.push_str(a);
			}
			out
		};
		c.arg("-c").arg(full);
		c
	} else {
		let mut c = Command::new(cmd);
		c.args(args);
		c
	};

	if let Some(dir) = cwd {
		if !dir.is_empty() {
			command.current_dir(dir);
		}
	}

	command.stdout(Stdio::piped()).stderr(Stdio::piped());
	if input.is_some() {
		command.stdin(Stdio::piped());
	}

	let output = if let Some(stdin_bytes) = input {
		let mut child = command.spawn().map_err(|e| {
			let es = e.to_string();
			let mut msg = String::with_capacity(29 + cmd.len() + es.len());
			msg.push_str("Error: spawn ");
			msg.push_str(cmd);
			msg.push_str(" ENOENT/failed: ");
			msg.push_str(&es);
			msg
		})?;
		if let Some(mut stdin) = child.stdin.take() {
			use std::io::Write;
			let _ = stdin.write_all(stdin_bytes);
		}
		child.wait_with_output().map_err(|e| {
			let es = e.to_string();
			let mut msg = String::with_capacity(26 + cmd.len() + es.len());
			msg.push_str("Error: wait_with_output ");
			msg.push_str(cmd);
			msg.push_str(": ");
			msg.push_str(&es);
			msg
		})?
	} else {
		command
			.output()
			.map_err(|e| spawn_cmd_err(cmd, &e))?
	};

	let stdout = match encoding {
		Some(enc) if !enc.is_empty() && enc != "buffer" => {
			crate::node::buffer::decode_bytes(&output.stdout, enc)
		}
		_ => JsVal::Bytes(output.stdout),
	};
	let stderr = match encoding {
		Some(enc) if !enc.is_empty() && enc != "buffer" => {
			crate::node::buffer::decode_bytes(&output.stderr, enc)
		}
		_ => JsVal::Bytes(output.stderr),
	};
	let status = output.status.code().unwrap_or(-1);
	let mut m = BTreeMap::new();
	m.insert("status".to_owned(), JsVal::Number(status as f64));
	m.insert("stdout".to_owned(), stdout);
	m.insert("stderr".to_owned(), stderr);
	m.insert("pid".to_owned(), JsVal::Number(0.0));
	m.insert("signal".to_owned(), JsVal::Null);
	Ok(JsVal::Object(m))
}

fn command_failed_err(cmd: &str, status: i64) -> String {
	let mut msg = String::with_capacity(51 + cmd.len());
	msg.push_str("Error: Command failed: ");
	msg.push_str(cmd);
	msg.push_str(" (exit ");
	let mut buf = [0u8; 20];
	let mut i = buf.len();
	let mut u = status.unsigned_abs();
	if u == 0 {
		i -= 1;
		buf[i] = b'0';
	} else {
		while u > 0 {
			i -= 1;
			buf[i] = b'0' + (u % 10) as u8;
			u /= 10;
		}
		if status < 0 {
			i -= 1;
			buf[i] = b'-';
		}
	}
	msg.push_str(std::str::from_utf8(&buf[i..]).unwrap());
	msg.push(')');
	msg
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"spawn" => {
			let cmd = args.first().map(JsVal::borrow_str).unwrap_or_default();
			let cmd_args: Vec<String> = args
				.get(1)
				.and_then(JsVal::as_array)
				.map(|arr| arr.iter().map(JsVal::as_str_lossy).collect())
				.unwrap_or_default();
			let opts = args.get(2);
			let shell = opts
				.and_then(JsVal::as_object)
				.and_then(|m| m.get("shell"))
				.is_some_and(JsVal::is_truthy);
			let cwd = opts
				.and_then(JsVal::as_object)
				.and_then(|m| m.get("cwd"))
				.map(JsVal::borrow_str);
			let (id, pid) = spawn_handle(&cmd, &cmd_args, shell, cwd.as_deref())?;
			Ok(JsVal::obj_from_pairs([
				("__child_id", JsVal::Number(id as f64)),
				("pid", JsVal::Number(pid as f64)),
			]))
		}
		"readStdout" => {
			let id = args.first().map(|v| match v {
				JsVal::Number(n) => *n as u64,
				JsVal::Object(m) => m.get("__child_id").map(JsVal::as_i64).unwrap_or(0) as u64,
				_ => 0,
			}).unwrap_or(0);
			let bytes = read_child_stdout(id)?;
			Ok(JsVal::Bytes(bytes))
		}
		"wait" => {
			let id = args.first().map(|v| match v {
				JsVal::Number(n) => *n as u64,
				JsVal::Object(m) => m.get("__child_id").map(JsVal::as_i64).unwrap_or(0) as u64,
				_ => 0,
			}).unwrap_or(0);
			Ok(JsVal::Number(wait_child(id)? as f64))
		}
		"spawnSync" | "execFileSync" => {
			let cmd = args.first().map(JsVal::borrow_str).unwrap_or_default();
			let cmd_args: Vec<String> = args
				.get(1)
				.and_then(JsVal::as_array)
				.map(|arr| arr.iter().map(JsVal::as_str_lossy).collect())
				.unwrap_or_default();
			let opts = args.get(2);
			let shell = opts
				.and_then(JsVal::as_object)
				.and_then(|m| m.get("shell"))
				.is_some_and(JsVal::is_truthy);
			let cwd = opts
				.and_then(JsVal::as_object)
				.and_then(|m| m.get("cwd"))
				.map(JsVal::borrow_str);
			let enc = opts
				.and_then(JsVal::as_object)
				.and_then(|m| m.get("encoding"))
				.map(JsVal::borrow_str);
			let input = opts
				.and_then(JsVal::as_object)
				.and_then(|m| m.get("input"))
				.map(JsVal::borrow_bytes);
			let res = spawn_sync(&cmd, &cmd_args, shell, cwd.as_deref(), input.as_deref(), enc.as_deref())?;
			if method == "execFileSync" {
				match res {
					JsVal::Object(mut m) => {
						let status = m.get("status").map(JsVal::as_i64).unwrap_or(0);
						if status != 0 {
							return Err(command_failed_err(&cmd, status));
						}
						Ok(m.remove("stdout").unwrap_or(JsVal::Undefined))
					}
					_ => Ok(JsVal::Undefined),
				}
			} else {
				Ok(res)
			}
		}
		"execSync" | "exec" => {
			let cmd = args.first().map(JsVal::borrow_str).unwrap_or_default();
			let opts = args.get(1);
			let cwd = opts
				.and_then(JsVal::as_object)
				.and_then(|m| m.get("cwd"))
				.map(JsVal::borrow_str);
			let enc = opts
				.and_then(JsVal::as_object)
				.and_then(|m| m.get("encoding"))
				.map(JsVal::borrow_str);
			let res = spawn_sync(&cmd, &[], true, cwd.as_deref(), None, enc.as_deref())?;
			match res {
				JsVal::Object(mut m) => {
					let status = m.get("status").map(JsVal::as_i64).unwrap_or(0);
					if status != 0 {
						return Err(command_failed_err(&cmd, status));
					}
					Ok(m.remove("stdout").unwrap_or(JsVal::Undefined))
				}
				_ => Ok(JsVal::Undefined),
			}
		}
		other => Err(super::method_not_a_function("child_process", other)),
	}
}
