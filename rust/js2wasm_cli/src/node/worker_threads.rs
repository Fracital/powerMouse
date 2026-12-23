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

pub fn post_message(port_id: u64, msg: JsVal) -> Result<(), String> {
	let s = store().lock().unwrap();
	let port = s
		.ports
		.get(&port_id)
		.ok_or_else(|| format!("Error: invalid MessagePort {port_id}"))?;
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
		let res = session.eval(&code, &format!("worker-{id}.js"));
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
		other => Err(format!("TypeError: worker_threads.{other} is not a function")),
	}
}
