//! `node:fs` implementation backed by real `std::fs` calls and an open-fd table.

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;

use crate::value::JsVal;

static FD_TABLE: OnceLock<Mutex<(i32, HashMap<i32, File>)>> = OnceLock::new();

fn fd_table() -> &'static Mutex<(i32, HashMap<i32, File>)> {
	FD_TABLE.get_or_init(|| Mutex::new((3, HashMap::new())))
}

fn meta_to_stats(meta: &fs::Metadata) -> JsVal {
	let mtime_ms = meta
		.modified()
		.ok()
		.and_then(|t| t.duration_since(UNIX_EPOCH).ok())
		.map(|d| d.as_secs_f64() * 1000.0)
		.unwrap_or(0.0);
	let ctime_ms = meta
		.created()
		.ok()
		.and_then(|t| t.duration_since(UNIX_EPOCH).ok())
		.map(|d| d.as_secs_f64() * 1000.0)
		.unwrap_or(mtime_ms);
	let atime_ms = meta
		.accessed()
		.ok()
		.and_then(|t| t.duration_since(UNIX_EPOCH).ok())
		.map(|d| d.as_secs_f64() * 1000.0)
		.unwrap_or(mtime_ms);
	let mut m = BTreeMap::new();
	m.insert("size".to_owned(), JsVal::Number(meta.len() as f64));
	m.insert("mtimeMs".to_owned(), JsVal::Number(mtime_ms));
	m.insert("ctimeMs".to_owned(), JsVal::Number(ctime_ms));
	m.insert("atimeMs".to_owned(), JsVal::Number(atime_ms));
	m.insert("_isFile".to_owned(), JsVal::Bool(meta.is_file()));
	m.insert("_isDirectory".to_owned(), JsVal::Bool(meta.is_dir()));
	m.insert("_isSymbolicLink".to_owned(), JsVal::Bool(meta.file_type().is_symlink()));
	#[cfg(unix)]
	{
		use std::os::unix::fs::MetadataExt;
		m.insert("mode".to_owned(), JsVal::Number(meta.mode() as f64));
		m.insert("uid".to_owned(), JsVal::Number(meta.uid() as f64));
		m.insert("gid".to_owned(), JsVal::Number(meta.gid() as f64));
		m.insert("ino".to_owned(), JsVal::Number(meta.ino() as f64));
		m.insert("dev".to_owned(), JsVal::Number(meta.dev() as f64));
		m.insert("nlink".to_owned(), JsVal::Number(meta.nlink() as f64));
	}
	JsVal::Object(m)
}

pub fn read_file_sync(path: &str, encoding: Option<&str>) -> Result<JsVal, String> {
	let bytes = fs::read(path).map_err(|e| path_err("ENOENT/IO reading", path, &e))?;
	match encoding {
		Some(enc) if !enc.is_empty() && enc != "null" && enc != "undefined" => {
			Ok(crate::node::buffer::decode_bytes(&bytes, enc))
		}
		_ => Ok(JsVal::Bytes(bytes)),
	}
}

pub fn write_file_sync(path: &str, data: &[u8]) -> Result<(), String> {
	fs::write(path, data).map_err(|e| path_err("IO writing", path, &e))
}

pub fn append_file_sync(path: &str, data: &[u8]) -> Result<(), String> {
	let mut f = OpenOptions::new()
		.create(true)
		.append(true)
		.open(path)
		.map_err(|e| path_err("IO appending", path, &e))?;
	f.write_all(data)
		.map_err(|e| path_err("IO writing", path, &e))
}

pub fn exists_sync(path: &str) -> bool {
	std::path::Path::new(path).exists()
}

pub fn stat_sync(path: &str) -> Result<JsVal, String> {
	let meta = fs::metadata(path).map_err(|e| path_err("stat", path, &e))?;
	Ok(meta_to_stats(&meta))
}

pub fn lstat_sync(path: &str) -> Result<JsVal, String> {
	let meta = fs::symlink_metadata(path).map_err(|e| path_err("lstat", path, &e))?;
	Ok(meta_to_stats(&meta))
}

