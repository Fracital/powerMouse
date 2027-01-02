// Virtual Streams (ByteLengthQueuingStrategy, CountQueuingStrategy,
// ReadableStream, WritableStream, TransformStream), WebCrypto (Crypto,
// SubtleCrypto, CryptoKey), MessageChannel/MessagePort, and origin-partitioned
// BroadcastChannel for isolated StompRealm execution. Zero side effects on import.

// ---------------------------------------------------------------------------
// Internal helpers: deferred promises, structured cloning, and safe events
// ---------------------------------------------------------------------------

interface Deferred<T> {
	promise: Promise<T>;
	resolve: (value: T | PromiseLike<T>) => void;
	reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	// Avoid unhandled rejection noise when callers never await .closed/.ready
	promise.catch(() => {});
	return { promise, resolve, reject };
}

function cloneToFreshArrayBuffer(
	source: ArrayBuffer | ArrayBufferView,
): ArrayBuffer {
	if (source instanceof ArrayBuffer) {
		return source.slice(0);
	}
	const out = new ArrayBuffer(source.byteLength);
	new Uint8Array(out).set(
		source instanceof Uint8Array
			? source
			: new Uint8Array(source.buffer, source.byteOffset, source.byteLength),
	);
	return out;
}

function clonePlainDataBuffer(
	buf: ArrayBuffer,
	map: WeakMap<object, unknown>,
): ArrayBuffer {
	const existing = map.get(buf);
	if (existing !== undefined) return existing as ArrayBuffer;
	const copy = buf.slice(0);
	map.set(buf, copy);
	return copy;
}

function detachPlainDataBuffer(buf: ArrayBuffer): void {
	if ((buf as ArrayBuffer & { detached?: boolean }).detached === true) return;
	const transferable = buf as ArrayBuffer & {
		transfer?: (newByteLength?: number) => ArrayBuffer;
	};
	if (typeof transferable.transfer === 'function') {
		transferable.transfer();
	} else if (typeof globalThis.structuredClone === 'function') {
		globalThis.structuredClone(buf, { transfer: [buf] });
	}
}

function clonePlainData<T>(
	value: T,
	seen?: WeakMap<object, unknown>,
	transferred?: Set<ArrayBuffer>,
): T {
	if (value === null || typeof value !== 'object') {
		return value;
	}
	if (seen?.has(value as object)) {
		return seen.get(value as object) as T;
	}
	if (value instanceof Date) {
		return new Date(value.getTime()) as unknown as T;
	}
	if (value instanceof RegExp) {
		return new RegExp(value.source, value.flags) as unknown as T;
	}
	if (value instanceof ArrayBuffer) {
		if (transferred && transferred.size > 0) {
			const map = seen ?? new WeakMap<object, unknown>();
			return clonePlainDataBuffer(value, map) as unknown as T;
		}
		return cloneToFreshArrayBuffer(value) as unknown as T;
	}
	if (ArrayBuffer.isView(value)) {
		if (transferred && transferred.size > 0) {
			const map = seen ?? new WeakMap<object, unknown>();
			const isDataView = value instanceof DataView;
			const byteOffset = value.byteOffset;
			const byteLength = value.byteLength;
			const length = isDataView ? 0 : (value as unknown as Uint8Array).length;
			const freshBuf = clonePlainDataBuffer(value.buffer as ArrayBuffer, map);
			const view = isDataView
				? new DataView(freshBuf, byteOffset, byteLength)
				: new (
						(value as unknown as Uint8Array).constructor as new (
							buf: ArrayBuffer,
							byteOffset: number,
							length: number,
						) => ArrayBufferView
					)(freshBuf, byteOffset, length);
			map.set(value, view);
			return view as unknown as T;
		}
		const freshBuf = cloneToFreshArrayBuffer(value);
		if (value instanceof DataView) {
			return new DataView(freshBuf) as unknown as T;
		}
		const Ctor = (value as unknown as Uint8Array).constructor as new (
			buf: ArrayBuffer,
		) => ArrayBufferView;
		return new Ctor(freshBuf) as unknown as T;
	}
	if (Array.isArray(value)) {
		const map = seen ?? new WeakMap<object, unknown>();
		const out: unknown[] = [];
		map.set(value, out);
		for (let i = 0; i < value.length; i++) {
			out[i] = clonePlainData(value[i], map, transferred);
		}
		return out as unknown as T;
	}
	if (value instanceof Map) {
		const map = seen ?? new WeakMap<object, unknown>();
		const out = new Map();
		map.set(value, out);
		for (const [k, v] of value) {
			out.set(
				clonePlainData(k, map, transferred),
				clonePlainData(v, map, transferred),
			);
		}
		return out as unknown as T;
	}
	if (value instanceof Set) {
		const map = seen ?? new WeakMap<object, unknown>();
		const out = new Set();
		map.set(value, out);
		for (const v of value) {
			out.add(clonePlainData(v, map, transferred));
		}
		return out as unknown as T;
	}

	const map = seen ?? new WeakMap<object, unknown>();
	const out: Record<string, unknown> = {};
	map.set(value as object, out);
	const rec = value as Record<string, unknown>;
	for (const key in rec) {
		if (!Object.prototype.hasOwnProperty.call(rec, key)) continue;
		const cloned = clonePlainData(rec[key], map, transferred);
		if (key === '__proto__') {
			Object.defineProperty(out, key, {
				value: cloned,
				writable: true,
				enumerable: true,
				configurable: true,
			});
		} else {
			out[key] = cloned;
		}
	}
	return out as T;
}

// ---------------------------------------------------------------------------
// Queuing Strategies
// ---------------------------------------------------------------------------

export interface VirtualQueuingStrategy<T = unknown> {
	highWaterMark?: number;
	size?: (chunk: T) => number;
}

export class VirtualByteLengthQueuingStrategy {
	get [Symbol.toStringTag](): string {
		return 'ByteLengthQueuingStrategy';
	}

	readonly highWaterMark: number;

	constructor(init: { highWaterMark: number }) {
		if (!init || typeof init !== 'object' || !('highWaterMark' in init)) {
			throw new TypeError(
				'ByteLengthQueuingStrategy requires an object with highWaterMark',
			);
		}
		this.highWaterMark = Number(init.highWaterMark);
	}

	size(
		chunk: { byteLength?: unknown } | ArrayBuffer | ArrayBufferView,
	): unknown {
		return (chunk as { byteLength?: unknown }).byteLength;
	}
}

export class VirtualCountQueuingStrategy {
	get [Symbol.toStringTag](): string {
		return 'CountQueuingStrategy';
	}

	readonly highWaterMark: number;

	constructor(init: { highWaterMark: number }) {
		if (!init || typeof init !== 'object' || !('highWaterMark' in init)) {
			throw new TypeError(
				'CountQueuingStrategy requires an object with highWaterMark',
			);
		}
		this.highWaterMark = Number(init.highWaterMark);
	}

	size(_chunk?: unknown): number {
		return 1;
	}
}

function normalizeHighWaterMark(
	value: number | undefined,
	fallback: number,
): number {
	if (value === undefined) return fallback;
	const num = Number(value);
	if (Number.isNaN(num) || num < 0) {
		throw new RangeError(`Invalid highWaterMark: ${num}`);
	}
	return num;
}

// ---------------------------------------------------------------------------
// VirtualReadableStream, DefaultReader, DefaultController
// ---------------------------------------------------------------------------

export interface VirtualUnderlyingSource<R = unknown> {
	start?: (
		controller: VirtualReadableStreamDefaultController<R>,
	) => void | PromiseLike<void>;
	pull?: (
		controller: VirtualReadableStreamDefaultController<R>,
	) => void | PromiseLike<void>;
	cancel?: (reason?: unknown) => void | PromiseLike<void>;
}

export interface VirtualStreamPipeOptions {
	preventClose?: boolean;
	preventAbort?: boolean;
	preventCancel?: boolean;
	signal?: AbortSignal;
}

export interface VirtualReadableStreamReadResult<R> {
	value: R | undefined;
	done: boolean;
}

interface QueuedChunk<T> {
	value: T;
	size: number;
}

export class VirtualReadableStreamDefaultController<R = unknown> {
	get [Symbol.toStringTag](): string {
		return 'ReadableStreamDefaultController';
	}

	private _stream: VirtualReadableStream<R>;

	constructor(stream: VirtualReadableStream<R>) {
		this._stream = stream;
	}

	get desiredSize(): number | null {
		return this._stream._getDesiredSize();
	}

