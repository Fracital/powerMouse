//! `node:worker_threads` implementation using real OS threads (`std::thread`)
//! and `std::sync::mpsc` message channels backed by isolated `js2wasm` sessions.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock, mpsc};
use std::thread;

use crate::session::Session;
use crate::value::JsVal;

struct PortHandle {
	tx: mpsc::Sender<JsVal>,
	rx: mpsc::Receiver<JsVal>,
}

#[derive(Default)]
struct WorkerStore {
	next_id: u64,
	ports: HashMap<u64, PortHandle>,
	threads: HashMap<u64, thread::JoinHandle<Result<JsVal, String>>>,
}

static STORE: OnceLock<Mutex<WorkerStore>> = OnceLock::new();

fn store() -> &'static Mutex<WorkerStore> {
	STORE.get_or_init(|| Mutex::new(WorkerStore::default()))
}

pub fn create_channel() -> (u64, u64) {
	let (tx1, rx1) = mpsc::channel();
	let (tx2, rx2) = mpsc::channel();
	let mut s = store().lock().unwrap();
	s.next_id += 1;
	let p1 = s.next_id;
	s.next_id += 1;
	let p2 = s.next_id;
	s.ports.insert(p1, PortHandle { tx: tx1, rx: rx2 });
	s.ports.insert(p2, PortHandle { tx: tx2, rx: rx1 });
	(p1, p2)
}

fn fmt_worker_name(buf: &mut [u8; 30], mut id: u64) -> &str {
	buf[..7].copy_from_slice(b"worker-");
	let end = if id == 0 {
		buf[7] = b'0';
		8
	} else {
		let mut tmp = [0u8; 20];
		let mut i = 20usize;
		while id > 0 {
			i -= 1;
			tmp[i] = b'0' + (id % 10) as u8;
			id /= 10;
		}
		let len = 20 - i;
		buf[7..7 + len].copy_from_slice(&tmp[i..20]);
		7 + len
	};
	buf[end..end + 3].copy_from_slice(b".js");
	// SAFETY: buf[..end + 3] contains only ASCII bytes.
	unsafe { std::str::from_utf8_unchecked(&buf[..end + 3]) }
}

pub fn post_message(port_id: u64, msg: JsVal) -> Result<(), String> {
	let s = store().lock().unwrap();
	let port = s
		.ports
		.get(&port_id)
		.ok_or_else(|| {
			let mut err = String::with_capacity(47);
			err.push_str("Error: invalid MessagePort ");
			let mut v = port_id;
			if v == 0 {
				err.push('0');
			} else {
				let mut buf = [0u8; 20];
				let mut i = 20usize;
				while v > 0 {
					i -= 1;
					buf[i] = b'0' + (v % 10) as u8;
					v /= 10;
				}
				// SAFETY: buf[i..20] contains only ASCII digits.
				err.push_str(unsafe { std::str::from_utf8_unchecked(&buf[i..20]) });
			}
			err
		})?;
	port.tx
		.send(msg)
		.map_err(|_| "Error: MessagePort closed".to_owned())
}

pub fn receive_message_on_port(port_id: u64) -> JsVal {
	let s = store().lock().unwrap();
	if let Some(port) = s.ports.get(&port_id) {
		if let Ok(msg) = port.rx.try_recv() {
			return JsVal::obj_from_pairs([("message", msg)]);
		}
	}
	JsVal::Undefined
}

pub fn spawn_worker(code: String, worker_data: JsVal) -> u64 {
	let mut s = store().lock().unwrap();
	s.next_id += 1;
	let id = s.next_id;
	let handle = thread::spawn(move || {
		let mut session = Session::create();
		session.set_global("isMainThread", JsVal::Bool(false));
		session.set_global("threadId", JsVal::Number(id as f64));
		session.set_global("workerData", worker_data);
		let mut name_buf = [0u8; 30];
		let res = session.eval(&code, fmt_worker_name(&mut name_buf, id));
		Ok(res.value)
	});
	s.threads.insert(id, handle);
	id
}

pub fn join_worker(id: u64) -> Result<JsVal, String> {
	let handle = {
		let mut s = store().lock().unwrap();
		s.threads.remove(&id)
	};
	match handle {
		Some(h) => h
			.join()
			.map_err(|_| "Error: worker thread panicked".to_owned())?,
		None => Ok(JsVal::Undefined),
	}
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"isMainThread" => Ok(JsVal::Bool(true)),
		"threadId" => Ok(JsVal::Number(0.0)),
		"createChannel" => {
			let (p1, p2) = create_channel();
			Ok(JsVal::obj_from_pairs([
				("port1", JsVal::Number(p1 as f64)),
				("port2", JsVal::Number(p2 as f64)),
			]))
		}
		"postMessage" => {
			let port = args.first().map(JsVal::as_i64).unwrap_or(0) as u64;
			let msg = args.get(1).cloned().unwrap_or(JsVal::Undefined);
			post_message(port, msg)?;
			Ok(JsVal::Undefined)
		}
		"receiveMessageOnPort" => {
			let port = args.first().map(JsVal::as_i64).unwrap_or(0) as u64;
			Ok(receive_message_on_port(port))
		}
		"spawnWorker" => {
			let code = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let data = args.get(1).cloned().unwrap_or(JsVal::Undefined);
			Ok(JsVal::Number(spawn_worker(code, data) as f64))
		}
		"joinWorker" => {
			let id = args.first().map(JsVal::as_i64).unwrap_or(0) as u64;
			join_worker(id)
		}
		other => Err(super::method_not_a_function("worker_threads", other)),
	}
}
