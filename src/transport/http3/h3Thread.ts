// stomp-h3 on a thread of its own. Over HTTP/3 a response is a QUIC packet
// per 1.2 KB, and each packet costs the thread that runs stomp-h3 its
// decryption, quinn's bookkeeping, the decoder and the hops between the
// wasm module and JS (about 130 us a packet), where HTTP/2 costs that per
// 16 KB record: in the transport worker, beside every other request of a
// page, a 3.5 MB response over HTTP/3 took four times as long as over
// HTTP/2. The transport worker (src/transport/worker.ts) starts itself again
// as this worker (named H3_WORKER_NAME), which loads stomp-h3 and runs its
// connections; the transport worker keeps the wisp UDP streams, hands each
// datagram on as it arrives and sends what comes back, so the two threads
// split the work. A response body comes back on a port of its own
// (bodyPort.ts).
import type { RawHeaders } from '@mercuryworkshop/proxy-transports';
import {
	isPortBody,
	readShort,
	receiveBody,
	receiveCounted,
	sendBody,
	shortLength,
	type PortBody,
} from '../bodyPort';
import { RpcHelper } from '../rpc';
import type { H3Connection, H3Module, H3Response } from './Http3Transport';

/** the name the transport worker starts its HTTP/3 worker with */
export const H3_WORKER_NAME = 'stomp-h3';
const H3_RPC = '$stomp$h3';
/** on a connection's datagram port: the read side ended (to the worker), the worker closed its write side (from it) */
const END = 'end';
/** on a connection's datagram port, from the worker: stomp-h3 sent a PING, in the datagram after this */
const PING = 'ping';
/**
 * How long after the last datagram heard one that goes out is taken for a
 * possible PING (stomp-h3's keep-alive goes 15 s after it) rather than the
 * ACK of what was heard (within max_ack_delay, 25 ms): only then is
 * stomp-h3's PING count read
 */
export const PING_GAP_MS = 1000;
/** how often the worker looks for connections that ended on their own (idle timeout, a lost path) and sends their stats */
const WATCH_MS = 250;
const ignore = () => {};
const EMPTY_TRANSFER: Transferable[] = [];
const EMPTY_STATS: Record<string, number> = {};

type ConnectOptions = { pem?: string; timeoutMs?: number };

type ToWorker = {
	load: [string];
	connect: [
		{ host: string; options: ConnectOptions; port: MessagePort },
		{ conn: number; handshake: number; stats: Record<string, number> },
	];
	request: [
		{
			conn: number;
			method: string;
			url: string;
			headers: RawHeaders;
			body: Uint8Array | PortBody | null;
		},
		{
			status: number;
			headers: RawHeaders;
			body: PortBody | ArrayBuffer | null;
			encoded?: number;
		},
	];
	close: [number];
};
type FromWorker = {
	state: [{ conn: number; alive: boolean; stats: Record<string, number> }];
};

/** a buffer to transfer that holds `chunk` and nothing else */
function ownBuffer(chunk: Uint8Array): ArrayBuffer {
	return chunk.byteOffset === 0 &&
		chunk.byteLength === chunk.buffer.byteLength &&
		chunk.buffer instanceof ArrayBuffer
		? chunk.buffer
		: (chunk.slice().buffer as ArrayBuffer);
}