pub fn readdir_sync(path: &str) -> Result<JsVal, String> {
	let rd = fs::read_dir(path).map_err(|e| path_err("readdir", path, &e))?;
	let mut names: Vec<String> = Vec::new();
	for entry in rd {
		let entry = entry.map_err(|e| path_err("readdir entry", path, &e))?;
		names.push(entry.file_name().to_string_lossy().into_owned());
	}
	names.sort();
	Ok(JsVal::Array(names.into_iter().map(JsVal::Str).collect()))
}

pub fn mkdir_sync(path: &str, recursive: bool) -> Result<(), String> {
	if recursive {
		fs::create_dir_all(path).map_err(|e| path_err("mkdir", path, &e))
	} else {
		fs::create_dir(path).map_err(|e| path_err("mkdir", path, &e))
	}
}

fn push_i32_dec(out: &mut String, n: i32) {
	if n < 0 {
		out.push('-');
	}
	let mut v = n.unsigned_abs();
	if v == 0 {
		out.push('0');
		return;
	}
	let mut buf = [0u8; 10];
	let mut i = 10usize;
	while v > 0 {
		i -= 1;
		buf[i] = b'0' + (v % 10) as u8;
		v /= 10;
	}
	// SAFETY: buf[i..10] contains only ASCII digits.
	out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[i..10]) });
}

fn ebadf_err(op: &str, fd: i32) -> String {
	let mut msg = String::with_capacity(36 + op.len() + 11);
	msg.push_str("Error: EBADF: bad file descriptor, ");
	msg.push_str(op);
	msg.push(' ');
	push_i32_dec(&mut msg, fd);
	msg
}

fn enoent_err(op: &str, path: &str) -> String {
	let mut msg = String::with_capacity(45 + op.len() + path.len());
	msg.push_str("Error: ENOENT: no such file or directory, ");
	msg.push_str(op);
	msg.push_str(" '");
	msg.push_str(path);
	msg.push('\'');
	msg
}

fn path_err(op: &str, path: &str, e: &std::io::Error) -> String {
	let es = e.to_string();
	let mut msg = String::with_capacity(12 + op.len() + path.len() + es.len());
	msg.push_str("Error: ");
	msg.push_str(op);
	msg.push_str(" '");
	msg.push_str(path);
	msg.push_str("': ");
	msg.push_str(&es);
	msg
}

pub fn rm_sync(path: &str, recursive: bool, force: bool) -> Result<(), String> {
	let p = std::path::Path::new(path);
	if !p.exists() {
		if force {
			return Ok(());
		}
		return Err(enoent_err("rm", path));
	}
	if p.is_dir() {
		if recursive {
			fs::remove_dir_all(p).map_err(|e| path_err("rm", path, &e))
		} else {
			fs::remove_dir(p).map_err(|e| path_err("rm", path, &e))
		}
	} else {
		fs::remove_file(p).map_err(|e| path_err("rm", path, &e))
	}
}

pub fn open_sync(path: &str, flags: &str) -> Result<i32, String> {
	let mut opts = OpenOptions::new();
	match flags {
		"r" => {
			opts.read(true);
		}
		"r+" => {
			opts.read(true).write(true);
		}
		"w" => {
			opts.write(true).create(true).truncate(true);
		}
		"w+" => {
			opts.read(true).write(true).create(true).truncate(true);
		}
		"a" => {
			opts.append(true).create(true);
		}
		"a+" => {
			opts.read(true).append(true).create(true);
		}
		"wx" => {
			opts.write(true).create_new(true);
		}
		_ => {
			opts.read(true);
		}
	}
	let file = opts.open(path).map_err(|e| path_err("open", path, &e))?;
	let mut tbl = fd_table().lock().map_err(|_| "fd table poisoned".to_owned())?;
	let fd = tbl.0;
	tbl.0 += 1;
	tbl.1.insert(fd, file);
	Ok(fd)
}