	enqueue(chunk: R): void {
		this._stream._enqueue(chunk);
	}

	close(): void {
		this._stream._close();
	}

	error(e?: unknown): void {
		this._stream._error(e);
	}
}

export class VirtualReadableStreamDefaultReader<R = unknown> {
	get [Symbol.toStringTag](): string {
		return 'ReadableStreamDefaultReader';
	}

	private _stream: VirtualReadableStream<R> | null;
	private _closedDeferred: Deferred<void>;
	/** @internal */
	_readRequests: Array<Deferred<VirtualReadableStreamReadResult<R>>> = [];
	/** @internal */
	_readRequestsHead = 0;

	constructor(stream: VirtualReadableStream<R>) {
		if (!(stream instanceof VirtualReadableStream)) {
			throw new TypeError(
				'ReadableStreamDefaultReader requires a VirtualReadableStream',
			);
		}
		if (stream.locked) {
			throw new TypeError('ReadableStream is already locked to a reader');
		}
		this._stream = stream;
		this._closedDeferred = createDeferred<void>();
		stream._attachReader(this);

		if (stream._state === 'closed') {
			this._closedDeferred.resolve(undefined);
		} else if (stream._state === 'errored') {
			this._closedDeferred.reject(stream._storedError);
		}
	}

	get closed(): Promise<void> {
		return this._closedDeferred.promise;
	}

	read(): Promise<VirtualReadableStreamReadResult<R>> {
		if (!this._stream) {
			return Promise.reject(
				new TypeError('Reader has been released from its stream'),
			);
		}
		return this._stream._read(this);
	}

	cancel(reason?: unknown): Promise<void> {
		if (!this._stream) {
			return Promise.reject(
				new TypeError('Reader has been released from its stream'),
			);
		}
		return this._stream._cancelInternal(reason);
	}

	releaseLock(): void {
		if (!this._stream) return;
		const stream = this._stream;
		this._stream = null;
		stream._detachReader(this);

		const releaseErr = new TypeError('Reader lock was released');
		for (let i = this._readRequestsHead; i < this._readRequests.length; i++) {
			this._readRequests[i].reject(releaseErr);
		}
		this._readRequests.length = 0;
		this._readRequestsHead = 0;

		if (stream._state === 'readable') {
			this._closedDeferred.reject(releaseErr);
		}
		this._closedDeferred = createDeferred<void>();
		this._closedDeferred.reject(releaseErr);
	}

	/** @internal */
	_resolveClosed(): void {
		this._closedDeferred.resolve(undefined);
	}

	/** @internal */
	_rejectClosed(err: unknown): void {
		this._closedDeferred.reject(err);
	}
}

export class VirtualReadableStream<R = unknown> {
	get [Symbol.toStringTag](): string {
		return 'ReadableStream';
	}

	/** @internal */
	_state: 'readable' | 'closed' | 'errored' = 'readable';
	/** @internal */
	_storedError: unknown = undefined;

	private _source: VirtualUnderlyingSource<R>;
	private _controller: VirtualReadableStreamDefaultController<R>;
	private _reader: VirtualReadableStreamDefaultReader<R> | null = null;
	private _queue: Array<QueuedChunk<R>> = [];
	private _queueHead = 0;
	private _queueTotalSize = 0;
	private _highWaterMark: number;
	private _sizeAlgorithm: ((chunk: R) => number) | undefined;
	private _started = false;
	private _pulling = false;
	private _pullAgain = false;
	private _closeRequested = false;

	constructor(
		underlyingSource: VirtualUnderlyingSource<R> | null = {},
		strategy: VirtualQueuingStrategy<R> | null = {},
	) {
		const strat = strategy ?? {};
		this._source = underlyingSource ?? {};
		this._highWaterMark = normalizeHighWaterMark(strat.highWaterMark, 1);
		const rawSize = strat.size;
		this._sizeAlgorithm = typeof rawSize === 'function' ? rawSize : undefined;
		this._controller = new VirtualReadableStreamDefaultController<R>(this);

		try {
			const startResult = this._source.start?.(this._controller);
			Promise.resolve(startResult).then(
				() => {
					this._started = true;
					this._callPullIfNeeded();
				},
				(err) => {
					this._error(err);
				},
			);
		} catch (err) {
			this._error(err);
		}
	}

	static from<T>(
		asyncIterable: Iterable<T> | AsyncIterable<T>,
	): VirtualReadableStream<T> {
		let iterator: Iterator<T> | AsyncIterator<T> | null = null;
		const asyncIterFn = (asyncIterable as AsyncIterable<T>)[
			Symbol.asyncIterator
		];
		const syncIterFn = (asyncIterable as Iterable<T>)[Symbol.iterator];
		if (typeof asyncIterFn === 'function') {
			iterator = asyncIterFn.call(asyncIterable);
		} else if (typeof syncIterFn === 'function') {
			iterator = syncIterFn.call(asyncIterable);
		} else {
			throw new TypeError(
				'ReadableStream.from requires an iterable or async iterable',
			);
		}

		let cancelled = false;
		return new VirtualReadableStream<T>({
			async pull(controller) {
				if (cancelled || !iterator) return;
				const next = await iterator.next();
				if (cancelled) return;
				if (next.done) {
					try {
						controller.close();
					} catch {
						// Ignore if the stream was cancelled or errored while pulling.
					}
				} else {
					try {
						controller.enqueue(next.value);
					} catch {
						// Ignore if the stream was cancelled or errored while pulling.
					}
				}
			},
			async cancel(reason) {
				cancelled = true;
				if (iterator && typeof iterator.return === 'function') {
					await iterator.return(reason as never);
				}
			},
		});
	}

	get locked(): boolean {
		return this._reader !== null;
	}

	getReader(): VirtualReadableStreamDefaultReader<R> {
		return new VirtualReadableStreamDefaultReader<R>(this);
	}

	cancel(reason?: unknown): Promise<void> {
		if (this.locked) {
			return Promise.reject(
				new TypeError('Cannot cancel a locked ReadableStream'),
			);
		}
		return this._cancelInternal(reason);
	}

	pipeThrough<T>(
		transform: {
			writable: VirtualWritableStream<R>;
			readable: VirtualReadableStream<T>;
		},
		options?: VirtualStreamPipeOptions,
	): VirtualReadableStream<T> {
		if (!transform || !transform.writable || !transform.readable) {
			throw new TypeError(
				'pipeThrough requires an object with readable and writable streams',
			);
		}
		this.pipeTo(transform.writable, options).catch(() => {});
		return transform.readable;
	}

	async pipeTo(
		destination: VirtualWritableStream<R>,
		options: VirtualStreamPipeOptions | null = {},
	): Promise<void> {
		if (this.locked) {
			throw new TypeError('Cannot pipe from a locked ReadableStream');
		}
		if (destination.locked) {
			throw new TypeError('Cannot pipe to a locked WritableStream');
		}

		const opts = options ?? {};
		const preventClose = Boolean(opts.preventClose);
		const preventAbort = Boolean(opts.preventAbort);
		const preventCancel = Boolean(opts.preventCancel);
		const signal = opts.signal;

		const reader = this.getReader();
		const writer = destination.getWriter();

		const abortError = (): unknown => {
			if (signal?.reason !== undefined) return signal.reason;
			const err = new Error('Stream pipe aborted');
			err.name = 'AbortError';
			return err;
		};

		try {
			if (signal?.aborted) {
				const reason = abortError();
				if (!preventAbort) await writer.abort(reason).catch(() => {});
				if (!preventCancel) await reader.cancel(reason).catch(() => {});
				throw reason;
			}

			while (true) {
				if (signal?.aborted) {
					const reason = abortError();
					if (!preventAbort) await writer.abort(reason).catch(() => {});
					if (!preventCancel) await reader.cancel(reason).catch(() => {});
					throw reason;
				}

				await writer.ready;
				const result = await reader.read();
				if (result.done) {
					if (!preventClose) {
						await writer.close();
					}
					break;
				}
				await writer.write(result.value as R);
			}
		} catch (err) {
			if (this._state === 'errored') {
				if (!preventAbort) {
					await writer.abort(err).catch(() => {});
				}
			} else if (!preventCancel) {
				await reader.cancel(err).catch(() => {});
			}
			throw err;
		} finally {
			reader.releaseLock();
			writer.releaseLock();
		}
	}