/** In the HTTP/3 worker: serve stomp-h3 to the transport worker that started it */
export function serveH3(scope: DedicatedWorkerGlobalScope): void {
	let module: H3Module | null = null;
	const connections = new Map<number, { conn: H3Connection; alive: boolean }>();
	let next = 0;
	let watching: ReturnType<typeof setInterval> | null = null;
	/** tell the transport worker how a connection is: when it ended, and (`always`) its stats */
	const report = (id: number, always = false) => {
		const entry = connections.get(id);
		if (!entry) return;
		const alive = entry.conn.alive;
		if (alive === entry.alive && !always) return;
		entry.alive = alive;
		void rpc
			.call('state', {
				conn: id,
				alive,
				stats: alive ? entry.conn.stats() : EMPTY_STATS,
			})
			.catch(ignore);
		if (!alive) connections.delete(id);
		if (!connections.size && watching !== null) {
			clearInterval(watching);
			watching = null;
		}
	};
	const rpc = new RpcHelper<ToWorker, FromWorker>(
		{
			load: async (url) => {
				if (module) return;
				const loaded = (await import(/* @vite-ignore */ url)) as H3Module;
				await loaded.default();
				module = loaded;
			},
			connect: async ({ host, options, port }) => {
				if (!module) {
					try {
						port.close();
					} catch {
						// port already closed
					}
					throw new Error('stomp-h3 is not loaded');
				}
				// datagrams in: pushed as they come, the reader is stomp-h3's
				// own loop, which reads as fast as they arrive
				let push!: ReadableStreamDefaultController<Uint8Array>;
				let readEnded = false;
				let writeEnded = false;
				let endPosted = false;
				const maybeClosePort = () => {
					if (readEnded && endPosted) {
						port.onmessage = null;
						try {
							port.close();
						} catch {
							// port already closed
						}
					}
				};
				let lastRead = performance.now();
				const readable = new ReadableStream<Uint8Array>({
					start: (controller) => {
						push = controller;
					},
					cancel: () => {
						readEnded = true;
						maybeClosePort();
					},
				});
				port.onmessage = ({ data }: MessageEvent<ArrayBuffer | string>) => {
					if (readEnded) return;
					if (data instanceof ArrayBuffer) {
						lastRead = performance.now();
						const chunk = new Uint8Array(data);
						try {
							push.enqueue(chunk);
						} catch (error) {
							if (!(error instanceof TypeError)) throw error;
							readEnded = true;
							maybeClosePort();
						}
					} else if (data === END) {
						readEnded = true;
						try {
							push.close();
						} catch {
							// stream already closed
						}
						maybeClosePort();
					}
				};
				// datagrams out: one message each, the buffer moved. One that
				// goes out a while after the last came in may carry a PING,
				// which the transport worker times (Http3Transport's blackhole
				// watch): stomp-h3's count is read once its write is over (the
				// connection is in use inside it), and the PING marker goes
				// ahead of the datagram. The end goes after what was held.
				let conn: H3Connection | null = null;
				let pings = 0;
				const post = (buffer: ArrayBuffer) => {
					try {
						port.postMessage(buffer, [buffer]);
					} catch {
						// port already closed
					}
				};
				const closeWrite = () => {
					if (writeEnded) return;
					writeEnded = true;
					queueMicrotask(() => {
						endPosted = true;
						try {
							port.postMessage(END);
						} catch {
							// port already closed
						}
						maybeClosePort();
					});
				};
				const writable = new WritableStream<Uint8Array>({
					write: (chunk) => {
						const buffer = ownBuffer(chunk);
						if (!conn || performance.now() - lastRead < PING_GAP_MS)
							return post(buffer);
						const live = conn;
						queueMicrotask(() => {
							try {
								const count = Number(live.pings);
								if (count > pings) {
									pings = count;
									port.postMessage(PING);
								}
							} catch {
								// no count
							}
							post(buffer);
						});
					},
					close: closeWrite,
					abort: closeWrite,
				});
				try {
					conn = await module.connect(host, readable, writable, options);
				} catch (error) {
					readEnded = true;
					closeWrite();
					maybeClosePort();
					throw error;
				}
				pings = Number(conn.pings) || 0;
				const id = next++;
				connections.set(id, { conn, alive: true });
				watching ??= setInterval(() => {
					for (const id of connections.keys()) report(id, true);
				}, WATCH_MS);
				return [
					{ conn: id, handshake: conn.handshake_ms, stats: conn.stats() },
					EMPTY_TRANSFER,
				];
			},
			request: async ({ conn: id, method, url, headers, body }) => {
				const entry = connections.get(id);
				if (!entry) throw new Error('h3 send: the connection is gone');
				let response: H3Response;
				try {
					response = await entry.conn.request(
						method,
						url,
						headers,
						isPortBody(body) ? receiveBody(body) : body,
					);
				} catch (error) {
					// the state goes first: the transport reads `alive` as it
					// handles the failure
					report(id);
					throw error;
				}
				// (with its count of the bytes the body came as, at its end)
				const encoded = response.encoded;
				let resBody = response.body;
				if (resBody && shortLength(response.headers)) {
					const read = await readShort(resBody);
					if (read.whole) {
						const result: ToWorker['request'][1] = {
							status: response.status,
							headers: response.headers,
							body: read.whole,
						};
						if (encoded) result.encoded = encoded.bytes;
						return [result, [read.whole]];
					}
					resBody = read.rest;
				}
				const out = resBody
					? sendBody(resBody, true, encoded ? () => encoded.bytes : null)
					: null;
				return [
					{ status: response.status, headers: response.headers, body: out },
					out ? [out.$stompBodyPort] : EMPTY_TRANSFER,
				];
			},
			close: async (id) => {
				try {
					connections.get(id)?.conn.close();
				} catch {
					// connection already closed
				}
				report(id);
			},
		},
		H3_RPC,
		(data, transfer) => scope.postMessage(data, transfer),
	);
	scope.addEventListener('message', (event) => rpc.receive(event.data));
}

