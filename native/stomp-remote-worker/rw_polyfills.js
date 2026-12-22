/* Spec-aligned MDN Web API polyfill suite for the native C11 + embedded V8 remote worker.
 * Runs right after rw_bootstrap.js and before vdomWorker.js.
 * Native accelerations: __rw_crypto_digest, __rw_crypto_hmac (OpenSSL EVP/HMAC), __rw_zlib (zlib).
 */
(() => {
	const g = globalThis;
	const enc = new g.TextEncoder();
	const dec = new g.TextDecoder();

	function toU8(input) {
		if (input instanceof Uint8Array) return input;
		if (input instanceof ArrayBuffer) return new Uint8Array(input);
		if (ArrayBuffer.isView(input)) {
			return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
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
				const ac = new g.AbortController();
				g.setTimeout(
					() => {
						ac.abort(
							new g.DOMException('The operation timed out.', 'TimeoutError'),
						);
					},
					Math.max(0, Number(ms) || 0),
				);
				return ac.signal;
			};
		}
		if (typeof g.AbortSignal.any !== 'function') {
			g.AbortSignal.any = (signals) => {
				const ac = new g.AbortController();
				for (const s of signals || []) {
					if (!s) continue;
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
				if (!listener) return;
				const opts =
					typeof options === 'boolean' ? { capture: options } : options || {};
				if (opts.signal && opts.signal.aborted) return;
				let list = this._ev.get(type);
				if (!list) {
					list = [];
					this._ev.set(type, list);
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
						() => this.removeEventListener(type, listener, { capture }),
						{ once: true },
					);
				}
			}
			removeEventListener(type, listener, options) {
				const list = this._ev.get(type);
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
				if (!ev || typeof ev.type !== 'string') return true;
				const list = this._ev.get(ev.type);
				if (!list || list.length === 0) return !ev.defaultPrevented;
				const snapshot = list.slice();
				for (const entry of snapshot) {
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
						const compressed = __rw_zlib(false, format, concatU8(chunks));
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
						const out = __rw_zlib(true, format, concatU8(chunks));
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
				super(bits, options);
				this.name = String(name ?? '');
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
				const k = String(name);
				if (value instanceof g.Blob) {
					const f =
						value instanceof g.File
							? value
							: new g.File([value], filename || 'blob', { type: value.type });
					this._e.push([k, f]);
				} else {
					this._e.push([k, String(value)]);
				}
			}
			set(name, value, filename) {
				const k = String(name);
				this.delete(k);
				this.append(k, value, filename);
			}
			delete(name) {
				const k = String(name);
				this._e = this._e.filter((p) => p[0] !== k);
			}
			get(name) {
				const k = String(name);
				const f = this._e.find((p) => p[0] === k);
				return f ? f[1] : null;
			}
			getAll(name) {
				const k = String(name);
				return this._e.filter((p) => p[0] === k).map((p) => p[1]);
			}
			has(name) {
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
				return new g.Blob([this._body], {
					type: this.headers.get('content-type') || '',
				});
			};
		}
		if (typeof rp.bytes !== 'function') {
			rp.bytes = async function () {
				return this._body.slice();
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
					return false;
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
				if (this.body == null) return new ArrayBuffer(0);
				if (this.body instanceof Uint8Array) return this.body.slice().buffer;
				if (this.body instanceof ArrayBuffer) return this.body.slice(0);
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
				return JSON.parse(await this.text());
			};
		}
		if (typeof qp.blob !== 'function') {
			qp.blob = async function () {
				return new g.Blob([await this.arrayBuffer()], {
					type: this.headers.get('content-type') || '',
				});
			};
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
		class CryptoKey {
			constructor(type, extractable, algorithm, usages, rawBytes) {
				this.type = type;
				this.extractable = !!extractable;
				this.algorithm = algorithm;
				this.usages = Array.isArray(usages) ? usages.slice() : [];
				this._raw = rawBytes ? toU8(rawBytes).slice() : new Uint8Array(0);
			}
		}
		class SubtleCrypto {
			async digest(algorithm, data) {
				const out = __rw_crypto_digest(normAlgName(algorithm), toU8(data));
				return out.slice().buffer;
			}
			async importKey(format, keyData, algorithm, extractable, keyUsages) {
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
				if (format === 'jwk' && keyData && typeof keyData.k === 'string') {
					const b64 = keyData.k.replace(/-/g, '+').replace(/_/g, '/');
					const bin = g.atob(b64);
					const bytes = new Uint8Array(bin.length);
					for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
					return new CryptoKey('secret', extractable, algObj, keyUsages, bytes);
				}
				throw new g.DOMException(
					`Unsupported key format: ${format}`,
					'NotSupportedError',
				);
			}
			async exportKey(format, key) {
				if (!key || !key.extractable) {
					throw new g.DOMException(
						'Key is not extractable',
						'InvalidAccessError',
					);
				}
				if (format === 'raw') return key._raw.slice().buffer;
				if (format === 'jwk') {
					let bin = '';
					for (let i = 0; i < key._raw.length; i++)
						bin += String.fromCharCode(key._raw[i]);
					return {
						kty: 'oct',
						k: g
							.btoa(bin)
							.replace(/\+/g, '-')
							.replace(/\//g, '_')
							.replace(/=+$/, ''),
						ext: true,
						key_ops: key.usages,
					};
				}
				throw new g.DOMException(
					`Unsupported export format: ${format}`,
					'NotSupportedError',
				);
			}
			async generateKey(algorithm, extractable, keyUsages) {
				const algName = normAlgName(algorithm);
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
			}
			async sign(algorithm, key, data) {
				const algName = normAlgName(algorithm);
				if (algName !== 'HMAC') {
					throw new g.DOMException(
						`Unsupported sign algorithm: ${algName}`,
						'NotSupportedError',
					);
				}
				const hash = normHashName(key.algorithm.hash);
				const mac = __rw_crypto_hmac(hash, key._raw, toU8(data));
				return mac.slice().buffer;
			}
			async verify(algorithm, key, signature, data) {
				const expected = new Uint8Array(await this.sign(algorithm, key, data));
				const actual = toU8(signature);
				if (expected.length !== actual.length) return false;
				let diff = 0;
				for (let i = 0; i < expected.length; i++)
					diff |= expected[i] ^ actual[i];
				return diff === 0;
			}
			async deriveBits(algorithm, baseKey, length) {
				const algName = normAlgName(algorithm);
				const outLen = Math.ceil((Number(length) || 0) / 8);
				if (algName === 'HKDF') {
					const hash = normHashName(algorithm.hash);
					const salt = algorithm.salt
						? toU8(algorithm.salt)
						: new Uint8Array(32);
					const info = algorithm.info
						? toU8(algorithm.info)
						: new Uint8Array(0);
					const prk = __rw_crypto_hmac(hash, salt, baseKey._raw);
					const blocks = [];
					let total = 0;
					let prev = new Uint8Array(0);
					let counter = 1;
					while (total < outLen) {
						const input = new Uint8Array(prev.length + info.length + 1);
						input.set(prev, 0);
						input.set(info, prev.length);
						input[prev.length + info.length] = counter++;
						prev = __rw_crypto_hmac(hash, prk, input);
						blocks.push(prev);
						total += prev.length;
					}
					return concatU8(blocks).slice(0, outLen).buffer;
				}
				if (algName === 'PBKDF2') {
					const hash = normHashName(algorithm.hash);
					const salt = toU8(algorithm.salt);
					const iters = Math.max(1, Number(algorithm.iterations) || 1);
					const hLen = __rw_crypto_digest(hash, new Uint8Array(0)).length;
					const blocks = [];
					const numBlocks = Math.ceil(outLen / hLen);
					for (let b = 1; b <= numBlocks; b++) {
						const sb = new Uint8Array(salt.length + 4);
						sb.set(salt, 0);
						new DataView(sb.buffer).setUint32(salt.length, b, false);
						let u = __rw_crypto_hmac(hash, baseKey._raw, sb);
						const t = u.slice();
						for (let i = 1; i < iters; i++) {
							u = __rw_crypto_hmac(hash, baseKey._raw, u);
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
			}
			async deriveKey(
				algorithm,
				baseKey,
				derivedKeyType,
				extractable,
				keyUsages,
			) {
				const bitsLen = Number(derivedKeyType.length) || 256;
				const bits = await this.deriveBits(algorithm, baseKey, bitsLen);
				return this.importKey(
					'raw',
					bits,
					derivedKeyType,
					extractable,
					keyUsages,
				);
			}
		}
		g.CryptoKey = CryptoKey;
		g.SubtleCrypto = SubtleCrypto;
		g.crypto.subtle = new SubtleCrypto();
	}

	/* ---- structuredClone ---- */
	if (typeof g.structuredClone !== 'function') {
		g.structuredClone = function structuredClone(value) {
			const seen = new WeakMap();
			function clone(v) {
				if (v === null || typeof v !== 'object') return v;
				if (seen.has(v)) return seen.get(v);
				if (v instanceof Date) return new Date(v.getTime());
				if (v instanceof RegExp) return new RegExp(v.source, v.flags);
				if (v instanceof ArrayBuffer) return v.slice(0);
				if (v instanceof DataView) {
					return new DataView(
						v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength),
					);
				}
				if (ArrayBuffer.isView(v)) {
					const Ctor = v.constructor;
					return new Ctor(
						v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength),
					);
				}
				if (g.File && v instanceof g.File) {
					return new g.File([v._u8.slice()], v.name, {
						type: v.type,
						lastModified: v.lastModified,
					});
				}
				if (g.Blob && v instanceof g.Blob) {
					return new g.Blob([v._u8.slice()], { type: v.type });
				}
				if (v instanceof Error) {
					const e = new Error(v.message);
					e.name = v.name;
					e.stack = v.stack;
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
				this.onmessage = null;
				this.onmessageerror = null;
			}
			start() {}
			close() {
				this._closed = true;
			}
			postMessage(data) {
				if (this._closed || !this._other || this._other._closed) return;
				const target = this._other;
				const cloned = g.structuredClone(data);
				g.queueMicrotask(() => {
					if (target._closed) return;
					const ev = new g.MessageEvent('message', { data: cloned });
					if (typeof target.onmessage === 'function') target.onmessage(ev);
					target.dispatchEvent(ev);
				});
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
				'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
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
})();