	tee(): [VirtualReadableStream<R>, VirtualReadableStream<R>] {
		if (this.locked) {
			throw new TypeError('Cannot tee a locked ReadableStream');
		}
		const reader = this.getReader();
		let reading = false;
		let readAgain = false;
		let canceled1 = false;
		let canceled2 = false;
		let reason1: unknown;
		let reason2: unknown;
		const cancelDeferred = createDeferred<void>();
		let branch1Controller!: VirtualReadableStreamDefaultController<R>;
		let branch2Controller!: VirtualReadableStreamDefaultController<R>;

		const pullAlgorithm = (): Promise<void> => {
			if (reading) {
				readAgain = true;
				return Promise.resolve();
			}
			reading = true;
			return reader.read().then(
				(result) => {
					reading = false;
					if (result.done) {
						if (!canceled1) {
							try {
								branch1Controller.close();
							} catch {
								// Ignore branch close errors.
							}
						}
						if (!canceled2) {
							try {
								branch2Controller.close();
							} catch {
								// Ignore branch close errors.
							}
						}
						return;
					}
					const value = result.value as R;
					if (!canceled1) {
						try {
							branch1Controller.enqueue(value);
						} catch {
							// Ignore branch enqueue errors.
						}
					}
					if (!canceled2) {
						try {
							branch2Controller.enqueue(value);
						} catch {
							// Ignore branch enqueue errors.
						}
					}
					if (readAgain) {
						readAgain = false;
						return pullAlgorithm();
					}
					return undefined;
				},
				(err) => {
					reading = false;
					if (!canceled1) {
						try {
							branch1Controller.error(err);
						} catch {
							// Ignore branch error propagation failures.
						}
					}
					if (!canceled2) {
						try {
							branch2Controller.error(err);
						} catch {
							// Ignore branch error propagation failures.
						}
					}
				},
			);
		};

		const branch1 = new VirtualReadableStream<R>({
			start(c) {
				branch1Controller = c;
			},
			pull() {
				return pullAlgorithm();
			},
			cancel(reason) {
				canceled1 = true;
				reason1 = reason;
				if (canceled2) {
					reader.cancel([reason1, reason2]).then(
						() => cancelDeferred.resolve(undefined),
						(err) => cancelDeferred.reject(err),
					);
				}
				return cancelDeferred.promise;
			},
		});

		const branch2 = new VirtualReadableStream<R>({
			start(c) {
				branch2Controller = c;
			},
			pull() {
				return pullAlgorithm();
			},
			cancel(reason) {
				canceled2 = true;
				reason2 = reason;
				if (canceled1) {
					reader.cancel([reason1, reason2]).then(
						() => cancelDeferred.resolve(undefined),
						(err) => cancelDeferred.reject(err),
					);
				}
				return cancelDeferred.promise;
			},
		});

		reader.closed.catch((err) => {
			if (!canceled1) branch1Controller.error(err);
			if (!canceled2) branch2Controller.error(err);
		});

		return [branch1, branch2];
	}

	async *values(
		options: { preventCancel?: boolean } | null = {},
	): AsyncIterableIterator<R> {
		const reader = this.getReader();
		const preventCancel = Boolean((options ?? {}).preventCancel);
		try {
			while (true) {
				const { value, done } = await reader.read();
				if (done) return;
				yield value as R;
			}
		} catch (err) {
			if (!preventCancel) {
				await reader.cancel(err).catch(() => {});
			}
			throw err;
		} finally {
			if (!preventCancel && this._state === 'readable') {
				await reader.cancel().catch(() => {});
			}
			reader.releaseLock();
		}
	}

	[Symbol.asyncIterator](): AsyncIterableIterator<R> {
		return this.values();
	}

	/** @internal */
	_attachReader(reader: VirtualReadableStreamDefaultReader<R>): void {
		this._reader = reader;
	}

	/** @internal */
	_detachReader(reader: VirtualReadableStreamDefaultReader<R>): void {
		if (this._reader === reader) {
			this._reader = null;
		}
	}

	/** @internal */
	_getDesiredSize(): number | null {
		if (this._state === 'errored') return null;
		if (this._state === 'closed') return 0;
		return this._highWaterMark - this._queueTotalSize;
	}

	/** @internal */
	_enqueue(chunk: R): void {
		if (this._state !== 'readable' || this._closeRequested) {
			throw new TypeError(
				'Cannot enqueue into a closed or errored ReadableStream',
			);
		}
		if (
			this._reader &&
			this._reader._readRequests.length > this._reader._readRequestsHead
		) {
			const reader = this._reader;
			const req = reader._readRequests[reader._readRequestsHead++];
			if (reader._readRequestsHead === reader._readRequests.length) {
				reader._readRequests.length = 0;
				reader._readRequestsHead = 0;
			}
			req.resolve({ value: chunk, done: false });
		} else {
			let chunkSize = 1;
			if (this._sizeAlgorithm) {
				try {
					chunkSize = Number(this._sizeAlgorithm(chunk));
					if (!Number.isFinite(chunkSize) || chunkSize < 0) {
						throw new RangeError(`Invalid chunk size: ${chunkSize}`);
					}
				} catch (err) {
					this._error(err);
					throw err;
				}
			}
			this._queue.push({ value: chunk, size: chunkSize });
			this._queueTotalSize += chunkSize;
		}
		this._callPullIfNeeded();
	}

	/** @internal */
	_close(): void {
		if (this._state !== 'readable' || this._closeRequested) {
			return;
		}
		this._closeRequested = true;
		if (this._queue.length === this._queueHead) {
			this._finishClose();
		}
	}

	private _finishClose(): void {
		this._state = 'closed';
		if (this._reader) {
			const reader = this._reader;
			for (
				let i = reader._readRequestsHead;
				i < reader._readRequests.length;
				i++
			) {
				reader._readRequests[i].resolve({ value: undefined, done: true });
			}
			reader._readRequests.length = 0;
			reader._readRequestsHead = 0;
			reader._resolveClosed();
		}
	}

	/** @internal */
	_error(e?: unknown): void {
		if (this._state !== 'readable') return;
		this._state = 'errored';
		this._storedError = e;
		this._queue.length = 0;
		this._queueHead = 0;
		this._queueTotalSize = 0;
		if (this._reader) {
			const reader = this._reader;
			for (
				let i = reader._readRequestsHead;
				i < reader._readRequests.length;
				i++
			) {
				reader._readRequests[i].reject(e);
			}
			reader._readRequests.length = 0;
			reader._readRequestsHead = 0;
			reader._rejectClosed(e);
		}
	}

	/** @internal */
	_read(
		reader: VirtualReadableStreamDefaultReader<R>,
	): Promise<VirtualReadableStreamReadResult<R>> {
		if (this._state === 'closed') {
			return Promise.resolve({ value: undefined, done: true });
		}
		if (this._state === 'errored') {
			return Promise.reject(this._storedError);
		}
		if (this._queueHead < this._queue.length) {
			const item = this._queue[this._queueHead++];
			if (this._queueHead === this._queue.length) {
				this._queue.length = 0;
				this._queueHead = 0;
			} else if (
				this._queueHead >= 64 &&
				this._queueHead * 2 >= this._queue.length
			) {
				this._queue.splice(0, this._queueHead);
				this._queueHead = 0;
			}
			this._queueTotalSize = Math.max(0, this._queueTotalSize - item.size);
			if (this._closeRequested && this._queue.length === this._queueHead) {
				this._finishClose();
			} else {
				this._callPullIfNeeded();
			}
			return Promise.resolve({ value: item.value, done: false });
		}
		const req = createDeferred<VirtualReadableStreamReadResult<R>>();
		reader._readRequests.push(req);
		this._callPullIfNeeded();
		return req.promise;
	}

	/** @internal */
	_cancelInternal(reason?: unknown): Promise<void> {
		if (this._state === 'closed') return Promise.resolve();
		if (this._state === 'errored') return Promise.reject(this._storedError);
		this._queue.length = 0;
		this._queueHead = 0;
		this._queueTotalSize = 0;
		this._closeRequested = true;
		this._finishClose();
		try {
			return Promise.resolve(this._source.cancel?.(reason)).then(
				() => undefined,
			);
		} catch (err) {
			return Promise.reject(err);
		}
	}

	private _shouldCallPull(): boolean {
		if (!this._started || this._state !== 'readable' || this._closeRequested) {
			return false;
		}
		if (
			this._reader &&
			this._reader._readRequests.length > this._reader._readRequestsHead
		) {
			return true;
		}
		const desired = this._getDesiredSize();
		return desired !== null && desired > 0;
	}