/** In the transport worker: a stomp-h3 connection run by the HTTP/3 worker */
class RemoteConnection implements H3Connection {
	alive = true;
	handshake_ms: number;
	#stats: Record<string, number> = {};
	#id: number;
	#rpc: RpcHelper<FromWorker, ToWorker>;
	#pings: () => number;
	constructor(
		id: number,
		handshake: number,
		stats: Record<string, number>,
		rpc: RpcHelper<FromWorker, ToWorker>,
		pings: () => number,
	) {
		this.#id = id;
		this.handshake_ms = handshake;
		this.#stats = stats;
		this.#rpc = rpc;
		this.#pings = pings;
	}
	/** the PINGs the worker said went out (each one's marker precedes its datagram), counted from the handshake */
	get pings(): number {
		return this.#pings();
	}
	/** what the worker last said (every WATCH_MS) */
	stats(): Record<string, number> {
		return this.#stats;
	}
	update(alive: boolean, stats: Record<string, number>) {
		this.alive &&= alive;
		this.#stats = stats;
	}
	close(): void {
		this.alive = false;
		void this.#rpc.call('close', this.#id).catch(ignore);
	}
	async request(
		method: string,
		url: string,
		headers: RawHeaders,
		body: Uint8Array | ReadableStream<Uint8Array> | null,
	): Promise<H3Response> {
		// a byte body is copied, not moved: the caller keeps it to send
		// again over the base transport if HTTP/3 fails
		const sent = body instanceof ReadableStream ? sendBody(body, false) : body;
		const response = await this.#rpc.call(
			'request',
			{ conn: this.#id, method, url, headers, body: sent },
			sent && isPortBody(sent) ? [sent.$stompBodyPort] : EMPTY_TRANSFER,
		);
		if (!response.body)
			return { status: response.status, headers: response.headers, body: null };
		if (response.body instanceof ArrayBuffer) {
			const bytes = new Uint8Array(response.body);
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					if (bytes.byteLength) controller.enqueue(bytes);
					controller.close();
				},
			});
			const count = response.encoded;
			const result: H3Response = {
				status: response.status,
				headers: response.headers,
				body: stream,
			};
			if (typeof count === 'number') result.encodedBytes = () => count;
			return result;
		}
		return {
			status: response.status,
			headers: response.headers,
			...receiveCounted(response.body),
		};
	}
}

/** one HTTP/3 worker per module and script, whichever Http3Transport asks (setTransport() makes a new one) */
const started = new Map<string, Promise<H3Module>>();

/**
 * stomp-h3 (at `moduleUrl`) loaded in an HTTP/3 worker started from
 * `workerUrl` (the transport worker's own script), as an H3Module whose
 * connections run there. Rejects when the worker cannot start or the module
 * cannot load in it.
 */
