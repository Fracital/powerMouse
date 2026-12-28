/* Spec-aligned MDN Web API polyfill suite for the native C11 + embedded V8 remote worker.
 * Runs right after rw_bootstrap.js and before vdomWorker.js.
 * Native accelerations: __rw_crypto_digest, __rw_crypto_hmac (OpenSSL EVP/HMAC), __rw_zlib (zlib).
 */
(() => {
	const g = globalThis;
	const enc = new g.TextEncoder();
	const dec = new g.TextDecoder();

	function isArrayLikeByteView(input) {
		return (
			!!input &&
			typeof input === 'object' &&
			!Array.isArray(input) &&
			typeof input.byteLength === 'number' &&
			typeof input.length === 'number'
		);
	}
	function toU8(input) {
		if (input instanceof Uint8Array) return input;
		if (input instanceof ArrayBuffer) return new Uint8Array(input);
		if (ArrayBuffer.isView(input)) {
			return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
		}
		if (Array.isArray(input) || isArrayLikeByteView(input)) {
			const out = new Uint8Array(input.length);
			for (let i = 0; i < input.length; i++) out[i] = input[i] & 0xff;
			return out;
		}
		return new Uint8Array(0);
	}

	/* ---- DOMException standard error codes ---- */
	if (typeof g.DOMException === 'function') {
		const CODES = {
			IndexSizeError: 1,
			HierarchyRequestError: 3,
			WrongDocumentError: 4,
			InvalidCharacterError: 5,
			NoModificationAllowedError: 7,
			NotFoundError: 8,
			NotSupportedError: 9,
			InUseAttributeError: 10,
			InvalidStateError: 11,
			SyntaxError: 12,
			InvalidModificationError: 13,
			NamespaceError: 14,
			InvalidAccessError: 15,
			TypeMismatchError: 17,
			SecurityError: 18,
			NetworkError: 19,
			AbortError: 20,
			URLMismatchError: 21,
			QuotaExceededError: 22,
			TimeoutError: 23,
			InvalidNodeTypeError: 24,
			DataCloneError: 25,
		};
		const CONSTS = {
			INDEX_SIZE_ERR: 1,
			DOMSTRING_SIZE_ERR: 2,
			HIERARCHY_REQUEST_ERR: 3,
			WRONG_DOCUMENT_ERR: 4,
			INVALID_CHARACTER_ERR: 5,
			NO_DATA_ALLOWED_ERR: 6,
			NO_MODIFICATION_ALLOWED_ERR: 7,
			NOT_FOUND_ERR: 8,
			NOT_SUPPORTED_ERR: 9,
			INUSE_ATTRIBUTE_ERR: 10,
			INVALID_STATE_ERR: 11,
			SYNTAX_ERR: 12,
			INVALID_MODIFICATION_ERR: 13,
			NAMESPACE_ERR: 14,
			INVALID_ACCESS_ERR: 15,
			VALIDATION_ERR: 16,
			TYPE_MISMATCH_ERR: 17,
			SECURITY_ERR: 18,
			NETWORK_ERR: 19,
			ABORT_ERR: 20,
			URL_MISMATCH_ERR: 21,
			QUOTA_EXCEEDED_ERR: 22,
			TIMEOUT_ERR: 23,
			INVALID_NODE_TYPE_ERR: 24,
			DATA_CLONE_ERR: 25,
		};
		const BaseDOMException = g.DOMException;
		class DOMException extends BaseDOMException {
			constructor(message = '', name = 'Error') {
				super(message, name);
				this.name = String(name || 'Error');
				this.code = CODES[this.name] ?? 0;
			}
		}
		Object.assign(DOMException, CONSTS);
		Object.assign(DOMException.prototype, CONSTS);
		g.DOMException = DOMException;
	}

	/* ---- AbortSignal static helpers ---- */
	if (typeof g.AbortSignal === 'function') {
		if (typeof g.AbortSignal.abort !== 'function') {
			g.AbortSignal.abort = (reason) => {
				const ac = new g.AbortController();
				ac.abort(reason);
				return ac.signal;
			};
		}
		if (typeof g.AbortSignal.timeout !== 'function') {
			g.AbortSignal.timeout = (ms) => {
				const n = Number(ms);
				if (!Number.isFinite(n) || n < 0) {
					throw new TypeError(
						"Failed to execute 'timeout' on 'AbortSignal': value must be a non-negative finite number.",
					);
				}
				const ac = new g.AbortController();
				g.setTimeout(() => {
					ac.abort(
						new g.DOMException('The operation timed out.', 'TimeoutError'),
					);
				}, Math.floor(n));
				return ac.signal;
			};
		}
		if (typeof g.AbortSignal.any !== 'function') {
			g.AbortSignal.any = (signals) => {
				if (!signals || typeof signals[Symbol.iterator] !== 'function') {
					throw new TypeError(
						"Failed to execute 'any' on 'AbortSignal': parameter 1 is not iterable.",
					);
				}
				const ac = new g.AbortController();
				for (const s of signals) {
					if (!(s instanceof g.AbortSignal)) {
						throw new TypeError(
							"Failed to execute 'any' on 'AbortSignal': element is not an AbortSignal.",
						);
					}
					if (s.aborted) {
						ac.abort(s.reason);
						return ac.signal;
					}
					s.addEventListener('abort', () => ac.abort(s.reason), { once: true });
				}
				return ac.signal;
			};
		}
	}

	/* ---- Enhanced EventTarget ({ once, capture, passive, signal }) ---- */
	if (typeof g.EventTarget === 'function') {
		g.EventTarget = class EventTarget {
			constructor() {
				this._ev = new Map();
			}
			addEventListener(type, listener, options) {
				if (arguments.length < 2) {
					throw new TypeError(
						"Failed to execute 'addEventListener' on 'EventTarget': 2 arguments required.",
					);
				}
				if (listener === null || listener === undefined) return;
				if (typeof listener !== 'function' && typeof listener !== 'object') {
					throw new TypeError(
						"Failed to execute 'addEventListener' on 'EventTarget': parameter 2 is not an object or function.",
					);
				}
				const t = String(type);
				const opts =
					typeof options === 'boolean' ? { capture: options } : options || {};
				if (opts.signal && opts.signal.aborted) return;
				let list = this._ev.get(t);
				if (!list) {
					list = [];
					this._ev.set(t, list);
				}
				const capture = !!opts.capture;
				if (
					list.some((e) => e.listener === listener && e.capture === capture)
				) {
					return;
				}
				const entry = {
					listener,
					capture,
					once: !!opts.once,
					passive: !!opts.passive,
				};
				list.push(entry);
				if (opts.signal && typeof opts.signal.addEventListener === 'function') {
					opts.signal.addEventListener(
						'abort',
						() => this.removeEventListener(t, listener, { capture }),
						{ once: true },
					);
				}
			}
			removeEventListener(type, listener, options) {
				if (arguments.length < 2) {
					throw new TypeError(
						"Failed to execute 'removeEventListener' on 'EventTarget': 2 arguments required.",
					);
				}
				const list = this._ev.get(String(type));
				if (!list) return;
				const capture =
					typeof options === 'boolean'
						? options
						: !!(options && options.capture);
				const idx = list.findIndex(
					(e) => e.listener === listener && e.capture === capture,
				);
				if (idx >= 0) list.splice(idx, 1);
			}
			dispatchEvent(ev) {
				if (!(ev instanceof g.Event)) {
					throw new TypeError(
						"Failed to execute 'dispatchEvent' on 'EventTarget': parameter 1 is not of type 'Event'.",
					);
				}
				ev.target = this;
				ev.currentTarget = this;
				const list = this._ev.get(ev.type);
				if (!list || list.length === 0) return !ev.defaultPrevented;
				const snapshot = list.slice();
				for (const entry of snapshot) {
					if (ev._stopImmediate) break;
					if (entry.once) {
						this.removeEventListener(ev.type, entry.listener, {
							capture: entry.capture,
						});
					}
					if (typeof entry.listener === 'function') {
						entry.listener.call(this, ev);
					} else if (
						entry.listener &&
						typeof entry.listener.handleEvent === 'function'
					) {
						entry.listener.handleEvent(ev);
					}
				}
				return !ev.defaultPrevented;
			}
		};
		/* Wire worker global addEventListener/removeEventListener/dispatchEvent */
		const globalEvTarget = new g.EventTarget();
		g.addEventListener = (type, listener, opts) =>
			globalEvTarget.addEventListener(type, listener, opts);
		g.removeEventListener = (type, listener, opts) =>
			globalEvTarget.removeEventListener(type, listener, opts);
		g.dispatchEvent = (ev) => globalEvTarget.dispatchEvent(ev);

		/* Upgrade AbortSignal to inherit EventTarget, support onabort, { once },
		 * handleEvent, and dispatch real Event('abort') with ev.target === signal. */
		if (
			typeof g.AbortSignal === 'function' &&
			typeof g.AbortController === 'function'
		) {
			const asp = g.AbortSignal.prototype;
			Object.setPrototypeOf(asp, g.EventTarget.prototype);
			const ensureEvMap = (sig) => {
				if (!sig._ev) sig._ev = new Map();
				return sig;
			};
			asp.addEventListener = function (type, listener, options) {
				ensureEvMap(this);
				return g.EventTarget.prototype.addEventListener.call(
					this,
					type,
					listener,
					options,
				);
			};
			asp.removeEventListener = function (type, listener, options) {
				if (!this._ev) return;
				return g.EventTarget.prototype.removeEventListener.call(
					this,
					type,
					listener,
					options,
				);
			};
			asp.dispatchEvent = function (ev) {
				ensureEvMap(this);
				return g.EventTarget.prototype.dispatchEvent.call(this, ev);
			};
			if (!Object.getOwnPropertyDescriptor(asp, 'onabort')) {
				Object.defineProperty(asp, 'onabort', {
					configurable: true,
					enumerable: true,
					get() {
						return this._onabort ?? null;
					},
					set(fn) {
						this._onabort = typeof fn === 'function' ? fn : null;
					},
				});
			}
			const acp = g.AbortController.prototype;
			acp.abort = function (reason) {
				const sig = this.signal;
				if (!sig || sig.aborted) return;
				sig.aborted = true;
				sig.reason =
					reason !== undefined
						? reason
						: new g.DOMException('The operation was aborted.', 'AbortError');
				const ev = new g.Event('abort');
				ev.target = sig;
				ev.currentTarget = sig;
				if (typeof sig._onabort === 'function') {
					try {
						sig._onabort.call(sig, ev);
					} catch {
						// Ignore listener error.
					}
				}
				if (sig._ev) {
					try {
						g.EventTarget.prototype.dispatchEvent.call(sig, ev);
					} catch {
						// Ignore listener error.
					}
				}
				if (Array.isArray(sig._ls) && sig._ls.length > 0) {
					const ls = sig._ls.slice();
					sig._ls.length = 0;
					for (const fn of ls) {
						try {
							if (typeof fn === 'function') fn.call(sig, ev);
							else if (fn && typeof fn.handleEvent === 'function') {
								fn.handleEvent(ev);
							}
						} catch {
							// Ignore listener error.
						}
					}
				}
			};
		}
	}

	/* ---- Extra Event subclasses ---- */
	if (typeof g.ErrorEvent !== 'function') {
		g.ErrorEvent = class ErrorEvent extends g.Event {
			constructor(type, init = {}) {
				super(type, init);
				this.message = String(init.message || '');
				this.filename = String(init.filename || '');
				this.lineno = Number(init.lineno) || 0;
				this.colno = Number(init.colno) || 0;
				this.error = init.error ?? null;
			}
		};
	}
	if (typeof g.PromiseRejectionEvent !== 'function') {
		g.PromiseRejectionEvent = class PromiseRejectionEvent extends g.Event {
			constructor(type, init = {}) {
				super(type, init);
				this.promise = init.promise ?? null;
				this.reason = init.reason;
			}
		};
	}
	if (typeof g.CloseEvent !== 'function') {
		g.CloseEvent = class CloseEvent extends g.Event {
			constructor(type, init = {}) {
				super(type, init);
				this.wasClean = !!init.wasClean;
				this.code = Number(init.code) || 1000;
				this.reason = String(init.reason || '');
			}
		};
	}
	if (typeof g.ProgressEvent !== 'function') {
		g.ProgressEvent = class ProgressEvent extends g.Event {
			constructor(type, init = {}) {
				super(type, init);
				this.lengthComputable = !!init.lengthComputable;
				this.loaded = Number(init.loaded) || 0;
				this.total = Number(init.total) || 0;
			}
		};
	}

	/* ---- WHATWG Streams API ---- */
	if (typeof g.CountQueuingStrategy !== 'function') {
		g.CountQueuingStrategy = class CountQueuingStrategy {
			constructor({ highWaterMark = 1 } = {}) {
				this.highWaterMark = highWaterMark;
			}
			size() {
				return 1;
			}
		};
	}
	if (typeof g.ByteLengthQueuingStrategy !== 'function') {
		g.ByteLengthQueuingStrategy = class ByteLengthQueuingStrategy {
			constructor({ highWaterMark = 16384 } = {}) {
				this.highWaterMark = highWaterMark;
			}
			size(chunk) {
				return chunk && typeof chunk.byteLength === 'number'
					? chunk.byteLength
					: 1;
			}
		};
	}

	if (typeof g.ReadableStream !== 'function') {
		class ReadableStreamDefaultReader {
			constructor(stream) {
				if (stream.locked) {
					throw new TypeError('ReadableStream is already locked');
				}
				this._stream = stream;
				stream._reader = this;
				this._closedResolve = null;
				this._closedReject = null;
				this.closed = new Promise((res, rej) => {
					this._closedResolve = res;
					this._closedReject = rej;
				});
				if (stream._state === 'closed') this._closedResolve(undefined);
				else if (stream._state === 'errored') this._closedReject(stream._error);
			}
			async read() {
				const s = this._stream;
				if (!s) throw new TypeError('Reader has been released');
				if (s._queue.length > 0) {
					return { value: s._queue.shift(), done: false };
				}
				if (s._state === 'closed') return { value: undefined, done: true };
				if (s._state === 'errored') throw s._error;
				if (typeof s._source.pull === 'function') {
					await s._source.pull(s._controller);
					if (s._queue.length > 0) {
						return { value: s._queue.shift(), done: false };
					}
					if (s._state === 'closed') return { value: undefined, done: true };
					if (s._state === 'errored') throw s._error;
				}
				return new Promise((resolve, reject) => {
					s._pendingReads.push({ resolve, reject });
				});
			}
			async cancel(reason) {
				if (!this._stream) return;
				return this._stream.cancel(reason);
			}
			releaseLock() {
				if (this._stream && this._stream._reader === this) {
					this._stream._reader = null;
				}
				this._stream = null;
			}
		}

		class ReadableStreamDefaultController {
			constructor(stream) {
				this._stream = stream;
			}
			get desiredSize() {
				const s = this._stream;
				if (s._state === 'errored') return null;
				if (s._state === 'closed') return 0;
				return Math.max(0, (s._strategy.highWaterMark ?? 1) - s._queue.length);
			}
			enqueue(chunk) {
				const s = this._stream;
				if (s._state !== 'readable') return;
				if (s._pendingReads.length > 0) {
					const r = s._pendingReads.shift();
					r.resolve({ value: chunk, done: false });
				} else {
					s._queue.push(chunk);
				}
			}
			close() {
				const s = this._stream;
				if (s._state !== 'readable') return;
				s._state = 'closed';
				while (s._pendingReads.length > 0) {
					s._pendingReads.shift().resolve({ value: undefined, done: true });
				}
				if (s._reader) s._reader._closedResolve(undefined);
			}
			error(e) {
				const s = this._stream;
				if (s._state !== 'readable') return;
				s._state = 'errored';
				s._error = e;
				s._queue.length = 0;
				while (s._pendingReads.length > 0) {
					s._pendingReads.shift().reject(e);
				}
				if (s._reader) s._reader._closedReject(e);
			}
		}

		class ReadableStream {
			constructor(source = {}, strategy = {}) {
				this._source = source || {};
				this._strategy = strategy || { highWaterMark: 1 };
				this._state = 'readable';
				this._error = undefined;
				this._queue = [];
				this._pendingReads = [];
				this._reader = null;
				this._controller = new ReadableStreamDefaultController(this);
				if (typeof this._source.start === 'function') {
					try {
						const r = this._source.start(this._controller);
						if (r && typeof r.then === 'function') {
							r.catch((e) => this._controller.error(e));
						}
					} catch (e) {
						this._controller.error(e);
					}
				}
			}
			get locked() {
				return this._reader !== null;
			}
			getReader() {
				return new ReadableStreamDefaultReader(this);
			}
			async cancel(reason) {
				if (this._state === 'closed') return;
				this._queue.length = 0;
				this._state = 'closed';
				while (this._pendingReads.length > 0) {
					this._pendingReads.shift().resolve({ value: undefined, done: true });
				}
				if (this._reader) this._reader._closedResolve(undefined);
				if (typeof this._source.cancel === 'function') {
					await this._source.cancel(reason);
				}
			}
			async pipeTo(dest) {
				const reader = this.getReader();
				const writer = dest.getWriter();
				try {
					while (true) {
						const { value, done } = await reader.read();
						if (done) break;
						await writer.write(value);
					}
					await writer.close();
				} catch (err) {
					await writer.abort(err);
					throw err;
				} finally {
					reader.releaseLock();
					writer.releaseLock();
				}
			}
			pipeThrough(transform) {
				this.pipeTo(transform.writable).catch(() => {});
				return transform.readable;
			}
			tee() {
				let c1, c2;
				const reader = this.getReader();
				let pulling = false;
				const pullBoth = async () => {
					if (pulling) return;
					pulling = true;
					try {
						const { value, done } = await reader.read();
						if (done) {
							c1.close();
							c2.close();
						} else {
							c1.enqueue(value);
							c2.enqueue(value);
						}
					} catch (err) {
						c1.error(err);
						c2.error(err);
					} finally {
						pulling = false;
					}
				};
				const s1 = new ReadableStream({
					start(c) {
						c1 = c;
					},
					pull: pullBoth,
				});
				const s2 = new ReadableStream({
					start(c) {
						c2 = c;
					},
					pull: pullBoth,
				});
				return [s1, s2];
			}
			async *[Symbol.asyncIterator]() {
				const reader = this.getReader();
				try {
					while (true) {
						const { value, done } = await reader.read();
						if (done) return;
						yield value;
					}
				} finally {
					reader.releaseLock();
				}
			}
		}
		g.ReadableStream = ReadableStream;
		g.ReadableStreamDefaultReader = ReadableStreamDefaultReader;
		g.ReadableStreamDefaultController = ReadableStreamDefaultController;
	}

	if (typeof g.WritableStream !== 'function') {
		class WritableStreamDefaultWriter {
			constructor(stream) {
				if (stream.locked) {
					throw new TypeError('WritableStream is already locked');
				}
				this._stream = stream;
				stream._writer = this;
				this.ready = Promise.resolve(undefined);
				this.closed = new Promise((res, rej) => {
					this._closedResolve = res;
					this._closedReject = rej;
				});
				if (stream._state === 'closed') this._closedResolve(undefined);
				else if (stream._state === 'errored') this._closedReject(stream._error);
			}
			async write(chunk) {
				if (!this._stream) throw new TypeError('Writer released');
				if (this._stream._state !== 'writable') {
					throw this._stream._error || new TypeError('Stream not writable');
				}
				if (typeof this._stream._sink.write === 'function') {
					await this._stream._sink.write(chunk, this._stream._controller);
				}
			}
			async close() {
				if (!this._stream) throw new TypeError('Writer released');
				if (this._stream._state !== 'writable') return;
				this._stream._state = 'closed';
				if (typeof this._stream._sink.close === 'function') {
					await this._stream._sink.close();
				}
				this._closedResolve(undefined);
			}
			async abort(reason) {
				if (!this._stream) return;
				this._stream._state = 'errored';
				this._stream._error = reason;
				if (typeof this._stream._sink.abort === 'function') {
					await this._stream._sink.abort(reason);
				}
				this._closedReject(reason);
			}
			releaseLock() {
				if (this._stream && this._stream._writer === this) {
					this._stream._writer = null;
				}
				this._stream = null;
			}
		}

		class WritableStreamDefaultController {
			constructor(stream) {
				this._stream = stream;
			}
			error(e) {
				this._stream._state = 'errored';
				this._stream._error = e;
				if (this._stream._writer) this._stream._writer._closedReject(e);
			}
		}

		class WritableStream {
			constructor(sink = {}, strategy = {}) {
				this._sink = sink || {};
				this._strategy = strategy || { highWaterMark: 1 };
				this._state = 'writable';
				this._error = undefined;
				this._writer = null;
				this._controller = new WritableStreamDefaultController(this);
				if (typeof this._sink.start === 'function') {
					this._sink.start(this._controller);
				}
			}
			get locked() {
				return this._writer !== null;
			}
			getWriter() {
				return new WritableStreamDefaultWriter(this);
			}
			async close() {
				const w = this.getWriter();
				try {
					await w.close();
				} finally {
					w.releaseLock();
				}
			}
			async abort(reason) {
				const w = this.getWriter();
				try {
					await w.abort(reason);
				} finally {
					w.releaseLock();
				}
			}
		}
		g.WritableStream = WritableStream;
		g.WritableStreamDefaultWriter = WritableStreamDefaultWriter;
		g.WritableStreamDefaultController = WritableStreamDefaultController;
	}

	if (typeof g.TransformStream !== 'function') {
		class TransformStream {
			constructor(transformer = {}, writableStrategy, readableStrategy) {
				let rCtrl;
				this.readable = new g.ReadableStream(
					{
						start(c) {
							rCtrl = c;
						},
					},
					readableStrategy,
				);
				const tCtrl = {
					enqueue: (chunk) => rCtrl.enqueue(chunk),
					terminate: () => rCtrl.close(),
					error: (e) => rCtrl.error(e),
					get desiredSize() {
						return rCtrl.desiredSize;
					},
				};
				this.writable = new g.WritableStream(
					{
						start() {
							if (typeof transformer.start === 'function') {
								return transformer.start(tCtrl);
							}
						},
						async write(chunk) {
							if (typeof transformer.transform === 'function') {
								await transformer.transform(chunk, tCtrl);
							} else {
								rCtrl.enqueue(chunk);
							}
						},
						async close() {
							if (typeof transformer.flush === 'function') {
								await transformer.flush(tCtrl);
							}
							rCtrl.close();
						},
						abort(reason) {
							rCtrl.error(reason);
						},
					},
					writableStrategy,
				);
			}
		}
		g.TransformStream = TransformStream;
	}

	if (typeof g.TextEncoderStream !== 'function') {
		g.TextEncoderStream = class TextEncoderStream extends g.TransformStream {
			constructor() {
				const e = new g.TextEncoder();
				super({
					transform(chunk, ctrl) {
						ctrl.enqueue(e.encode(String(chunk)));
					},
				});
				this.encoding = 'utf-8';
			}
		};
	}
	if (typeof g.TextDecoderStream !== 'function') {
		g.TextDecoderStream = class TextDecoderStream extends g.TransformStream {
			constructor(label = 'utf-8') {
				const d = new g.TextDecoder(label);
				super({
					transform(chunk, ctrl) {
						ctrl.enqueue(d.decode(chunk, { stream: true }));
					},
				});
				this.encoding = d.encoding;
			}
		};
	}

	/* ---- CompressionStream / DecompressionStream via native C11 zlib ---- */
	function concatU8(chunks) {
		let total = 0;
		for (const c of chunks) total += c.byteLength;
		const out = new Uint8Array(total);
		let off = 0;
		for (const c of chunks) {
			out.set(c, off);
			off += c.byteLength;
		}
		return out;
	}
	if (typeof g.CompressionStream !== 'function') {
		g.CompressionStream = class CompressionStream extends g.TransformStream {
			constructor(format) {
				if (
					format !== 'gzip' &&
					format !== 'deflate' &&
					format !== 'deflate-raw'
				) {
					throw new TypeError(`Unsupported compression format: ${format}`);
				}
				const chunks = [];
				super({
					transform(chunk) {
						chunks.push(toU8(chunk).slice());
					},
					flush(ctrl) {
						const compressed = toU8(__rw_zlib(false, format, concatU8(chunks)));
						if (compressed.byteLength > 0) ctrl.enqueue(compressed);
					},
				});
			}
		};
	}
	if (typeof g.DecompressionStream !== 'function') {
		g.DecompressionStream = class DecompressionStream extends (
			g.TransformStream
		) {
			constructor(format) {
				if (
					format !== 'gzip' &&
					format !== 'deflate' &&
					format !== 'deflate-raw'
				) {
					throw new TypeError(`Unsupported decompression format: ${format}`);
				}
				const chunks = [];
				super({
					transform(chunk) {
						chunks.push(toU8(chunk).slice());
					},
					flush(ctrl) {
						const out = toU8(__rw_zlib(true, format, concatU8(chunks)));
						if (out.byteLength > 0) ctrl.enqueue(out);
					},
				});
			}
		};
	}

	/* ---- Blob / File / FormData / Headers / Response / Request / URL enhancements ---- */
	if (typeof g.Blob === 'function') {
		if (typeof g.Blob.prototype.bytes !== 'function') {
			g.Blob.prototype.bytes = async function () {
				return this._u8.slice();
			};
		}
		if (typeof g.Blob.prototype.stream !== 'function') {
			g.Blob.prototype.stream = function () {
				const bytes = this._u8.slice();
				return new g.ReadableStream({
					start(ctrl) {
						if (bytes.byteLength > 0) ctrl.enqueue(bytes);
						ctrl.close();
					},
				});
			};
		}
	}

	if (typeof g.File !== 'function' && typeof g.Blob === 'function') {
		g.File = class File extends g.Blob {
			constructor(bits, name, options = {}) {
				if (arguments.length < 2) {
					throw new TypeError(
						"Failed to construct 'File': 2 arguments required.",
					);
				}
				super(bits, options);
				this.name = String(name);
				this.lastModified =
					options.lastModified !== undefined
						? Number(options.lastModified)
						: Date.now();
				this.webkitRelativePath = '';
			}
		};
	}

	if (typeof g.FormData !== 'function') {
		g.FormData = class FormData {
			constructor() {
				this._e = [];
			}
			append(name, value, filename) {
				if (arguments.length < 2) {
					throw new TypeError(
						"Failed to execute 'append' on 'FormData': 2 arguments required.",
					);
				}
				const k = String(name);
				if (value instanceof g.Blob) {
					const f =
						value instanceof g.File
							? value
							: new g.File([value], filename || 'blob', { type: value.type });
					this._e.push([k, f]);
				} else {
					if (filename !== undefined) {
						throw new TypeError(
							"Failed to execute 'append' on 'FormData': parameter 2 is not of type 'Blob'.",
						);
					}
					this._e.push([k, String(value)]);
				}
			}
			set(name, value, filename) {
				if (arguments.length < 2) {
					throw new TypeError(
						"Failed to execute 'set' on 'FormData': 2 arguments required.",
					);
				}
				const k = String(name);
				this.delete(k);
				this.append(k, value, filename);
			}
			delete(name) {
				if (arguments.length < 1) {
					throw new TypeError(
						"Failed to execute 'delete' on 'FormData': 1 argument required.",
					);
				}
				const k = String(name);
				this._e = this._e.filter((p) => p[0] !== k);
			}
			get(name) {
				if (arguments.length < 1) {
					throw new TypeError(
						"Failed to execute 'get' on 'FormData': 1 argument required.",
					);
				}
				const k = String(name);
				const f = this._e.find((p) => p[0] === k);
				return f ? f[1] : null;
			}
			getAll(name) {
				if (arguments.length < 1) {
					throw new TypeError(
						"Failed to execute 'getAll' on 'FormData': 1 argument required.",
					);
				}
				const k = String(name);
				return this._e.filter((p) => p[0] === k).map((p) => p[1]);
			}
			has(name) {
				if (arguments.length < 1) {
					throw new TypeError(
						"Failed to execute 'has' on 'FormData': 1 argument required.",
					);
				}
				const k = String(name);
				return this._e.some((p) => p[0] === k);
			}
			entries() {
				return this._e[Symbol.iterator]();
			}
			keys() {
				return this._e.map((p) => p[0])[Symbol.iterator]();
			}
			values() {
				return this._e.map((p) => p[1])[Symbol.iterator]();
			}
			[Symbol.iterator]() {
				return this.entries();
			}
			forEach(fn, thisArg) {
				for (const [k, v] of this._e) fn.call(thisArg, v, k, this);
			}
		};
	}

	if (typeof g.Headers === 'function') {
		const hp = g.Headers.prototype;
		if (typeof hp.keys !== 'function') {
			hp.keys = function () {
				return this._m.keys();
			};
		}
		if (typeof hp.values !== 'function') {
			hp.values = function () {
				return this._m.values();
			};
		}
		if (typeof hp.getSetCookie !== 'function') {
			hp.getSetCookie = function () {
				const v = this._m.get('set-cookie');
				return v ? [v] : [];
			};
		}
	}

	if (typeof g.Response === 'function') {
		const rp = g.Response.prototype;
		if (typeof rp.blob !== 'function') {
			rp.blob = async function () {
				const bytes =
					typeof this._consumeBody === 'function'
						? this._consumeBody()
						: this._body;
				return new g.Blob([bytes], {
					type: this.headers.get('content-type') || '',
				});
			};
		}
		if (typeof rp.bytes !== 'function') {
			rp.bytes = async function () {
				const bytes =
					typeof this._consumeBody === 'function'
						? this._consumeBody()
						: this._body;
				return bytes.slice();
			};
		}
		if (typeof rp.formData !== 'function') {
			rp.formData = async function () {
				const rawCt = String(this.headers?.get?.('content-type') || '');
				const ct = rawCt.toLowerCase();
				const text = await this.text();
				const fd = new g.FormData();
				if (
					ct.includes('application/x-www-form-urlencoded') ||
					!ct.includes('multipart/form-data')
				) {
					for (const [k, v] of new g.URLSearchParams(text)) {
						fd.append(k, v);
					}
					return fd;
				}
				const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(rawCt);
				if (!m) {
					throw new TypeError('Missing multipart boundary in Content-Type');
				}
				const delim = `--${m[1] || m[2]}`;
				const parts = text.split(delim).slice(1);
				for (const rawPart of parts) {
					if (rawPart.startsWith('--')) break;
					const sep = rawPart.indexOf('\r\n\r\n');
					if (sep < 0) continue;
					const hdr = rawPart.slice(0, sep);
					let body = rawPart.slice(sep + 4);
					if (body.endsWith('\r\n')) body = body.slice(0, -2);
					const nm = /name="([^"]+)"/i.exec(hdr);
					if (!nm) continue;
					const fn = /filename="([^"]*)"/i.exec(hdr);
					if (fn) {
						const pt = /content-type:\s*([^\r\n]+)/i.exec(hdr);
						fd.append(
							nm[1],
							new g.File([body], fn[1], {
								type: pt ? pt[1].trim() : 'application/octet-stream',
							}),
						);
					} else {
						fd.append(nm[1], body);
					}
				}
				return fd;
			};
		}
		if (!Object.getOwnPropertyDescriptor(rp, 'body')) {
			Object.defineProperty(rp, 'body', {
				configurable: true,
				get() {
					const bytes = this._body;
					if (!bytes || bytes.byteLength === 0) return null;
					return new g.ReadableStream({
						start(ctrl) {
							ctrl.enqueue(bytes.slice());
							ctrl.close();
						},
					});
				},
			});
		}
		if (!Object.getOwnPropertyDescriptor(rp, 'bodyUsed')) {
			Object.defineProperty(rp, 'bodyUsed', {
				configurable: true,
				get() {
					return !!this._bodyUsed;
				},
			});
		}
		if (typeof g.Response.json !== 'function') {
			g.Response.json = function (data, init = {}) {
				const hdrs = new g.Headers(init.headers);
				if (!hdrs.has('content-type'))
					hdrs.set('content-type', 'application/json');
				return new g.Response(JSON.stringify(data), { ...init, headers: hdrs });
			};
		}
		if (typeof g.Response.error !== 'function') {
			g.Response.error = function () {
				const r = new g.Response(null, { status: 0 });
				r.type = 'error';
				r.ok = false;
				return r;
			};
		}
		if (typeof g.Response.redirect !== 'function') {
			g.Response.redirect = function (url, status = 302) {
				return new g.Response(null, {
					status,
					headers: { location: String(url) },
				});
			};
		}
	}

	if (typeof g.Request === 'function') {
		const qp = g.Request.prototype;
		if (typeof qp.arrayBuffer !== 'function') {
			qp.arrayBuffer = async function () {
				if (this.bodyUsed) {
					throw new TypeError('Body has already been consumed.');
				}
				if (this.body == null) return new ArrayBuffer(0);
				this._bodyUsed = true;
				if (this.body instanceof Uint8Array) return this.body.slice().buffer;
				if (this.body instanceof ArrayBuffer) return this.body.slice(0);
				if (ArrayBuffer.isView(this.body)) {
					return new Uint8Array(
						this.body.buffer,
						this.body.byteOffset,
						this.body.byteLength,
					).slice().buffer;
				}
				if (typeof g.Blob === 'function' && this.body instanceof g.Blob) {
					return this.body.arrayBuffer();
				}
				if (
					typeof g.URLSearchParams === 'function' &&
					this.body instanceof g.URLSearchParams
				) {
					return enc.encode(this.body.toString()).buffer;
				}
				if (typeof this.body.getReader === 'function') {
					const reader = this.body.getReader();
					const chunks = [];
					let total = 0;
					for (;;) {
						const step = await reader.read();
						if (step.done) break;
						const v = step.value;
						if (v == null) continue;
						const u8 =
							v instanceof Uint8Array
								? v
								: v instanceof ArrayBuffer
									? new Uint8Array(v)
									: ArrayBuffer.isView(v)
										? new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
										: typeof v === 'string'
											? enc.encode(v)
											: toU8(v);
						chunks.push(u8);
						total += u8.byteLength;
					}
					const out = new Uint8Array(total);
					let off = 0;
					for (const c of chunks) {
						out.set(c, off);
						off += c.byteLength;
					}
					return out.buffer;
				}
				if (isArrayLikeByteView(this.body)) {
					return toU8(this.body).buffer;
				}
				return enc.encode(String(this.body)).buffer;
			};
		}
		if (typeof qp.bytes !== 'function') {
			qp.bytes = async function () {
				return new Uint8Array(await this.arrayBuffer());
			};
		}
		if (typeof qp.text !== 'function') {
			qp.text = async function () {
				return dec.decode(new Uint8Array(await this.arrayBuffer()));
			};
		}
		if (typeof qp.json !== 'function') {
			qp.json = async function () {
				const text = await this.text();
				try {
					return JSON.parse(text);
				} catch (err) {
					const msg = err && err.message ? err.message : String(err);
					const url = this.url || '';
					const status = this.status !== undefined ? this.status : '';
					throw new SyntaxError(`${msg} (url=${url} status=${status})`);
				}
			};
		}
		if (typeof qp.blob !== 'function') {
			qp.blob = async function () {
				return new g.Blob([await this.arrayBuffer()], {
					type: this.headers.get('content-type') || '',
				});
			};
		}
		if (typeof qp.formData !== 'function' && typeof g.Response === 'function') {
			qp.formData = g.Response.prototype.formData;
		}
	}

	if (typeof g.URL === 'function') {
		if (typeof g.URL.canParse !== 'function') {
			g.URL.canParse = (url, base) => {
				try {
					new g.URL(url, base);
					return true;
				} catch {
					return false;
				}
			};
		}
		if (typeof g.URL.parse !== 'function') {
			g.URL.parse = (url, base) => {
				try {
					return new g.URL(url, base);
				} catch {
					return null;
				}
			};
		}
		const blobUrls = new Map();
		if (typeof g.URL.createObjectURL !== 'function') {
			g.URL.createObjectURL = (blob) => {
				const id = `blob:null/${g.crypto.randomUUID()}`;
				blobUrls.set(id, blob);
				return id;
			};
		}
		if (typeof g.URL.revokeObjectURL !== 'function') {
			g.URL.revokeObjectURL = (url) => {
				blobUrls.delete(String(url));
			};
		}
		g.__rw_get_blob_url = (url) => blobUrls.get(String(url)) || null;
	}

	if (typeof g.URLSearchParams === 'function') {
		const sp = g.URLSearchParams.prototype;
		if (!Object.getOwnPropertyDescriptor(sp, 'size')) {
			Object.defineProperty(sp, 'size', {
				configurable: true,
				get() {
					return this._e.length;
				},
			});
		}
		if (typeof sp.sort !== 'function') {
			sp.sort = function () {
				this._e.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
			};
		}
		if (typeof sp.keys !== 'function') {
			sp.keys = function () {
				return this._e.map((p) => p[0])[Symbol.iterator]();
			};
		}
		if (typeof sp.values !== 'function') {
			sp.values = function () {
				return this._e.map((p) => p[1])[Symbol.iterator]();
			};
		}
	}

	/* ---- Web Crypto API (crypto.subtle) backed by OpenSSL EVP/HMAC ---- */
	if (g.crypto && !g.crypto.subtle) {
		function normAlgName(alg) {
			return typeof alg === 'string'
				? alg.toUpperCase()
				: String((alg && alg.name) || '').toUpperCase();
		}
		function normHashName(hash) {
			return typeof hash === 'string'
				? hash.toUpperCase()
				: String((hash && hash.name) || 'SHA-256').toUpperCase();
		}
		function b64UrlToU8(str) {
			let b64 = String(str).replace(/-/g, '+').replace(/_/g, '/');
			while (b64.length % 4 !== 0) b64 += '=';
			const bin = g.atob(b64);
			const bytes = new Uint8Array(bin.length);
			for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
			return bytes;
		}
		function u8ToB64Url(u8) {
			let bin = '';
			for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
			return g
				.btoa(bin)
				.replace(/\+/g, '-')
				.replace(/\//g, '_')
				.replace(/=+$/, '');
		}
		class CryptoKey {
			constructor(type, extractable, algorithm, usages, rawBytes) {
				this.type = type;
				this.extractable = !!extractable;
				this.algorithm = algorithm;
				this.usages = Array.isArray(usages) ? usages.slice() : [];
				this._raw = rawBytes ? toU8(rawBytes).slice() : new Uint8Array(0);
			}
		}
		function u8ToArr(u8) {
			const n = u8 ? u8.length : 0;
			const out = new Array(n);
			for (let i = 0; i < n; i++) out[i] = u8[i];
			return out;
		}
		function runSubtle(fn) {
			try {
				return Promise.resolve(fn());
			} catch (err) {
				return Promise.reject(err);
			}
		}
		class SubtleCrypto {
			digest(algorithm, data) {
				return runSubtle(() => {
					const out = __rw_crypto_digest(normAlgName(algorithm), toU8(data));
					return toU8(out).slice().buffer;
				});
			}
			importKey(format, keyData, algorithm, extractable, keyUsages) {
				return runSubtle(() => {
					const algName = normAlgName(algorithm);
					const algObj =
						typeof algorithm === 'string'
							? { name: algName }
							: { ...algorithm, name: algName };
					if (format === 'raw') {
						return new CryptoKey(
							'secret',
							extractable,
							algObj,
							keyUsages,
							toU8(keyData),
						);
					}
					if (format === 'jwk' && keyData && typeof keyData === 'object') {
						if (keyData.kty === 'oct' && typeof keyData.k === 'string') {
							return new CryptoKey(
								'secret',
								extractable,
								algObj,
								keyUsages,
								b64UrlToU8(keyData.k),
							);
						}
						if (
							keyData.kty === 'EC' &&
							typeof __rw_crypto_jwk_import === 'function'
						) {
							const crv = String(
								keyData.crv || (algorithm && algorithm.namedCurve) || 'P-256',
							);
							const bx = u8ToArr(b64UrlToU8(keyData.x));
							const by = u8ToArr(b64UrlToU8(keyData.y));
							const hasD =
								typeof keyData.d === 'string' && keyData.d.length > 0;
							const bd = hasD ? u8ToArr(b64UrlToU8(keyData.d)) : null;
							const der = __rw_crypto_jwk_import('EC', crv, bx, by, bd);
							if (!der) {
								throw new g.DOMException('EC JWK import failed', 'DataError');
							}
							return new CryptoKey(
								hasD ? 'private' : 'public',
								extractable,
								{ ...algObj, namedCurve: crv },
								keyUsages,
								toU8(der),
							);
						}
						if (
							keyData.kty === 'RSA' &&
							typeof __rw_crypto_jwk_import === 'function'
						) {
							const bn = u8ToArr(b64UrlToU8(keyData.n));
							const be = u8ToArr(b64UrlToU8(keyData.e));
							const hasD =
								typeof keyData.d === 'string' && keyData.d.length > 0;
							const der = hasD
								? __rw_crypto_jwk_import(
										'RSA',
										'',
										bn,
										be,
										u8ToArr(b64UrlToU8(keyData.d)),
										keyData.p ? u8ToArr(b64UrlToU8(keyData.p)) : [],
										keyData.q ? u8ToArr(b64UrlToU8(keyData.q)) : [],
										keyData.dp ? u8ToArr(b64UrlToU8(keyData.dp)) : [],
										keyData.dq ? u8ToArr(b64UrlToU8(keyData.dq)) : [],
										keyData.qi ? u8ToArr(b64UrlToU8(keyData.qi)) : [],
									)
								: __rw_crypto_jwk_import('RSA', '', bn, be);
							if (!der) {
								throw new g.DOMException('RSA JWK import failed', 'DataError');
							}
							return new CryptoKey(
								hasD ? 'private' : 'public',
								extractable,
								algObj,
								keyUsages,
								toU8(der),
							);
						}
					}
					if (format === 'spki') {
						return new CryptoKey(
							'public',
							extractable,
							algObj,
							keyUsages,
							toU8(keyData),
						);
					}
					if (format === 'pkcs8') {
						return new CryptoKey(
							'private',
							extractable,
							algObj,
							keyUsages,
							toU8(keyData),
						);
					}
					throw new g.DOMException(
						`Unsupported key format: ${format}`,
						'NotSupportedError',
					);
				});
			}
			exportKey(format, key) {
				return runSubtle(() => {
					if (!key || !key.extractable) {
						throw new g.DOMException(
							'Key is not extractable',
							'InvalidAccessError',
						);
					}
					if (format === 'raw') return key._raw.slice().buffer;
					if (format === 'spki' && key.type === 'public') {
						return key._raw.slice().buffer;
					}
					if (format === 'pkcs8' && key.type === 'private') {
						return key._raw.slice().buffer;
					}
					if (format === 'jwk') {
						if (
							(key.type === 'public' || key.type === 'private') &&
							typeof __rw_crypto_jwk_export === 'function'
						) {
							const raw = __rw_crypto_jwk_export(
								key.type === 'private',
								u8ToArr(key._raw),
							);
							if (!raw || !raw.kty) {
								throw new g.DOMException('JWK export failed', 'OperationError');
							}
							const out = { kty: raw.kty, ext: true, key_ops: key.usages };
							if (raw.kty === 'EC') {
								out.crv = raw.crv;
								out.x = u8ToB64Url(toU8(raw.x));
								out.y = u8ToB64Url(toU8(raw.y));
								if (raw.d) out.d = u8ToB64Url(toU8(raw.d));
							} else if (raw.kty === 'RSA') {
								for (const f of ['n', 'e', 'd', 'p', 'q', 'dp', 'dq', 'qi']) {
									if (raw[f]) out[f] = u8ToB64Url(toU8(raw[f]));
								}
							}
							return out;
						}
						return {
							kty: 'oct',
							k: u8ToB64Url(key._raw),
							ext: true,
							key_ops: key.usages,
						};
					}
					throw new g.DOMException(
						`Unsupported export format: ${format}`,
						'NotSupportedError',
					);
				});
			}
			generateKey(algorithm, extractable, keyUsages) {
				return runSubtle(() => {
					const algName = normAlgName(algorithm);
					if (algName === 'ECDSA' || algName === 'ECDH') {
						if (typeof __rw_crypto_ec_keygen !== 'function') {
							throw new g.DOMException(
								`Unsupported generateKey algorithm: ${algName}`,
								'NotSupportedError',
							);
						}
						const namedCurve = String(
							(algorithm && algorithm.namedCurve) || 'P-256',
						);
						const pair = __rw_crypto_ec_keygen(namedCurve);
						if (!pair || !pair.spki || !pair.pkcs8) {
							throw new g.DOMException(
								`EC key generation failed for ${namedCurve}`,
								'OperationError',
							);
						}
						const algObj = { name: algName, namedCurve };
						const usages = Array.isArray(keyUsages) ? keyUsages : [];
						const pubUsages = usages.filter((u) => u === 'verify');
						const privUsages = usages.filter(
							(u) => u === 'sign' || u === 'deriveKey' || u === 'deriveBits',
						);
						return {
							publicKey: new CryptoKey(
								'public',
								true,
								algObj,
								pubUsages,
								toU8(pair.spki),
							),
							privateKey: new CryptoKey(
								'private',
								extractable,
								algObj,
								privUsages,
								toU8(pair.pkcs8),
							),
						};
					}
					if (
						algName === 'RSA-OAEP' ||
						algName === 'RSASSA-PKCS1-V1_5' ||
						algName === 'RSA-PSS'
					) {
						if (typeof __rw_crypto_rsa_keygen !== 'function') {
							throw new g.DOMException(
								`Unsupported generateKey algorithm: ${algName}`,
								'NotSupportedError',
							);
						}
						const modulusLength =
							(algorithm && Number(algorithm.modulusLength)) || 2048;
						const peBytes =
							algorithm && algorithm.publicExponent
								? toU8(algorithm.publicExponent)
								: new Uint8Array([1, 0, 1]);
						let pubExpNum = 0;
						for (let i = 0; i < peBytes.length; i++) {
							pubExpNum = pubExpNum * 256 + peBytes[i];
						}
						if (!pubExpNum) pubExpNum = 65537;
						const hashName = normHashName(algorithm && algorithm.hash);
						const pair = __rw_crypto_rsa_keygen(modulusLength, pubExpNum);
						if (!pair || !pair.spki || !pair.pkcs8) {
							throw new g.DOMException(
								`RSA key generation failed for ${algName}`,
								'OperationError',
							);
						}
						const algObj = {
							name: algName,
							modulusLength,
							publicExponent: peBytes.slice(),
							hash: { name: hashName },
						};
						const usages = Array.isArray(keyUsages) ? keyUsages : [];
						const pubUsages = usages.filter(
							(u) => u === 'encrypt' || u === 'wrapKey' || u === 'verify',
						);
						const privUsages = usages.filter(
							(u) => u === 'decrypt' || u === 'unwrapKey' || u === 'sign',
						);
						return {
							publicKey: new CryptoKey(
								'public',
								true,
								algObj,
								pubUsages,
								toU8(pair.spki),
							),
							privateKey: new CryptoKey(
								'private',
								extractable,
								algObj,
								privUsages,
								toU8(pair.pkcs8),
							),
						};
					}
					const lenBytes =
						algorithm && algorithm.length
							? Math.ceil(Number(algorithm.length) / 8)
							: 32;
					const raw = new Uint8Array(lenBytes);
					g.crypto.getRandomValues(raw);
					const algObj =
						typeof algorithm === 'string'
							? { name: algName }
							: { ...algorithm, name: algName };
					return new CryptoKey('secret', extractable, algObj, keyUsages, raw);
				});
			}
			encrypt(algorithm, key, data) {
				return runSubtle(() => {
					const algName = normAlgName(algorithm);
					if (
						algName === 'AES-GCM' ||
						algName === 'AES-CBC' ||
						algName === 'AES-CTR'
					) {
						if (typeof __rw_crypto_aes_crypt !== 'function') {
							throw new g.DOMException(
								`${algName} encrypt unavailable`,
								'NotSupportedError',
							);
						}
						const iv = toU8(
							algName === 'AES-CTR' ? algorithm.counter : algorithm.iv,
						);
						const aad =
							algName === 'AES-GCM' && algorithm.additionalData
								? u8ToArr(toU8(algorithm.additionalData))
								: null;
						const tagBits =
							algName === 'AES-GCM' && algorithm.tagLength
								? Number(algorithm.tagLength)
								: 128;
						const out = __rw_crypto_aes_crypt(
							algName,
							false,
							u8ToArr(key._raw),
							u8ToArr(iv),
							u8ToArr(toU8(data)),
							aad,
							tagBits,
						);
						if (!out) {
							throw new g.DOMException(
								`${algName} encrypt failed`,
								'OperationError',
							);
						}
						return toU8(out).slice().buffer;
					}
					if (algName === 'RSA-OAEP') {
						if (typeof __rw_crypto_rsa_oaep_encrypt !== 'function') {
							throw new g.DOMException(
								'RSA-OAEP encrypt unavailable',
								'NotSupportedError',
							);
						}
						const hash = normHashName(
							key && key.algorithm && key.algorithm.hash,
						);
						const label =
							algorithm && algorithm.label
								? toU8(algorithm.label)
								: new Uint8Array(0);
						const out = __rw_crypto_rsa_oaep_encrypt(
							hash,
							u8ToArr(key._raw),
							u8ToArr(toU8(data)),
							u8ToArr(label),
						);
						if (!out) {
							throw new g.DOMException(
								'RSA-OAEP encrypt failed',
								'OperationError',
							);
						}
						return toU8(out).slice().buffer;
					}
					throw new g.DOMException(
						`Unsupported encrypt algorithm: ${algName}`,
						'NotSupportedError',
					);
				});
			}
			decrypt(algorithm, key, data) {
				return runSubtle(() => {
					const algName = normAlgName(algorithm);
					if (
						algName === 'AES-GCM' ||
						algName === 'AES-CBC' ||
						algName === 'AES-CTR'
					) {
						if (typeof __rw_crypto_aes_crypt !== 'function') {
							throw new g.DOMException(
								`${algName} decrypt unavailable`,
								'NotSupportedError',
							);
						}
						const iv = toU8(
							algName === 'AES-CTR' ? algorithm.counter : algorithm.iv,
						);
						const aad =
							algName === 'AES-GCM' && algorithm.additionalData
								? u8ToArr(toU8(algorithm.additionalData))
								: null;
						const tagBits =
							algName === 'AES-GCM' && algorithm.tagLength
								? Number(algorithm.tagLength)
								: 128;
						const out = __rw_crypto_aes_crypt(
							algName,
							true,
							u8ToArr(key._raw),
							u8ToArr(iv),
							u8ToArr(toU8(data)),
							aad,
							tagBits,
						);
						if (!out) {
							throw new g.DOMException(
								`${algName} decrypt failed`,
								'OperationError',
							);
						}
						return toU8(out).slice().buffer;
					}
					if (algName === 'RSA-OAEP') {
						if (typeof __rw_crypto_rsa_oaep_decrypt !== 'function') {
							throw new g.DOMException(
								'RSA-OAEP decrypt unavailable',
								'NotSupportedError',
							);
						}
						const hash = normHashName(
							key && key.algorithm && key.algorithm.hash,
						);
						const label =
							algorithm && algorithm.label
								? toU8(algorithm.label)
								: new Uint8Array(0);
						const out = __rw_crypto_rsa_oaep_decrypt(
							hash,
							u8ToArr(key._raw),
							u8ToArr(toU8(data)),
							u8ToArr(label),
						);
						if (!out) {
							throw new g.DOMException(
								'RSA-OAEP decrypt failed',
								'OperationError',
							);
						}
						return toU8(out).slice().buffer;
					}
					throw new g.DOMException(
						`Unsupported decrypt algorithm: ${algName}`,
						'NotSupportedError',
					);
				});
			}
			sign(algorithm, key, data) {
				return runSubtle(() => {
					const algName = normAlgName(algorithm);
					if (algName === 'HMAC') {
						const hash = normHashName(key.algorithm.hash);
						const mac = __rw_crypto_hmac(hash, key._raw, toU8(data));
						return toU8(mac).slice().buffer;
					}
					if (
						(algName === 'ECDSA' ||
							algName === 'RSASSA-PKCS1-V1_5' ||
							algName === 'RSA-PSS') &&
						typeof __rw_crypto_sign === 'function'
					) {
						const hash = normHashName(
							(algorithm && algorithm.hash) ||
								(key.algorithm && key.algorithm.hash),
						);
						const saltLen =
							algName === 'RSA-PSS' &&
							algorithm &&
							algorithm.saltLength !== undefined
								? Number(algorithm.saltLength)
								: 32;
						const out = __rw_crypto_sign(
							algName,
							hash,
							u8ToArr(key._raw),
							u8ToArr(toU8(data)),
							saltLen,
						);
						if (!out) {
							throw new g.DOMException(
								`${algName} sign failed`,
								'OperationError',
							);
						}
						return toU8(out).slice().buffer;
					}
					throw new g.DOMException(
						`Unsupported sign algorithm: ${algName}`,
						'NotSupportedError',
					);
				});
			}
			verify(algorithm, key, signature, data) {
				return runSubtle(() => {
					const algName = normAlgName(algorithm);
					if (algName === 'HMAC') {
						const hash = normHashName(key.algorithm.hash);
						const expected = toU8(__rw_crypto_hmac(hash, key._raw, toU8(data)));
						const actual = toU8(signature);
						if (expected.length !== actual.length) return false;
						let diff = 0;
						for (let i = 0; i < expected.length; i++)
							diff |= expected[i] ^ actual[i];
						return diff === 0;
					}
					if (
						(algName === 'ECDSA' ||
							algName === 'RSASSA-PKCS1-V1_5' ||
							algName === 'RSA-PSS') &&
						typeof __rw_crypto_verify === 'function'
					) {
						const hash = normHashName(
							(algorithm && algorithm.hash) ||
								(key.algorithm && key.algorithm.hash),
						);
						const saltLen =
							algName === 'RSA-PSS' &&
							algorithm &&
							algorithm.saltLength !== undefined
								? Number(algorithm.saltLength)
								: 32;
						return Boolean(
							__rw_crypto_verify(
								algName,
								hash,
								u8ToArr(key._raw),
								u8ToArr(toU8(signature)),
								u8ToArr(toU8(data)),
								saltLen,
							),
						);
					}
					throw new g.DOMException(
						`Unsupported verify algorithm: ${algName}`,
						'NotSupportedError',
					);
				});
			}
			deriveBits(algorithm, baseKey, length) {
				return runSubtle(() => {
					const algName = normAlgName(algorithm);
					const outLen = Math.ceil((Number(length) || 0) / 8);
					if (algName === 'ECDH') {
						if (typeof __rw_crypto_ecdh_derive !== 'function') {
							throw new g.DOMException(
								'ECDH deriveBits unavailable',
								'NotSupportedError',
							);
						}
						const peer = algorithm && algorithm.public;
						if (!peer || !peer._raw) {
							throw new g.DOMException('ECDH requires public key', 'TypeError');
						}
						const secret = __rw_crypto_ecdh_derive(
							u8ToArr(baseKey._raw),
							u8ToArr(peer._raw),
						);
						if (!secret) {
							throw new g.DOMException(
								'ECDH deriveBits failed',
								'OperationError',
							);
						}
						const u8 = toU8(secret);
						return (outLen > 0 ? u8.slice(0, outLen) : u8.slice()).buffer;
					}
					if (algName === 'HKDF') {
						const hash = normHashName(algorithm.hash);
						const salt = algorithm.salt
							? toU8(algorithm.salt)
							: new Uint8Array(32);
						const info = algorithm.info
							? toU8(algorithm.info)
							: new Uint8Array(0);
						const prk = toU8(__rw_crypto_hmac(hash, salt, baseKey._raw));
						const blocks = [];
						let total = 0;
						let prev = new Uint8Array(0);
						let counter = 1;
						while (total < outLen) {
							const input = new Uint8Array(prev.length + info.length + 1);
							input.set(prev, 0);
							input.set(info, prev.length);
							input[prev.length + info.length] = counter++;
							prev = toU8(__rw_crypto_hmac(hash, prk, input));
							blocks.push(prev);
							total += prev.length;
						}
						return concatU8(blocks).slice(0, outLen).buffer;
					}
					if (algName === 'PBKDF2') {
						const hash = normHashName(algorithm.hash);
						const salt = toU8(algorithm.salt);
						const iters = Math.max(1, Number(algorithm.iterations) || 1);
						const hLen = toU8(
							__rw_crypto_digest(hash, new Uint8Array(0)),
						).length;
						const blocks = [];
						const numBlocks = Math.ceil(outLen / hLen);
						for (let b = 1; b <= numBlocks; b++) {
							const sb = new Uint8Array(salt.length + 4);
							sb.set(salt, 0);
							new DataView(sb.buffer).setUint32(salt.length, b, false);
							let u = toU8(__rw_crypto_hmac(hash, baseKey._raw, sb));
							const t = u.slice();
							for (let i = 1; i < iters; i++) {
								u = toU8(__rw_crypto_hmac(hash, baseKey._raw, u));
								for (let j = 0; j < t.length; j++) t[j] ^= u[j];
							}
							blocks.push(t);
						}
						return concatU8(blocks).slice(0, outLen).buffer;
					}
					throw new g.DOMException(
						`Unsupported deriveBits algorithm: ${algName}`,
						'NotSupportedError',
					);
				});
			}
			deriveKey(algorithm, baseKey, derivedKeyType, extractable, keyUsages) {
				const bitsLen = Number(derivedKeyType.length) || 256;
				return this.deriveBits(algorithm, baseKey, bitsLen).then((bits) =>
					this.importKey('raw', bits, derivedKeyType, extractable, keyUsages),
				);
			}
		}
		g.CryptoKey = CryptoKey;
		g.SubtleCrypto = SubtleCrypto;
		g.crypto.subtle = new SubtleCrypto();
	}

	/* ---- structuredClone ---- */
	if (typeof g.structuredClone !== 'function') {
		const ERROR_CTORS = {
			Error,
			TypeError,
			RangeError,
			ReferenceError,
			SyntaxError,
			URIError,
			EvalError,
		};
		g.structuredClone = function structuredClone(value, options) {
			if (
				options !== undefined &&
				options !== null &&
				typeof options !== 'object'
			) {
				throw new TypeError(
					"Failed to execute 'structuredClone': parameter 2 is not an object.",
				);
			}
			if (options && options.transfer !== undefined) {
				if (
					options.transfer === null ||
					typeof options.transfer[Symbol.iterator] !== 'function'
				) {
					throw new TypeError(
						"Failed to execute 'structuredClone': transfer is not iterable.",
					);
				}
				const seenTx = new Set();
				for (const item of options.transfer) {
					if (
						!(item instanceof ArrayBuffer) &&
						!(g.MessagePort && item instanceof g.MessagePort)
					) {
						throw new g.DOMException(
							'Value in transfer list is not transferable.',
							'DataCloneError',
						);
					}
					if (seenTx.has(item)) {
						throw new g.DOMException(
							'Duplicate value in transfer list.',
							'DataCloneError',
						);
					}
					seenTx.add(item);
				}
			}
			const seen =
				typeof WeakMap === 'function' &&
				WeakMap.prototype &&
				typeof WeakMap.prototype.has === 'function'
					? new WeakMap()
					: new Map();
			function clone(v) {
				if (v === null || v === undefined) return v;
				const t = typeof v;
				if (
					t === 'boolean' ||
					t === 'number' ||
					t === 'string' ||
					t === 'bigint'
				) {
					return v;
				}
				if (t === 'function' || t === 'symbol') {
					throw new g.DOMException(
						`Value of type ${t} could not be cloned.`,
						'DataCloneError',
					);
				}
				if (seen.has(v)) return seen.get(v);
				if (v instanceof Boolean) {
					const b = new Boolean(v.valueOf());
					seen.set(v, b);
					return b;
				}
				if (v instanceof Number) {
					const n = new Number(v.valueOf());
					seen.set(v, n);
					return n;
				}
				if (v instanceof String) {
					const s = new String(v.valueOf());
					seen.set(v, s);
					return s;
				}
				if (v instanceof Date) {
					const d = new Date(v.getTime());
					seen.set(v, d);
					return d;
				}
				if (v instanceof RegExp) {
					const r = new RegExp(v.source, v.flags);
					r.lastIndex = v.lastIndex;
					seen.set(v, r);
					return r;
				}
				if (v instanceof ArrayBuffer) {
					const ab = v.slice(0);
					seen.set(v, ab);
					return ab;
				}
				if (v instanceof DataView) {
					const dv = new DataView(
						v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength),
					);
					seen.set(v, dv);
					return dv;
				}
				if (ArrayBuffer.isView(v)) {
					const Ctor = v.constructor;
					const ta = new Ctor(
						v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength),
					);
					seen.set(v, ta);
					return ta;
				}
				if (isArrayLikeByteView(v)) {
					const ta = toU8(v);
					seen.set(v, ta);
					return ta;
				}
				if (g.File && v instanceof g.File) {
					const f = new g.File([v._u8.slice()], v.name, {
						type: v.type,
						lastModified: v.lastModified,
					});
					seen.set(v, f);
					return f;
				}
				if (g.Blob && v instanceof g.Blob) {
					const bl = new g.Blob([v._u8.slice()], { type: v.type });
					seen.set(v, bl);
					return bl;
				}
				if (g.DOMException && v instanceof g.DOMException) {
					const de = new g.DOMException(v.message, v.name);
					seen.set(v, de);
					return de;
				}
				if (v instanceof Error) {
					const Ctor = ERROR_CTORS[v.name] || Error;
					const e = new Ctor(v.message);
					e.name = v.name;
					if (v.stack !== undefined) e.stack = v.stack;
					seen.set(v, e);
					return e;
				}
				if (v instanceof Map) {
					const m = new Map();
					seen.set(v, m);
					for (const [mk, mv] of v) m.set(clone(mk), clone(mv));
					return m;
				}
				if (v instanceof Set) {
					const s = new Set();
					seen.set(v, s);
					for (const sv of v) s.add(clone(sv));
					return s;
				}
				if (Array.isArray(v)) {
					const a = new Array(v.length);
					seen.set(v, a);
					for (let i = 0; i < v.length; i++) {
						if (i in v) a[i] = clone(v[i]);
					}
					return a;
				}
				const o = {};
				seen.set(v, o);
				for (const k of Object.keys(v)) o[k] = clone(v[k]);
				return o;
			}
			return clone(value);
		};
	}

	/* ---- MessageChannel / MessagePort / BroadcastChannel ---- */
	if (typeof g.MessageChannel !== 'function') {
		class MessagePort extends g.EventTarget {
			constructor() {
				super();
				this._other = null;
				this._closed = false;
				this._started = false;
				this._queue = [];
				this._onmessage = null;
				this.onmessageerror = null;
			}
			get onmessage() {
				return this._onmessage;
			}
			set onmessage(fn) {
				this._onmessage = typeof fn === 'function' ? fn : null;
				if (this._onmessage) this.start();
			}
			_deliver(ev) {
				if (this._closed) return;
				if (typeof this._onmessage === 'function') this._onmessage(ev);
				this.dispatchEvent(ev);
			}
			start() {
				if (this._started) return;
				this._started = true;
				const q = this._queue.splice(0);
				for (const ev of q) {
					const schedule =
						typeof g.setTimeout === 'function'
							? (fn) => g.setTimeout(fn, 0)
							: g.queueMicrotask;
					schedule(() => this._deliver(ev));
				}
			}
			close() {
				this._closed = true;
				this._queue.length = 0;
			}
			postMessage(data, transfer) {
				if (arguments.length < 1) {
					throw new TypeError(
						"Failed to execute 'postMessage' on 'MessagePort': 1 argument required.",
					);
				}
				if (this._closed || !this._other || this._other._closed) return;
				const target = this._other;
				const cloned = g.structuredClone(data);
				const rawTransfer = Array.isArray(transfer)
					? transfer
					: transfer !== null &&
						  typeof transfer === 'object' &&
						  Array.isArray(transfer.transfer)
						? transfer.transfer
						: null;
				const ports = [];
				if (rawTransfer) {
					for (let i = 0; i < rawTransfer.length; i++) {
						const item = rawTransfer[i];
						if (
							item !== null &&
							typeof item === 'object' &&
							(item instanceof MessagePort ||
								(typeof item.postMessage === 'function' &&
									(typeof item.start === 'function' ||
										typeof item.close === 'function' ||
										'onmessage' in item)))
						) {
							ports.push(item);
						}
					}
				}
				let ev;
				try {
					ev = new g.MessageEvent('message', { data: cloned, ports });
				} catch {
					ev = new g.MessageEvent('message', { data: cloned });
					try {
						Object.defineProperty(ev, 'ports', {
							value: ports,
							configurable: true,
							enumerable: true,
						});
					} catch {
						ev.ports = ports;
					}
				}
				if (!target._started) {
					target._queue.push(ev);
					return;
				}
				const schedule =
					typeof g.setTimeout === 'function'
						? (fn) => g.setTimeout(fn, 0)
						: g.queueMicrotask;
				schedule(() => target._deliver(ev));
			}
		}
		g.MessagePort = MessagePort;
		g.MessageChannel = class MessageChannel {
			constructor() {
				this.port1 = new MessagePort();
				this.port2 = new MessagePort();
				this.port1._other = this.port2;
				this.port2._other = this.port1;
			}
		};
	}

	if (typeof g.BroadcastChannel !== 'function') {
		const bcBus = new Map();
		g.BroadcastChannel = class BroadcastChannel extends g.EventTarget {
			constructor(name) {
				if (arguments.length < 1) {
					throw new TypeError(
						"Failed to construct 'BroadcastChannel': 1 argument required.",
					);
				}
				super();
				this.name = String(name);
				this.onmessage = null;
				this.onmessageerror = null;
				this._closed = false;
				let set = bcBus.get(this.name);
				if (!set) {
					set = new Set();
					bcBus.set(this.name, set);
				}
				set.add(this);
			}
			postMessage(data) {
				if (arguments.length < 1) {
					throw new TypeError(
						"Failed to execute 'postMessage' on 'BroadcastChannel': 1 argument required.",
					);
				}
				if (this._closed)
					throw new g.DOMException('Channel is closed', 'InvalidStateError');
				const set = bcBus.get(this.name);
				if (!set) return;
				for (const ch of set) {
					if (ch === this || ch._closed) continue;
					const cloned = g.structuredClone(data);
					g.queueMicrotask(() => {
						if (ch._closed) return;
						const ev = new g.MessageEvent('message', { data: cloned });
						if (typeof ch.onmessage === 'function') ch.onmessage(ev);
						ch.dispatchEvent(ev);
					});
				}
			}
			close() {
				this._closed = true;
				bcBus.get(this.name)?.delete(this);
			}
		};
	}

	/* ---- Performance Timeline ---- */
	if (g.performance && typeof g.performance.mark !== 'function') {
		const entries = [];
		class PerformanceEntry {
			constructor(name, entryType, startTime, duration = 0) {
				this.name = name;
				this.entryType = entryType;
				this.startTime = startTime;
				this.duration = duration;
			}
			toJSON() {
				return {
					name: this.name,
					entryType: this.entryType,
					startTime: this.startTime,
					duration: this.duration,
				};
			}
		}
		class PerformanceMark extends PerformanceEntry {
			constructor(name, opts = {}) {
				super(name, 'mark', opts.startTime ?? g.performance.now(), 0);
				this.detail = opts.detail ?? null;
			}
		}
		class PerformanceMeasure extends PerformanceEntry {
			constructor(name, startTime, duration, detail = null) {
				super(name, 'measure', startTime, duration);
				this.detail = detail;
			}
		}
		g.PerformanceEntry = PerformanceEntry;
		g.PerformanceMark = PerformanceMark;
		g.PerformanceMeasure = PerformanceMeasure;
		g.PerformanceObserver = class PerformanceObserver {
			constructor(cb) {
				this._cb = cb;
			}
			observe() {}
			disconnect() {}
			takeRecords() {
				return [];
			}
		};
		g.PerformanceObserver.supportedEntryTypes = ['mark', 'measure'];
		g.performance.mark = (name, opts) => {
			const m = new PerformanceMark(String(name), opts);
			entries.push(m);
			return m;
		};
		g.performance.measure = (name, startOrOpts, endMark) => {
			let start = 0;
			let end = g.performance.now();
			let detail = null;
			if (startOrOpts && typeof startOrOpts === 'object') {
				detail = startOrOpts.detail ?? null;
				if (typeof startOrOpts.start === 'number') start = startOrOpts.start;
				else if (typeof startOrOpts.start === 'string') {
					const found = [...entries]
						.reverse()
						.find((e) => e.name === startOrOpts.start);
					if (found) start = found.startTime;
				}
				if (typeof startOrOpts.end === 'number') end = startOrOpts.end;
				else if (typeof startOrOpts.end === 'string') {
					const found = [...entries]
						.reverse()
						.find((e) => e.name === startOrOpts.end);
					if (found) end = found.startTime;
				}
			} else if (typeof startOrOpts === 'string') {
				const found = [...entries]
					.reverse()
					.find((e) => e.name === startOrOpts);
				if (found) start = found.startTime;
				if (typeof endMark === 'string') {
					const f2 = [...entries].reverse().find((e) => e.name === endMark);
					if (f2) end = f2.startTime;
				}
			}
			const m = new PerformanceMeasure(
				String(name),
				start,
				Math.max(0, end - start),
				detail,
			);
			entries.push(m);
			return m;
		};
		g.performance.getEntries = () => entries.slice();
		g.performance.getEntriesByType = (t) =>
			entries.filter((e) => e.entryType === t);
		g.performance.getEntriesByName = (n, t) =>
			entries.filter((e) => e.name === n && (!t || e.entryType === t));
		g.performance.clearMarks = (n) => {
			for (let i = entries.length - 1; i >= 0; i--) {
				if (entries[i].entryType === 'mark' && (!n || entries[i].name === n)) {
					entries.splice(i, 1);
				}
			}
		};
		g.performance.clearMeasures = (n) => {
			for (let i = entries.length - 1; i >= 0; i--) {
				if (
					entries[i].entryType === 'measure' &&
					(!n || entries[i].name === n)
				) {
					entries.splice(i, 1);
				}
			}
		};
		g.performance.toJSON = () => ({ timeOrigin: g.performance.timeOrigin });
	}

	/* ---- Navigator / Web Locks / Worker environment props ---- */
	if (typeof g.navigator === 'undefined') {
		const lockQueues = new Map();
		const locks = {
			async request(name, optsOrCb, maybeCb) {
				const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
				const key = String(name);
				const prev = lockQueues.get(key) || Promise.resolve();
				let release;
				const mine = new Promise((r) => {
					release = r;
				});
				lockQueues.set(
					key,
					prev.then(() => mine),
				);
				await prev;
				try {
					return await cb({ name: key, mode: 'exclusive' });
				} finally {
					release();
				}
			},
			async query() {
				return { held: [], pending: [] };
			},
		};
		g.navigator = {
			userAgent:
				'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
			language: 'en-US',
			languages: ['en-US', 'en'],
			hardwareConcurrency: 4,
			platform: 'Linux x86_64',
			onLine: true,
			deviceMemory: 8,
			maxTouchPoints: 0,
			vendor: 'Google Inc.',
			cookieEnabled: true,
			locks,
		};
	}
	if (typeof g.isSecureContext === 'undefined') g.isSecureContext = true;
	if (typeof g.crossOriginIsolated === 'undefined')
		g.crossOriginIsolated = false;
	if (typeof g.origin === 'undefined') g.origin = 'null';
	if (typeof g.reportError !== 'function') {
		g.reportError = (err) => g.console.error(err);
	}

	/* ---- Complete console methods ---- */
	if (g.console) {
		const counts = new Map();
		const timers = new Map();
		g.console.assert = (cond, ...args) => {
			if (!cond) g.console.error('Assertion failed:', ...args);
		};
		g.console.count = (label = 'default') => {
			const k = String(label);
			const n = (counts.get(k) || 0) + 1;
			counts.set(k, n);
			g.console.log(`${k}: ${n}`);
		};
		g.console.countReset = (label = 'default') => counts.delete(String(label));
		g.console.dir = (obj) => g.console.log(obj);
		g.console.dirxml = (...args) => g.console.log(...args);
		g.console.group = (...args) => g.console.log(...args);
		g.console.groupCollapsed = (...args) => g.console.log(...args);
		g.console.groupEnd = () => {};
		g.console.table = (data) => g.console.log(data);
		g.console.time = (label = 'default') =>
			timers.set(String(label), g.performance.now());
		g.console.timeLog = (label = 'default', ...args) => {
			const t = timers.get(String(label));
			if (t !== undefined)
				g.console.log(`${label}: ${g.performance.now() - t} ms`, ...args);
		};
		g.console.timeEnd = (label = 'default') => {
			const k = String(label);
			const t = timers.get(k);
			if (t !== undefined) {
				timers.delete(k);
				g.console.log(`${k}: ${g.performance.now() - t} ms`);
			}
		};
		g.console.clear = () => {};
	}

	/* ---- Geometry & ImageData ---- */
	if (typeof g.DOMPointReadOnly !== 'function') {
		g.DOMPointReadOnly = class DOMPointReadOnly {
			constructor(x = 0, y = 0, z = 0, w = 1) {
				this.x = Number(x);
				this.y = Number(y);
				this.z = Number(z);
				this.w = Number(w);
			}
			toJSON() {
				return { x: this.x, y: this.y, z: this.z, w: this.w };
			}
		};
		g.DOMPoint = class DOMPoint extends g.DOMPointReadOnly {};
	}
	if (typeof g.DOMRectReadOnly !== 'function') {
		g.DOMRectReadOnly = class DOMRectReadOnly {
			constructor(x = 0, y = 0, width = 0, height = 0) {
				this.x = Number(x);
				this.y = Number(y);
				this.width = Number(width);
				this.height = Number(height);
			}
			get top() {
				return Math.min(this.y, this.y + this.height);
			}
			get bottom() {
				return Math.max(this.y, this.y + this.height);
			}
			get left() {
				return Math.min(this.x, this.x + this.width);
			}
			get right() {
				return Math.max(this.x, this.x + this.width);
			}
			toJSON() {
				return {
					x: this.x,
					y: this.y,
					width: this.width,
					height: this.height,
					top: this.top,
					right: this.right,
					bottom: this.bottom,
					left: this.left,
				};
			}
		};
		g.DOMRect = class DOMRect extends g.DOMRectReadOnly {};
	}
	if (typeof g.DOMMatrixReadOnly !== 'function') {
		g.DOMMatrixReadOnly = class DOMMatrixReadOnly {
			constructor(init) {
				const d =
					Array.isArray(init) && init.length >= 6 ? init : [1, 0, 0, 1, 0, 0];
				this.a = Number(d[0]);
				this.b = Number(d[1]);
				this.c = Number(d[2]);
				this.d = Number(d[3]);
				this.e = Number(d[4]);
				this.f = Number(d[5]);
				this.m11 = this.a;
				this.m12 = this.b;
				this.m21 = this.c;
				this.m22 = this.d;
				this.m41 = this.e;
				this.m42 = this.f;
				this.is2D = true;
			}
			transformPoint(p = {}) {
				const x = Number(p.x) || 0;
				const y = Number(p.y) || 0;
				return new g.DOMPoint(
					this.a * x + this.c * y + this.e,
					this.b * x + this.d * y + this.f,
				);
			}
			translate(tx = 0, ty = 0) {
				return new g.DOMMatrix([
					this.a,
					this.b,
					this.c,
					this.d,
					this.a * tx + this.c * ty + this.e,
					this.b * tx + this.d * ty + this.f,
				]);
			}
			scale(sx = 1, sy = sx) {
				return new g.DOMMatrix([
					this.a * sx,
					this.b * sx,
					this.c * sy,
					this.d * sy,
					this.e,
					this.f,
				]);
			}
		};
		g.DOMMatrix = class DOMMatrix extends g.DOMMatrixReadOnly {};
	}
	if (typeof g.DOMQuad !== 'function') {
		g.DOMQuad = class DOMQuad {
			constructor(p1, p2, p3, p4) {
				this.p1 = new g.DOMPoint(p1?.x, p1?.y, p1?.z, p1?.w ?? 1);
				this.p2 = new g.DOMPoint(p2?.x, p2?.y, p2?.z, p2?.w ?? 1);
				this.p3 = new g.DOMPoint(p3?.x, p3?.y, p3?.z, p3?.w ?? 1);
				this.p4 = new g.DOMPoint(p4?.x, p4?.y, p4?.z, p4?.w ?? 1);
			}
			getBounds() {
				const xs = [this.p1.x, this.p2.x, this.p3.x, this.p4.x];
				const ys = [this.p1.y, this.p2.y, this.p3.y, this.p4.y];
				const minX = Math.min(...xs);
				const minY = Math.min(...ys);
				return new g.DOMRect(
					minX,
					minY,
					Math.max(...xs) - minX,
					Math.max(...ys) - minY,
				);
			}
		};
	}
	if (typeof g.ImageData !== 'function') {
		g.ImageData = class ImageData {
			constructor(a, b, c) {
				if (a instanceof Uint8ClampedArray) {
					this.data = a;
					this.width = Number(b);
					this.height =
						c !== undefined ? Number(c) : a.length / (4 * this.width);
				} else {
					this.width = Number(a);
					this.height = Number(b);
					this.data = new Uint8ClampedArray(this.width * this.height * 4);
				}
			}
		};
	}

	/* ---- Scheduler API ---- */
	if (typeof g.scheduler === 'undefined') {
		g.scheduler = {
			yield: () => new Promise((r) => g.setTimeout(r, 0)),
			postTask: (cb, opts = {}) =>
				new Promise((resolve, reject) => {
					g.setTimeout(
						() => {
							try {
								resolve(cb());
							} catch (e) {
								reject(e);
							}
						},
						Math.max(0, Number(opts.delay) || 0),
					);
				}),
		};
	}

	/* ---- Uint8Array base64 / hex helpers (ES2025) ---- */
	if (typeof Uint8Array.fromBase64 !== 'function') {
		Uint8Array.fromBase64 = (b64) => {
			const bin = g.atob(b64);
			const out = new Uint8Array(bin.length);
			for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
			return out;
		};
	}
	if (typeof Uint8Array.prototype.toBase64 !== 'function') {
		Uint8Array.prototype.toBase64 = function () {
			let bin = '';
			for (let i = 0; i < this.length; i++) bin += String.fromCharCode(this[i]);
			return g.btoa(bin);
		};
	}
	if (typeof Uint8Array.fromHex !== 'function') {
		Uint8Array.fromHex = (hex) => {
			const s = String(hex).trim();
			const out = new Uint8Array(Math.floor(s.length / 2));
			for (let i = 0; i < out.length; i++) {
				out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
			}
			return out;
		};
	}
	if (typeof Uint8Array.prototype.toHex !== 'function') {
		Uint8Array.prototype.toHex = function () {
			let s = '';
			for (let i = 0; i < this.length; i++)
				s += this[i].toString(16).padStart(2, '0');
			return s;
		};
	}

	/* ---- FileReader (real async Blob reader) ---- */
	if (typeof g.FileReader !== 'function') {
		class FileReader extends g.EventTarget {
			constructor() {
				super();
				this.readyState = 0;
				this.result = null;
				this.error = null;
				this.onloadstart = null;
				this.onprogress = null;
				this.onload = null;
				this.onabort = null;
				this.onerror = null;
				this.onloadend = null;
				this._aborted = false;
			}
			_fire(type, loaded, total) {
				const ev = new g.ProgressEvent(type, {
					lengthComputable: total > 0,
					loaded,
					total,
				});
				const prop = this[`on${type}`];
				if (typeof prop === 'function') prop.call(this, ev);
				this.dispatchEvent(ev);
			}
			_startRead(blob, convert) {
				if (!(blob instanceof g.Blob)) {
					throw new TypeError(
						"Failed to execute read on 'FileReader': parameter 1 is not of type 'Blob'.",
					);
				}
				if (this.readyState === 1) {
					throw new g.DOMException(
						'The FileReader is already reading a Blob.',
						'InvalidStateError',
					);
				}
				this._aborted = false;
				this.error = null;
				this.result = null;
				this.readyState = 1;
				const bytes = blob._u8 ? blob._u8.slice() : new Uint8Array(0);
				const total = bytes.byteLength;
				this._fire('loadstart', 0, total);
				g.queueMicrotask(() => {
					if (this._aborted) return;
					try {
						this.result = convert(bytes, blob.type || '');
						this.readyState = 2;
						this._fire('progress', total, total);
						this._fire('load', total, total);
						this._fire('loadend', total, total);
					} catch (err) {
						this.error = err;
						this.readyState = 2;
						this._fire('error', 0, total);
						this._fire('loadend', 0, total);
					}
				});
			}
			readAsArrayBuffer(blob) {
				this._startRead(blob, (u8) => u8.buffer);
			}
			readAsText(blob, encoding = 'utf-8') {
				const td = new g.TextDecoder(encoding);
				this._startRead(blob, (u8) => td.decode(u8));
			}
			readAsBinaryString(blob) {
				this._startRead(blob, (u8) => {
					let s = '';
					for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
					return s;
				});
			}
			readAsDataURL(blob) {
				this._startRead(blob, (u8, mime) => {
					let bin = '';
					for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
					return `data:${mime || 'application/octet-stream'};base64,${g.btoa(bin)}`;
				});
			}
			abort() {
				if (this.readyState !== 1) return;
				this._aborted = true;
				this.readyState = 2;
				this.result = null;
				this._fire('abort', 0, 0);
				this._fire('loadend', 0, 0);
			}
		}
		FileReader.EMPTY = 0;
		FileReader.LOADING = 1;
		FileReader.DONE = 2;
		FileReader.prototype.EMPTY = 0;
		FileReader.prototype.LOADING = 1;
		FileReader.prototype.DONE = 2;
		g.FileReader = FileReader;
	}

	/* ---- Real Storage backed by rw_session_store ---- */
	if (typeof g.Storage !== 'function') {
		const KEYS_SENTINEL = '\x01__rw_storage_keys__';
		function activeStorageOrigin() {
			try {
				const rawUrl = (g.__rw_state && g.__rw_state.url) || 'about:blank';
				const u = new g.URL(rawUrl);
				return u.origin && u.origin !== 'null' ? u.origin : 'null';
			} catch {
				return 'null';
			}
		}
		function hostStorageKeys(origin, isSession) {
			try {
				let raw;
				try {
					raw = __rw_storage_keys(origin, !!isSession);
				} catch {
					raw = undefined;
				}
				if (raw === undefined || raw === null) {
					raw = __rw_storage_get(origin, KEYS_SENTINEL, !!isSession);
				}
				if (Array.isArray(raw)) return raw;
				if (typeof raw === 'string' && raw.startsWith('[')) {
					const parsed = JSON.parse(raw);
					if (Array.isArray(parsed)) return parsed;
				}
			} catch {
				// Fall through to empty list.
			}
			return [];
		}
		class Storage {
			constructor(isSession) {
				this._isSession = !!isSession;
			}
			get length() {
				return hostStorageKeys(activeStorageOrigin(), this._isSession).length;
			}
			key(index) {
				if (arguments.length < 1) {
					throw new TypeError(
						"Failed to execute 'key' on 'Storage': 1 argument required.",
					);
				}
				const idx = Number(index) >>> 0;
				const keys = hostStorageKeys(activeStorageOrigin(), this._isSession);
				return idx < keys.length ? keys[idx] : null;
			}
			getItem(key) {
				if (arguments.length < 1) {
					throw new TypeError(
						"Failed to execute 'getItem' on 'Storage': 1 argument required.",
					);
				}
				try {
					const v = __rw_storage_get(
						activeStorageOrigin(),
						String(key),
						this._isSession,
					);
					return v === undefined || v === null ? null : String(v);
				} catch {
					return null;
				}
			}
			setItem(key, value) {
				if (arguments.length < 2) {
					throw new TypeError(
						"Failed to execute 'setItem' on 'Storage': 2 arguments required.",
					);
				}
				__rw_storage_set(
					activeStorageOrigin(),
					String(key),
					String(value),
					this._isSession,
				);
			}
			removeItem(key) {
				if (arguments.length < 1) {
					throw new TypeError(
						"Failed to execute 'removeItem' on 'Storage': 1 argument required.",
					);
				}
				try {
					__rw_storage_remove(
						activeStorageOrigin(),
						String(key),
						this._isSession,
					);
				} catch {
					// Ignore if host hook unavailable.
				}
			}
			clear() {
				try {
					__rw_storage_clear(activeStorageOrigin(), this._isSession);
				} catch {
					// Ignore if host hook unavailable.
				}
			}
		}
		g.Storage = Storage;
		g.localStorage = new Storage(false);
		g.sessionStorage = new Storage(true);
	}

	/* ---- Real Location & History ---- */
	if (typeof g.PopStateEvent !== 'function') {
		g.PopStateEvent = class PopStateEvent extends g.Event {
			constructor(type, init = {}) {
				super(type, init);
				this.state = init.state !== undefined ? init.state : null;
			}
		};
	}
	if (typeof g.Location !== 'function') {
		function parseActiveUrl() {
			const raw = (g.__rw_state && g.__rw_state.url) || 'about:blank';
			try {
				return new g.URL(raw);
			} catch {
				return new g.URL('about:blank');
			}
		}
		class Location {
			get href() {
				return parseActiveUrl().href;
			}
			set href(val) {
				this.assign(val);
			}
			get origin() {
				return parseActiveUrl().origin;
			}
			get protocol() {
				return parseActiveUrl().protocol;
			}
			get host() {
				return parseActiveUrl().host;
			}
			get hostname() {
				return parseActiveUrl().hostname;
			}
			get port() {
				return parseActiveUrl().port;
			}
			get pathname() {
				return parseActiveUrl().pathname;
			}
			get search() {
				return parseActiveUrl().search;
			}
			get hash() {
				return parseActiveUrl().hash;
			}
			assign(url) {
				if (arguments.length < 1) {
					throw new TypeError(
						"Failed to execute 'assign' on 'Location': 1 argument required.",
					);
				}
				const resolved = new g.URL(String(url), this.href).href;
				if (g.__rw_state) g.__rw_state.navigate(resolved, false);
			}
			replace(url) {
				if (arguments.length < 1) {
					throw new TypeError(
						"Failed to execute 'replace' on 'Location': 1 argument required.",
					);
				}
				const resolved = new g.URL(String(url), this.href).href;
				if (g.__rw_state) g.__rw_state.navigate(resolved, true);
			}
			reload() {
				if (g.__rw_state) {
					g.__rw_state.emitWireCustom({
						kind: 'REMOTE_NAVIGATE',
						tabId: g.__rw_state.tabId,
						url: this.href,
					});
				}
			}
			toString() {
				return this.href;
			}
		}
		g.Location = Location;
		g.location = new Location();
	}

	if (typeof g.History !== 'function') {
		class History {
			constructor() {
				this._entries = [{ url: g.location.href, state: null }];
				this._index = 0;
				this._scrollRestoration = 'auto';
			}
			get length() {
				return this._entries.length;
			}
			get state() {
				return this._entries[this._index]?.state ?? null;
			}
			get scrollRestoration() {
				return this._scrollRestoration;
			}
			set scrollRestoration(v) {
				if (v === 'auto' || v === 'manual') this._scrollRestoration = v;
			}
			_resolveSameOriginUrl(url) {
				if (url === undefined || url === null || url === '') {
					return g.location.href;
				}
				const cur = new g.URL(g.location.href);
				const next = new g.URL(String(url), cur);
				if (cur.origin !== 'null' && next.origin !== cur.origin) {
					throw new g.DOMException(
						`A history state object with URL '${next.href}' cannot be created in a document with origin '${cur.origin}'.`,
						'SecurityError',
					);
				}
				return next.href;
			}
			pushState(data, _unused, url) {
				if (arguments.length < 2) {
					throw new TypeError(
						"Failed to execute 'pushState' on 'History': 2 arguments required.",
					);
				}
				const cloned = g.structuredClone(data);
				const nextUrl = this._resolveSameOriginUrl(url);
				this._entries = this._entries.slice(0, this._index + 1);
				this._entries.push({ url: nextUrl, state: cloned });
				this._index = this._entries.length - 1;
				if (g.__rw_state) g.__rw_state.navigate(nextUrl, false);
			}
			replaceState(data, _unused, url) {
				if (arguments.length < 2) {
					throw new TypeError(
						"Failed to execute 'replaceState' on 'History': 2 arguments required.",
					);
				}
				const cloned = g.structuredClone(data);
				const nextUrl = this._resolveSameOriginUrl(url);
				this._entries[this._index] = { url: nextUrl, state: cloned };
				if (g.__rw_state) g.__rw_state.navigate(nextUrl, true);
			}
			go(delta = 0) {
				const d = Math.trunc(Number(delta) || 0);
				if (d === 0) {
					g.location.reload();
					return;
				}
				const target = this._index + d;
				if (target < 0 || target >= this._entries.length) return;
				this._index = target;
				const entry = this._entries[this._index];
				if (g.__rw_state) g.__rw_state.navigate(entry.url, true);
				g.queueMicrotask(() => {
					const ev = new g.PopStateEvent('popstate', {
						state: g.structuredClone(entry.state),
					});
					if (typeof g.onpopstate === 'function') g.onpopstate(ev);
					if (typeof g.dispatchEvent === 'function') g.dispatchEvent(ev);
				});
			}
			back() {
				this.go(-1);
			}
			forward() {
				this.go(1);
			}
		}
		g.History = History;
		g.history = new History();
		if (g.__rw_state) {
			g.__rw_state.onUrlChange = (url) => {
				if (g.history._entries[g.history._index]) {
					g.history._entries[g.history._index].url = String(
						url || 'about:blank',
					);
				}
			};
		}
	}

	/* ---- Real Screen & matchMedia backed by worker viewport geometry ---- */
	function readRealViewport() {
		try {
			const raw = __rw_viewport_get();
			if (raw !== undefined && raw !== null) {
				const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
				if (parsed && typeof parsed === 'object') {
					const w = Number(parsed.width);
					const h = Number(parsed.height);
					const dpr = Number(parsed.dpr);
					const fps = Number(parsed.fps);
					if (Number.isFinite(w) && w >= 16 && Number.isFinite(h) && h >= 16) {
						const vp = {
							width: Math.round(w),
							height: Math.round(h),
							dpr: Number.isFinite(dpr) && dpr > 0 ? dpr : 1,
							fps: Number.isFinite(fps) && fps >= 1 ? Math.round(fps) : 30,
						};
						if (g.__rw_state) g.__rw_state.viewport = vp;
						return vp;
					}
				}
			}
		} catch {
			// Fall back to last known WIRE_OP_INIT viewport.
		}
		return (
			(g.__rw_state && g.__rw_state.viewport) || {
				width: 1280,
				height: 720,
				dpr: 1,
				fps: 30,
			}
		);
	}

	if (typeof g.Screen !== 'function') {
		class Screen {
			get width() {
				return readRealViewport().width;
			}
			get height() {
				return readRealViewport().height;
			}
			get availWidth() {
				return readRealViewport().width;
			}
			get availHeight() {
				return readRealViewport().height;
			}
			get availLeft() {
				return 0;
			}
			get availTop() {
				return 0;
			}
			get colorDepth() {
				return 24;
			}
			get pixelDepth() {
				return 24;
			}
			get orientation() {
				const vp = readRealViewport();
				return {
					angle: 0,
					type:
						vp.width >= vp.height ? 'landscape-primary' : 'portrait-primary',
					onchange: null,
				};
			}
		}
		g.Screen = Screen;
		g.screen = new Screen();
		Object.defineProperty(g, 'innerWidth', {
			configurable: true,
			get: () => readRealViewport().width,
		});
		Object.defineProperty(g, 'innerHeight', {
			configurable: true,
			get: () => readRealViewport().height,
		});
		Object.defineProperty(g, 'outerWidth', {
			configurable: true,
			get: () => readRealViewport().width,
		});
		Object.defineProperty(g, 'outerHeight', {
			configurable: true,
			get: () => readRealViewport().height,
		});
		Object.defineProperty(g, 'devicePixelRatio', {
			configurable: true,
			get: () => readRealViewport().dpr,
		});
	}

	if (typeof g.matchMedia !== 'function') {
		if (typeof g.MediaQueryListEvent !== 'function') {
			g.MediaQueryListEvent = class MediaQueryListEvent extends g.Event {
				constructor(type, init = {}) {
					super(type, init);
					this.media = String(init.media ?? '');
					this.matches = !!init.matches;
				}
			};
		}
		function parseCssLenPx(raw) {
			const m = String(raw)
				.trim()
				.match(/^(-?\d+(?:\.\d+)?)(px|em|rem|vw|vh)?$/i);
			if (!m) return NaN;
			const v = Number(m[1]);
			const u = (m[2] || 'px').toLowerCase();
			if (u === 'px') return v;
			if (u === 'em' || u === 'rem') return v * 16;
			const vp = readRealViewport();
			if (u === 'vw') return (v * vp.width) / 100;
			if (u === 'vh') return (v * vp.height) / 100;
			return v;
		}
		function parseRatio(raw) {
			const m = String(raw)
				.trim()
				.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
			if (m) {
				const den = Number(m[2]);
				return den > 0 ? Number(m[1]) / den : NaN;
			}
			return Number(raw);
		}
		function cmpOp(a, op, b) {
			if (Number.isNaN(a) || Number.isNaN(b)) return false;
			if (op === '<=') return a <= b;
			if (op === '<') return a < b;
			if (op === '>=') return a >= b;
			if (op === '>') return a > b;
			return Math.abs(a - b) < 1e-6;
		}
		function evalFeature(expr, vp) {
			const s = expr.trim().toLowerCase();
			// Range syntax: e.g. "600px <= width <= 1200px" or "width >= 768px"
			const mRange3 = s.match(
				/^([^\s<>=]+)\s*(<=|<|>=|>)\s*(width|height)\s*(<=|<|>=|>)\s*([^\s<>=]+)$/,
			);
			if (mRange3) {
				const actual = mRange3[3] === 'width' ? vp.width : vp.height;
				return (
					cmpOp(parseCssLenPx(mRange3[1]), mRange3[2], actual) &&
					cmpOp(actual, mRange3[4], parseCssLenPx(mRange3[5]))
				);
			}
			const mRange2 = s.match(/^(width|height)\s*(<=|<|>=|>|=)\s*(.+)$/);
			if (mRange2) {
				const actual = mRange2[1] === 'width' ? vp.width : vp.height;
				return cmpOp(actual, mRange2[2], parseCssLenPx(mRange2[3]));
			}
			const colon = s.indexOf(':');
			if (colon < 0) {
				if (s === 'color') return true;
				if (s === 'hover') return true;
				if (s === 'pointer') return true;
				return false;
			}
			const feat = s.slice(0, colon).trim();
			const val = s.slice(colon + 1).trim();
			if (feat === 'min-width') return vp.width >= parseCssLenPx(val);
			if (feat === 'max-width') return vp.width <= parseCssLenPx(val);
			if (feat === 'width') return vp.width === parseCssLenPx(val);
			if (feat === 'min-height') return vp.height >= parseCssLenPx(val);
			if (feat === 'max-height') return vp.height <= parseCssLenPx(val);
			if (feat === 'height') return vp.height === parseCssLenPx(val);
			if (feat === 'orientation') {
				return val === (vp.width >= vp.height ? 'landscape' : 'portrait');
			}
			if (feat === 'min-aspect-ratio')
				return vp.width / vp.height >= parseRatio(val);
			if (feat === 'max-aspect-ratio')
				return vp.width / vp.height <= parseRatio(val);
			if (feat === 'aspect-ratio') {
				return Math.abs(vp.width / vp.height - parseRatio(val)) < 1e-4;
			}
			if (
				feat === 'min-resolution' ||
				feat === 'max-resolution' ||
				feat === 'resolution'
			) {
				const rm = val.match(/^(\d+(?:\.\d+)?)(dppx|x|dpi)$/);
				if (!rm) return false;
				const dppx = rm[2] === 'dpi' ? Number(rm[1]) / 96 : Number(rm[1]);
				if (feat === 'min-resolution') return vp.dpr >= dppx;
				if (feat === 'max-resolution') return vp.dpr <= dppx;
				return Math.abs(vp.dpr - dppx) < 1e-4;
			}
			if (feat === 'prefers-color-scheme') return val === 'light';
			if (feat === 'prefers-reduced-motion') return val === 'no-preference';
			if (feat === 'hover') return val === 'hover';
			if (feat === 'pointer') return val === 'fine';
			if (feat === 'color') return Number(val) <= 8;
			return false;
		}
		function evalMediaQueryList(query, vp) {
			const trimmed = String(query).trim();
			if (!trimmed) return true;
			const parts = trimmed.split(',');
			for (const rawPart of parts) {
				let p = rawPart.trim();
				if (!p) continue;
				let negate = false;
				if (/^not\s+/i.test(p)) {
					negate = true;
					p = p.replace(/^not\s+/i, '').trim();
				} else if (/^only\s+/i.test(p)) {
					p = p.replace(/^only\s+/i, '').trim();
				}
				const tokens = p.split(/\s+and\s+/i);
				let ok = true;
				for (const tok of tokens) {
					const t = tok.trim();
					if (!t) continue;
					if (t.startsWith('(') && t.endsWith(')')) {
						if (!evalFeature(t.slice(1, -1), vp)) {
							ok = false;
							break;
						}
					} else {
						const mt = t.toLowerCase();
						if (mt !== 'all' && mt !== 'screen') {
							ok = false;
							break;
						}
					}
				}
				if (negate) ok = !ok;
				if (ok) return true;
			}
			return false;
		}
		const activeMqls = new Set();
		class MediaQueryList extends g.EventTarget {
			constructor(query) {
				super();
				this.media = String(query);
				this._matches = evalMediaQueryList(this.media, readRealViewport());
				this.onchange = null;
				activeMqls.add(this);
			}
			get matches() {
				this._matches = evalMediaQueryList(this.media, readRealViewport());
				return this._matches;
			}
			addListener(fn) {
				this.addEventListener('change', fn);
			}
			removeListener(fn) {
				this.removeEventListener('change', fn);
			}
		}
		g.MediaQueryList = MediaQueryList;
		g.matchMedia = function matchMedia(query) {
			if (arguments.length < 1) {
				throw new TypeError(
					"Failed to execute 'matchMedia': 1 argument required.",
				);
			}
			return new MediaQueryList(String(query));
		};
		if (g.__rw_state) {
			g.__rw_state.onViewportChange = (vp) => {
				for (const mql of activeMqls) {
					const next = evalMediaQueryList(mql.media, vp);
					if (next !== mql._matches) {
						mql._matches = next;
						const ev = new g.MediaQueryListEvent('change', {
							media: mql.media,
							matches: next,
						});
						if (typeof mql.onchange === 'function') mql.onchange(ev);
						mql.dispatchEvent(ev);
					}
				}
			};
		}
	}

	/* ---- Paint-Paced requestAnimationFrame / cancelAnimationFrame ---- */
	if (typeof g.requestAnimationFrame !== 'function') {
		let nextRafId = 1;
		const rafCbs = new Map();
		g.__rw_on_raf = (nowMs, ids) => {
			const ts = Number.isFinite(Number(nowMs))
				? Number(nowMs)
				: g.performance.now();
			const list = Array.isArray(ids) ? ids : [...rafCbs.keys()];
			for (const id of list) {
				const cb = rafCbs.get(id);
				if (!cb) continue;
				rafCbs.delete(id);
				try {
					cb(ts);
				} catch (err) {
					g.console.error('[raf]', err);
				}
			}
		};
		g.requestAnimationFrame = function requestAnimationFrame(cb) {
			if (typeof cb !== 'function') {
				throw new TypeError(
					"Failed to execute 'requestAnimationFrame': parameter 1 is not of type 'Function'.",
				);
			}
			const id = nextRafId++;
			rafCbs.set(id, cb);
			try {
				__rw_raf_request(id);
			} catch {
				// Host RAF hook not wired in this embed.
			}
			return id;
		};
		g.cancelAnimationFrame = function cancelAnimationFrame(id) {
			const n = Number(id) || 0;
			rafCbs.delete(n);
			try {
				__rw_raf_cancel(n);
			} catch {
				// Host RAF hook not wired in this embed.
			}
		};
	}

	/* ---- Real-Idle requestIdleCallback / cancelIdleCallback ---- */
	if (typeof g.requestIdleCallback !== 'function') {
		let nextRicId = 1;
		const ricCbs = new Map();
		g.__rw_on_ric = (id, didTimeout, remainingMs) => {
			const cb = ricCbs.get(id);
			if (!cb) return;
			ricCbs.delete(id);
			const start = g.performance.now();
			const budget = Math.min(50, Math.max(0, Number(remainingMs) || 16));
			const deadline = {
				didTimeout: !!didTimeout,
				timeRemaining() {
					return Math.max(0, budget - (g.performance.now() - start));
				},
			};
			try {
				cb(deadline);
			} catch (err) {
				g.console.error('[ric]', err);
			}
		};
		g.requestIdleCallback = function requestIdleCallback(cb, options) {
			if (typeof cb !== 'function') {
				throw new TypeError(
					"Failed to execute 'requestIdleCallback': parameter 1 is not of type 'Function'.",
				);
			}
			let timeout = 0;
			if (options !== undefined && options !== null) {
				if (typeof options !== 'object') {
					throw new TypeError(
						"Failed to execute 'requestIdleCallback': parameter 2 is not an object.",
					);
				}
				if (options.timeout !== undefined) {
					timeout = Math.max(0, Math.floor(Number(options.timeout) || 0));
				}
			}
			const id = nextRicId++;
			ricCbs.set(id, cb);
			try {
				__rw_ric_request(id, timeout);
			} catch {
				// Host RIC hook not wired in this embed.
			}
			return id;
		};
		g.cancelIdleCallback = function cancelIdleCallback(id) {
			const n = Number(id) || 0;
			ricCbs.delete(n);
			try {
				__rw_ric_cancel(n);
			} catch {
				// Host RIC hook not wired in this embed.
			}
		};
	}

	/* ---- Real WebSocket backed by libcurl host transport (__rw_ws_*) ---- */
	if (typeof g.WebSocket !== 'function') {
		const WS_B64 =
			'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
		function u8ToBase64(u8) {
			if (!u8 || u8.length === 0) return '';
			let out = '';
			const len = u8.length;
			for (let i = 0; i < len; i += 3) {
				const a = u8[i];
				const b = i + 1 < len ? u8[i + 1] : 0;
				const c = i + 2 < len ? u8[i + 2] : 0;
				const n = (a << 16) | (b << 8) | c;
				out += WS_B64[(n >> 18) & 63] + WS_B64[(n >> 12) & 63];
				out += i + 1 < len ? WS_B64[(n >> 6) & 63] : '=';
				out += i + 2 < len ? WS_B64[n & 63] : '=';
			}
			return out;
		}
		let nextWsId = 1;
		const wsMap = new Map();
		g.__rw_on_ws_event = (id, type, code, data, isBinary) => {
			const ws = wsMap.get(id);
			if (!ws) return;
			if (type === 'open') {
				ws.readyState = 1;
				const ev = new g.Event('open');
				if (typeof ws.onopen === 'function') ws.onopen(ev);
				ws.dispatchEvent(ev);
			} else if (type === 'message') {
				let payload = data;
				if (isBinary) {
					const u8 =
						data instanceof Uint8Array ? data : new Uint8Array(data || []);
					payload =
						ws.binaryType === 'arraybuffer'
							? u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength)
							: new g.Blob([u8]);
				}
				const ev = new g.MessageEvent('message', {
					data: payload,
					origin: ws._origin,
				});
				if (typeof ws.onmessage === 'function') ws.onmessage(ev);
				ws.dispatchEvent(ev);
			} else if (type === 'error') {
				const ev = new g.Event('error');
				if (typeof ws.onerror === 'function') ws.onerror(ev);
				ws.dispatchEvent(ev);
			} else if (type === 'close') {
				ws.readyState = 3;
				wsMap.delete(id);
				const ev = new g.CloseEvent('close', {
					code: Number(code) || 1000,
					reason: typeof data === 'string' ? data : '',
					wasClean: Number(code) === 1000,
				});
				if (typeof ws.onclose === 'function') ws.onclose(ev);
				ws.dispatchEvent(ev);
			}
		};
		class WebSocket extends g.EventTarget {
			constructor(url, protocols) {
				if (arguments.length < 1) {
					throw new TypeError(
						"Failed to construct 'WebSocket': 1 argument required.",
					);
				}
				super();
				let parsed;
				try {
					parsed = new g.URL(String(url));
				} catch {
					throw new g.DOMException(
						`Invalid WebSocket URL: ${url}`,
						'SyntaxError',
					);
				}
				if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
					throw new g.DOMException(
						`The URL's scheme must be either 'ws' or 'wss'. '${parsed.protocol}' is not allowed.`,
						'SyntaxError',
					);
				}
				if (parsed.hash) {
					throw new g.DOMException(
						'WebSocket URL must not contain a fragment.',
						'SyntaxError',
					);
				}
				let protoList = [];
				if (protocols !== undefined) {
					protoList = Array.isArray(protocols)
						? protocols.map(String)
						: [String(protocols)];
					const seen = new Set();
					for (const p of protoList) {
						if (
							!p ||
							!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(p) ||
							seen.has(p)
						) {
							throw new g.DOMException(
								`Invalid or duplicate subprotocol: '${p}'`,
								'SyntaxError',
							);
						}
						seen.add(p);
					}
				}
				this.url = parsed.href;
				this._origin = parsed.origin;
				this.readyState = 0;
				this.bufferedAmount = 0;
				this.extensions = '';
				this.protocol = '';
				this._binaryType = 'blob';
				this.onopen = null;
				this.onmessage = null;
				this.onerror = null;
				this.onclose = null;
				this._id = nextWsId++;
				wsMap.set(this._id, this);
				try {
					const origin =
						g.location &&
						typeof g.location.origin === 'string' &&
						g.location.origin !== 'null'
							? g.location.origin
							: '';
					const ua =
						g.navigator && typeof g.navigator.userAgent === 'string'
							? g.navigator.userAgent
							: '';
					__rw_ws_open(this._id, this.url, protoList.join(', '), origin, ua);
				} catch {
					// Host WebSocket hook not wired in this embed.
				}
			}
			get binaryType() {
				return this._binaryType;
			}
			set binaryType(v) {
				if (v === 'blob' || v === 'arraybuffer') this._binaryType = v;
			}
			send(data) {
				if (arguments.length < 1) {
					throw new TypeError(
						"Failed to execute 'send' on 'WebSocket': 1 argument required.",
					);
				}
				if (this.readyState === 0) {
					throw new g.DOMException(
						'WebSocket is still in CONNECTING state.',
						'InvalidStateError',
					);
				}
				if (this.readyState !== 1) return;
				try {
					if (typeof data === 'string') {
						__rw_ws_send(this._id, false, data);
					} else if (data instanceof ArrayBuffer) {
						__rw_ws_send(this._id, true, u8ToBase64(new Uint8Array(data)));
					} else if (ArrayBuffer.isView(data)) {
						__rw_ws_send(
							this._id,
							true,
							u8ToBase64(
								new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
							),
						);
					} else if (isArrayLikeByteView(data)) {
						__rw_ws_send(this._id, true, u8ToBase64(toU8(data)));
					} else if (data instanceof g.Blob) {
						__rw_ws_send(
							this._id,
							true,
							u8ToBase64(data._u8 ? data._u8 : new Uint8Array(0)),
						);
					} else {
						__rw_ws_send(this._id, false, String(data));
					}
				} catch {
					// Host WebSocket hook not wired in this embed.
				}
			}
			close(code, reason) {
				let c = 1000;
				if (code !== undefined) {
					c = Number(code);
					if (c !== 1000 && !(c >= 3000 && c <= 4999)) {
						throw new g.DOMException(
							`The code must be either 1000, or between 3000 and 4999. ${code} is neither.`,
							'InvalidAccessError',
						);
					}
				}
				const r = reason !== undefined ? String(reason) : '';
				if (enc.encode(r).byteLength > 123) {
					throw new g.DOMException(
						'The close reason must not be greater than 123 UTF-8 bytes.',
						'SyntaxError',
					);
				}
				if (this.readyState === 2 || this.readyState === 3) return;
				this.readyState = 2;
				try {
					__rw_ws_close(this._id, c, r);
				} catch {
					// Host WebSocket hook not wired in this embed.
				}
			}
		}
		WebSocket.CONNECTING = 0;
		WebSocket.OPEN = 1;
		WebSocket.CLOSING = 2;
		WebSocket.CLOSED = 3;
		WebSocket.prototype.CONNECTING = 0;
		WebSocket.prototype.OPEN = 1;
		WebSocket.prototype.CLOSING = 2;
		WebSocket.prototype.CLOSED = 3;
		g.WebSocket = WebSocket;
	}

	/* ---- Real Dedicated Worker backed by host pthread + child Js2wasmSession ---- */
	if (typeof g.Worker !== 'function') {
		let nextWorkerId = 1;
		const workerMap = new Map();
		g.__rw_on_worker_event = (id, type, payloadJson) => {
			const w = workerMap.get(id);
			if (!w) return;
			if (type === 'message') {
				let data = payloadJson;
				if (typeof payloadJson === 'string') {
					try {
						data = JSON.parse(payloadJson);
					} catch {
						data = payloadJson;
					}
				}
				const ev = new g.MessageEvent('message', { data });
				if (typeof w.onmessage === 'function') w.onmessage(ev);
				w.dispatchEvent(ev);
			} else if (type === 'error') {
				const ev = new g.ErrorEvent('error', {
					message: String(payloadJson || 'Worker error'),
				});
				if (typeof w.onerror === 'function') w.onerror(ev);
				w.dispatchEvent(ev);
			}
		};
		class Worker extends g.EventTarget {
			constructor(scriptURL, options = {}) {
				if (arguments.length < 1) {
					throw new TypeError(
						"Failed to construct 'Worker': 1 argument required.",
					);
				}
				super();
				const resolved = new g.URL(String(scriptURL), g.location.href).href;
				this._id = nextWorkerId++;
				this._terminated = false;
				this.onmessage = null;
				this.onmessageerror = null;
				this.onerror = null;
				this._name = String((options && options.name) || '');
				workerMap.set(this._id, this);
				let inlineCode = '';
				if (
					resolved.startsWith('blob:') &&
					typeof g.__rw_get_blob_url === 'function'
				) {
					const blob = g.__rw_get_blob_url(resolved);
					if (blob && blob._u8) inlineCode = dec.decode(blob._u8);
				}
				try {
					__rw_worker_spawn(this._id, resolved, inlineCode);
				} catch {
					// Host Worker hook not wired in this embed.
				}
			}
			postMessage(message) {
				if (arguments.length < 1) {
					throw new TypeError(
						"Failed to execute 'postMessage' on 'Worker': 1 argument required.",
					);
				}
				if (this._terminated) return;
				const cloned = g.structuredClone(message);
				try {
					__rw_worker_post(this._id, JSON.stringify(cloned));
				} catch {
					// Host Worker hook not wired in this embed.
				}
			}
			terminate() {
				if (this._terminated) return;
				this._terminated = true;
				workerMap.delete(this._id);
				try {
					__rw_worker_terminate(this._id);
				} catch {
					// Host Worker hook not wired in this embed.
				}
			}
		}
		g.Worker = Worker;
	}

	/* ---- Real XMLHttpRequest backed by g.fetch -> __rw_fetch_async -> rw_fetch ---- */
	if (typeof g.XMLHttpRequest !== 'function') {
		class XMLHttpRequest extends g.EventTarget {
			constructor() {
				super();
				this.readyState = 0;
				this.status = 0;
				this.statusText = '';
				this.responseURL = '';
				this.responseType = '';
				this.response = '';
				this.responseText = '';
				this.responseXML = null;
				this.withCredentials = false;
				this.timeout = 0;
				this.onreadystatechange = null;
				this.onloadstart = null;
				this.onprogress = null;
				this.onload = null;
				this.onerror = null;
				this.onabort = null;
				this.ontimeout = null;
				this.onloadend = null;
				this._method = '';
				this._url = '';
				this._reqHeaders = new g.Headers();
				this._resHeaders = new g.Headers();
				this._aborted = false;
				this._sent = false;
				this._timer = null;
			}
			_fire(type, ev) {
				const prop = this[`on${type}`];
				if (typeof prop === 'function') prop.call(this, ev);
				this.dispatchEvent(ev);
			}
			_setState(state) {
				this.readyState = state;
				this._fire('readystatechange', new g.Event('readystatechange'));
			}
			open(method, url, async = true) {
				if (arguments.length < 2) {
					throw new TypeError(
						"Failed to execute 'open' on 'XMLHttpRequest': 2 arguments required.",
					);
				}
				if (async === false) {
					throw new g.DOMException(
						'Synchronous XMLHttpRequest is not supported in remote worker.',
						'NotSupportedError',
					);
				}
				const m = String(method).toUpperCase();
				if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(m)) {
					throw new g.DOMException(
						`Invalid HTTP method: ${method}`,
						'SyntaxError',
					);
				}
				this._method = m;
				this._url = new g.URL(String(url), g.location.href).href;
				this._reqHeaders = new g.Headers();
				this._resHeaders = new g.Headers();
				this._aborted = false;
				this._sent = false;
				this.status = 0;
				this.statusText = '';
				this.responseURL = '';
				this.response = '';
				this.responseText = '';
				this._setState(1);
			}
			setRequestHeader(name, value) {
				if (arguments.length < 2) {
					throw new TypeError(
						"Failed to execute 'setRequestHeader' on 'XMLHttpRequest': 2 arguments required.",
					);
				}
				if (this.readyState !== 1 || this._sent) {
					throw new g.DOMException(
						"Failed to execute 'setRequestHeader' on 'XMLHttpRequest': state must be OPENED.",
						'InvalidStateError',
					);
				}
				this._reqHeaders.append(String(name), String(value));
			}
			getResponseHeader(name) {
				if (arguments.length < 1) {
					throw new TypeError(
						"Failed to execute 'getResponseHeader' on 'XMLHttpRequest': 1 argument required.",
					);
				}
				if (this.readyState < 2) return null;
				return this._resHeaders.get(String(name));
			}
			getAllResponseHeaders() {
				if (this.readyState < 2) return '';
				const lines = [];
				for (const [k, v] of this._resHeaders.entries()) {
					lines.push(`${k}: ${v}`);
				}
				return lines.length ? `${lines.join('\r\n')}\r\n` : '';
			}
			overrideMimeType(mime) {
				if (this.readyState === 3 || this.readyState === 4) {
					throw new g.DOMException(
						'Cannot call overrideMimeType in LOADING or DONE state.',
						'InvalidStateError',
					);
				}
				this._overrideMime = String(mime);
			}
			abort() {
				this._aborted = true;
				if (this._timer) {
					g.clearTimeout(this._timer);
					this._timer = null;
				}
				if (this.readyState !== 0 && this.readyState !== 4) {
					this.status = 0;
					this.statusText = '';
					this._setState(4);
					this._fire('abort', new g.ProgressEvent('abort'));
					this._fire('loadend', new g.ProgressEvent('loadend'));
				}
				this.readyState = 0;
			}
			send(body = null) {
				if (this.readyState !== 1 || this._sent) {
					throw new g.DOMException(
						"Failed to execute 'send' on 'XMLHttpRequest': state must be OPENED.",
						'InvalidStateError',
					);
				}
				this._sent = true;
				this._fire('loadstart', new g.ProgressEvent('loadstart'));
				if (this.timeout > 0) {
					this._timer = g.setTimeout(() => {
						if (this._aborted || this.readyState === 4) return;
						this._aborted = true;
						this.status = 0;
						this._setState(4);
						this._fire('timeout', new g.ProgressEvent('timeout'));
						this._fire('loadend', new g.ProgressEvent('loadend'));
					}, this.timeout);
				}
				const init = {
					method: this._method,
					headers: this._reqHeaders,
				};
				if (
					body !== null &&
					body !== undefined &&
					this._method !== 'GET' &&
					this._method !== 'HEAD'
				) {
					init.body = body;
				}
				g.fetch(this._url, init)
					.then(async (res) => {
						if (this._aborted) return;
						if (this._timer) {
							g.clearTimeout(this._timer);
							this._timer = null;
						}
						this.status = res.status;
						this.statusText = res.statusText || '';
						this.responseURL = res.url || this._url;
						this._resHeaders = res.headers;
						this._setState(2);
						this._setState(3);
						const buf = await res.arrayBuffer();
						if (this._aborted) return;
						const u8 = new Uint8Array(buf);
						const total = u8.byteLength;
						if (this.responseType === 'arraybuffer') {
							this.response = buf;
						} else if (this.responseType === 'blob') {
							this.response = new g.Blob([u8], {
								type:
									this._overrideMime ||
									this._resHeaders.get('content-type') ||
									'',
							});
						} else if (this.responseType === 'json') {
							try {
								this.response = JSON.parse(dec.decode(u8));
							} catch {
								this.response = null;
							}
						} else {
							const text = dec.decode(u8);
							this.responseText = text;
							this.response = text;
						}
						this._setState(4);
						const pe = new g.ProgressEvent('progress', {
							lengthComputable: total > 0,
							loaded: total,
							total,
						});
						this._fire('progress', pe);
						this._fire(
							'load',
							new g.ProgressEvent('load', {
								lengthComputable: total > 0,
								loaded: total,
								total,
							}),
						);
						this._fire(
							'loadend',
							new g.ProgressEvent('loadend', {
								lengthComputable: total > 0,
								loaded: total,
								total,
							}),
						);
					})
					.catch(() => {
						if (this._aborted) return;
						if (this._timer) {
							g.clearTimeout(this._timer);
							this._timer = null;
						}
						this.status = 0;
						this._setState(4);
						this._fire('error', new g.ProgressEvent('error'));
						this._fire('loadend', new g.ProgressEvent('loadend'));
					});
			}
		}
		XMLHttpRequest.UNSENT = 0;
		XMLHttpRequest.OPENED = 1;
		XMLHttpRequest.HEADERS_RECEIVED = 2;
		XMLHttpRequest.LOADING = 3;
		XMLHttpRequest.DONE = 4;
		XMLHttpRequest.prototype.UNSENT = 0;
		XMLHttpRequest.prototype.OPENED = 1;
		XMLHttpRequest.prototype.HEADERS_RECEIVED = 2;
		XMLHttpRequest.prototype.LOADING = 3;
		XMLHttpRequest.prototype.DONE = 4;
		g.XMLHttpRequest = XMLHttpRequest;
	}

	/* ---- ES2020 Atomics (honest on ArrayBuffer integer TypedArrays; wait/notify throw TypeError) ---- */
	if (typeof g.Atomics !== 'object' || !g.Atomics) {
		function assertAtomicIntArray(ta) {
			if (!(
				ta instanceof Int8Array ||
				ta instanceof Uint8Array ||
				ta instanceof Int16Array ||
				ta instanceof Uint16Array ||
				ta instanceof Int32Array ||
				ta instanceof Uint32Array ||
				(typeof BigInt64Array === 'function' && ta instanceof BigInt64Array) ||
				(typeof BigUint64Array === 'function' && ta instanceof BigUint64Array)
			)) {
				throw new TypeError(
					'Atomics operation requires an integer TypedArray (not Uint8ClampedArray or Float array).',
				);
			}
		}
		function assertAtomicIndex(ta, index) {
			const i = Number(index);
			if (
				!Number.isFinite(i) ||
				i < 0 ||
				Math.trunc(i) !== i ||
				i >= ta.length
			) {
				throw new RangeError(
					`Atomics index ${index} out of bounds for length ${ta.length}`,
				);
			}
			return i;
		}
		function isBigIntArray(ta) {
			return (
				(typeof BigInt64Array === 'function' && ta instanceof BigInt64Array) ||
				(typeof BigUint64Array === 'function' && ta instanceof BigUint64Array)
			);
		}
		function toAtomicVal(ta, v) {
			return isBigIntArray(ta) ? BigInt(v) : Number(v);
		}
		g.Atomics = {
			load(ta, index) {
				assertAtomicIntArray(ta);
				const i = assertAtomicIndex(ta, index);
				return ta[i];
			},
			store(ta, index, value) {
				assertAtomicIntArray(ta);
				const i = assertAtomicIndex(ta, index);
				const v = toAtomicVal(ta, value);
				ta[i] = v;
				return v;
			},
			add(ta, index, value) {
				assertAtomicIntArray(ta);
				const i = assertAtomicIndex(ta, index);
				const old = ta[i];
				ta[i] = old + toAtomicVal(ta, value);
				return old;
			},
			sub(ta, index, value) {
				assertAtomicIntArray(ta);
				const i = assertAtomicIndex(ta, index);
				const old = ta[i];
				ta[i] = old - toAtomicVal(ta, value);
				return old;
			},
			and(ta, index, value) {
				assertAtomicIntArray(ta);
				const i = assertAtomicIndex(ta, index);
				const old = ta[i];
				ta[i] = old & toAtomicVal(ta, value);
				return old;
			},
			or(ta, index, value) {
				assertAtomicIntArray(ta);
				const i = assertAtomicIndex(ta, index);
				const old = ta[i];
				ta[i] = old | toAtomicVal(ta, value);
				return old;
			},
			xor(ta, index, value) {
				assertAtomicIntArray(ta);
				const i = assertAtomicIndex(ta, index);
				const old = ta[i];
				ta[i] = old ^ toAtomicVal(ta, value);
				return old;
			},
			exchange(ta, index, value) {
				assertAtomicIntArray(ta);
				const i = assertAtomicIndex(ta, index);
				const old = ta[i];
				ta[i] = toAtomicVal(ta, value);
				return old;
			},
			compareExchange(ta, index, expected, replacement) {
				assertAtomicIntArray(ta);
				const i = assertAtomicIndex(ta, index);
				const old = ta[i];
				if (old === toAtomicVal(ta, expected)) {
					ta[i] = toAtomicVal(ta, replacement);
				}
				return old;
			},
			isLockFree(size) {
				const n = Number(size);
				return n === 1 || n === 2 || n === 4 || n === 8;
			},
			wait() {
				throw new TypeError(
					'Atomics.wait cannot be called on this thread (Wasmtime threads are disabled and main-thread wait is disallowed).',
				);
			},
			waitAsync() {
				throw new TypeError(
					'Atomics.waitAsync requires a SharedArrayBuffer (Wasmtime threads are disabled).',
				);
			},
			notify() {
				throw new TypeError(
					'Atomics.notify requires a SharedArrayBuffer (Wasmtime threads are disabled).',
				);
			},
		};
	}

	/* ---- WeakRef / FinalizationRegistry (js2wasm compatibility) ---- */
	if (typeof g.WeakRef !== 'function') {
		class WeakRef {
			constructor(target) {
				if (
					target === null ||
					(typeof target !== 'object' && typeof target !== 'function')
				) {
					throw new TypeError('Invalid value used as weak target');
				}
				this._target = target;
			}
			deref() {
				return this._target;
			}
		}
		g.WeakRef = WeakRef;
	}
	if (typeof g.FinalizationRegistry !== 'function') {
		class FinalizationRegistry {
			constructor(cleanupCallback) {
				if (typeof cleanupCallback !== 'function') {
					throw new TypeError(
						'FinalizationRegistry callback must be a function',
					);
				}
				this._cb = cleanupCallback;
			}
			register() {}
			unregister() {
				return false;
			}
		}
		g.FinalizationRegistry = FinalizationRegistry;
	}

	/* ---- legacy escape / unescape ---- */
	if (typeof g.escape !== 'function') {
		g.escape = (str) => {
			const s = String(str);
			let out = '';
			for (let i = 0; i < s.length; i++) {
				const c = s.charCodeAt(i);
				if (
					(c >= 0x30 && c <= 0x39) ||
					(c >= 0x41 && c <= 0x5a) ||
					(c >= 0x61 && c <= 0x7a) ||
					c === 0x2a ||
					c === 0x2b ||
					c === 0x2d ||
					c === 0x2e ||
					c === 0x2f ||
					c === 0x40 ||
					c === 0x5f
				) {
					out += s[i];
				} else if (c < 0x100) {
					out += '%' + c.toString(16).toUpperCase().padStart(2, '0');
				} else {
					out += '%u' + c.toString(16).toUpperCase().padStart(4, '0');
				}
			}
			return out;
		};
	}
	if (typeof g.unescape !== 'function') {
		g.unescape = (str) =>
			String(str)
				.replace(/%u([0-9a-fA-F]{4})/g, (_, h) =>
					String.fromCharCode(parseInt(h, 16)),
				)
				.replace(/%([0-9a-fA-F]{2})/g, (_, h) =>
					String.fromCharCode(parseInt(h, 16)),
				);
	}

	/* ---- Intl baseline polyfill (en-US / UTC) ---- */
	if (typeof g.Intl !== 'object' || g.Intl === null) {
		const normLocale = (loc) => {
			if (Array.isArray(loc)) loc = loc[0];
			if (loc && typeof loc === 'object' && typeof loc.baseName === 'string') {
				return loc.baseName || 'en-US';
			}
			if (typeof loc === 'string' && loc.trim()) return loc.trim();
			return 'en-US';
		};
		const getCanonicalLocales = (locales) => {
			if (locales === undefined) return [];
			const list = Array.isArray(locales) ? locales : [locales];
			return list
				.filter((l) => typeof l === 'string' || (l && typeof l === 'object'))
				.map((l) => normLocale(l));
		};
		const supportedValuesOf = (key) => {
			switch (String(key)) {
				case 'calendar':
					return ['gregory'];
				case 'collation':
					return ['default'];
				case 'currency':
					return ['USD', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD'];
				case 'numberingSystem':
					return ['latn'];
				case 'timeZone':
					return ['UTC'];
				case 'unit':
					return ['second', 'minute', 'hour', 'day', 'week', 'month', 'year'];
				default:
					throw new RangeError('Invalid key: ' + key);
			}
		};
		const supportedLocalesOf = (locales) => getCanonicalLocales(locales);
		const MONTHS = [
			'January',
			'February',
			'March',
			'April',
			'May',
			'June',
			'July',
			'August',
			'September',
			'October',
			'November',
			'December',
		];
		const DAYS = [
			'Sunday',
			'Monday',
			'Tuesday',
			'Wednesday',
			'Thursday',
			'Friday',
			'Saturday',
		];

		class Locale {
			constructor(tag, opts = {}) {
				const s = normLocale(tag);
				const parts = s.split('-');
				this.baseName = s;
				this.language = opts.language || parts[0] || 'en';
				this.region =
					opts.region ||
					(parts[1] && parts[1].length === 2
						? parts[1].toUpperCase()
						: undefined);
				this.script =
					opts.script ||
					(parts[1] && parts[1].length === 4 ? parts[1] : undefined);
				this.calendar = opts.calendar || 'gregory';
				this.numberingSystem = opts.numberingSystem || 'latn';
			}
			toString() {
				return this.baseName;
			}
			maximize() {
				return this;
			}
			minimize() {
				return this;
			}
		}

		Object.defineProperty(Locale.prototype, Symbol.toStringTag, {
			configurable: true,
			value: 'Intl.Locale',
		});

		const VALID_DATE_TIME_STYLES = new Set(['full', 'long', 'medium', 'short']);
		const VALID_HOUR_CYCLES = new Set(['h11', 'h12', 'h23', 'h24']);
		const VALID_TZ_NAMES = new Set([
			'short',
			'long',
			'shortOffset',
			'longOffset',
			'shortGeneric',
			'longGeneric',
		]);
		const DTF_COMPONENT_KEYS = [
			'weekday',
			'era',
			'year',
			'month',
			'day',
			'dayPeriod',
			'hour',
			'minute',
			'second',
			'fractionalSecondDigits',
			'timeZoneName',
		];
		const dtfToDate = (value, allowUndefined) => {
			if (value === undefined) {
				if (!allowUndefined) {
					throw new TypeError('startDate and endDate must not be undefined');
				}
				return new Date();
			}
			const d =
				value instanceof Date ||
				(value !== null &&
					typeof value === 'object' &&
					typeof value.getTime === 'function')
					? value
					: new Date(Number(value));
			if (Number.isNaN(d.getTime())) {
				throw new RangeError('Invalid time value');
			}
			return d;
		};

		function DateTimeFormat(locales, options) {
			if (!(this instanceof DateTimeFormat)) {
				return new DateTimeFormat(locales, options);
			}
			if (options === null) {
				throw new TypeError('Cannot convert undefined or null to object');
			}
			const rawOpts = options === undefined ? {} : Object(options);
			const locale = normLocale(locales);
			const opts = {
				calendar:
					rawOpts.calendar !== undefined ? String(rawOpts.calendar) : 'gregory',
				numberingSystem:
					rawOpts.numberingSystem !== undefined
						? String(rawOpts.numberingSystem)
						: 'latn',
				timeZone:
					rawOpts.timeZone !== undefined ? String(rawOpts.timeZone) : 'UTC',
			};

			let hasComponent = false;
			let hasDateTimeField = false;
			for (const k of DTF_COMPONENT_KEYS) {
				if (rawOpts[k] !== undefined) {
					if (k === 'timeZoneName') {
						const v = String(rawOpts[k]);
						if (!VALID_TZ_NAMES.has(v)) {
							throw new RangeError(
								`Value ${v} out of range for Intl.DateTimeFormat options property timeZoneName`,
							);
						}
						opts[k] = v;
					} else if (k === 'fractionalSecondDigits') {
						const n = Number(rawOpts[k]);
						if (!Number.isInteger(n) || n < 1 || n > 3) {
							throw new RangeError(
								`Value ${rawOpts[k]} out of range for Intl.DateTimeFormat options property fractionalSecondDigits`,
							);
						}
						opts[k] = n;
						hasDateTimeField = true;
					} else {
						opts[k] = String(rawOpts[k]);
						if (k !== 'era') hasDateTimeField = true;
					}
					hasComponent = true;
				}
			}

			if (rawOpts.dateStyle !== undefined) {
				const ds = String(rawOpts.dateStyle);
				if (!VALID_DATE_TIME_STYLES.has(ds)) {
					throw new RangeError(
						`Value ${ds} out of range for Intl.DateTimeFormat options property dateStyle`,
					);
				}
				opts.dateStyle = ds;
			}
			if (rawOpts.timeStyle !== undefined) {
				const ts = String(rawOpts.timeStyle);
				if (!VALID_DATE_TIME_STYLES.has(ts)) {
					throw new RangeError(
						`Value ${ts} out of range for Intl.DateTimeFormat options property timeStyle`,
					);
				}
				opts.timeStyle = ts;
			}
			if (
				(opts.dateStyle !== undefined || opts.timeStyle !== undefined) &&
				hasComponent
			) {
				throw new TypeError(
					"Invalid option : can't set option dateStyle/timeStyle with other date/time component options",
				);
			}

			let hourCycle;
			let hour12;
			if (rawOpts.hour12 !== undefined) {
				hour12 = Boolean(rawOpts.hour12);
				if (rawOpts.hourCycle !== undefined) {
					const hc = String(rawOpts.hourCycle);
					if (!VALID_HOUR_CYCLES.has(hc)) {
						throw new RangeError(
							`Value ${hc} out of range for Intl.DateTimeFormat options property hourCycle`,
						);
					}
				}
				hourCycle = hour12 ? 'h12' : 'h23';
			} else if (rawOpts.hourCycle !== undefined) {
				const hc = String(rawOpts.hourCycle);
				if (!VALID_HOUR_CYCLES.has(hc)) {
					throw new RangeError(
						`Value ${hc} out of range for Intl.DateTimeFormat options property hourCycle`,
					);
				}
				hourCycle = hc;
				hour12 = hc === 'h11' || hc === 'h12';
			} else if (opts.hour !== undefined || opts.timeStyle !== undefined) {
				const hcMatch = /-u-(?:[a-z0-9]+-)*hc-(h11|h12|h23|h24)\b/i.exec(
					locale,
				);
				hourCycle = hcMatch ? hcMatch[1].toLowerCase() : 'h12';
				hour12 = hourCycle === 'h11' || hourCycle === 'h12';
			}
			if (hourCycle !== undefined) {
				opts.hourCycle = hourCycle;
				opts.hour12 = hour12;
			}

			if (
				!hasDateTimeField &&
				opts.dateStyle === undefined &&
				opts.timeStyle === undefined
			) {
				opts.year = 'numeric';
				opts.month = 'numeric';
				opts.day = 'numeric';
			}

			this._locale = locale;
			this._opts = opts;
			this._boundFormat = null;
		}
		DateTimeFormat.prototype.resolvedOptions = function resolvedOptions() {
			return Object.assign({ locale: this._locale }, this._opts);
		};
		DateTimeFormat.prototype._timeZoneLabel = function _timeZoneLabel(tzn) {
			if (!tzn) return '';
			if (tzn === 'shortOffset') return 'GMT';
			if (tzn === 'longOffset') return 'GMT+00:00';
			if (tzn === 'long' || tzn === 'longGeneric') {
				return 'Coordinated Universal Time';
			}
			return 'UTC';
		};
		DateTimeFormat.prototype.formatToParts = function formatToParts(value) {
			const d = dtfToDate(value, true);
			const o = this._opts;
			const parts = [];
			const hasDate =
				o.dateStyle !== undefined ||
				o.weekday !== undefined ||
				o.era !== undefined ||
				o.year !== undefined ||
				o.month !== undefined ||
				o.day !== undefined;
			const hasTime =
				o.timeStyle !== undefined ||
				o.hour !== undefined ||
				o.minute !== undefined ||
				o.second !== undefined ||
				o.fractionalSecondDigits !== undefined ||
				o.dayPeriod !== undefined;

			if (hasDate) {
				const yearFull = String(d.getUTCFullYear());
				const yearShort = yearFull.slice(-2);
				const monthIdx = d.getUTCMonth();
				const dayNum = d.getUTCDate();
				const dayIdx = d.getUTCDay();
				const useNamedDate =
					o.dateStyle === 'full' ||
					o.dateStyle === 'long' ||
					o.dateStyle === 'medium' ||
					o.month === 'long' ||
					o.month === 'short' ||
					o.month === 'narrow' ||
					o.weekday !== undefined;

				if (useNamedDate) {
					if (o.dateStyle === 'full' || o.weekday !== undefined) {
						const wd =
							o.weekday === 'short'
								? DAYS[dayIdx].slice(0, 3)
								: o.weekday === 'narrow'
									? DAYS[dayIdx].slice(0, 1)
									: DAYS[dayIdx];
						parts.push({ type: 'weekday', value: wd });
						if (
							o.dateStyle !== undefined ||
							o.month !== undefined ||
							o.day !== undefined ||
							o.year !== undefined
						) {
							parts.push({ type: 'literal', value: ', ' });
						}
					}
					if (o.dateStyle !== undefined || o.month !== undefined) {
						const mVal =
							o.dateStyle === 'medium' || o.month === 'short'
								? MONTHS[monthIdx].slice(0, 3)
								: o.month === 'narrow'
									? MONTHS[monthIdx].slice(0, 1)
									: o.month === '2-digit'
										? String(monthIdx + 1).padStart(2, '0')
										: o.month === 'numeric'
											? String(monthIdx + 1)
											: MONTHS[monthIdx];
						parts.push({ type: 'month', value: mVal });
					}
					if (o.dateStyle !== undefined || o.day !== undefined) {
						if (parts.length && parts[parts.length - 1].type !== 'literal') {
							parts.push({ type: 'literal', value: ' ' });
						}
						const dVal =
							o.day === '2-digit'
								? String(dayNum).padStart(2, '0')
								: String(dayNum);
						parts.push({ type: 'day', value: dVal });
					}
					if (o.dateStyle !== undefined || o.year !== undefined) {
						if (parts.length && parts[parts.length - 1].type !== 'literal') {
							parts.push({ type: 'literal', value: ', ' });
						}
						const yVal = o.year === '2-digit' ? yearShort : yearFull;
						parts.push({ type: 'year', value: yVal });
					}
				} else {
					const locLower = String(this._locale || o.locale || '').toLowerCase();
					const isYmdDash =
						locLower === 'en-ca' ||
						locLower.startsWith('en-ca-') ||
						locLower === 'sv' ||
						locLower.startsWith('sv-') ||
						locLower === 'lt' ||
						locLower.startsWith('lt-');
					const isYmdSlash =
						!isYmdDash &&
						(locLower === 'ja' ||
							locLower.startsWith('ja-') ||
							locLower === 'zh' ||
							locLower.startsWith('zh-') ||
							locLower === 'ko' ||
							locLower.startsWith('ko-') ||
							locLower === 'en-za' ||
							locLower.startsWith('en-za-'));
					const pad2 = isYmdDash;
					const mVal =
						pad2 || o.month === '2-digit'
							? String(monthIdx + 1).padStart(2, '0')
							: String(monthIdx + 1);
					const dVal =
						pad2 || o.day === '2-digit'
							? String(dayNum).padStart(2, '0')
							: String(dayNum);
					const yVal =
						o.dateStyle === 'short' || o.year === '2-digit'
							? yearShort
							: yearFull;
					const dateItems = [];
					if (isYmdDash || isYmdSlash) {
						if (o.dateStyle !== undefined || o.year !== undefined) {
							dateItems.push({ type: 'year', value: yVal });
						}
						if (o.dateStyle !== undefined || o.month !== undefined) {
							dateItems.push({ type: 'month', value: mVal });
						}
						if (o.dateStyle !== undefined || o.day !== undefined) {
							dateItems.push({ type: 'day', value: dVal });
						}
					} else {
						if (o.dateStyle !== undefined || o.month !== undefined) {
							dateItems.push({ type: 'month', value: mVal });
						}
						if (o.dateStyle !== undefined || o.day !== undefined) {
							dateItems.push({ type: 'day', value: dVal });
						}
						if (o.dateStyle !== undefined || o.year !== undefined) {
							dateItems.push({ type: 'year', value: yVal });
						}
					}
					const dateSep = isYmdDash ? '-' : '/';
					for (let i = 0; i < dateItems.length; i++) {
						if (i > 0) parts.push({ type: 'literal', value: dateSep });
						parts.push(dateItems[i]);
					}
				}
				if (o.era !== undefined) {
					const eraVal =
						d.getUTCFullYear() <= 0
							? o.era === 'long'
								? 'Before Christ'
								: 'BC'
							: o.era === 'long'
								? 'Anno Domini'
								: 'AD';
					if (parts.length) parts.push({ type: 'literal', value: ' ' });
					parts.push({ type: 'era', value: eraVal });
				}
			}

			if (hasTime) {
				if (parts.length) parts.push({ type: 'literal', value: ', ' });
				const rawH = d.getUTCHours();
				const hc = o.hourCycle || (o.hour12 === false ? 'h23' : 'h12');
				const is12 = hc === 'h11' || hc === 'h12';
				let dispH = rawH;
				if (hc === 'h12') {
					dispH = rawH % 12 || 12;
				} else if (hc === 'h11') {
					dispH = rawH % 12;
				} else if (hc === 'h24') {
					dispH = rawH === 0 ? 24 : rawH;
				}
				const wantHour = o.timeStyle !== undefined || o.hour !== undefined;
				const wantMin = o.timeStyle !== undefined || o.minute !== undefined;
				const wantSec =
					o.timeStyle === 'full' ||
					o.timeStyle === 'long' ||
					o.timeStyle === 'medium' ||
					o.second !== undefined;
				if (wantHour) {
					const hStr =
						o.hour === '2-digit' || (!is12 && o.hour !== 'numeric')
							? String(dispH).padStart(2, '0')
							: !is12
								? String(dispH).padStart(2, '0')
								: String(dispH);
					parts.push({ type: 'hour', value: hStr });
				}
				if (wantMin) {
					if (wantHour) parts.push({ type: 'literal', value: ':' });
					parts.push({
						type: 'minute',
						value: String(d.getUTCMinutes()).padStart(2, '0'),
					});
				}
				if (wantSec) {
					if (wantHour || wantMin) parts.push({ type: 'literal', value: ':' });
					parts.push({
						type: 'second',
						value: String(d.getUTCSeconds()).padStart(2, '0'),
					});
				}
				if (o.fractionalSecondDigits !== undefined) {
					parts.push({ type: 'literal', value: '.' });
					parts.push({
						type: 'fractionalSecond',
						value: String(d.getUTCMilliseconds())
							.padStart(3, '0')
							.slice(0, o.fractionalSecondDigits),
					});
				}
				if ((is12 && wantHour) || o.dayPeriod !== undefined) {
					parts.push({ type: 'literal', value: ' ' });
					parts.push({ type: 'dayPeriod', value: rawH < 12 ? 'AM' : 'PM' });
				}
			}

			const effectiveTzn =
				o.timeZoneName ||
				(o.timeStyle === 'full'
					? 'long'
					: o.timeStyle === 'long'
						? 'short'
						: undefined);
			if (effectiveTzn) {
				if (parts.length) parts.push({ type: 'literal', value: ' ' });
				parts.push({
					type: 'timeZoneName',
					value: this._timeZoneLabel(effectiveTzn),
				});
			}
			return parts;
		};
		const dtfFormatImpl = function format(value) {
			return this.formatToParts(value)
				.map((p) => p.value)
				.join('');
		};
		Object.defineProperty(DateTimeFormat.prototype, 'format', {
			configurable: true,
			enumerable: false,
			get() {
				if (this === DateTimeFormat.prototype) return dtfFormatImpl;
				if (!(this instanceof DateTimeFormat)) {
					throw new TypeError(
						'Method Intl.DateTimeFormat.prototype.format called on incompatible receiver',
					);
				}
				if (!this._boundFormat) {
					this._boundFormat = (value) => dtfFormatImpl.call(this, value);
				}
				return this._boundFormat;
			},
		});
		DateTimeFormat.prototype.formatRangeToParts = function formatRangeToParts(
			start,
			end,
		) {
			const s = dtfToDate(start, false);
			const e = dtfToDate(end, false);
			const startParts = this.formatToParts(s).map((p) =>
				Object.assign({ source: 'startRange' }, p),
			);
			const endParts = this.formatToParts(e).map((p) =>
				Object.assign({ source: 'endRange' }, p),
			);
			return [
				...startParts,
				{ type: 'literal', value: ' - ', source: 'shared' },
				...endParts,
			];
		};
		DateTimeFormat.prototype.formatRange = function formatRange(start, end) {
			return this.formatRangeToParts(start, end)
				.map((p) => p.value)
				.join('');
		};
		Object.defineProperty(DateTimeFormat.prototype, Symbol.toStringTag, {
			configurable: true,
			value: 'Intl.DateTimeFormat',
		});
		DateTimeFormat.supportedLocalesOf = supportedLocalesOf;

		const VALID_NF_STYLES = new Set(['decimal', 'currency', 'percent', 'unit']);
		const VALID_NF_NOTATIONS = new Set([
			'standard',
			'scientific',
			'engineering',
			'compact',
		]);
		const VALID_NF_SIGN_DISPLAY = new Set([
			'auto',
			'never',
			'always',
			'exceptZero',
			'negative',
		]);
		const VALID_NF_ROUNDING_MODE = new Set([
			'ceil',
			'floor',
			'expand',
			'trunc',
			'halfCeil',
			'halfFloor',
			'halfExpand',
			'halfTrunc',
			'halfEven',
		]);

		function NumberFormat(locales, options) {
			if (!(this instanceof NumberFormat)) {
				return new NumberFormat(locales, options);
			}
			if (options === null) {
				throw new TypeError('Cannot convert undefined or null to object');
			}
			const rawOpts = options === undefined ? {} : Object(options);
			const locale = normLocale(locales);
			const style =
				rawOpts.style !== undefined ? String(rawOpts.style) : 'decimal';
			if (!VALID_NF_STYLES.has(style)) {
				throw new RangeError(
					`Value ${style} out of range for Intl.NumberFormat options property style`,
				);
			}
			const notation =
				rawOpts.notation !== undefined ? String(rawOpts.notation) : 'standard';
			if (!VALID_NF_NOTATIONS.has(notation)) {
				throw new RangeError(
					`Value ${notation} out of range for Intl.NumberFormat options property notation`,
				);
			}
			const signDisplay =
				rawOpts.signDisplay !== undefined
					? String(rawOpts.signDisplay)
					: 'auto';
			if (!VALID_NF_SIGN_DISPLAY.has(signDisplay)) {
				throw new RangeError(
					`Value ${signDisplay} out of range for Intl.NumberFormat options property signDisplay`,
				);
			}
			const roundingMode =
				rawOpts.roundingMode !== undefined
					? String(rawOpts.roundingMode)
					: 'halfExpand';
			if (!VALID_NF_ROUNDING_MODE.has(roundingMode)) {
				throw new RangeError(
					`Value ${roundingMode} out of range for Intl.NumberFormat options property roundingMode`,
				);
			}
			if (style === 'currency' && rawOpts.currency === undefined) {
				throw new TypeError('Currency code is required with currency style.');
			}
			if (style === 'unit' && rawOpts.unit === undefined) {
				throw new TypeError('Unit is required with unit style.');
			}
			const opts = {
				numberingSystem:
					rawOpts.numberingSystem !== undefined
						? String(rawOpts.numberingSystem)
						: 'latn',
				style,
				minimumIntegerDigits:
					rawOpts.minimumIntegerDigits !== undefined
						? Math.max(1, Math.min(21, Number(rawOpts.minimumIntegerDigits)))
						: 1,
				useGrouping:
					rawOpts.useGrouping !== undefined ? rawOpts.useGrouping : 'auto',
				notation,
				signDisplay,
				roundingMode,
				roundingIncrement:
					rawOpts.roundingIncrement !== undefined
						? Number(rawOpts.roundingIncrement)
						: 1,
				roundingPriority:
					rawOpts.roundingPriority !== undefined
						? String(rawOpts.roundingPriority)
						: 'auto',
				trailingZeroDisplay:
					rawOpts.trailingZeroDisplay !== undefined
						? String(rawOpts.trailingZeroDisplay)
						: 'auto',
			};
			if (style === 'currency') {
				opts.currency = String(rawOpts.currency).toUpperCase();
				opts.currencyDisplay =
					rawOpts.currencyDisplay !== undefined
						? String(rawOpts.currencyDisplay)
						: 'symbol';
				opts.currencySign =
					rawOpts.currencySign !== undefined
						? String(rawOpts.currencySign)
						: 'standard';
			}
			if (style === 'unit') {
				opts.unit = String(rawOpts.unit);
				opts.unitDisplay =
					rawOpts.unitDisplay !== undefined
						? String(rawOpts.unitDisplay)
						: 'short';
			}
			if (notation === 'compact') {
				opts.compactDisplay =
					rawOpts.compactDisplay !== undefined
						? String(rawOpts.compactDisplay)
						: 'short';
			}
			if (rawOpts.minimumSignificantDigits !== undefined) {
				opts.minimumSignificantDigits = Number(
					rawOpts.minimumSignificantDigits,
				);
			}
			if (rawOpts.maximumSignificantDigits !== undefined) {
				opts.maximumSignificantDigits = Number(
					rawOpts.maximumSignificantDigits,
				);
			}
			const hasSig =
				opts.minimumSignificantDigits !== undefined ||
				opts.maximumSignificantDigits !== undefined;
			if (
				!hasSig ||
				rawOpts.minimumFractionDigits !== undefined ||
				rawOpts.maximumFractionDigits !== undefined
			) {
				const defaultMinF = style === 'currency' ? 2 : 0;
				const minF =
					rawOpts.minimumFractionDigits !== undefined
						? Number(rawOpts.minimumFractionDigits)
						: defaultMinF;
				const defaultMaxF =
					notation === 'compact'
						? Math.max(1, minF)
						: style === 'currency'
							? Math.max(2, minF)
							: style === 'percent'
								? Math.max(0, minF)
								: Math.max(3, minF);
				const maxF =
					rawOpts.maximumFractionDigits !== undefined
						? Number(rawOpts.maximumFractionDigits)
						: defaultMaxF;
				opts.minimumFractionDigits = minF;
				opts.maximumFractionDigits = maxF;
			}
			this._locale = locale;
			this._opts = opts;
			this._boundFormat = null;
		}
		NumberFormat.prototype.resolvedOptions = function resolvedOptions() {
			return Object.assign({ locale: this._locale }, this._opts);
		};
		NumberFormat.prototype._currencySymbol = function _currencySymbol() {
			const c = this._opts.currency;
			if (!c) return '$';
			if (this._opts.currencyDisplay === 'code') return `${c} `;
			if (this._opts.currencyDisplay === 'name') return `${c} `;
			if (c === 'USD') return '$';
			if (c === 'EUR') return '€';
			if (c === 'GBP') return '£';
			if (c === 'JPY') return '¥';
			return `${c} `;
		};
		NumberFormat.prototype._formatCore = function _formatCore(value) {
			const n = Number(value);
			if (!Number.isFinite(n)) {
				return {
					parts: [
						{ type: Number.isNaN(n) ? 'nan' : 'infinity', value: String(n) },
					],
				};
			}
			const o = this._opts;
			const neg = n < 0 || Object.is(n, -0);
			const isZero = n === 0;
			let abs = Math.abs(n);
			let compactSuffix = '';
			let expParts = null;
			if (o.notation === 'compact') {
				const longCompact = o.compactDisplay === 'long';
				if (abs >= 1e12) {
					abs /= 1e12;
					compactSuffix = longCompact ? ' trillion' : 'T';
				} else if (abs >= 1e9) {
					abs /= 1e9;
					compactSuffix = longCompact ? ' billion' : 'B';
				} else if (abs >= 1e6) {
					abs /= 1e6;
					compactSuffix = longCompact ? ' million' : 'M';
				} else if (abs >= 1e3) {
					abs /= 1e3;
					compactSuffix = longCompact ? ' thousand' : 'K';
				}
			} else if (o.notation === 'scientific' || o.notation === 'engineering') {
				if (abs !== 0) {
					let exp = Math.floor(Math.log10(abs));
					if (o.notation === 'engineering') {
						exp = Math.floor(exp / 3) * 3;
					}
					abs = abs / Math.pow(10, exp);
					expParts = exp;
				} else {
					expParts = 0;
				}
			}
			if (o.style === 'percent') {
				abs *= 100;
			}
			const minF = o.minimumFractionDigits ?? (o.style === 'currency' ? 2 : 0);
			const maxF =
				o.maximumFractionDigits ??
				(o.notation === 'compact'
					? Math.max(1, minF)
					: o.style === 'currency'
						? 2
						: o.style === 'percent'
							? Math.max(0, minF)
							: Math.max(3, minF));
			let s = abs.toFixed(maxF);
			if (
				maxF > minF ||
				(o.trailingZeroDisplay === 'stripIfInteger' && Number.isInteger(abs))
			) {
				const dot = s.indexOf('.');
				if (dot >= 0) {
					const intP = s.slice(0, dot);
					const fracP = s.slice(dot + 1).replace(/0+$/, '');
					const targetMin =
						o.trailingZeroDisplay === 'stripIfInteger' && fracP.length === 0
							? 0
							: minF;
					const keep =
						fracP.length >= targetMin
							? fracP
							: s.slice(dot + 1, dot + 1 + targetMin);
					s = keep ? `${intP}.${keep}` : intP;
				}
			}
			let [intRaw, fracRaw] = s.split('.');
			if (o.minimumIntegerDigits > intRaw.length) {
				intRaw = intRaw.padStart(o.minimumIntegerDigits, '0');
			}
			const parts = [];
			const accountingNeg =
				o.style === 'currency' &&
				o.currencySign === 'accounting' &&
				neg &&
				o.signDisplay !== 'never';
			if (accountingNeg) {
				parts.push({ type: 'literal', value: '(' });
			} else if (o.signDisplay !== 'never') {
				if (
					neg &&
					(o.signDisplay !== 'exceptZero' || !isZero) &&
					(o.signDisplay !== 'negative' || !isZero)
				) {
					parts.push({ type: 'minusSign', value: '-' });
				} else if (
					!neg &&
					(o.signDisplay === 'always' ||
						(o.signDisplay === 'exceptZero' && !isZero))
				) {
					parts.push({ type: 'plusSign', value: '+' });
				}
			}
			if (o.style === 'currency') {
				parts.push({ type: 'currency', value: this._currencySymbol() });
			}
			const useGrp =
				o.useGrouping !== false &&
				o.useGrouping !== 'false' &&
				(o.useGrouping === 'min2' ? intRaw.length >= 5 : intRaw.length > 3);
			if (useGrp) {
				const first = intRaw.length % 3 || 3;
				parts.push({ type: 'integer', value: intRaw.slice(0, first) });
				for (let k = first; k < intRaw.length; k += 3) {
					parts.push({ type: 'group', value: ',' });
					parts.push({ type: 'integer', value: intRaw.slice(k, k + 3) });
				}
			} else {
				parts.push({ type: 'integer', value: intRaw });
			}
			if (fracRaw !== undefined && fracRaw.length > 0) {
				parts.push({ type: 'decimal', value: '.' });
				parts.push({ type: 'fraction', value: fracRaw });
			}
			if (expParts !== null) {
				parts.push({ type: 'exponentSeparator', value: 'E' });
				if (expParts < 0) {
					parts.push({ type: 'exponentMinusSign', value: '-' });
				}
				parts.push({
					type: 'exponentInteger',
					value: String(Math.abs(expParts)),
				});
			}
			if (compactSuffix) {
				if (compactSuffix.startsWith(' ')) {
					parts.push({ type: 'literal', value: ' ' });
					parts.push({ type: 'compact', value: compactSuffix.slice(1) });
				} else {
					parts.push({ type: 'compact', value: compactSuffix });
				}
			}
			if (o.style === 'percent') {
				parts.push({ type: 'percentSign', value: '%' });
			}
			if (o.style === 'unit' && o.unit) {
				const unitLabel =
					o.unitDisplay === 'long' && Math.abs(n) !== 1 && !o.unit.endsWith('s')
						? `${o.unit}s`
						: o.unit;
				parts.push({ type: 'literal', value: ' ' });
				parts.push({ type: 'unit', value: unitLabel });
			}
			if (accountingNeg) {
				parts.push({ type: 'literal', value: ')' });
			}
			return { parts };
		};
		NumberFormat.prototype.formatToParts = function formatToParts(value) {
			return this._formatCore(value).parts;
		};
		const nfFormatImpl = function format(value) {
			return this._formatCore(value)
				.parts.map((p) => p.value)
				.join('');
		};
		Object.defineProperty(NumberFormat.prototype, 'format', {
			configurable: true,
			enumerable: false,
			get() {
				if (this === NumberFormat.prototype) return nfFormatImpl;
				if (!(this instanceof NumberFormat)) {
					throw new TypeError(
						'Method Intl.NumberFormat.prototype.format called on incompatible receiver',
					);
				}
				if (!this._boundFormat) {
					this._boundFormat = (value) => nfFormatImpl.call(this, value);
				}
				return this._boundFormat;
			},
		});
		NumberFormat.prototype.formatRangeToParts = function formatRangeToParts(
			start,
			end,
		) {
			if (start === undefined || end === undefined) {
				throw new TypeError('start and end must not be undefined');
			}
			const startParts = this.formatToParts(start).map((p) =>
				Object.assign({ source: 'startRange' }, p),
			);
			const endParts = this.formatToParts(end).map((p) =>
				Object.assign({ source: 'endRange' }, p),
			);
			return [
				...startParts,
				{ type: 'literal', value: '-', source: 'shared' },
				...endParts,
			];
		};
		NumberFormat.prototype.formatRange = function formatRange(start, end) {
			return this.formatRangeToParts(start, end)
				.map((p) => p.value)
				.join('');
		};
		Object.defineProperty(NumberFormat.prototype, Symbol.toStringTag, {
			configurable: true,
			value: 'Intl.NumberFormat',
		});
		NumberFormat.supportedLocalesOf = supportedLocalesOf;

		class PluralRules {
			constructor(locales, options = {}) {
				this._locale = normLocale(locales);
				this._opts = Object.assign(
					{
						type: 'cardinal',
						minimumIntegerDigits: 1,
						minimumFractionDigits: 0,
						maximumFractionDigits: 3,
						roundingMode: 'halfExpand',
						roundingIncrement: 1,
						roundingPriority: 'auto',
						trailingZeroDisplay: 'auto',
					},
					options,
				);
			}
			resolvedOptions() {
				return Object.assign(
					{
						locale: this._locale,
						pluralCategories:
							this._opts.type === 'ordinal'
								? ['one', 'two', 'few', 'other']
								: ['one', 'other'],
					},
					this._opts,
				);
			}
			select(value) {
				const n = Number(value);
				if (this._opts.type === 'ordinal') {
					const mod10 = Math.abs(n) % 10;
					const mod100 = Math.abs(n) % 100;
					if (mod10 === 1 && mod100 !== 11) return 'one';
					if (mod10 === 2 && mod100 !== 12) return 'two';
					if (mod10 === 3 && mod100 !== 13) return 'few';
					return 'other';
				}
				const minF = Number(this._opts.minimumFractionDigits) || 0;
				return n === 1 && minF === 0 ? 'one' : 'other';
			}
			selectRange(start, end) {
				if (start === undefined || end === undefined) {
					throw new TypeError('start and end must not be undefined');
				}
				return this.select(end);
			}
		}
		Object.defineProperty(PluralRules.prototype, Symbol.toStringTag, {
			configurable: true,
			value: 'Intl.PluralRules',
		});
		PluralRules.supportedLocalesOf = supportedLocalesOf;

		class RelativeTimeFormat {
			constructor(locales, options = {}) {
				this._locale = normLocale(locales);
				this._opts = Object.assign(
					{ style: 'long', numeric: 'always' },
					options,
				);
			}
			resolvedOptions() {
				return Object.assign(
					{ locale: this._locale, numberingSystem: 'latn' },
					this._opts,
				);
			}
			formatToParts(value, unit) {
				const n = Number(value);
				const u = String(unit).replace(/s$/, '');
				const abs = Math.abs(n);
				const plural = abs === 1 ? u : u + 's';
				if (this._opts.numeric === 'auto') {
					if (n === 0) {
						return [
							{
								type: 'literal',
								value: u === 'day' ? 'today' : `this ${u}`,
							},
						];
					}
					if (n === -1 && u === 'day') {
						return [{ type: 'literal', value: 'yesterday' }];
					}
					if (n === 1 && u === 'day') {
						return [{ type: 'literal', value: 'tomorrow' }];
					}
				}
				if (n < 0) {
					return [
						{ type: 'integer', value: String(abs), unit: u },
						{ type: 'literal', value: ` ${plural} ago` },
					];
				}
				return [
					{ type: 'literal', value: 'in ' },
					{ type: 'integer', value: String(abs), unit: u },
					{ type: 'literal', value: ` ${plural}` },
				];
			}
			format(value, unit) {
				return this.formatToParts(value, unit)
					.map((p) => p.value)
					.join('');
			}
		}
		Object.defineProperty(RelativeTimeFormat.prototype, Symbol.toStringTag, {
			configurable: true,
			value: 'Intl.RelativeTimeFormat',
		});
		RelativeTimeFormat.supportedLocalesOf = supportedLocalesOf;

		class ListFormat {
			constructor(locales, options = {}) {
				this._locale = normLocale(locales);
				this._opts = Object.assign(
					{ type: 'conjunction', style: 'long' },
					options,
				);
			}
			resolvedOptions() {
				return Object.assign({ locale: this._locale }, this._opts);
			}
			formatToParts(list) {
				const items = Array.from(list || [], (x) => String(x));
				if (items.length === 0) return [];
				if (items.length === 1) return [{ type: 'element', value: items[0] }];
				const conj =
					this._opts.type === 'disjunction'
						? 'or'
						: this._opts.type === 'unit'
							? ''
							: 'and';
				if (items.length === 2) {
					return [
						{ type: 'element', value: items[0] },
						{ type: 'literal', value: conj ? ` ${conj} ` : ', ' },
						{ type: 'element', value: items[1] },
					];
				}
				const parts = [];
				for (let i = 0; i < items.length; i++) {
					if (i > 0) {
						parts.push({
							type: 'literal',
							value:
								i === items.length - 1 ? (conj ? `, ${conj} ` : ', ') : ', ',
						});
					}
					parts.push({ type: 'element', value: items[i] });
				}
				return parts;
			}
			format(list) {
				return this.formatToParts(list)
					.map((p) => p.value)
					.join('');
			}
		}
		Object.defineProperty(ListFormat.prototype, Symbol.toStringTag, {
			configurable: true,
			value: 'Intl.ListFormat',
		});
		ListFormat.supportedLocalesOf = supportedLocalesOf;

		function Collator(locales, options) {
			if (!(this instanceof Collator)) {
				return new Collator(locales, options);
			}
			if (options === null) {
				throw new TypeError('Cannot convert undefined or null to object');
			}
			const rawOpts = options === undefined ? {} : Object(options);
			this._locale = normLocale(locales);
			this._opts = Object.assign(
				{
					usage: 'sort',
					sensitivity: 'variant',
					ignorePunctuation: false,
					numeric: false,
					caseFirst: 'false',
				},
				rawOpts,
			);
			this._boundCompare = null;
		}
		Collator.prototype.resolvedOptions = function resolvedOptions() {
			return Object.assign(
				{ locale: this._locale, collation: 'default' },
				this._opts,
			);
		};
		const collatorCompareImpl = function compare(a, b) {
			const sa = String(a);
			const sb = String(b);
			if (
				this._opts.sensitivity === 'base' ||
				this._opts.sensitivity === 'accent'
			) {
				const la = sa.toLowerCase();
				const lb = sb.toLowerCase();
				return la < lb ? -1 : la > lb ? 1 : 0;
			}
			return sa < sb ? -1 : sa > sb ? 1 : 0;
		};
		Object.defineProperty(Collator.prototype, 'compare', {
			configurable: true,
			enumerable: false,
			get() {
				if (this === Collator.prototype) return collatorCompareImpl;
				if (!(this instanceof Collator)) {
					throw new TypeError(
						'Method Intl.Collator.prototype.compare called on incompatible receiver',
					);
				}
				if (!this._boundCompare) {
					this._boundCompare = (a, b) => collatorCompareImpl.call(this, a, b);
				}
				return this._boundCompare;
			},
		});
		Object.defineProperty(Collator.prototype, Symbol.toStringTag, {
			configurable: true,
			value: 'Intl.Collator',
		});
		Collator.supportedLocalesOf = supportedLocalesOf;

		const DISPLAY_NAMES_EN = {
			language: {
				en: 'English',
				'en-US': 'American English',
				'en-GB': 'British English',
				fr: 'French',
				de: 'German',
				es: 'Spanish',
				ja: 'Japanese',
				zh: 'Chinese',
				'zh-Hans': 'Simplified Chinese',
				'zh-Hant': 'Traditional Chinese',
			},
			region: {
				US: 'United States',
				GB: 'United Kingdom',
				CA: 'Canada',
				DE: 'Germany',
				FR: 'France',
				JP: 'Japan',
				CN: 'China',
			},
			script: {
				Arab: 'Arabic',
				Latn: 'Latin',
				Cyrl: 'Cyrillic',
				Hans: 'Simplified',
				Hant: 'Traditional',
			},
			currency: {
				USD: 'US Dollar',
				EUR: 'Euro',
				GBP: 'British Pound',
				JPY: 'Japanese Yen',
			},
			calendar: {
				gregory: 'Gregorian Calendar',
				iso8601: 'ISO-8601 Calendar',
			},
			dateTimeField: {
				era: 'era',
				year: 'year',
				quarter: 'quarter',
				month: 'month',
				weekOfYear: 'week',
				weekday: 'day of the week',
				day: 'day',
				dayPeriod: 'AM/PM',
				hour: 'hour',
				minute: 'minute',
				second: 'second',
				timeZoneName: 'time zone',
			},
		};

		class DisplayNames {
			constructor(locales, options = {}) {
				this._locale = normLocale(locales);
				const type =
					options.type !== undefined ? String(options.type) : 'language';
				const opts = Object.assign(
					{ style: 'long', type, fallback: 'code' },
					options,
				);
				if (type === 'language' && opts.languageDisplay === undefined) {
					opts.languageDisplay = 'dialect';
				}
				this._opts = opts;
			}
			resolvedOptions() {
				return Object.assign({ locale: this._locale }, this._opts);
			}
			of(code) {
				const raw = String(code);
				const t = this._opts.type;
				const key =
					t === 'script' && raw.length === 4
						? raw[0].toUpperCase() + raw.slice(1).toLowerCase()
						: t === 'region' || t === 'currency'
							? raw.toUpperCase()
							: raw;
				const table = DISPLAY_NAMES_EN[t];
				if (table && Object.prototype.hasOwnProperty.call(table, key)) {
					return table[key];
				}
				return this._opts.fallback === 'none' ? undefined : raw;
			}
		}
		Object.defineProperty(DisplayNames.prototype, Symbol.toStringTag, {
			configurable: true,
			value: 'Intl.DisplayNames',
		});
		DisplayNames.supportedLocalesOf = supportedLocalesOf;

		class Segmenter {
			constructor(locales, options = {}) {
				this._locale = normLocale(locales);
				this._opts = Object.assign({ granularity: 'grapheme' }, options);
			}
			resolvedOptions() {
				return Object.assign({ locale: this._locale }, this._opts);
			}
			segment(input) {
				const s = String(input);
				const gran = this._opts.granularity;
				const parts = [];
				if (gran === 'word') {
					const re = /(\w+|\s+|[^\w\s]+)/g;
					let m;
					while ((m = re.exec(s)) !== null) {
						parts.push({
							segment: m[0],
							index: m.index,
							input: s,
							isWordLike: /^\w+$/.test(m[0]),
						});
					}
				} else if (gran === 'sentence') {
					parts.push({ segment: s, index: 0, input: s });
				} else {
					let idx = 0;
					let cur = '';
					let curStart = 0;
					let joinNext = false;
					for (const ch of s) {
						const cp = ch.codePointAt(0);
						const isJoiner = cp === 0x200d;
						const isModifier =
							cp === 0xfe0e ||
							cp === 0xfe0f ||
							(cp >= 0x1f3fb && cp <= 0x1f3ff) ||
							(cp >= 0x0300 && cp <= 0x036f);
						if (cur && (joinNext || isJoiner || isModifier)) {
							cur += ch;
							joinNext = isJoiner;
						} else {
							if (cur) parts.push({ segment: cur, index: curStart, input: s });
							cur = ch;
							curStart = idx;
							joinNext = isJoiner;
						}
						idx += ch.length;
					}
					if (cur) parts.push({ segment: cur, index: curStart, input: s });
				}
				return {
					containing(idx) {
						const n = Number(idx) || 0;
						return parts.find(
							(p) => n >= p.index && n < p.index + p.segment.length,
						);
					},
					[Symbol.iterator]() {
						return parts[Symbol.iterator]();
					},
				};
			}
		}
		Object.defineProperty(Segmenter.prototype, Symbol.toStringTag, {
			configurable: true,
			value: 'Intl.Segmenter',
		});
		Segmenter.supportedLocalesOf = supportedLocalesOf;

		g.Intl = {
			Locale,
			DateTimeFormat,
			NumberFormat,
			PluralRules,
			RelativeTimeFormat,
			ListFormat,
			Collator,
			DisplayNames,
			Segmenter,
			getCanonicalLocales,
			supportedValuesOf,
		};
		Object.defineProperty(g.Intl, Symbol.toStringTag, {
			configurable: true,
			value: 'Intl',
		});
	}

	/* ---- Date.prototype.toLocale{,Date,Time}String via Intl.DateTimeFormat ---- */
	if (
		typeof g.Date === 'function' &&
		g.Date.prototype &&
		g.Intl &&
		typeof g.Intl.DateTimeFormat === 'function'
	) {
		const dp = g.Date.prototype;
		const toDateTimeOptions = (options, required, defaults) => {
			if (options === null) {
				throw new TypeError('Cannot convert undefined or null to object');
			}
			const opts =
				options === undefined
					? Object.create(null)
					: Object.assign(Object.create(null), Object(options));
			let needDefaults = true;
			if (required === 'date' || required === 'any') {
				if (
					opts.weekday !== undefined ||
					opts.year !== undefined ||
					opts.month !== undefined ||
					opts.day !== undefined
				) {
					needDefaults = false;
				}
			}
			if (required === 'time' || required === 'any') {
				if (
					opts.dayPeriod !== undefined ||
					opts.hour !== undefined ||
					opts.minute !== undefined ||
					opts.second !== undefined ||
					opts.fractionalSecondDigits !== undefined
				) {
					needDefaults = false;
				}
			}
			if (opts.dateStyle !== undefined || opts.timeStyle !== undefined) {
				needDefaults = false;
			}
			if (required === 'date' && opts.timeStyle !== undefined) {
				throw new TypeError(
					"Invalid option : can't set option timeStyle for toLocaleDateString",
				);
			}
			if (required === 'time' && opts.dateStyle !== undefined) {
				throw new TypeError(
					"Invalid option : can't set option dateStyle for toLocaleTimeString",
				);
			}
			if (needDefaults) {
				if (defaults === 'date' || defaults === 'all') {
					opts.year = 'numeric';
					opts.month = 'numeric';
					opts.day = 'numeric';
				}
				if (defaults === 'time' || defaults === 'all') {
					opts.hour = 'numeric';
					opts.minute = 'numeric';
					opts.second = 'numeric';
				}
			}
			return opts;
		};
		const defineDateLocaleMethod = (name, required, defaults) => {
			if (
				Object.prototype.hasOwnProperty.call(dp, name) &&
				typeof dp[name] === 'function'
			) {
				return;
			}
			Object.defineProperty(dp, name, {
				configurable: true,
				enumerable: false,
				writable: true,
				value: function (locales, options) {
					const t = g.Date.prototype.getTime.call(this);
					if (Number.isNaN(t)) return 'Invalid Date';
					const opts = toDateTimeOptions(options, required, defaults);
					return new g.Intl.DateTimeFormat(locales, opts).format(this);
				},
			});
		};
		defineDateLocaleMethod('toLocaleString', 'any', 'all');
		defineDateLocaleMethod('toLocaleDateString', 'date', 'date');
		defineDateLocaleMethod('toLocaleTimeString', 'time', 'time');
	}

	/* ---- Constructible URLPattern (WhatWG URLPattern API) ---- */
	if (typeof g.URLPattern !== 'function') {
		const compilePart = (pat, isPath) => {
			if (!pat || pat === '*') {
				return { re: /^(.*)$/, names: ['0'] };
			}
			const names = [];
			let reStr = '^';
			let i = 0;
			let anonIdx = 0;
			while (i < pat.length) {
				const ch = pat[i];
				if (ch === ':') {
					let j = i + 1;
					while (j < pat.length && /[A-Za-z0-9_$]/.test(pat[j])) j++;
					const name = pat.slice(i + 1, j);
					let customRe = isPath ? '[^/]+' : '[^.]+';
					if (pat[j] === '(') {
						let depth = 1;
						let k = j + 1;
						while (k < pat.length && depth > 0) {
							if (pat[k] === '(') depth++;
							else if (pat[k] === ')') depth--;
							k++;
						}
						customRe = pat.slice(j + 1, k - 1);
						j = k;
					}
					let quant = '';
					if (pat[j] === '?' || pat[j] === '+' || pat[j] === '*') {
						quant = pat[j++];
					}
					names.push(name || String(anonIdx++));
					reStr += `(${customRe})${quant}`;
					i = j;
				} else if (ch === '*') {
					names.push(String(anonIdx++));
					reStr += '(.*)';
					i++;
				} else {
					reStr += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
					i++;
				}
			}
			reStr += '$';
			return { re: new RegExp(reStr), names };
		};
		const matchPart = (compiled, val) => {
			const m = compiled.re.exec(val);
			if (!m) return null;
			const groups = {};
			for (let k = 0; k < compiled.names.length; k++) {
				groups[compiled.names[k]] = m[k + 1];
			}
			return { input: val, groups };
		};
		const PARTS = [
			'protocol',
			'username',
			'password',
			'hostname',
			'port',
			'pathname',
			'search',
			'hash',
		];
		g.URLPattern = class URLPattern {
			constructor(input = {}, baseURL) {
				let init = {};
				if (typeof input === 'string') {
					const u = baseURL ? new g.URL(input, baseURL) : new g.URL(input);
					init = {
						protocol: u.protocol.replace(/:$/, ''),
						username: u.username,
						password: u.password,
						hostname: u.hostname,
						port: u.port,
						pathname: u.pathname,
						search: u.search.replace(/^\?/, ''),
						hash: u.hash.replace(/^#/, ''),
					};
				} else if (input && typeof input === 'object') {
					const b =
						input.baseURL || baseURL
							? new g.URL(String(input.baseURL || baseURL))
							: null;
					init = {
						protocol:
							input.protocol ?? (b ? b.protocol.replace(/:$/, '') : '*'),
						username: input.username ?? '*',
						password: input.password ?? '*',
						hostname: input.hostname ?? (b ? b.hostname : '*'),
						port: input.port ?? (b ? b.port : '*'),
						pathname: input.pathname ?? '*',
						search: input.search ?? '*',
						hash: input.hash ?? '*',
					};
				}
				this._compiled = {};
				for (const p of PARTS) {
					const val = String(init[p] ?? '*');
					this[p] = val;
					this._compiled[p] = compilePart(val, p === 'pathname');
				}
			}
			exec(input, baseURL) {
				const inputs = baseURL !== undefined ? [input, baseURL] : [input];
				let vals;
				if (typeof input === 'string') {
					const u = baseURL ? new g.URL(input, baseURL) : new g.URL(input);
					vals = {
						protocol: u.protocol.replace(/:$/, ''),
						username: u.username,
						password: u.password,
						hostname: u.hostname,
						port: u.port,
						pathname: u.pathname,
						search: u.search.replace(/^\?/, ''),
						hash: u.hash.replace(/^#/, ''),
					};
				} else if (input && typeof input === 'object') {
					vals = {
						protocol: String(input.protocol ?? '').replace(/:$/, ''),
						username: String(input.username ?? ''),
						password: String(input.password ?? ''),
						hostname: String(input.hostname ?? ''),
						port: String(input.port ?? ''),
						pathname: String(input.pathname ?? ''),
						search: String(input.search ?? '').replace(/^\?/, ''),
						hash: String(input.hash ?? '').replace(/^#/, ''),
					};
				} else {
					return null;
				}
				const out = { inputs };
				for (const p of PARTS) {
					const res = matchPart(this._compiled[p], vals[p]);
					if (!res) return null;
					out[p] = res;
				}
				return out;
			}
			test(input, baseURL) {
				return this.exec(input, baseURL) !== null;
			}
		};
	}
})();