	private _callPullIfNeeded(): void {
		if (!this._source.pull || !this._shouldCallPull()) return;
		if (this._pulling) {
			this._pullAgain = true;
			return;
		}
		this._pulling = true;
		try {
			Promise.resolve(this._source.pull(this._controller)).then(
				() => {
					this._pulling = false;
					if (this._pullAgain) {
						this._pullAgain = false;
						this._callPullIfNeeded();
					}
				},
				(err) => {
					this._pulling = false;
					this._error(err);
				},
			);
		} catch (err) {
			this._pulling = false;
			this._error(err);
		}
	}
}

// ---------------------------------------------------------------------------
// VirtualWritableStream, DefaultWriter, DefaultController
// ---------------------------------------------------------------------------

export interface VirtualUnderlyingSink<W = unknown> {
	start?: (
		controller: VirtualWritableStreamDefaultController,
	) => void | PromiseLike<void>;
	write?: (
		chunk: W,
		controller: VirtualWritableStreamDefaultController,
	) => void | PromiseLike<void>;
	close?: () => void | PromiseLike<void>;
	abort?: (reason?: unknown) => void | PromiseLike<void>;
}

export class VirtualWritableStreamDefaultController {
	get [Symbol.toStringTag](): string {
		return 'WritableStreamDefaultController';
	}

	private _stream: VirtualWritableStream<any>;
	private _abortController: AbortController | null;

	constructor(stream: VirtualWritableStream<any>) {
		this._stream = stream;
		this._abortController =
			typeof AbortController === 'function' ? new AbortController() : null;
	}

	get signal(): AbortSignal | null {
		return this._abortController ? this._abortController.signal : null;
	}

	error(e?: unknown): void {
		this._stream._errorFromController(e);
	}

	/** @internal */
	_signalAbort(reason?: unknown): void {
		if (this._abortController && !this._abortController.signal.aborted) {
			this._abortController.abort(reason);
		}
	}
}

interface PendingWrite<W> {
	chunk: W;
	size: number;
	deferred: Deferred<void>;
}

export class VirtualWritableStreamDefaultWriter<W = unknown> {
	get [Symbol.toStringTag](): string {
		return 'WritableStreamDefaultWriter';
	}

	private _stream: VirtualWritableStream<W> | null;
	private _closedDeferred: Deferred<void>;
	private _readyDeferred: Deferred<void>;

	constructor(stream: VirtualWritableStream<W>) {
		if (!(stream instanceof VirtualWritableStream)) {
			throw new TypeError(
				'WritableStreamDefaultWriter requires a VirtualWritableStream',
			);
		}
		if (stream.locked) {
			throw new TypeError('WritableStream is already locked to a writer');
		}
		this._stream = stream;
		this._closedDeferred = createDeferred<void>();
		this._readyDeferred = createDeferred<void>();
		stream._attachWriter(this);

		if (stream._state === 'closed') {
			this._closedDeferred.resolve(undefined);
			this._readyDeferred.resolve(undefined);
		} else if (stream._state === 'errored') {
			this._closedDeferred.reject(stream._storedError);
			this._readyDeferred.reject(stream._storedError);
		} else if (stream._getDesiredSize()! > 0) {
			this._readyDeferred.resolve(undefined);
		}
	}

	get closed(): Promise<void> {
		return this._closedDeferred.promise;
	}

	get desiredSize(): number | null {
		if (!this._stream) {
			throw new TypeError('Writer has been released from its stream');
		}
		return this._stream._getDesiredSize();
	}

	get ready(): Promise<void> {
		return this._readyDeferred.promise;
	}

	write(chunk: W): Promise<void> {
		if (!this._stream) {
			return Promise.reject(
				new TypeError('Writer has been released from its stream'),
			);
		}
		return this._stream._write(chunk);
	}

	close(): Promise<void> {
		if (!this._stream) {
			return Promise.reject(
				new TypeError('Writer has been released from its stream'),
			);
		}
		return this._stream._closeInternal();
	}

	abort(reason?: unknown): Promise<void> {
		if (!this._stream) {
			return Promise.reject(
				new TypeError('Writer has been released from its stream'),
			);
		}
		return this._stream._abortInternal(reason);
	}

	releaseLock(): void {
		if (!this._stream) return;
		const stream = this._stream;
		this._stream = null;
		stream._detachWriter(this);

		const releaseErr = new TypeError('Writer lock was released');
		if (stream._state === 'writable' || stream._state === 'closing') {
			this._closedDeferred.reject(releaseErr);
			this._readyDeferred.reject(releaseErr);
		}
		this._closedDeferred = createDeferred<void>();
		this._closedDeferred.reject(releaseErr);
		this._readyDeferred = createDeferred<void>();
		this._readyDeferred.reject(releaseErr);
	}

	/** @internal */
	_updateReady(backpressure: boolean): void {
		if (backpressure) {
			this._readyDeferred = createDeferred<void>();
		} else {
			this._readyDeferred.resolve(undefined);
		}
	}

	/** @internal */
	_resolveClosed(): void {
		this._closedDeferred.resolve(undefined);
	}

	/** @internal */
	_rejectClosedAndReady(err: unknown): void {
		this._closedDeferred.reject(err);
		this._readyDeferred.reject(err);
	}
}

export class VirtualWritableStream<W = unknown> {
	get [Symbol.toStringTag](): string {
		return 'WritableStream';
	}

	/** @internal */
	_state: 'writable' | 'closing' | 'closed' | 'errored' = 'writable';
	/** @internal */
	_storedError: unknown = undefined;

	private _sink: VirtualUnderlyingSink<W>;
	private _controller: VirtualWritableStreamDefaultController;
	private _writer: VirtualWritableStreamDefaultWriter<W> | null = null;
	private _queue: Array<PendingWrite<W>> = [];
	private _queueHead = 0;
	private _queueTotalSize = 0;
	private _highWaterMark: number;
	private _sizeAlgorithm: ((chunk: W) => number) | undefined;
	private _started = false;
	private _inFlight = false;
	private _closeDeferred: Deferred<void> | null = null;

	constructor(
		underlyingSink: VirtualUnderlyingSink<W> | null = {},
		strategy: VirtualQueuingStrategy<W> | null = {},
	) {
		const strat = strategy ?? {};
		this._sink = underlyingSink ?? {};
		this._highWaterMark = normalizeHighWaterMark(strat.highWaterMark, 1);
		const rawSize = strat.size;
		this._sizeAlgorithm = typeof rawSize === 'function' ? rawSize : undefined;
		this._controller = new VirtualWritableStreamDefaultController(this);

		try {
			const startRes = this._sink.start?.(this._controller);
			Promise.resolve(startRes).then(
				() => {
					this._started = true;
					this._advanceQueue();
				},
				(err) => {
					this._errorFromController(err);
				},
			);
		} catch (err) {
			this._errorFromController(err);
		}
	}

	get locked(): boolean {
		return this._writer !== null;
	}

	getWriter(): VirtualWritableStreamDefaultWriter<W> {
		return new VirtualWritableStreamDefaultWriter<W>(this);
	}

	abort(reason?: unknown): Promise<void> {
		if (this.locked) {
			return Promise.reject(
				new TypeError('Cannot abort a locked WritableStream'),
			);
		}
		return this._abortInternal(reason);
	}

	close(): Promise<void> {
		if (this.locked) {
			return Promise.reject(
				new TypeError('Cannot close a locked WritableStream'),
			);
		}
		return this._closeInternal();
	}

	/** @internal */
	_attachWriter(writer: VirtualWritableStreamDefaultWriter<W>): void {
		this._writer = writer;
	}

	/** @internal */
	_detachWriter(writer: VirtualWritableStreamDefaultWriter<W>): void {
		if (this._writer === writer) {
			this._writer = null;
		}
	}

	/** @internal */
	_getDesiredSize(): number | null {
		if (this._state === 'errored') return null;
		if (this._state === 'closed' || this._state === 'closing') return 0;
		return this._highWaterMark - this._queueTotalSize;
	}

	/** @internal */
	_write(chunk: W): Promise<void> {
		if (this._state === 'errored') {
			return Promise.reject(this._storedError);
		}
		if (this._state === 'closing' || this._state === 'closed') {
			return Promise.reject(
				new TypeError('Cannot write to a closing or closed WritableStream'),
			);
		}

		let chunkSize = 1;
		if (this._sizeAlgorithm) {
			try {
				chunkSize = Number(this._sizeAlgorithm(chunk));
				if (!Number.isFinite(chunkSize) || chunkSize < 0) {
					throw new RangeError(`Invalid chunk size: ${chunkSize}`);
				}
			} catch (err) {
				this._errorFromController(err);
				return Promise.reject(err);
			}
		}

		const deferred = createDeferred<void>();
		this._queue.push({ chunk, size: chunkSize, deferred });
		this._queueTotalSize += chunkSize;

		if (this._writer && (this._getDesiredSize() ?? 0) <= 0) {
			this._writer._updateReady(true);
		}

		this._advanceQueue();
		return deferred.promise;
	}