export function remoteH3Module(
	moduleUrl: string,
	workerUrl: string,
): Promise<H3Module> {
	const key = `${workerUrl} ${moduleUrl}`;
	let module = started.get(key);
	if (!module) {
		const pending = startWorker(moduleUrl, workerUrl);
		pending.catch(() => {
			if (started.get(key) === pending) started.delete(key);
		});
		started.set(key, pending);
		module = pending;
	}
	return module;
}

async function startWorker(
	moduleUrl: string,
	workerUrl: string,
): Promise<H3Module> {
	const worker = new Worker(workerUrl, { name: H3_WORKER_NAME });
	const connections = new Map<number, RemoteConnection>();
	const rpc = new RpcHelper<FromWorker, ToWorker>(
		{
			state: async ({ conn, alive, stats }) => {
				connections.get(conn)?.update(alive, stats);
				if (!alive) connections.delete(conn);
			},
		},
		H3_RPC,
		(data, transfer) => worker.postMessage(data, transfer),
	);
	worker.addEventListener('message', (event) => rpc.receive(event.data));
	let loaded = false;
	const failed = new Promise<never>((_, reject) =>
		worker.addEventListener('error', (event) => {
			// logged here, not passed on: the controller would read it as the
			// transport worker failing
			event.preventDefault();
			if (loaded) {
				console.warn('Stomp: the HTTP/3 worker threw:', event.message);
				return;
			}
			const reason = `the HTTP/3 worker failed: ${event.message || 'error'}`;
			rpc.abort(reason);
			reject(new Error(reason));
		}),
	);
	failed.catch(ignore);
	try {
		const loadCall = rpc.call('load', moduleUrl);
		loadCall.catch(ignore);
		await Promise.race([loadCall, failed]);
		loaded = true;
	} catch (error) {
		try {
			worker.terminate();
		} catch {
			// worker already terminated
		}
		throw error;
	}
	return {
		default: async () => {},
		connect: async (host, readable, writable, options) => {
			const { port1, port2 } = new MessageChannel();
			const writer = writable.getWriter();
			// counted before the datagram that carries it is written
			let pings = 0;
			let readEnded = false;
			let writeEnded = false;
			const maybeClosePort = () => {
				if (readEnded && writeEnded) {
					port1.onmessage = null;
					try {
						port1.close();
					} catch {
						// port already closed
					}
				}
			};
			port1.onmessage = ({ data }: MessageEvent<ArrayBuffer | string>) => {
				if (data instanceof ArrayBuffer)
					writer.write(new Uint8Array(data)).catch(ignore);
				else if (data === PING) pings++;
				else if (data === END) {
					readEnded = true;
					writer.close().catch(ignore);
					maybeClosePort();
				}
			};
			// each datagram goes on as it is read, its buffer moved
			const reader = readable.getReader();
			void (async () => {
				try {
					for (;;) {
						const { done, value } = await reader.read();
						if (done || writeEnded) break;
						const buffer = ownBuffer(value);
						port1.postMessage(buffer, [buffer]);
					}
				} catch {
					// the channel failed: it ended
				}
				if (!writeEnded) {
					writeEnded = true;
					try {
						port1.postMessage(END);
					} catch {
						// port already closed
					}
				}
				maybeClosePort();
			})();
			// when the connection fails, the worker closes its side of the
			// channel (END above), as stomp-h3 closes its writer in this realm
			let opened: ToWorker['connect'][1];
			try {
				opened = await rpc.call('connect', { host, options, port: port2 }, [
					port2,
				]);
			} catch (error) {
				readEnded = true;
				writeEnded = true;
				port1.onmessage = null;
				try {
					port1.close();
				} catch {
					// port already closed
				}
				reader.cancel().catch(ignore);
				writer.close().catch(ignore);
				throw error;
			}
			const conn = new RemoteConnection(
				opened.conn,
				opened.handshake,
				opened.stats,
				rpc,
				() => pings,
			);
			connections.set(opened.conn, conn);
			return conn;
		},
	};
}