fn fd_io_err(op: &str, fd: i32, e: &dyn std::fmt::Display) -> String {
	use std::fmt::Write as _;
	let mut msg = String::with_capacity(13 + op.len() + 20 + 48);
	msg.push_str("Error: ");
	msg.push_str(op);
	msg.push_str(" fd ");
	let mut buf = [0u8; 20];
	let mut n = fd.unsigned_abs() as u64;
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
	if fd < 0 {
		pos -= 1;
		buf[pos] = b'-';
	}
	msg.push_str(std::str::from_utf8(&buf[pos..]).unwrap_or("0"));
	msg.push_str(": ");
	let _ = write!(msg, "{e}");
	msg
}

fn path_io_err(op: &str, path: &str, e: &dyn std::fmt::Display) -> String {
	use std::fmt::Write as _;
	let mut msg = String::with_capacity(12 + op.len() + path.len() + 48);
	msg.push_str("Error: ");
	msg.push_str(op);
	msg.push_str(" '");
	msg.push_str(path);
	msg.push_str("': ");
	let _ = write!(msg, "{e}");
	msg
}

fn two_path_io_err(op: &str, a: &str, b: &str, e: &dyn std::fmt::Display) -> String {
	use std::fmt::Write as _;
	let mut msg = String::with_capacity(18 + op.len() + a.len() + b.len() + 48);
	msg.push_str("Error: ");
	msg.push_str(op);
	msg.push_str(" '");
	msg.push_str(a);
	msg.push_str("' -> '");
	msg.push_str(b);
	msg.push_str("': ");
	let _ = write!(msg, "{e}");
	msg
}

pub fn read_sync(fd: i32, length: usize, position: Option<u64>) -> Result<JsVal, String> {
	let mut tbl = fd_table().lock().map_err(|_| "fd table poisoned".to_owned())?;
	let file = tbl
		.1
		.get_mut(&fd)
		.ok_or_else(|| ebadf_err("read", fd))?;
	if let Some(pos) = position {
		file.seek(SeekFrom::Start(pos))
			.map_err(|e| fd_io_err("seek", fd, &e))?;
	}
	let mut buf = vec![0u8; length];
	let n = file.read(&mut buf).map_err(|e| fd_io_err("read", fd, &e))?;
	buf.truncate(n);
	Ok(JsVal::obj_from_pairs([
		("bytesRead", JsVal::Number(n as f64)),
		("buffer", JsVal::Bytes(buf)),
	]))
}

pub fn write_sync(fd: i32, data: &[u8], position: Option<u64>) -> Result<usize, String> {
	let mut tbl = fd_table().lock().map_err(|_| "fd table poisoned".to_owned())?;
	let file = tbl
		.1
		.get_mut(&fd)
		.ok_or_else(|| ebadf_err("write", fd))?;
	if let Some(pos) = position {
		file.seek(SeekFrom::Start(pos))
			.map_err(|e| fd_io_err("seek", fd, &e))?;
	}
	file.write(data).map_err(|e| fd_io_err("write", fd, &e))
}

pub fn close_sync(fd: i32) -> Result<(), String> {
	let mut tbl = fd_table().lock().map_err(|_| "fd table poisoned".to_owned())?;
	if tbl.1.remove(&fd).is_some() {
		Ok(())
	} else {
		Err(ebadf_err("close", fd))
	}
}

pub fn readdir_with_types(path: &str) -> Result<JsVal, String> {
	let rd = fs::read_dir(path).map_err(|e| path_io_err("readdir", path, &e))?;
	let mut entries = Vec::new();
	for entry in rd {
		let entry = entry.map_err(|e| path_io_err("readdir entry", path, &e))?;
		let ft = entry.file_type().map_err(|e| path_io_err("file_type", path, &e))?;
		entries.push(JsVal::obj_from_pairs([
			("name", JsVal::Str(entry.file_name().to_string_lossy().into_owned())),
			("_isFile", JsVal::Bool(ft.is_file())),
			("_isDirectory", JsVal::Bool(ft.is_dir())),
			("_isSymbolicLink", JsVal::Bool(ft.is_symlink())),
		]));
	}
	let entry_name = |v: &JsVal| -> &str {
		match v {
			JsVal::Object(m) => match m.get("name") {
				Some(JsVal::Str(s)) => s.as_str(),
				_ => "",
			},
			_ => "",
		}
	};
	entries.sort_by(|a, b| entry_name(a).cmp(entry_name(b)));
	Ok(JsVal::Array(entries))
}