	/** @internal */
	_closeInternal(): Promise<void> {
		if (this._state === 'errored') {
			return Promise.reject(this._storedError);
		}
		if (this._state === 'closed') {
			return Promise.resolve();
		}
		if (this._state === 'closing' && this._closeDeferred) {
			return this._closeDeferred.promise;
		}
		this._state = 'closing';
		const deferred = createDeferred<void>();
		this._closeDeferred = deferred;
		this._advanceQueue();
		return deferred.promise;
	}

	/** @internal */
	_abortInternal(reason?: unknown): Promise<void> {
		if (this._state === 'closed') return Promise.resolve();
		if (this._state === 'errored') return Promise.resolve();

		this._controller._signalAbort(reason);
		this._errorFromController(reason);

		try {
			return Promise.resolve(this._sink.abort?.(reason)).then(() => undefined);
		} catch (err) {
			return Promise.reject(err);
		}
	}

	/** @internal */
	_errorFromController(err: unknown): void {
		if (this._state === 'errored' || this._state === 'closed') return;
		this._state = 'errored';
		this._storedError = err;
		for (let i = this._queueHead; i < this._queue.length; i++) {
			this._queue[i].deferred.reject(err);
		}
		this._queue.length = 0;
		this._queueHead = 0;
		this._queueTotalSize = 0;
		if (this._closeDeferred) {
			this._closeDeferred.reject(err);
			this._closeDeferred = null;
		}
		this._writer?._rejectClosedAndReady(err);
	}

	private _advanceQueue(): void {
		if (!this._started || this._inFlight) return;
		if (this._state === 'errored' || this._state === 'closed') return;

		if (this._queueHead < this._queue.length) {
			const next = this._queue[this._queueHead++];
			if (this._queueHead === this._queue.length) {
				this._queue.length = 0;
				this._queueHead = 0;
			} else if (
				this._queueHead >= 64 &&
				this._queueHead * 2 >= this._queue.length
			) {
				this._queue.splice(0, this._queueHead);
				this._queueHead = 0;
			}
			this._inFlight = true;
			try {
				Promise.resolve(this._sink.write?.(next.chunk, this._controller)).then(
					() => {
						this._inFlight = false;
						this._queueTotalSize = Math.max(
							0,
							this._queueTotalSize - next.size,
						);
						next.deferred.resolve(undefined);
						if (
							this._state === 'writable' &&
							this._writer &&
							(this._getDesiredSize() ?? 0) > 0
						) {
							this._writer._updateReady(false);
						}
						this._advanceQueue();
					},
					(err) => {
						this._inFlight = false;
						next.deferred.reject(err);
						this._errorFromController(err);
					},
				);
			} catch (err) {
				this._inFlight = false;
				next.deferred.reject(err);
				this._errorFromController(err);
			}
			return;
		}

		if (this._state === 'closing') {
			this._inFlight = true;
			try {
				Promise.resolve(this._sink.close?.()).then(
					() => {
						this._inFlight = false;
						if (this._state !== 'closing') return;
						this._state = 'closed';
						this._closeDeferred?.resolve(undefined);
						this._closeDeferred = null;
						this._writer?._resolveClosed();
					},
					(err) => {
						this._inFlight = false;
						this._errorFromController(err);
					},
				);
			} catch (err) {
				this._inFlight = false;
				this._errorFromController(err);
			}
		}
	}
}

// ---------------------------------------------------------------------------
// VirtualTransformStream & DefaultController
// ---------------------------------------------------------------------------

export interface VirtualTransformer<I = unknown, O = unknown> {
	start?: (
		controller: VirtualTransformStreamDefaultController<O>,
	) => void | PromiseLike<void>;
	transform?: (
		chunk: I,
		controller: VirtualTransformStreamDefaultController<O>,
	) => void | PromiseLike<void>;
	flush?: (
		controller: VirtualTransformStreamDefaultController<O>,
	) => void | PromiseLike<void>;
}

export class VirtualTransformStreamDefaultController<O = unknown> {
	get [Symbol.toStringTag](): string {
		return 'TransformStreamDefaultController';
	}

	private _readableController: VirtualReadableStreamDefaultController<O>;
	private _writableError: (reason?: unknown) => void;

	constructor(
		readableController: VirtualReadableStreamDefaultController<O>,
		writableError: (reason?: unknown) => void,
	) {
		this._readableController = readableController;
		this._writableError = writableError;
	}

	get desiredSize(): number | null {
		return this._readableController.desiredSize;
	}

	enqueue(chunk: O): void {
		this._readableController.enqueue(chunk);
	}

	error(reason?: unknown): void {
		this._readableController.error(reason);
		this._writableError(reason);
	}

	terminate(): void {
		try {
			this._readableController.close();
		} catch {
			// Readable side may already be closed or errored.
		}
		this._writableError(new TypeError('TransformStream has been terminated'));
	}
}

export class VirtualTransformStream<I = unknown, O = unknown> {
	get [Symbol.toStringTag](): string {
		return 'TransformStream';
	}

	readonly readable: VirtualReadableStream<O>;
	readonly writable: VirtualWritableStream<I>;

	constructor(
		transformer: VirtualTransformer<I, O> | null = {},
		writableStrategy: VirtualQueuingStrategy<I> | null = {},
		readableStrategy: VirtualQueuingStrategy<O> | null = {},
	) {
		const tf = transformer ?? {};
		const ws = writableStrategy ?? {};
		const rs: VirtualQueuingStrategy<O> = {
			size: readableStrategy?.size,
			highWaterMark: readableStrategy?.highWaterMark ?? 0,
		};
		let readableController!: VirtualReadableStreamDefaultController<O>;
		let writableController!: VirtualWritableStreamDefaultController;

		const startDeferred = createDeferred<void>();

		this.readable = new VirtualReadableStream<O>(
			{
				start(c) {
					readableController = c;
					return startDeferred.promise;
				},
				cancel(reason) {
					writableController?.error(reason);
				},
			},
			rs,
		);

		const transformController = new VirtualTransformStreamDefaultController<O>(
			readableController,
			(reason) => writableController.error(reason),
		);

		const startFn = tf.start;
		const transformFn = tf.transform;
		const flushFn = tf.flush;

		this.writable = new VirtualWritableStream<I>(
			{
				start(c) {
					writableController = c;
					return startDeferred.promise;
				},
				async write(chunk) {
					try {
						if (typeof transformFn === 'function') {
							await transformFn.call(tf, chunk, transformController);
						} else {
							transformController.enqueue(chunk as unknown as O);
						}
					} catch (err) {
						try {
							readableController.error(err);
						} catch {
							// Readable side may already be closed or errored.
						}
						throw err;
					}
				},
				async close() {
					try {
						if (typeof flushFn === 'function') {
							await flushFn.call(tf, transformController);
						}
					} catch (err) {
						try {
							readableController.error(err);
						} catch {
							// Readable side may already be closed or errored.
						}
						throw err;
					}
					try {
						readableController.close();
					} catch {
						// Readable side may already be closed or terminated by flush().
					}
				},
				abort(reason) {
					readableController.error(reason);
				},
			},
			ws,
		);

		try {
			Promise.resolve(startFn?.call(tf, transformController)).then(
				() => startDeferred.resolve(undefined),
				(err) => {
					readableController.error(err);
					writableController.error(err);
					startDeferred.reject(err);
				},
			);
		} catch (err) {
			readableController.error(err);
			writableController.error(err);
			startDeferred.reject(err);
		}
	}
}

// ---------------------------------------------------------------------------
// VirtualCrypto, VirtualSubtleCrypto, VirtualCryptoKey (host-isolated)
// ---------------------------------------------------------------------------

const HOST_CRYPTO_KEY_MAP = new WeakMap<VirtualCryptoKey, CryptoKey>();

export class VirtualCryptoKey {
	readonly type: KeyType;
	readonly extractable: boolean;
	readonly algorithm: Record<string, unknown>;
	readonly usages: readonly KeyUsage[];

	constructor(hostKey: CryptoKey) {
		this.type = hostKey.type;
		this.extractable = hostKey.extractable;
		this.algorithm = Object.freeze(
			clonePlainData(hostKey.algorithm as unknown as Record<string, unknown>),
		);
		this.usages = Object.freeze(hostKey.usages.slice());
		HOST_CRYPTO_KEY_MAP.set(this, hostKey);
	}

	get [Symbol.toStringTag](): string {
		return 'CryptoKey';
	}
}

function unwrapHostCryptoKey(key: VirtualCryptoKey | CryptoKey): CryptoKey {
	if (key instanceof VirtualCryptoKey) {
		const hostKey = HOST_CRYPTO_KEY_MAP.get(key);
		if (!hostKey) {
			throw new TypeError('Invalid VirtualCryptoKey');
		}
		return hostKey;
	}
	throw new TypeError('Expected a VirtualCryptoKey instance');
}

function sanitizeAlgorithmForHost(algorithm: unknown): unknown {
	if (
		typeof algorithm === 'string' ||
		algorithm === null ||
		typeof algorithm !== 'object'
	) {
		return algorithm;
	}
	const copy: Record<string, unknown> = {};
	const algRec = algorithm as Record<string, unknown>;
	for (const key in algRec) {
		if (!Object.prototype.hasOwnProperty.call(algRec, key)) continue;
		const val = algRec[key];
		let nextVal: unknown;
		if (val instanceof VirtualCryptoKey) {
			nextVal = unwrapHostCryptoKey(val);
		} else if (val instanceof Uint8Array) {
			nextVal = new Uint8Array(cloneToFreshArrayBuffer(val));
		} else if (val instanceof ArrayBuffer || ArrayBuffer.isView(val)) {
			nextVal = cloneToFreshArrayBuffer(val);
		} else if (val && typeof val === 'object') {
			nextVal = sanitizeAlgorithmForHost(val);
		} else {
			nextVal = val;
		}
		if (key === '__proto__') {
			Object.defineProperty(copy, key, {
				value: nextVal,
				writable: true,
				enumerable: true,
				configurable: true,
			});
		} else {
			copy[key] = nextVal;
		}
	}
	return copy;
}

function getHostCrypto(): Crypto {
	if (typeof globalThis.crypto !== 'object' || !globalThis.crypto) {
		throw new Error('Host WebCrypto API is unavailable in this runtime');
	}
	return globalThis.crypto;
}

function getHostSubtle(): SubtleCrypto {
	const subtle = getHostCrypto().subtle;
	if (!subtle) {
		throw new Error('Host SubtleCrypto API is unavailable in this runtime');
	}
	return subtle;
}

export class VirtualSubtleCrypto {
	get [Symbol.toStringTag](): string {
		return 'SubtleCrypto';
	}

	async digest(
		algorithm: AlgorithmIdentifier,
		data: BufferSource,
	): Promise<ArrayBuffer> {
		const hostSubtle = getHostSubtle();
		const safeInput = cloneToFreshArrayBuffer(data);
		// hostSubtle.digest already allocates and returns a fresh ArrayBuffer.
		return hostSubtle.digest(
			sanitizeAlgorithmForHost(algorithm) as AlgorithmIdentifier,
			safeInput,
		);
	}

	async generateKey(
		algorithm:
			| AlgorithmIdentifier
			| RsaHashedKeyGenParams
			| EcKeyGenParams
			| AesKeyGenParams
			| HmacKeyGenParams,
		extractable: boolean,
		keyUsages: readonly KeyUsage[],
	): Promise<
		| VirtualCryptoKey
		| { publicKey: VirtualCryptoKey; privateKey: VirtualCryptoKey }
	> {
		const hostSubtle = getHostSubtle();
		const res = await hostSubtle.generateKey(
			sanitizeAlgorithmForHost(algorithm) as any,
			Boolean(extractable),
			keyUsages.slice(),
		);
		if (
			res &&
			typeof res === 'object' &&
			'publicKey' in res &&
			'privateKey' in res
		) {
			return {
				publicKey: new VirtualCryptoKey(res.publicKey),
				privateKey: new VirtualCryptoKey(res.privateKey),
			};
		}
		return new VirtualCryptoKey(res as CryptoKey);
	}

	async importKey(
		format: KeyFormat,
		keyData: BufferSource | JsonWebKey,
		algorithm:
			| AlgorithmIdentifier
			| RsaHashedImportParams
			| EcKeyImportParams
			| HmacImportParams
			| AesKeyAlgorithm,
		extractable: boolean,
		keyUsages: readonly KeyUsage[],
	): Promise<VirtualCryptoKey> {
		const hostSubtle = getHostSubtle();
		const safeData =
			format === 'jwk'
				? clonePlainData(keyData as JsonWebKey)
				: cloneToFreshArrayBuffer(keyData as BufferSource);
		const hostKey = await hostSubtle.importKey(
			format as any,
			safeData as any,
			sanitizeAlgorithmForHost(algorithm) as any,
			Boolean(extractable),
			keyUsages.slice(),
		);
		return new VirtualCryptoKey(hostKey);
	}

	async exportKey(
		format: KeyFormat,
		key: VirtualCryptoKey,
	): Promise<ArrayBuffer | JsonWebKey> {
		const hostSubtle = getHostSubtle();
		const hostKey = unwrapHostCryptoKey(key);
		const exported = await hostSubtle.exportKey(format as any, hostKey);
		if (exported instanceof ArrayBuffer) {
			return cloneToFreshArrayBuffer(exported);
		}
		return clonePlainData(exported as JsonWebKey);
	}

	async sign(
		algorithm: AlgorithmIdentifier | RsaPssParams | EcdsaParams,
		key: VirtualCryptoKey,
		data: BufferSource,
	): Promise<ArrayBuffer> {
		const hostSubtle = getHostSubtle();
		const hostKey = unwrapHostCryptoKey(key);
		const sig = await hostSubtle.sign(
			sanitizeAlgorithmForHost(algorithm) as any,
			hostKey,
			cloneToFreshArrayBuffer(data),
		);
		return cloneToFreshArrayBuffer(sig);
	}

	async verify(
		algorithm: AlgorithmIdentifier | RsaPssParams | EcdsaParams,
		key: VirtualCryptoKey,
		signature: BufferSource,
		data: BufferSource,
	): Promise<boolean> {
		const hostSubtle = getHostSubtle();
		const hostKey = unwrapHostCryptoKey(key);
		const ok = await hostSubtle.verify(
			sanitizeAlgorithmForHost(algorithm) as any,
			hostKey,
			cloneToFreshArrayBuffer(signature),
			cloneToFreshArrayBuffer(data),
		);
		return Boolean(ok);
	}

	async encrypt(
		algorithm:
			| AlgorithmIdentifier
			| RsaOaepParams
			| AesCtrParams
			| AesCbcParams
			| AesGcmParams,
		key: VirtualCryptoKey,
		data: BufferSource,
	): Promise<ArrayBuffer> {
		const hostSubtle = getHostSubtle();
		const hostKey = unwrapHostCryptoKey(key);
		const ct = await hostSubtle.encrypt(
			sanitizeAlgorithmForHost(algorithm) as any,
			hostKey,
			cloneToFreshArrayBuffer(data),
		);
		return cloneToFreshArrayBuffer(ct);
	}

	async decrypt(
		algorithm:
			| AlgorithmIdentifier
			| RsaOaepParams
			| AesCtrParams
			| AesCbcParams
			| AesGcmParams,
		key: VirtualCryptoKey,
		data: BufferSource,
	): Promise<ArrayBuffer> {
		const hostSubtle = getHostSubtle();
		const hostKey = unwrapHostCryptoKey(key);
		const pt = await hostSubtle.decrypt(
			sanitizeAlgorithmForHost(algorithm) as any,
			hostKey,
			cloneToFreshArrayBuffer(data),
		);
		return cloneToFreshArrayBuffer(pt);
	}

	async deriveBits(
		algorithm:
			AlgorithmIdentifier | EcdhKeyDeriveParams | HkdfParams | Pbkdf2Params,
		baseKey: VirtualCryptoKey,
		length: number,
	): Promise<ArrayBuffer> {
		const hostSubtle = getHostSubtle();
		const hostKey = unwrapHostCryptoKey(baseKey);
		const bits = await hostSubtle.deriveBits(
			sanitizeAlgorithmForHost(algorithm) as any,
			hostKey,
			length,
		);
		return cloneToFreshArrayBuffer(bits);
	}