pub fn create_read_stream(path: &str, chunk_size: usize) -> Result<JsVal, String> {
	let fd = open_sync(path, "r")?;
	Ok(JsVal::obj_from_pairs([
		("__fd", JsVal::Number(fd as f64)),
		("path", JsVal::Str(path.to_owned())),
		("highWaterMark", JsVal::Number(chunk_size.max(1) as f64)),
	]))
}

pub fn create_write_stream(path: &str) -> Result<JsVal, String> {
	let fd = open_sync(path, "w")?;
	Ok(JsVal::obj_from_pairs([
		("__fd", JsVal::Number(fd as f64)),
		("path", JsVal::Str(path.to_owned())),
	]))
}

pub fn pipe_stream(src_path: &str, dst_path: &str, chunk_size: usize) -> Result<usize, String> {
	let mut src = File::open(src_path).map_err(|e| path_io_err("pipe open src", src_path, &e))?;
	let mut dst = File::create(dst_path).map_err(|e| path_io_err("pipe create dst", dst_path, &e))?;
	let mut buf = vec![0u8; chunk_size.max(4096)];
	let mut total = 0usize;
	loop {
		let n = src.read(&mut buf).map_err(|e| path_io_err("pipe read", src_path, &e))?;
		if n == 0 {
			break;
		}
		dst.write_all(&buf[..n]).map_err(|e| path_io_err("pipe write", dst_path, &e))?;
		total += n;
	}
	Ok(total)
}