	async deriveKey(
		algorithm:
			AlgorithmIdentifier | EcdhKeyDeriveParams | HkdfParams | Pbkdf2Params,
		baseKey: VirtualCryptoKey,
		derivedKeyType:
			AlgorithmIdentifier | AesDerivedKeyParams | HmacImportParams,
		extractable: boolean,
		keyUsages: readonly KeyUsage[],
	): Promise<VirtualCryptoKey> {
		const hostSubtle = getHostSubtle();
		const hostKey = unwrapHostCryptoKey(baseKey);
		const derived = await hostSubtle.deriveKey(
			sanitizeAlgorithmForHost(algorithm) as any,
			hostKey,
			sanitizeAlgorithmForHost(derivedKeyType) as any,
			Boolean(extractable),
			keyUsages.slice(),
		);
		return new VirtualCryptoKey(derived);
	}

	async wrapKey(
		format: KeyFormat,
		key: VirtualCryptoKey,
		wrappingKey: VirtualCryptoKey,
		wrapAlgorithm:
			| AlgorithmIdentifier
			| RsaOaepParams
			| AesCtrParams
			| AesCbcParams
			| AesGcmParams,
	): Promise<ArrayBuffer> {
		const hostSubtle = getHostSubtle();
		const wrapped = await hostSubtle.wrapKey(
			format as any,
			unwrapHostCryptoKey(key),
			unwrapHostCryptoKey(wrappingKey),
			sanitizeAlgorithmForHost(wrapAlgorithm) as any,
		);
		return cloneToFreshArrayBuffer(wrapped);
	}

	async unwrapKey(
		format: KeyFormat,
		wrappedKey: BufferSource,
		unwrappingKey: VirtualCryptoKey,
		unwrapAlgorithm:
			| AlgorithmIdentifier
			| RsaOaepParams
			| AesCtrParams
			| AesCbcParams
			| AesGcmParams,
		unwrappedKeyAlgorithm:
			| AlgorithmIdentifier
			| RsaHashedImportParams
			| EcKeyImportParams
			| HmacImportParams
			| AesKeyAlgorithm,
		extractable: boolean,
		keyUsages: readonly KeyUsage[],
	): Promise<VirtualCryptoKey> {
		const hostSubtle = getHostSubtle();
		const unwrapped = await hostSubtle.unwrapKey(
			format as any,
			cloneToFreshArrayBuffer(wrappedKey),
			unwrapHostCryptoKey(unwrappingKey),
			sanitizeAlgorithmForHost(unwrapAlgorithm) as any,
			sanitizeAlgorithmForHost(unwrappedKeyAlgorithm) as any,
			Boolean(extractable),
			keyUsages.slice(),
		);
		return new VirtualCryptoKey(unwrapped);
	}
}

export class VirtualCrypto {
	readonly subtle: VirtualSubtleCrypto;

	constructor() {
		this.subtle = new VirtualSubtleCrypto();
	}

	get [Symbol.toStringTag](): string {
		return 'Crypto';
	}

	getRandomValues<T extends ArrayBufferView>(typedArray: T): T {
		if (!ArrayBuffer.isView(typedArray)) {
			throw new TypeError('getRandomValues requires an ArrayBufferView');
		}
		if (
			typedArray instanceof DataView ||
			typedArray instanceof Float32Array ||
			typedArray instanceof Float64Array
		) {
			const err = new TypeError(
				'TypeMismatchError: getRandomValues requires an integer TypedArray',
			);
			err.name = 'TypeMismatchError';
			throw err;
		}
		if (typedArray.byteLength > 65536) {
			const err = new RangeError(
				'QuotaExceededError: getRandomValues byteLength cannot exceed 65536',
			);
			err.name = 'QuotaExceededError';
			throw err;
		}
		const hostCrypto = getHostCrypto();
		const temp = new Uint8Array(typedArray.byteLength);
		hostCrypto.getRandomValues(temp);
		new Uint8Array(
			typedArray.buffer,
			typedArray.byteOffset,
			typedArray.byteLength,
		).set(temp);
		return typedArray;
	}

	randomUUID(): string {
		const hostCrypto = getHostCrypto();
		if (typeof hostCrypto.randomUUID === 'function') {
			return String(hostCrypto.randomUUID());
		}
		const bytes = new Uint8Array(16);
		this.getRandomValues(bytes);
		bytes[6] = (bytes[6] & 0x0f) | 0x40;
		bytes[8] = (bytes[8] & 0x3f) | 0x80;
		return (
			UUID_HEX_BYTE[bytes[0]] +
			UUID_HEX_BYTE[bytes[1]] +
			UUID_HEX_BYTE[bytes[2]] +
			UUID_HEX_BYTE[bytes[3]] +
			'-' +
			UUID_HEX_BYTE[bytes[4]] +
			UUID_HEX_BYTE[bytes[5]] +
			'-' +
			UUID_HEX_BYTE[bytes[6]] +
			UUID_HEX_BYTE[bytes[7]] +
			'-' +
			UUID_HEX_BYTE[bytes[8]] +
			UUID_HEX_BYTE[bytes[9]] +
			'-' +
			UUID_HEX_BYTE[bytes[10]] +
			UUID_HEX_BYTE[bytes[11]] +
			UUID_HEX_BYTE[bytes[12]] +
			UUID_HEX_BYTE[bytes[13]] +
			UUID_HEX_BYTE[bytes[14]] +
			UUID_HEX_BYTE[bytes[15]]
		);
	}
}

// ---------------------------------------------------------------------------
// VirtualMessageEvent, VirtualMessagePort, VirtualMessageChannel
// ---------------------------------------------------------------------------

const HEX_CHARS = '0123456789abcdef';
const UUID_HEX_BYTE: string[] = new Array(256);
for (let i = 0; i < 256; i++) {
	UUID_HEX_BYTE[i] = HEX_CHARS[i >>> 4] + HEX_CHARS[i & 15];
}

export class VirtualMessageEvent<T = unknown> {
	get [Symbol.toStringTag](): string {
		return 'MessageEvent';
	}

	readonly type: string;
	readonly data: T;
	readonly origin: string;
	readonly lastEventId: string;
	readonly source: VirtualMessagePort | null;
	readonly ports: readonly VirtualMessagePort[];
	readonly timeStamp: number;

	target: VirtualChannelEventTarget | null = null;
	currentTarget: VirtualChannelEventTarget | null = null;

	constructor(
		type: string,
		init: {
			data?: T;
			origin?: string;
			lastEventId?: string;
			source?: VirtualMessagePort | null;
			ports?: readonly VirtualMessagePort[];
		} | null = {},
	) {
		const opts = init ?? {};
		this.type = String(type);
		this.data = opts.data as T;
		this.origin = String(opts.origin ?? '');
		this.lastEventId = String(opts.lastEventId ?? '');
		this.source = opts.source ?? null;
		this.ports = Object.freeze((opts.ports ?? []).slice());
		this.timeStamp =
			typeof performance !== 'undefined' &&
			typeof performance.now === 'function'
				? performance.now()
				: Date.now();
	}
}

export type VirtualChannelEventListener =
	| ((event: VirtualMessageEvent) => void)
	| { handleEvent(event: VirtualMessageEvent): void };

interface ChannelListenerEntry {
	listener: VirtualChannelEventListener;
	once: boolean;
}

class VirtualChannelEventTarget {
	private _listeners = new Map<string, ChannelListenerEntry[]>();

	addEventListener(
		type: string,
		listener: VirtualChannelEventListener | null,
		options?: boolean | { once?: boolean; signal?: AbortSignal },
	): void {
		if (!listener) return;
		const key = String(type);
		const signal =
			typeof options === 'object' && options !== null
				? options.signal
				: undefined;
		if (signal?.aborted) return;
		const once = typeof options === 'object' && Boolean(options?.once);
		let list = this._listeners.get(key);
		if (!list) {
			list = [];
			this._listeners.set(key, list);
		}
		if (list.some((e) => e.listener === listener)) return;
		list.push({ listener, once });
		if (signal) {
			signal.addEventListener(
				'abort',
				() => {
					this.removeEventListener(type, listener);
				},
				{ once: true },
			);
		}
	}

	removeEventListener(
		type: string,
		listener: VirtualChannelEventListener | null,
	): void {
		if (!listener) return;
		const key = String(type);
		const list = this._listeners.get(key);
		if (!list) return;
		const idx = list.findIndex((e) => e.listener === listener);
		if (idx !== -1) {
			list.splice(idx, 1);
			if (list.length === 0) this._listeners.delete(key);
		}
	}

	dispatchEvent(event: VirtualMessageEvent): boolean {
		event.target = this;
		event.currentTarget = this;
		const list = this._listeners.get(event.type);
		if (!list || list.length === 0) return true;
		const snapshot = list.slice();
		for (const entry of snapshot) {
			const current = this._listeners.get(event.type);
			if (!current || !current.includes(entry)) continue;
			if (entry.once) {
				this.removeEventListener(event.type, entry.listener);
			}
			if (typeof entry.listener === 'function') {
				entry.listener.call(this, event);
			} else {
				entry.listener.handleEvent(event);
			}
		}
		return true;
	}

	/** @internal */
	_clearAllListeners(): void {
		this._listeners.clear();
	}
}

export class VirtualMessagePort extends VirtualChannelEventTarget {
	get [Symbol.toStringTag](): string {
		return 'MessagePort';
	}

	private _peer: VirtualMessagePort | null = null;
	private _started = false;
	private _closed = false;
	private _queue: VirtualMessageEvent[] = [];
	private _onmessage: ((event: VirtualMessageEvent) => void) | null = null;
	onmessageerror: ((event: VirtualMessageEvent) => void) | null = null;

	get onmessage(): ((event: VirtualMessageEvent) => void) | null {
		return this._onmessage;
	}

	set onmessage(handler: ((event: VirtualMessageEvent) => void) | null) {
		this._onmessage = typeof handler === 'function' ? handler : null;
		// Per HTML spec, assigning onmessage implicitly calls start().
		if (this._onmessage) {
			this.start();
		}
	}

	/** @internal */
	_entangle(peer: VirtualMessagePort): void {
		this._peer = peer;
	}

	/** @internal */
	_receive(event: VirtualMessageEvent): void {
		if (this._closed) return;
		if (!this._started) {
			this._queue.push(event);
			return;
		}
		queueMicrotask(() => {
			if (this._closed) return;
			this._deliverEvent(event);
		});
	}

	private _deliverEvent(event: VirtualMessageEvent): void {
		if (event.type === 'message' && typeof this._onmessage === 'function') {
			this._onmessage.call(this, event);
		} else if (
			event.type === 'messageerror' &&
			typeof this.onmessageerror === 'function'
		) {
			this.onmessageerror.call(this, event);
		}
		this.dispatchEvent(event);
	}

	start(): void {
		if (this._started || this._closed) return;
		this._started = true;
		if (this._queue.length > 0) {
			const pending = this._queue.splice(0, this._queue.length);
			queueMicrotask(() => {
				for (const ev of pending) {
					if (this._closed) break;
					this._deliverEvent(ev);
				}
			});
		}
	}

	postMessage(
		message: unknown,
		transfer: Array<VirtualMessagePort | ArrayBuffer> = [],
	): void {
		if (this._closed || !this._peer || this._peer._closed) return;
		const ports: VirtualMessagePort[] = [];
		let buffers: Set<ArrayBuffer> | undefined;
		if (Array.isArray(transfer)) {
			for (let i = 0; i < transfer.length; i++) {
				const item = transfer[i];
				if (item instanceof ArrayBuffer) {
					if (!buffers) buffers = new Set();
					buffers.add(item);
				} else if (item instanceof VirtualMessagePort) {
					ports.push(item);
				}
			}
		}
		const memo = buffers ? new WeakMap<object, unknown>() : undefined;
		const cloned = clonePlainData(message, memo, buffers);
		if (buffers) {
			for (const buf of buffers) {
				detachPlainDataBuffer(buf);
			}
		}
		const ev = new VirtualMessageEvent('message', {
			data: cloned,
			ports,
		});
		this._peer._receive(ev);
	}

	close(): void {
		if (this._closed) return;
		this._closed = true;
		this._queue.length = 0;
		if (this._peer) {
			const peer = this._peer;
			this._peer = null;
			if (peer._peer === this) {
				peer._peer = null;
			}
		}
	}
}

export class VirtualMessageChannel {
	get [Symbol.toStringTag](): string {
		return 'MessageChannel';
	}

	readonly port1: VirtualMessagePort;
	readonly port2: VirtualMessagePort;

	constructor() {
		this.port1 = new VirtualMessagePort();
		this.port2 = new VirtualMessagePort();
		this.port1._entangle(this.port2);
		this.port2._entangle(this.port1);
	}
}

// ---------------------------------------------------------------------------
// VirtualBroadcastChannel & VirtualBroadcastChannelHub (origin-partitioned)
// ---------------------------------------------------------------------------

export class VirtualBroadcastChannelHub {
	get [Symbol.toStringTag](): string {
		return 'BroadcastChannelHub';
	}

	private _buckets = new Map<
		string,
		Map<string, Set<VirtualBroadcastChannel>>
	>();

	register(channel: VirtualBroadcastChannel): void {
		let originMap = this._buckets.get(channel.origin);
		if (!originMap) {
			originMap = new Map();
			this._buckets.set(channel.origin, originMap);
		}
		let set = originMap.get(channel.name);
		if (!set) {
			set = new Set();
			originMap.set(channel.name, set);
		}
		set.add(channel);
	}

	unregister(channel: VirtualBroadcastChannel): void {
		const originMap = this._buckets.get(channel.origin);
		if (!originMap) return;
		const set = originMap.get(channel.name);
		if (!set) return;
		set.delete(channel);
		if (set.size === 0) originMap.delete(channel.name);
		if (originMap.size === 0) this._buckets.delete(channel.origin);
	}

	broadcast(sender: VirtualBroadcastChannel, payload: unknown): void {
		const originMap = this._buckets.get(sender.origin);
		if (!originMap) return;
		const peers = originMap.get(sender.name);
		if (!peers || peers.size === 0) return;

		for (const peer of peers) {
			if (peer === sender || peer._isClosed()) continue;
			const cloned = clonePlainData(payload);
			const ev = new VirtualMessageEvent('message', {
				data: cloned,
				origin: sender.origin,
			});
			queueMicrotask(() => {
				if (peer._isClosed()) return;
				peer._deliverBroadcast(ev);
			});
		}
	}

	getChannelCount(origin: string, name?: string): number {
		const originMap = this._buckets.get(origin);
		if (!originMap) return 0;
		if (name !== undefined) {
			return originMap.get(name)?.size ?? 0;
		}
		let total = 0;
		for (const set of originMap.values()) {
			total += set.size;
		}
		return total;
	}
}

export interface VirtualBroadcastChannelOptions {
	origin: string;
	hub: VirtualBroadcastChannelHub;
}

export class VirtualBroadcastChannel extends VirtualChannelEventTarget {
	get [Symbol.toStringTag](): string {
		return 'BroadcastChannel';
	}

	readonly name: string;
	readonly origin: string;
	private _hub: VirtualBroadcastChannelHub;
	private _closed = false;

	onmessage: ((event: VirtualMessageEvent) => void) | null = null;
	onmessageerror: ((event: VirtualMessageEvent) => void) | null = null;

	constructor(name: string, options: VirtualBroadcastChannelOptions) {
		super();
		if (!options) {
			throw new TypeError(
				'VirtualBroadcastChannel requires { origin, hub } for origin partitioning',
			);
		}
		const origin = options.origin;
		const hub = options.hub;
		if (typeof origin !== 'string' || !hub) {
			throw new TypeError(
				'VirtualBroadcastChannel requires { origin, hub } for origin partitioning',
			);
		}
		this.name = String(name);
		this.origin = origin;
		this._hub = hub;
		this._hub.register(this);
	}

	postMessage(message: unknown): void {
		if (this._closed) {
			const err = new Error('BroadcastChannel is closed');
			err.name = 'InvalidStateError';
			throw err;
		}
		this._hub.broadcast(this, message);
	}

	close(): void {
		if (this._closed) return;
		this._closed = true;
		this._hub.unregister(this);
	}

	/** @internal */
	_isClosed(): boolean {
		return this._closed;
	}

	/** @internal */
	_deliverBroadcast(event: VirtualMessageEvent): void {
		if (this._closed) return;
		if (event.type === 'message' && typeof this.onmessage === 'function') {
			this.onmessage.call(this, event);
		} else if (
			event.type === 'messageerror' &&
			typeof this.onmessageerror === 'function'
		) {
			this.onmessageerror.call(this, event);
		}
		this.dispatchEvent(event);
	}
}

export function createBroadcastChannelConstructor(
	origin: string,
	hub: VirtualBroadcastChannelHub,
): new (name: string) => VirtualBroadcastChannel {
	return class ScopedVirtualBroadcastChannel extends VirtualBroadcastChannel {
		constructor(name: string) {
			super(name, { origin, hub });
		}
	};
}