pub fn watch_poll_once(path: &str, prev_mtime_ms: f64) -> JsVal {
	match stat_sync(path) {
		Ok(st) => {
			let cur = st.get("mtimeMs").as_f64();
			JsVal::obj_from_pairs([
				("changed", JsVal::Bool((cur - prev_mtime_ms).abs() > f64::EPSILON)),
				("mtimeMs", JsVal::Number(cur)),
			])
		}
		Err(_) => JsVal::obj_from_pairs([
			("changed", JsVal::Bool(false)),
			("mtimeMs", JsVal::Number(prev_mtime_ms)),
		]),
	}
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"createReadStream" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let hwm = args
				.get(1)
				.and_then(JsVal::as_object)
				.and_then(|m| m.get("highWaterMark"))
				.map(|v| v.as_i64().max(1) as usize)
				.unwrap_or(65_536);
			create_read_stream(&p, hwm)
		}
		"createWriteStream" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			create_write_stream(&p)
		}
		"pipeStream" => {
			let src = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let dst = args.get(1).map(JsVal::as_str_lossy).unwrap_or_default();
			let n = pipe_stream(&src, &dst, 65_536)?;
			Ok(JsVal::Number(n as f64))
		}
		"watchPoll" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let prev = args.get(1).map(JsVal::as_f64).unwrap_or(0.0);
			Ok(watch_poll_once(&p, prev))
		}
		"readdirWithFileTypes" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			readdir_with_types(&p)
		}
		"readFileSync" | "readFile" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let enc = args.get(1).and_then(|v| match v {
				JsVal::Str(s) => Some(s.clone()),
				JsVal::Object(m) => m.get("encoding").map(JsVal::as_str_lossy),
				_ => None,
			});
			read_file_sync(&p, enc.as_deref())
		}
		"writeFileSync" | "writeFile" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let data = args.get(1).map(JsVal::borrow_bytes).unwrap_or_default();
			write_file_sync(&p, &data)?;
			Ok(JsVal::Undefined)
		}
		"appendFileSync" | "appendFile" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let data = args.get(1).map(JsVal::borrow_bytes).unwrap_or_default();
			append_file_sync(&p, &data)?;
			Ok(JsVal::Undefined)
		}
		"existsSync" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			Ok(JsVal::Bool(exists_sync(&p)))
		}
		"statSync" | "stat" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			stat_sync(&p)
		}
		"lstatSync" | "lstat" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			lstat_sync(&p)
		}
		"readdirSync" | "readdir" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let with_types = args
				.get(1)
				.and_then(JsVal::as_object)
				.and_then(|m| m.get("withFileTypes"))
				.is_some_and(JsVal::is_truthy);
			if with_types {
				readdir_with_types(&p)
			} else {
				readdir_sync(&p)
			}
		}
		"mkdirSync" | "mkdir" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let recursive = args
				.get(1)
				.map(|v| match v {
					JsVal::Bool(b) => *b,
					JsVal::Object(m) => m.get("recursive").is_some_and(JsVal::is_truthy),
					_ => false,
				})
				.unwrap_or(false);
			mkdir_sync(&p, recursive)?;
			Ok(JsVal::Undefined)
		}
		"rmSync" | "rm" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let recursive = args
				.get(1)
				.and_then(JsVal::as_object)
				.and_then(|m| m.get("recursive"))
				.is_some_and(JsVal::is_truthy);
			let force = args
				.get(1)
				.and_then(JsVal::as_object)
				.and_then(|m| m.get("force"))
				.is_some_and(JsVal::is_truthy);
			rm_sync(&p, recursive, force)?;
			Ok(JsVal::Undefined)
		}
		"rmdirSync" | "rmdir" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			fs::remove_dir(&p).map_err(|e| path_io_err("rmdir", &p, &e))?;
			Ok(JsVal::Undefined)
		}
		"unlinkSync" | "unlink" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			fs::remove_file(&p).map_err(|e| path_io_err("unlink", &p, &e))?;
			Ok(JsVal::Undefined)
		}
		"renameSync" | "rename" => {
			let old_p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let new_p = args.get(1).map(JsVal::as_str_lossy).unwrap_or_default();
			fs::rename(&old_p, &new_p).map_err(|e| two_path_io_err("rename", &old_p, &new_p, &e))?;
			Ok(JsVal::Undefined)
		}
		"copyFileSync" | "copyFile" => {
			let src = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let dst = args.get(1).map(JsVal::as_str_lossy).unwrap_or_default();
			fs::copy(&src, &dst).map_err(|e| two_path_io_err("copyFile", &src, &dst, &e))?;
			Ok(JsVal::Undefined)
		}
		"realpathSync" | "realpath" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let rp = fs::canonicalize(&p).map_err(|e| path_io_err("realpath", &p, &e))?;
			Ok(JsVal::Str(rp.to_string_lossy().into_owned()))
		}
		"accessSync" | "access" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			if exists_sync(&p) {
				Ok(JsVal::Undefined)
			} else {
				Err(enoent_err("access", &p))
			}
		}
		"openSync" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let flags = args.get(1).map(JsVal::as_str_lossy).unwrap_or_else(|| "r".to_owned());
			Ok(JsVal::Number(open_sync(&p, &flags)? as f64))
		}
		"readSync" => {
			let fd = args.first().map(JsVal::as_i64).unwrap_or(-1) as i32;
			let len = args.get(1).map(|v| v.as_i64().max(0) as usize).unwrap_or(0);
			let pos = args.get(2).and_then(|v| match v {
				JsVal::Number(n) if *n >= 0.0 => Some(*n as u64),
				_ => None,
			});
			read_sync(fd, len, pos)
		}
		"writeSync" => {
			let fd = args.first().map(JsVal::as_i64).unwrap_or(-1) as i32;
			let data = args.get(1).map(JsVal::borrow_bytes).unwrap_or_default();
			let pos = args.get(2).and_then(|v| match v {
				JsVal::Number(n) if *n >= 0.0 => Some(*n as u64),
				_ => None,
			});
			Ok(JsVal::Number(write_sync(fd, &data, pos)? as f64))
		}
		"closeSync" => {
			let fd = args.first().map(JsVal::as_i64).unwrap_or(-1) as i32;
			close_sync(fd)?;
			Ok(JsVal::Undefined)
		}
		other => Err(super::method_not_a_function("fs", other)),
	}
}
