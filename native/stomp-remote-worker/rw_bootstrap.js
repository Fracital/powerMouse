/* Bootstrap environment for the native C11 + embedded V8 + js2wasm remote worker. */
(() => {
	const g = globalThis;
	g.self = g;
	g.global = g;
	g.window = undefined;
	g.document = undefined;

	/* ---- Worker global scope identity so vdomWorker.js auto-attaches ---- */
	class WorkerGlobalScope {}
	class DedicatedWorkerGlobalScope extends WorkerGlobalScope {
		static [Symbol.hasInstance](inst) {
			return inst === g;
		}
	}
	g.WorkerGlobalScope = WorkerGlobalScope;
	g.DedicatedWorkerGlobalScope = DedicatedWorkerGlobalScope;

	// js2wasm represents Uint8Array/subarray views as plain array-like objects
	// with length/byteLength and numeric byte elements.
	function isArrayLikeByteView(val) {
		return (
			!!val &&
			typeof val === 'object' &&
			!Array.isArray(val) &&
			typeof val.byteLength === 'number' &&
			typeof val.length === 'number'
		);
	}
	function toArrayLikeU8(val) {
		const out = new Uint8Array(val.length);
		for (let i = 0; i < val.length; i++) out[i] = val[i] & 0xff;
		return out;
	}
	g.addEventListener = () => {};
	g.removeEventListener = () => {};
	g.importScripts = () => {};
	g.close = () => {};

	/* ---- ES2024 / ES2025 polyfills for modern sites (e.g. GitHub) ---- */
	if (typeof Promise.withResolvers !== 'function') {
		Promise.withResolvers = function () {
			let resolve, reject;
			const promise = new Promise((res, rej) => {
				resolve = res;
				reject = rej;
			});
			return { promise, resolve, reject };
		};
	}
	if (typeof Promise.try !== 'function') {
		Promise.try = function (fn, ...args) {
			return new Promise((resolve) => resolve(fn(...args)));
		};
	}
	if (typeof Object.groupBy !== 'function') {
		Object.groupBy = function (items, cb) {
			const out = Object.create(null);
			let i = 0;
			for (const item of items) {
				const k = cb(item, i++);
				if (!(k in out)) out[k] = [];
				out[k].push(item);
			}
			return out;
		};
	}
	if (typeof Map.groupBy !== 'function') {
		Map.groupBy = function (items, cb) {
			const out = new Map();
			let i = 0;
			for (const item of items) {
				const k = cb(item, i++);
				let arr = out.get(k);
				if (!arr) {
					arr = [];
					out.set(k, arr);
				}
				arr.push(item);
			}
			return out;
		};
	}
	if (typeof RegExp.escape !== 'function') {
		RegExp.escape = function (s) {
			return String(s).replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
		};
	}
	const sp = Set.prototype;
	if (typeof sp.union !== 'function') {
		sp.union = function (other) {
			const out = new Set(this);
			for (const v of other.keys()) out.add(v);
			return out;
		};
	}
	if (typeof sp.intersection !== 'function') {
		sp.intersection = function (other) {
			const out = new Set();
			for (const v of this) if (other.has(v)) out.add(v);
			return out;
		};
	}
	if (typeof sp.difference !== 'function') {
		sp.difference = function (other) {
			const out = new Set();
			for (const v of this) if (!other.has(v)) out.add(v);
			return out;
		};
	}
	if (typeof sp.symmetricDifference !== 'function') {
		sp.symmetricDifference = function (other) {
			const out = new Set(this);
			for (const v of other.keys()) {
				if (out.has(v)) out.delete(v);
				else out.add(v);
			}
			return out;
		};
	}
	if (typeof sp.isSubsetOf !== 'function') {
		sp.isSubsetOf = function (other) {
			for (const v of this) if (!other.has(v)) return false;
			return true;
		};
	}
	if (typeof sp.isSupersetOf !== 'function') {
		sp.isSupersetOf = function (other) {
			for (const v of other.keys()) if (!this.has(v)) return false;
			return true;
		};
	}
	if (typeof sp.isDisjointFrom !== 'function') {
		sp.isDisjointFrom = function (other) {
			for (const v of this) if (other.has(v)) return false;
			return true;
		};
	}

	/* ---- Console ---- */
	const fmt = (args) =>
		args
			.map((a) => {
				if (typeof a === 'string') return a;
				if (a instanceof Error) return a.stack || `${a.name}: ${a.message}`;
				try {
					return JSON.stringify(a);
				} catch {
					return String(a);
				}
			})
			.join(' ');
	g.console = {
		log: (...a) => __rw_log(1, fmt(a)),
		info: (...a) => __rw_log(1, fmt(a)),
		debug: (...a) => __rw_log(0, fmt(a)),
		warn: (...a) => __rw_log(2, fmt(a)),
		error: (...a) => __rw_log(3, fmt(a)),
		trace: (...a) => __rw_log(1, fmt(a)),
	};

	/* ---- Performance ---- */
	g.performance = {
		now: () => __rw_now_ms(),
		timeOrigin: Date.now(),
	};

	/* ---- Timers ---- */
	let nextTimerId = 1;
	const timerCbs = new Map();
	g.__rw_on_timer = (id) => {
		const entry = timerCbs.get(id);
		if (!entry) return;
		if (!entry.repeat) timerCbs.delete(id);
		try {
			entry.fn(...entry.args);
		} catch (err) {
			__rw_log(3, `[timer] ${err && err.stack ? err.stack : err}`);
		}
	};
	g.setTimeout = (fn, delay = 0, ...args) => {
		const id = nextTimerId++;
		const cb = typeof fn === 'function' ? fn : () => {};
		timerCbs.set(id, { fn: cb, args, repeat: false });
		__rw_set_timer(id, Math.max(0, Number(delay) || 0), false);
		return id;
	};
	g.clearTimeout = (id) => {
		timerCbs.delete(id);
		__rw_clear_timer(Number(id) || 0);
	};
	g.setInterval = (fn, delay = 0, ...args) => {
		const id = nextTimerId++;
		const cb = typeof fn === 'function' ? fn : () => {};
		const ms = Math.max(1, Number(delay) || 1);
		timerCbs.set(id, { fn: cb, args, repeat: true });
		__rw_set_timer(id, ms, true);
		return id;
	};
	g.clearInterval = (id) => {
		timerCbs.delete(id);
		__rw_clear_timer(Number(id) || 0);
	};
	g.queueMicrotask = (fn) => {
		if (typeof fn !== 'function') {
			throw new TypeError(
				"Failed to execute 'queueMicrotask': parameter 1 is not of type 'Function'.",
			);
		}
		Promise.resolve().then(() => fn());
	};

	/* ---- Crypto ---- */
	let rwRandomReturnsArray = null;
	function fillRandomBytes(view) {
		if (view.byteLength === 0) return;
		if (rwRandomReturnsArray === null) {
			try {
				const probe = __rw_random_bytes(1);
				rwRandomReturnsArray = Array.isArray(probe);
			} catch {
				rwRandomReturnsArray = false;
			}
		}
		if (rwRandomReturnsArray) {
			const bytes = __rw_random_bytes(view.byteLength);
			if (Array.isArray(bytes)) {
				const n = Math.min(view.byteLength, bytes.length);
				for (let i = 0; i < n; i++) view[i] = bytes[i] & 0xff;
			}
		} else {
			__rw_random_bytes(view);
		}
	}
	function isIntegerTypedArray(arr) {
		return (
			arr instanceof Int8Array ||
			arr instanceof Uint8Array ||
			arr instanceof Uint8ClampedArray ||
			arr instanceof Int16Array ||
			arr instanceof Uint16Array ||
			arr instanceof Int32Array ||
			arr instanceof Uint32Array ||
			(typeof BigInt64Array === 'function' && arr instanceof BigInt64Array) ||
			(typeof BigUint64Array === 'function' && arr instanceof BigUint64Array)
		);
	}
	g.crypto = {
		getRandomValues(arr) {
			if (!isIntegerTypedArray(arr)) {
				throw new TypeError(
					"Failed to execute 'getRandomValues' on 'Crypto': parameter 1 is not an integer TypedArray.",
				);
			}
			if (arr.byteLength > 65536) {
				throw new g.DOMException(
					'The ArrayBufferView byte length exceeds 65536.',
					'QuotaExceededError',
				);
			}
			const view = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
			fillRandomBytes(view);
			return arr;
		},
		randomUUID() {
			const b = new Uint8Array(16);
			fillRandomBytes(b);
			b[6] = (b[6] & 0x0f) | 0x40;
			b[8] = (b[8] & 0x3f) | 0x80;
			const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
			return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
		},
	};

	/* ---- Base64 ---- */
	const B64 =
		'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
	g.btoa = (str) => {
		const s = String(str);
		let out = '';
		for (let i = 0; i < s.length; i += 3) {
			const a = s.charCodeAt(i);
			const b = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
			const c = i + 2 < s.length ? s.charCodeAt(i + 2) : 0;
			const n = (a << 16) | (b << 8) | c;
			out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
			out += i + 1 < s.length ? B64[(n >> 6) & 63] : '=';
			out += i + 2 < s.length ? B64[n & 63] : '=';
		}
		return out;
	};
	g.atob = (str) => {
		const s = String(str).replace(/[\t\n\f\r ]+/g, '');
		let out = '';
		for (let i = 0; i < s.length; i += 4) {
			const a = B64.indexOf(s[i]);
			const b = B64.indexOf(s[i + 1]);
			const c = s[i + 2] === '=' ? -1 : B64.indexOf(s[i + 2]);
			const d = s[i + 3] === '=' ? -1 : B64.indexOf(s[i + 3]);
			const n =
				(a << 18) | (b << 12) | ((c > 0 ? c : 0) << 6) | (d > 0 ? d : 0);
			out += String.fromCharCode((n >> 16) & 255);
			if (c >= 0) out += String.fromCharCode((n >> 8) & 255);
			if (d >= 0) out += String.fromCharCode(n & 255);
		}
		return out;
	};

	/* ---- UTF-8 TextEncoder / TextDecoder ---- */
	g.TextEncoder = class TextEncoder {
		constructor() {
			this.encoding = 'utf-8';
		}
		encode(input = '') {
			const s = input === undefined ? '' : String(input);
			const out = [];
			for (let i = 0; i < s.length; i++) {
				let c = s.charCodeAt(i);
				if (c >= 0xd800 && c <= 0xdbff) {
					if (i + 1 < s.length) {
						const d = s.charCodeAt(i + 1);
						if (d >= 0xdc00 && d <= 0xdfff) {
							c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
							i++;
						} else {
							c = 0xfffd;
						}
					} else {
						c = 0xfffd;
					}
				} else if (c >= 0xdc00 && c <= 0xdfff) {
					c = 0xfffd;
				}
				if (c < 0x80) out.push(c);
				else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
				else if (c < 0x10000)
					out.push(
						0xe0 | (c >> 12),
						0x80 | ((c >> 6) & 0x3f),
						0x80 | (c & 0x3f),
					);
				else
					out.push(
						0xf0 | (c >> 18),
						0x80 | ((c >> 12) & 0x3f),
						0x80 | ((c >> 6) & 0x3f),
						0x80 | (c & 0x3f),
					);
			}
			return new Uint8Array(out);
		}
		encodeInto(source, dest) {
			if (!(dest instanceof Uint8Array)) {
				throw new TypeError(
					"Failed to execute 'encodeInto' on 'TextEncoder': parameter 2 is not of type 'Uint8Array'.",
				);
			}
			const s = String(source ?? '');
			let read = 0;
			let written = 0;
			for (let i = 0; i < s.length; i++) {
				let c = s.charCodeAt(i);
				let units = 1;
				if (c >= 0xd800 && c <= 0xdbff) {
					if (i + 1 < s.length) {
						const d = s.charCodeAt(i + 1);
						if (d >= 0xdc00 && d <= 0xdfff) {
							c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
							units = 2;
						} else {
							c = 0xfffd;
						}
					} else {
						c = 0xfffd;
					}
				} else if (c >= 0xdc00 && c <= 0xdfff) {
					c = 0xfffd;
				}
				const need = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
				if (written + need > dest.length) break;
				if (need === 1) {
					dest[written++] = c;
				} else if (need === 2) {
					dest[written++] = 0xc0 | (c >> 6);
					dest[written++] = 0x80 | (c & 0x3f);
				} else if (need === 3) {
					dest[written++] = 0xe0 | (c >> 12);
					dest[written++] = 0x80 | ((c >> 6) & 0x3f);
					dest[written++] = 0x80 | (c & 0x3f);
				} else {
					dest[written++] = 0xf0 | (c >> 18);
					dest[written++] = 0x80 | ((c >> 12) & 0x3f);
					dest[written++] = 0x80 | ((c >> 6) & 0x3f);
					dest[written++] = 0x80 | (c & 0x3f);
				}
				read += units;
				if (units === 2) i++;
			}
			return { read, written };
		}
	};
	function resolveDecoderEncoding(rawLabel) {
		let norm = String(rawLabel === undefined ? 'utf-8' : rawLabel);
		if (typeof norm.trim === 'function') norm = norm.trim();
		if (typeof norm.toLowerCase === 'function') norm = norm.toLowerCase();
		if (!norm) norm = 'utf-8';
		if (norm === 'utf-8' || norm === 'utf8' || norm === 'unicode-1-1-utf-8') {
			return 'utf-8';
		}
		if (
			norm === 'latin1' ||
			norm === 'iso-8859-1' ||
			norm === 'windows-1252' ||
			norm === 'ascii' ||
			norm === 'us-ascii'
		) {
			return 'windows-1252';
		}
		return null;
	}
	g.TextDecoder = class TextDecoder {
		constructor(label, options) {
			const rawLabel = label === undefined ? 'utf-8' : label;
			const resolved = resolveDecoderEncoding(rawLabel);
			if (!resolved) {
				throw new RangeError(
					`Failed to construct 'TextDecoder': The encoding label provided ('${rawLabel}') is invalid.`,
				);
			}
			this.encoding = resolved;
			this.fatal = !!(options && options.fatal);
			this.ignoreBOM = !!(options && options.ignoreBOM);
		}
		decode(input) {
			if (input === undefined || input === null) return '';
			if (typeof input === 'string') return input;
			let u8;
			if (input instanceof Uint8Array) {
				u8 = input;
			} else if (ArrayBuffer.isView(input)) {
				u8 = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
			} else if (input instanceof ArrayBuffer) {
				u8 = new Uint8Array(input);
			} else if (
				input &&
				typeof input === 'object' &&
				(Array.isArray(input) || typeof input.byteLength === 'number') &&
				typeof input.length === 'number'
			) {
				// js2wasm represents Uint8Array/subarray views as plain array-like
				// objects with length/byteLength and numeric byte elements.
				u8 = new Uint8Array(input.length);
				for (let k = 0; k < input.length; k++) u8[k] = input[k] & 0xff;
			} else {
				const ctor =
					input && input.constructor ? input.constructor.name : typeof input;
				const preview =
					input && typeof input === 'object'
						? `isArray=${Array.isArray(input)} len=${input.length} byteLen=${input.byteLength} keys=${Object.keys(input).slice(0, 8).join(',')}`
						: String(input).slice(0, 80);
				throw new TypeError(
					`Failed to execute 'decode' on 'TextDecoder': parameter 1 is not of type 'ArrayBuffer' or 'ArrayBufferView' (got typeof=${typeof input} ctor=${ctor} ${preview}).`,
				);
			}
			if (this.encoding === 'windows-1252') {
				let s = '';
				for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
				return s;
			}
			let out = '';
			let i = 0;
			if (
				!this.ignoreBOM &&
				u8.length >= 3 &&
				u8[0] === 0xef &&
				u8[1] === 0xbb &&
				u8[2] === 0xbf
			) {
				i = 3;
			}
			const fail = () => {
				if (this.fatal) {
					throw new TypeError(
						'The encoded data was not valid for encoding utf-8',
					);
				}
				return '\ufffd';
			};
			while (i < u8.length) {
				const b0 = u8[i++];
				if (b0 < 0x80) {
					out += String.fromCharCode(b0);
				} else if (b0 >= 0xc2 && b0 <= 0xdf) {
					if (i >= u8.length || (u8[i] & 0xc0) !== 0x80) {
						out += fail();
						continue;
					}
					const b1 = u8[i++];
					out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
				} else if (b0 >= 0xe0 && b0 <= 0xef) {
					if (i + 1 >= u8.length) {
						out += fail();
						continue;
					}
					const b1 = u8[i];
					const b2 = u8[i + 1];
					const minB1 = b0 === 0xe0 ? 0xa0 : 0x80;
					const maxB1 = b0 === 0xed ? 0x9f : 0xbf;
					if (b1 < minB1 || b1 > maxB1 || (b2 & 0xc0) !== 0x80) {
						out += fail();
						continue;
					}
					i += 2;
					out += String.fromCharCode(
						((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f),
					);
				} else if (b0 >= 0xf0 && b0 <= 0xf4) {
					if (i + 2 >= u8.length) {
						out += fail();
						continue;
					}
					const b1 = u8[i];
					const b2 = u8[i + 1];
					const b3 = u8[i + 2];
					const minB1 = b0 === 0xf0 ? 0x90 : 0x80;
					const maxB1 = b0 === 0xf4 ? 0x8f : 0xbf;
					if (
						b1 < minB1 ||
						b1 > maxB1 ||
						(b2 & 0xc0) !== 0x80 ||
						(b3 & 0xc0) !== 0x80
					) {
						out += fail();
						continue;
					}
					i += 3;
					const cp =
						((b0 & 0x07) << 18) |
						((b1 & 0x3f) << 12) |
						((b2 & 0x3f) << 6) |
						(b3 & 0x3f);
					const off = cp - 0x10000;
					out += String.fromCharCode(
						0xd800 + (off >> 10),
						0xdc00 + (off & 0x3ff),
					);
				} else {
					out += fail();
				}
			}
			return out;
		}
	};

	/* ---- DOMException / AbortController ---- */
	if (typeof g.DOMException !== 'function') {
		g.DOMException = class DOMException extends Error {
			constructor(message = '', name = 'Error') {
				super(message);
				this.name = name;
			}
		};
	}
	if (typeof g.AbortController !== 'function') {
		class AbortSignal {
			constructor() {
				this.aborted = false;
				this.reason = undefined;
				this._ls = [];
			}
			addEventListener(type, fn) {
				if (type === 'abort') this._ls.push(fn);
			}
			removeEventListener(type, fn) {
				if (type === 'abort') this._ls = this._ls.filter((f) => f !== fn);
			}
			throwIfAborted() {
				if (this.aborted) throw this.reason;
			}
		}
		g.AbortSignal = AbortSignal;
		g.AbortController = class AbortController {
			constructor() {
				this.signal = new AbortSignal();
			}
			abort(reason) {
				if (this.signal.aborted) return;
				this.signal.aborted = true;
				this.signal.reason =
					reason ?? new DOMException('Aborted', 'AbortError');
				for (const fn of this.signal._ls.slice()) fn({ type: 'abort' });
			}
		};
	}

	/* ---- RFC 3986 encodeURIComponent / decodeURIComponent fallback for js2wasm ---- */
	let uriEncOk = false;
	try {
		uriEncOk =
			typeof g.encodeURIComponent === 'function' &&
			g.encodeURIComponent('a b') === 'a%20b' &&
			typeof g.decodeURIComponent === 'function' &&
			g.decodeURIComponent('a%20b') === 'a b';
	} catch {
		uriEncOk = false;
	}
	if (!uriEncOk) {
		const HEX = '0123456789ABCDEF';
		const isUnescaped = (b) =>
			(b >= 0x41 && b <= 0x5a) ||
			(b >= 0x61 && b <= 0x7a) ||
			(b >= 0x30 && b <= 0x39) ||
			b === 0x2d ||
			b === 0x5f ||
			b === 0x2e ||
			b === 0x21 ||
			b === 0x7e ||
			b === 0x2a ||
			b === 0x27 ||
			b === 0x28 ||
			b === 0x29;
		g.encodeURIComponent = function encodeURIComponent(str) {
			const bytes = new g.TextEncoder().encode(String(str));
			let out = '';
			for (let i = 0; i < bytes.length; i++) {
				const b = bytes[i];
				if (isUnescaped(b)) out += String.fromCharCode(b);
				else out += `%${HEX.charAt((b >> 4) & 15)}${HEX.charAt(b & 15)}`;
			}
			return out;
		};
		g.decodeURIComponent = function decodeURIComponent(str) {
			const s = String(str);
			const bytes = [];
			for (let i = 0; i < s.length; i++) {
				if (s[i] === '%' && i + 2 < s.length) {
					const v = parseInt(s.slice(i + 1, i + 3), 16);
					if (!Number.isNaN(v)) {
						bytes.push(v);
						i += 2;
						continue;
					}
				}
				const encB = new g.TextEncoder().encode(s[i]);
				for (let j = 0; j < encB.length; j++) bytes.push(encB[j]);
			}
			return new g.TextDecoder('utf-8').decode(new Uint8Array(bytes));
		};
	}

	/* ---- URLSearchParams / URL ---- */
	function encodeFormComponent(s) {
		return encodeURIComponent(s).replace(/%20/g, '+');
	}
	class URLSearchParams {
		constructor(init = '') {
			this._e = [];
			this._url = null;
			if (init instanceof URLSearchParams) {
				for (const [k, v] of init._e) this._e.push([k, v]);
			} else if (typeof init === 'string') {
				this._parseString(init);
			} else if (Array.isArray(init)) {
				for (const pair of init) {
					if (!pair || pair.length !== 2) {
						throw new TypeError(
							'Failed to construct URLSearchParams: Sequence initializer must contain pairs.',
						);
					}
					this._e.push([String(pair[0]), String(pair[1])]);
				}
			} else if (init && typeof init === 'object') {
				for (const [k, v] of Object.entries(init)) this._e.push([k, String(v)]);
			}
		}
		_parseString(init) {
			this._e = [];
			const q = init.startsWith('?') ? init.slice(1) : init;
			if (!q) return;
			for (const part of q.split('&')) {
				if (!part) continue;
				const eq = part.indexOf('=');
				const rk = (eq >= 0 ? part.slice(0, eq) : part).replace(/\+/g, ' ');
				const rv = (eq >= 0 ? part.slice(eq + 1) : '').replace(/\+/g, ' ');
				let k, v;
				try {
					k = decodeURIComponent(rk);
				} catch {
					k = rk;
				}
				try {
					v = decodeURIComponent(rv);
				} catch {
					v = rv;
				}
				this._e.push([k, v]);
			}
		}
		_syncUrl() {
			if (this._url) {
				const s = this.toString();
				this._url._search = s ? `?${s}` : '';
			}
		}
		get(k) {
			if (arguments.length < 1) {
				throw new TypeError(
					"Failed to execute 'get' on 'URLSearchParams': 1 argument required.",
				);
			}
			const f = this._e.find((p) => p[0] === String(k));
			return f ? f[1] : null;
		}
		getAll(k) {
			if (arguments.length < 1) {
				throw new TypeError(
					"Failed to execute 'getAll' on 'URLSearchParams': 1 argument required.",
				);
			}
			return this._e.filter((p) => p[0] === String(k)).map((p) => p[1]);
		}
		has(k, v) {
			if (arguments.length < 1) {
				throw new TypeError(
					"Failed to execute 'has' on 'URLSearchParams': 1 argument required.",
				);
			}
			const sk = String(k);
			if (v !== undefined) {
				const sv = String(v);
				return this._e.some((p) => p[0] === sk && p[1] === sv);
			}
			return this._e.some((p) => p[0] === sk);
		}
		set(k, v) {
			if (arguments.length < 2) {
				throw new TypeError(
					"Failed to execute 'set' on 'URLSearchParams': 2 arguments required.",
				);
			}
			const sk = String(k);
			const sv = String(v);
			const idx = this._e.findIndex((p) => p[0] === sk);
			if (idx >= 0) {
				this._e[idx][1] = sv;
				this._e = this._e.filter((p, i) => i === idx || p[0] !== sk);
			} else {
				this._e.push([sk, sv]);
			}
			this._syncUrl();
		}
		append(k, v) {
			if (arguments.length < 2) {
				throw new TypeError(
					"Failed to execute 'append' on 'URLSearchParams': 2 arguments required.",
				);
			}
			this._e.push([String(k), String(v)]);
			this._syncUrl();
		}
		delete(k, v) {
			if (arguments.length < 1) {
				throw new TypeError(
					"Failed to execute 'delete' on 'URLSearchParams': 1 argument required.",
				);
			}
			const sk = String(k);
			if (v !== undefined) {
				const sv = String(v);
				this._e = this._e.filter((p) => !(p[0] === sk && p[1] === sv));
			} else {
				this._e = this._e.filter((p) => p[0] !== sk);
			}
			this._syncUrl();
		}
		entries() {
			return this._e[Symbol.iterator]();
		}
		[Symbol.iterator]() {
			return this._e[Symbol.iterator]();
		}
		forEach(fn, thisArg) {
			for (const [k, v] of this._e) fn.call(thisArg, v, k, this);
		}
		toString() {
			return this._e
				.map((p) => `${encodeFormComponent(p[0])}=${encodeFormComponent(p[1])}`)
				.join('&');
		}
	}
	g.URLSearchParams = URLSearchParams;

	function normalizePath(p) {
		const isAbs = p.startsWith('/');
		const out = [];
		for (const seg of p.split('/')) {
			if (!seg || seg === '.') continue;
			if (seg === '..') out.pop();
			else out.push(seg);
		}
		let r = (isAbs ? '/' : '') + out.join('/');
		if (p.endsWith('/') && !r.endsWith('/')) r += '/';
		return r || '/';
	}
	const DEFAULT_PORTS = {
		'http:': '80',
		'https:': '443',
		'ws:': '80',
		'wss:': '443',
	};
	class URL {
		constructor(input, base) {
			if (arguments.length < 1) {
				throw new TypeError("Failed to construct 'URL': 1 argument required.");
			}
			this._parse(input, base);
		}
		_parse(input, base) {
			let s = String(input).trim();
			const mAbs = s.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):(\/\/)?/);
			let proto,
				rest,
				host = '',
				username = '',
				password = '',
				pathname = '',
				search = '',
				hash = '';
			if (mAbs && (mAbs[2] || !/^(?:about|data|blob|javascript):/i.test(s))) {
				proto = `${mAbs[1].toLowerCase()}:`;
				rest = s.slice(mAbs[0].length);
				const hIdx = rest.indexOf('#');
				if (hIdx >= 0) {
					hash = rest.slice(hIdx);
					rest = rest.slice(0, hIdx);
				}
				const qIdx = rest.indexOf('?');
				if (qIdx >= 0) {
					search = rest.slice(qIdx);
					rest = rest.slice(0, qIdx);
				}
				if (mAbs[2]) {
					const sl = rest.indexOf('/');
					let auth = sl >= 0 ? rest.slice(0, sl) : rest;
					const atIdx = auth.lastIndexOf('@');
					if (atIdx >= 0) {
						const userinfo = auth.slice(0, atIdx);
						auth = auth.slice(atIdx + 1);
						const cIdx = userinfo.indexOf(':');
						if (cIdx >= 0) {
							username = userinfo.slice(0, cIdx);
							password = userinfo.slice(cIdx + 1);
						} else {
							username = userinfo;
						}
					}
					host = auth;
					pathname = sl >= 0 ? normalizePath(rest.slice(sl)) : '/';
				} else {
					pathname = rest;
				}
			} else if (mAbs && /^(?:about|data|blob|javascript):/i.test(s)) {
				proto = `${mAbs[1].toLowerCase()}:`;
				pathname = s.slice(mAbs[0].length);
			} else if (base !== undefined) {
				const b = base instanceof URL ? base : new URL(base);
				proto = b.protocol;
				host = b.host;
				username = b.username;
				password = b.password;
				if (s.startsWith('//')) {
					this._parse(`${proto}${s}`);
					return;
				}
				const hIdx = s.indexOf('#');
				if (hIdx >= 0) {
					hash = s.slice(hIdx);
					s = s.slice(0, hIdx);
				}
				const qIdx = s.indexOf('?');
				if (qIdx >= 0) {
					search = s.slice(qIdx);
					s = s.slice(0, qIdx);
				}
				if (!s) {
					pathname = b.pathname;
					if (!search) search = b.search;
				} else if (s.startsWith('/')) {
					pathname = normalizePath(s);
				} else {
					const dir = b.pathname.slice(0, b.pathname.lastIndexOf('/') + 1);
					pathname = normalizePath(dir + s);
				}
			} else {
				throw new TypeError(`Invalid URL: ${input}`);
			}
			const isSpecial =
				proto === 'http:' ||
				proto === 'https:' ||
				proto === 'ws:' ||
				proto === 'wss:';
			if (isSpecial && !host) {
				throw new TypeError(`Invalid URL: ${input}`);
			}
			let hostname = host;
			let port = '';
			if (host.startsWith('[')) {
				const rb = host.indexOf(']');
				if (rb < 0) throw new TypeError(`Invalid URL: ${input}`);
				hostname = host.slice(0, rb + 1).toLowerCase();
				if (host[rb + 1] === ':') port = host.slice(rb + 2);
			} else {
				const pIdx = host.indexOf(':');
				hostname = (pIdx >= 0 ? host.slice(0, pIdx) : host).toLowerCase();
				port = pIdx >= 0 ? host.slice(pIdx + 1) : '';
			}
			if (port) {
				if (!/^\d+$/.test(port) || Number(port) > 65535) {
					throw new TypeError(`Invalid URL port: ${port}`);
				}
				if (DEFAULT_PORTS[proto] === port) port = '';
			}
			this.protocol = proto;
			this.username = username;
			this.password = password;
			this.hostname = hostname;
			this.port = port;
			this.host = port ? `${hostname}:${port}` : hostname;
			this.pathname = pathname || '/';
			this._search = search;
			this.hash = hash;
			this.origin = isSpecial ? `${proto}//${this.host}` : 'null';
			this.searchParams = new URLSearchParams(search);
			this.searchParams._url = this;
		}
		get search() {
			return this._search;
		}
		set search(val) {
			const s = String(val ?? '');
			this._search = s ? (s.startsWith('?') ? s : `?${s}`) : '';
			this.searchParams._parseString(this._search);
		}
		get href() {
			if (this.origin === 'null')
				return `${this.protocol}${this.pathname}${this._search}${this.hash}`;
			const auth = this.username
				? `${this.username}${this.password ? `:${this.password}` : ''}@`
				: '';
			return `${this.protocol}//${auth}${this.host}${this.pathname}${this._search}${this.hash}`;
		}
		set href(val) {
			this._parse(val);
		}
		toString() {
			return this.href;
		}
		toJSON() {
			return this.href;
		}
	}
	g.URL = URL;

	/* ---- Headers / Response / fetch ---- */
	const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
	function assertHeaderName(k) {
		const s = String(k);
		if (!HEADER_NAME_RE.test(s)) {
			throw new TypeError(`Invalid header name: ${s}`);
		}
		return s.toLowerCase();
	}
	class Headers {
		constructor(init) {
			this._m = new Map();
			this._sc = [];
			if (init instanceof Headers) {
				for (const [k, v] of init._m) {
					if (k !== 'set-cookie') this._m.set(k, v);
				}
				if (Array.isArray(init._sc)) {
					for (const v of init._sc) this.append('set-cookie', v);
				} else if (init._m.has('set-cookie')) {
					this.append('set-cookie', init._m.get('set-cookie'));
				}
			} else if (Array.isArray(init)) {
				for (const pair of init) {
					if (!Array.isArray(pair) || pair.length !== 2) {
						throw new TypeError('Invalid Headers initializer sequence');
					}
					this.append(pair[0], pair[1]);
				}
			} else if (init && typeof init === 'object') {
				for (const [k, v] of Object.entries(init)) this.set(k, v);
			}
		}
		get(k) {
			if (arguments.length < 1)
				throw new TypeError('Headers.get requires 1 argument');
			return this._m.get(assertHeaderName(k)) ?? null;
		}
		has(k) {
			if (arguments.length < 1)
				throw new TypeError('Headers.has requires 1 argument');
			return this._m.has(assertHeaderName(k));
		}
		set(k, v) {
			if (arguments.length < 2)
				throw new TypeError('Headers.set requires 2 arguments');
			const lk = assertHeaderName(k);
			const sv = String(v);
			if (lk === 'set-cookie') this._sc = [sv];
			this._m.set(lk, sv);
		}
		append(k, v) {
			if (arguments.length < 2)
				throw new TypeError('Headers.append requires 2 arguments');
			const lk = assertHeaderName(k);
			const sv = String(v);
			if (lk === 'set-cookie') this._sc.push(sv);
			const prev = this._m.get(lk);
			this._m.set(lk, prev ? `${prev}, ${sv}` : sv);
		}
		delete(k) {
			if (arguments.length < 1)
				throw new TypeError('Headers.delete requires 1 argument');
			const lk = assertHeaderName(k);
			if (lk === 'set-cookie') this._sc = [];
			this._m.delete(lk);
		}
		getSetCookie() {
			return this._sc.slice();
		}
		entries() {
			return this._m.entries();
		}
		[Symbol.iterator]() {
			return this._m.entries();
		}
		forEach(fn, thisArg) {
			for (const [k, v] of this._m) fn.call(thisArg, v, k, this);
		}
	}
	g.Headers = Headers;

	const dec = new TextDecoder();
	const enc = new TextEncoder();
	let activeUserAgent =
		'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
	let activeOriginUrl = '';

	class Response {
		constructor(body, init) {
			const opts = init && typeof init === 'object' ? init : {};
			const st =
				opts.status === undefined
					? 200
					: typeof opts.status === 'number'
						? opts.status
						: Number(opts.status);
			if (st !== st || (st !== 0 && (st < 200 || st > 599))) {
				throw new RangeError(`Invalid Response status: ${opts.status}`);
			}
			this.status = st;
			this.statusText = opts.statusText ?? '';
			this.ok = this.status >= 200 && this.status < 300;
			this.url = opts.url ?? '';
			this.type = 'default';
			this._bodyUsed = false;
			this._rawHeaders = Array.isArray(opts.headers)
				? opts.headers
				: opts.headers instanceof Headers
					? [...opts.headers.entries()]
					: opts.headers && typeof opts.headers === 'object'
						? Object.entries(opts.headers)
						: [];
			this.headers = new Headers(this._rawHeaders);
			this._body =
				body instanceof Uint8Array
					? body
					: Array.isArray(body)
						? new Uint8Array(body)
						: body instanceof ArrayBuffer
							? new Uint8Array(body)
							: ArrayBuffer.isView(body)
								? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
								: isArrayLikeByteView(body)
									? toArrayLikeU8(body)
									: typeof g.Blob === 'function' && body instanceof g.Blob
										? body._u8.slice()
										: body === null || body === undefined
											? new Uint8Array(0)
											: enc.encode(String(body));
		}
		_consumeBody() {
			if (this._bodyUsed) {
				throw new TypeError('Body has already been consumed.');
			}
			this._bodyUsed = true;
			return this._body;
		}
		async arrayBuffer() {
			return this._consumeBody().slice().buffer;
		}
		async text() {
			return dec.decode(this._consumeBody());
		}
		async json() {
			return JSON.parse(dec.decode(this._consumeBody()));
		}
		clone() {
			if (this._bodyUsed) {
				throw new TypeError(
					'Cannot clone a Response whose body has already been used.',
				);
			}
			return new Response(this._body.slice(), {
				status: this.status,
				statusText: this.statusText,
				url: this.url,
				headers: this._rawHeaders,
			});
		}
	}
	g.Response = Response;

	class Request {
		constructor(input, init = {}) {
			if (arguments.length < 1) {
				throw new TypeError(
					"Failed to construct 'Request': 1 argument required.",
				);
			}
			if (input instanceof Request) {
				this.url = input.url;
				this.method = init.method
					? String(init.method).toUpperCase()
					: input.method;
				this.headers = new Headers(init.headers ?? input.headers);
				this.body = init.body !== undefined ? init.body : input.body;
			} else {
				this.url = String(input);
				this.method = String(init.method || 'GET').toUpperCase();
				this.headers = new Headers(init.headers);
				this.body = init.body !== undefined ? init.body : null;
			}
			if (
				(this.method === 'GET' || this.method === 'HEAD') &&
				this.body !== null
			) {
				throw new TypeError('Request with GET/HEAD method cannot have body.');
			}
			this.mode = init.mode || 'cors';
			this.credentials = init.credentials || 'same-origin';
			this.redirect = init.redirect || 'follow';
			this.signal = init.signal || null;
		}
		clone() {
			return new Request(this);
		}
	}
	g.Request = Request;

	if (typeof g.Blob !== 'function') {
		g.Blob = class Blob {
			constructor(parts, options) {
				const list = parts === undefined ? [] : parts;
				if (
					list === null ||
					(!Array.isArray(list) && typeof list[Symbol.iterator] !== 'function')
				) {
					throw new TypeError(
						"Failed to construct 'Blob': parts is not iterable.",
					);
				}
				const endings =
					options && options.endings !== undefined
						? String(options.endings)
						: 'transparent';
				if (endings !== 'transparent' && endings !== 'native') {
					throw new TypeError(`Invalid Blob endings: ${endings}`);
				}
				const chunks = [];
				let total = 0;
				for (const p of list) {
					let u8;
					if (p instanceof Uint8Array) {
						u8 = p;
					} else if (p instanceof ArrayBuffer) {
						u8 = new Uint8Array(p);
					} else if (ArrayBuffer.isView(p)) {
						u8 = new Uint8Array(p.buffer, p.byteOffset, p.byteLength);
					} else if (isArrayLikeByteView(p)) {
						u8 = toArrayLikeU8(p);
					} else if (p instanceof Blob) {
						u8 = p._u8;
					} else {
						let s = String(p);
						if (endings === 'native') s = s.replace(/\r\n|\r/g, '\n');
						u8 = enc.encode(s);
					}
					chunks.push(u8);
					total += u8.byteLength;
				}
				const out = new Uint8Array(total);
				let off = 0;
				for (const c of chunks) {
					out.set(c, off);
					off += c.byteLength;
				}
				this._u8 = out;
				this.size = out.byteLength;
				const rawType = String((options && options.type) || '');
				this.type = /^[\x20-\x7e]*$/.test(rawType) ? rawType.toLowerCase() : '';
			}
			async arrayBuffer() {
				return this._u8.slice().buffer;
			}
			async text() {
				return dec.decode(this._u8);
			}
			slice(start = 0, end = this.size, contentType = '') {
				const len = this.size;
				let s = Number(start) || 0;
				let e = end === undefined ? len : Number(end) || 0;
				if (s < 0) s = Math.max(len + s, 0);
				else s = Math.min(s, len);
				if (e < 0) e = Math.max(len + e, 0);
				else e = Math.min(e, len);
				const span = Math.max(e - s, 0);
				return new Blob([this._u8.slice(s, s + span)], { type: contentType });
			}
		};
	}

	if (typeof g.Event !== 'function') {
		g.Event = class Event {
			constructor(type, init = {}) {
				if (arguments.length < 1) {
					throw new TypeError(
						"Failed to construct 'Event': 1 argument required.",
					);
				}
				this.type = String(type);
				this.bubbles = !!init.bubbles;
				this.cancelable = !!init.cancelable;
				this.composed = !!init.composed;
				this.defaultPrevented = false;
				this.isTrusted = false;
				this.target = null;
				this.currentTarget = null;
				this.timeStamp = g.performance ? g.performance.now() : 0;
				this._stopImmediate = false;
			}
			preventDefault() {
				if (this.cancelable) this.defaultPrevented = true;
			}
			stopPropagation() {}
			stopImmediatePropagation() {
				this._stopImmediate = true;
			}
		};
	}
	if (typeof g.CustomEvent !== 'function') {
		g.CustomEvent = class CustomEvent extends g.Event {
			constructor(type, init = {}) {
				super(type, init);
				this.detail = init.detail ?? null;
			}
		};
	}
	if (typeof g.MessageEvent !== 'function') {
		g.MessageEvent = class MessageEvent extends g.Event {
			constructor(type, init = {}) {
				super(type, init);
				this.data = init.data ?? null;
				this.origin = init.origin ?? '';
				this.ports = init.ports ?? [];
			}
		};
	}
	if (typeof g.EventTarget !== 'function') {
		g.EventTarget = class EventTarget {
			constructor() {
				this._ev = new Map();
			}
			addEventListener(type, fn) {
				let s = this._ev.get(type);
				if (!s) {
					s = new Set();
					this._ev.set(type, s);
				}
				s.add(fn);
			}
			removeEventListener(type, fn) {
				this._ev.get(type)?.delete(fn);
			}
			dispatchEvent(ev) {
				const s = this._ev.get(ev?.type);
				if (!s) return true;
				for (const fn of [...s]) {
					if (typeof fn === 'function') fn.call(this, ev);
					else if (fn && typeof fn.handleEvent === 'function')
						fn.handleEvent(ev);
				}
				return !ev?.defaultPrevented;
			}
		};
	}

	function persistResponseCookies(url, res) {
		if (!res || !Array.isArray(res._rawHeaders)) return;
		for (const entry of res._rawHeaders) {
			if (
				Array.isArray(entry) &&
				String(entry[0]).toLowerCase() === 'set-cookie'
			) {
				try {
					__rw_cookie_set(url, String(entry[1]));
				} catch {
					// Ignore malformed cookie header.
				}
			}
		}
	}

	let adblockActive = false;
	function injectAdblockScript(html, script) {
		const trimmed = String(script || '').trim();
		if (!trimmed) return html;
		const nullSafe = trimmed
			.replace(
				/const e=window\.ytcfg\.data_\.INNERTUBE_CONTEXT\.client\.userAgent;/g,
				'const e=window.ytcfg?.data_?.INNERTUBE_CONTEXT?.client?.userAgent;',
			)
			.replace(
				/window\.ytcfg\.data_\.INNERTUBE_CONTEXT\.client\.userAgent=([^;,}]+)/g,
				'if(window.ytcfg?.data_?.INNERTUBE_CONTEXT?.client)window.ytcfg.data_.INNERTUBE_CONTEXT.client.userAgent=$1',
			);
		const safe = nullSafe.replace(/<\/script/gi, '<\\/script');
		const tag = `<script data-stomp-adblock="1">(() => {\n${safe}\n})();</script>`;
		const headMatch = /<head(?:\s[^>]*)?>/i.exec(html);
		if (headMatch) {
			const idx = headMatch.index + headMatch[0].length;
			return `${html.slice(0, idx)}${tag}${html.slice(idx)}`;
		}
		const htmlMatch = /<html(?:\s[^>]*)?>/i.exec(html);
		if (htmlMatch) {
			const idx = htmlMatch.index + htmlMatch[0].length;
			return `${html.slice(0, idx)}${tag}${html.slice(idx)}`;
		}
		return `${tag}${html}`;
	}
	function isYouTubePlayerUrl(urlStr) {
		try {
			const parsed = new URL(urlStr);
			return (
				/(^|\.)youtube\.com$/i.test(parsed.hostname) &&
				parsed.pathname.startsWith('/youtubei/v1/player')
			);
		} catch {
			return false;
		}
	}
	function stripYouTubePlayerAds(body, urlStr) {
		if (!adblockActive || !isYouTubePlayerUrl(urlStr)) return body;
		try {
			const text =
				typeof body === 'string'
					? body
					: body instanceof Uint8Array
						? dec.decode(body)
						: body instanceof ArrayBuffer
							? dec.decode(new Uint8Array(body))
							: ArrayBuffer.isView(body)
								? dec.decode(
										new Uint8Array(
											body.buffer,
											body.byteOffset,
											body.byteLength,
										),
									)
								: '';
			if (!text) return body;
			const data = JSON.parse(text);
			if (data && typeof data === 'object' && !Array.isArray(data)) {
				delete data.adPlacements;
				delete data.playerAds;
				delete data.adSlots;
				return enc.encode(JSON.stringify(data));
			}
		} catch {
			// Leave malformed or non-JSON bodies untouched.
		}
		return body;
	}

	let nextFetchId = 1;
	const pendingFetches = new Map();
	g.__rw_on_fetch_done = (reqId, res) => {
		const p = pendingFetches.get(reqId);
		if (!p) return;
		pendingFetches.delete(reqId);
		if (!res || !res.ok) {
			p.reject(new TypeError(res?.error || 'Network fetch failed'));
			return;
		}
		const finalUrl = res.url || p.url;
		const body = stripYouTubePlayerAds(res.body, finalUrl);
		const resp = new Response(body, {
			status: res.status || 200,
			statusText: res.statusText || '',
			url: finalUrl,
			headers: res.headers || [],
		});
		persistResponseCookies(finalUrl, resp);
		p.resolve(resp);
	};
	function serializeFetchBody(body, hdrs) {
		if (body === undefined || body === null) return null;
		if (body instanceof Uint8Array) return body;
		if (body instanceof ArrayBuffer) return new Uint8Array(body);
		if (ArrayBuffer.isView(body)) {
			return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
		}
		if (isArrayLikeByteView(body)) {
			return toArrayLikeU8(body);
		}
		if (
			typeof g.URLSearchParams === 'function' &&
			body instanceof g.URLSearchParams
		) {
			if (!hdrs.has('content-type')) {
				hdrs.set(
					'content-type',
					'application/x-www-form-urlencoded;charset=UTF-8',
				);
			}
			return enc.encode(body.toString());
		}
		if (typeof g.FormData === 'function' && body instanceof g.FormData) {
			const boundary = `----WebKitFormBoundary${g.crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
			const parts = [];
			for (const [k, v] of body.entries()) {
				parts.push(enc.encode(`--${boundary}\r\n`));
				if (typeof g.Blob === 'function' && v instanceof g.Blob) {
					const fn = String(v.name || 'blob').replace(/"/g, '%22');
					const ct = v.type || 'application/octet-stream';
					parts.push(
						enc.encode(
							`Content-Disposition: form-data; name="${String(k).replace(/"/g, '%22')}"; filename="${fn}"\r\nContent-Type: ${ct}\r\n\r\n`,
						),
					);
					if (v._u8) parts.push(v._u8);
					parts.push(enc.encode('\r\n'));
				} else {
					parts.push(
						enc.encode(
							`Content-Disposition: form-data; name="${String(k).replace(/"/g, '%22')}"\r\n\r\n${String(v)}\r\n`,
						),
					);
				}
			}
			parts.push(enc.encode(`--${boundary}--\r\n`));
			let total = 0;
			for (const chunk of parts) total += chunk.byteLength;
			const out = new Uint8Array(total);
			let off = 0;
			for (const chunk of parts) {
				out.set(chunk, off);
				off += chunk.byteLength;
			}
			if (!hdrs.has('content-type')) {
				hdrs.set('content-type', `multipart/form-data; boundary=${boundary}`);
			}
			return out;
		}
		if (typeof g.Blob === 'function' && body instanceof g.Blob) {
			if (!hdrs.has('content-type') && body.type) {
				hdrs.set('content-type', body.type);
			}
			return body._u8 ? body._u8.slice() : new Uint8Array(0);
		}
		return enc.encode(String(body));
	}

	g.fetch = (input, init = {}) => {
		const isReq = typeof g.Request === 'function' && input instanceof g.Request;
		const url = isReq
			? input.url
			: typeof input === 'string'
				? input
				: input?.url || String(input);
		const method = String(
			init.method || (isReq ? input.method : 'GET'),
		).toUpperCase();
		const hdrs = new Headers(
			init.headers !== undefined
				? init.headers
				: isReq
					? input.headers
					: undefined,
		);
		if (!hdrs.has('user-agent')) {
			hdrs.set('user-agent', activeUserAgent);
		}
		if (!hdrs.has('accept')) {
			hdrs.set('accept', '*/*');
		}
		if (!hdrs.has('cookie')) {
			try {
				const ck = __rw_cookie_get(url);
				if (ck) hdrs.set('cookie', ck);
			} catch {
				// Ignore cookie lookup error.
			}
		}
		const rawBody =
			init.body !== undefined ? init.body : isReq ? input.body : undefined;
		const bodyBytes = serializeFetchBody(rawBody, hdrs);
		const id = nextFetchId++;
		return new Promise((resolve, reject) => {
			pendingFetches.set(id, { resolve, reject, url });
			__rw_fetch_async(
				id,
				url,
				method,
				JSON.stringify([...hdrs.entries()]),
				bodyBytes || undefined,
			);
		});
	};

	/* ---- WireProtocol v1 codec ---- */
	const WIRE_MAGIC_0 = 0x53;
	const WIRE_MAGIC_1 = 0x57;
	const WIRE_FLAG_LZ4 = 0x04;
	const WIRE_OP_INIT = 0x01;
	const WIRE_OP_LOAD_HTML = 0x03;
	const WIRE_OP_PING = 0x0f;
	const WIRE_OP_PONG = 0x10;
	const WIRE_OP_ERROR = 0x12;
	const WIRE_OP_CUSTOM = 0x7f;

	function readVarUint(u8, st) {
		let v = 0;
		let shift = 0;
		while (st.o < u8.length) {
			const b = u8[st.o++];
			v |= (b & 0x7f) << shift;
			if ((b & 0x80) === 0) return v >>> 0;
			shift += 7;
		}
		return v >>> 0;
	}
	function writeVarUint(v, out) {
		let n = v >>> 0;
		while (n >= 0x80) {
			out.push((n & 0x7f) | 0x80);
			n >>>= 7;
		}
		out.push(n);
	}
	function decodeVal(u8, dv, st, table) {
		const tag = u8[st.o++];
		if (tag === 0) return undefined;
		if (tag === 1) return null;
		if (tag === 2) return false;
		if (tag === 3) return true;
		if (tag === 4) {
			const z = readVarUint(u8, st);
			return (z >>> 1) ^ -(z & 1);
		}
		if (tag === 5) {
			const v = dv.getFloat64(st.o, true);
			st.o += 8;
			return v;
		}
		if (tag === 6) {
			const n = readVarUint(u8, st);
			const s = dec.decode(u8.subarray(st.o, st.o + n));
			st.o += n;
			if (s.length <= 256) table.push(s);
			return s;
		}
		if (tag === 7) {
			return table[readVarUint(u8, st)];
		}
		if (tag === 8) {
			const n = readVarUint(u8, st);
			const b = u8.slice(st.o, st.o + n);
			st.o += n;
			return b;
		}
		if (tag === 9) {
			const n = readVarUint(u8, st);
			const arr = new Array(n);
			for (let i = 0; i < n; i++) arr[i] = decodeVal(u8, dv, st, table);
			return arr;
		}
		if (tag === 10) {
			const n = readVarUint(u8, st);
			const o = {};
			for (let i = 0; i < n; i++) {
				const kt = u8[st.o++];
				let k;
				if (kt === 7) {
					k = table[readVarUint(u8, st)];
				} else {
					const kn = readVarUint(u8, st);
					k = dec.decode(u8.subarray(st.o, st.o + kn));
					st.o += kn;
					if (k.length <= 256) table.push(k);
				}
				o[k] = decodeVal(u8, dv, st, table);
			}
			return o;
		}
		return undefined;
	}

	function encodeStr(str, out, table) {
		const prev = table.get(str);
		if (prev !== undefined) {
			out.push(7);
			writeVarUint(prev, out);
			return;
		}
		if (str.length <= 256) table.set(str, table.size);
		const sb = enc.encode(str);
		out.push(6);
		writeVarUint(sb.length, out);
		for (let i = 0; i < sb.length; i++) out.push(sb[i]);
	}

	function encodeVal(val, out, table) {
		if (val === undefined) {
			out.push(0);
			return;
		}
		if (val === null) {
			out.push(1);
			return;
		}
		const t = typeof val;
		if (t === 'boolean') {
			out.push(val ? 3 : 2);
			return;
		}
		if (t === 'number') {
			if (Number.isInteger(val) && val >= -2147483648 && val <= 2147483647) {
				out.push(4);
				writeVarUint((val << 1) ^ (val >> 31), out);
			} else {
				out.push(5);
				const b = new Uint8Array(8);
				new DataView(b.buffer).setFloat64(0, val, true);
				for (let i = 0; i < 8; i++) out.push(b[i]);
			}
			return;
		}
		if (t === 'string') {
			encodeStr(val, out, table);
			return;
		}
		if (val instanceof ArrayBuffer) {
			const u8 = new Uint8Array(val);
			out.push(8);
			writeVarUint(u8.length, out);
			for (let i = 0; i < u8.length; i++) out.push(u8[i]);
			return;
		}
		if (ArrayBuffer.isView(val)) {
			const u8 = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
			out.push(8);
			writeVarUint(u8.length, out);
			for (let i = 0; i < u8.length; i++) out.push(u8[i]);
			return;
		}
		if (isArrayLikeByteView(val)) {
			out.push(8);
			writeVarUint(val.length, out);
			for (let i = 0; i < val.length; i++) out.push(val[i] & 0xff);
			return;
		}
		if (Array.isArray(val)) {
			out.push(9);
			writeVarUint(val.length, out);
			for (let i = 0; i < val.length; i++) encodeVal(val[i], out, table);
			return;
		}
		const entries = Object.entries(val);
		out.push(10);
		writeVarUint(entries.length, out);
		for (const [k, v] of entries) {
			encodeStr(k, out, table);
			encodeVal(v, out, table);
		}
	}

	function encodeWire(opcode, payload, seq = 0) {
		const body = [];
		if (payload !== undefined) encodeVal(payload, body, new Map());
		const buf = new Uint8Array(12 + body.length);
		buf[0] = WIRE_MAGIC_0;
		buf[1] = WIRE_MAGIC_1;
		buf[2] = 1;
		buf[3] = 0;
		buf[4] = opcode;
		buf[5] = 0;
		const dv = new DataView(buf.buffer);
		dv.setUint16(6, seq & 0xffff, true);
		dv.setUint32(8, body.length, true);
		for (let i = 0; i < body.length; i++) buf[12 + i] = body[i];
		return buf;
	}

	function decodeWire(u8) {
		if (!u8 || u8.length < 12) return null;
		if (isArrayLikeByteView(u8) && !(u8.buffer instanceof ArrayBuffer)) {
			u8 = toArrayLikeU8(u8);
		}
		if (u8[0] !== WIRE_MAGIC_0 || u8[1] !== WIRE_MAGIC_1) return null;
		const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
		const flags = u8[3];
		const opcode = u8[4];
		const seq = dv.getUint16(6, true);
		const rawLen = dv.getUint32(8, true);
		if (flags & WIRE_FLAG_LZ4)
			return { opcode, seq, flags, payload: undefined };
		let payload = undefined;
		if (rawLen > 0 && 12 + rawLen <= u8.length) {
			const st = { o: 12 };
			payload = decodeVal(u8, dv, st, []);
		}
		return { opcode, seq, flags, payload };
	}

	/* ---- WebAssembly async API shim (embedded V8 does not pump async WASM foreground tasks) ---- */
	if (typeof g.WebAssembly === 'object' && g.WebAssembly) {
		const WA = g.WebAssembly;
		const NativeModule = WA.Module;
		const NativeInstance = WA.Instance;
		const toWasmBytes = (src) => {
			if (src instanceof ArrayBuffer) return new Uint8Array(src);
			if (ArrayBuffer.isView(src)) {
				return new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
			}
			if (isArrayLikeByteView(src)) {
				return toArrayLikeU8(src);
			}
			throw new TypeError(
				'WebAssembly argument must be a BufferSource (ArrayBuffer or TypedArray)',
			);
		};
		const assertWasmResponse = async (source) => {
			const res = await source;
			if (!res || typeof res.arrayBuffer !== 'function') {
				throw new TypeError(
					'Failed to execute WebAssembly streaming: invalid Response source',
				);
			}
			if (typeof res.ok === 'boolean' && !res.ok) {
				throw new TypeError(`HTTP error! status: ${res.status}`);
			}
			const ct =
				res.headers && typeof res.headers.get === 'function'
					? String(res.headers.get('content-type') || '')
					: '';
			const mime = ct.split(';')[0].trim().toLowerCase();
			if (mime && mime !== 'application/wasm') {
				throw new TypeError(
					`Incorrect response MIME type. Expected 'application/wasm', got '${mime}'.`,
				);
			}
			const r =
				typeof res.clone === 'function' && !res.bodyUsed ? res.clone() : res;
			return toWasmBytes(await r.arrayBuffer());
		};
		WA.compile = (bytes) => {
			try {
				return Promise.resolve(new NativeModule(toWasmBytes(bytes)));
			} catch (err) {
				return Promise.reject(err);
			}
		};
		WA.instantiate = (bufferOrModule, importObject) => {
			try {
				if (bufferOrModule instanceof NativeModule) {
					return Promise.resolve(
						new NativeInstance(bufferOrModule, importObject),
					);
				}
				const mod = new NativeModule(toWasmBytes(bufferOrModule));
				const inst = new NativeInstance(mod, importObject);
				return Promise.resolve({ module: mod, instance: inst });
			} catch (err) {
				return Promise.reject(err);
			}
		};
		WA.compileStreaming = async (source) => {
			const bytes = await assertWasmResponse(source);
			return new NativeModule(bytes);
		};
		WA.instantiateStreaming = async (source, importObject) => {
			const bytes = await assertWasmResponse(source);
			const mod = new NativeModule(bytes);
			const inst = new NativeInstance(mod, importObject);
			return { module: mod, instance: inst };
		};
	}

	/* ---- Worker messaging bridge ---- */
	let wasmBooted = false;
	function bootWasmModules() {
		if (wasmBooted || typeof g.onmessage !== 'function') return;
		wasmBooted = true;
		try {
			const msg = { type: 'STOMP_WASM_MODULES' };
			const load = (name) => {
				const bytes = __rw_read_file(name);
				return bytes ? new WebAssembly.Module(bytes) : null;
			};
			const core = load('vdomCore.wasm');
			const lowerer = load('lowerer.wasm');
			const scopedCss = load('scopedCss.wasm');
			if (core) msg.vdomCore = core;
			if (lowerer) msg.lowerer = lowerer;
			if (scopedCss) msg.scopedCss = scopedCss;
			const j2w = __rw_read_file('js2wasm.wasm');
			if (j2w) {
				g.__stompJs2WasmBytes = j2w;
				msg.js2wasm = j2w;
				__rw_log(1, `[c11-v8] loaded js2wasm.wasm (${j2w.byteLength} bytes)`);
			}
			g.onmessage({ data: msg, ports: [] });
		} catch (err) {
			__rw_log(2, `[c11-v8] wasm init warn: ${err}`);
		}
	}

	function headersObjFromResponse(res) {
		const out = {};
		if (res && Array.isArray(res._rawHeaders)) {
			for (const entry of res._rawHeaders) {
				if (!Array.isArray(entry)) continue;
				const k = String(entry[0]).toLowerCase();
				const v = String(entry[1]);
				out[k] = k in out ? `${out[k]}, ${v}` : v;
			}
		}
		return out;
	}

	async function handleServerFetchResource(p, binary) {
		const requestId = Number(p.requestId);
		const targetUrl = String(p.url || '');
		const tabId = String(p.tabId || activeTabId || 'default');
		const deliver = (data) => {
			if (typeof g.onmessage !== 'function') return;
			const payload = { ...data, tabId, requestId };
			g.onmessage({
				data: { __stompTabId: tabId, data: payload },
				ports: [],
			});
		};
		try {
			const res = await g.fetch(targetUrl, {
				method: p.method || 'GET',
				headers: p.headers || undefined,
				body: p.body,
			});
			if (binary) {
				const body = new Uint8Array(await res.arrayBuffer());
				if (/\/assets\/web\.|\.wasm($|\?)/i.test(targetUrl) || !res.ok) {
					__rw_log(
						res.ok ? 1 : 2,
						`[fetch-bin] ${res.status} ${body.byteLength}B ${targetUrl}`,
					);
				}
				deliver({
					type: 'FETCH_BINARY_RESOURCE_RESULT',
					kind: 'FETCH_BINARY_RESOURCE_RESULT',
					ok: true,
					status: res.status || 200,
					statusText: res.statusText || 'OK',
					url: res.url || targetUrl,
					headers: headersObjFromResponse(res),
					body,
				});
			} else {
				if (!res.ok) {
					__rw_log(2, `[fetch-err] HTTP ${res.status} ${targetUrl}`);
					throw new Error(`HTTP ${res.status} for ${targetUrl}`);
				}
				const text = await res.text();
				if (/\/assets\/web\.|\/api\//i.test(targetUrl)) {
					__rw_log(1, `[fetch-ok] ${res.status} ${text.length}ch ${targetUrl}`);
				}
				deliver({
					type: 'FETCH_RESOURCE_RESULT',
					kind: 'FETCH_RESOURCE_RESULT',
					ok: true,
					status: res.status || 200,
					finalUrl: res.url || targetUrl,
					text,
				});
			}
		} catch (err) {
			__rw_log(3, `[fetch-fail] ${targetUrl}: ${err?.message || err}`);
			deliver({
				type: binary ? 'FETCH_BINARY_RESOURCE_RESULT' : 'FETCH_RESOURCE_RESULT',
				kind: binary ? 'FETCH_BINARY_RESOURCE_RESULT' : 'FETCH_RESOURCE_RESULT',
				ok: false,
				error: String(err?.message || err),
			});
		}
	}

	function handleOutboundCustom(p) {
		const kind = p.kind || p.type;
		if (kind === 'FETCH_RESOURCE') {
			void handleServerFetchResource(p, false);
			return true; // handled on server; do not forward to browser
		}
		if (kind === 'FETCH_BINARY_RESOURCE') {
			void handleServerFetchResource(p, true);
			return true; // handled on server; do not forward to browser
		}
		if (kind === 'COOKIE_CHANGE') {
			const url = p.url || activeOriginUrl;
			const raw = p.rawCookie !== undefined ? p.rawCookie : p.cookie;
			if (url && raw !== undefined) {
				try {
					__rw_cookie_set(String(url), String(raw));
				} catch {
					// Ignore cookie persistence error.
				}
			}
			return false; // still forward to browser
		}
		if (kind === 'LOCAL_STORAGE_CHANGE') {
			const origin = String(p.origin || '');
			const key = String(p.key || '');
			if (origin) {
				try {
					if (p.clear) {
						__rw_storage_clear(origin, false);
					} else if (p.value === null || p.value === undefined) {
						__rw_storage_remove(origin, key, false);
					} else {
						__rw_storage_set(origin, key, String(p.value), false);
					}
				} catch {
					// Ignore storage persistence error.
				}
			}
			return false; // still forward to browser
		}
		return false;
	}

	g.postMessage = (msg) => {
		if (msg instanceof ArrayBuffer) {
			const u8 = new Uint8Array(msg);
			const f = decodeWire(u8);
			if (
				f &&
				f.opcode === WIRE_OP_CUSTOM &&
				f.payload &&
				!(f.flags & WIRE_FLAG_LZ4)
			) {
				if (handleOutboundCustom(f.payload)) return;
			}
			__rw_send_binary(u8);
			return;
		}
		if (ArrayBuffer.isView(msg) || isArrayLikeByteView(msg)) {
			const u8 = ArrayBuffer.isView(msg)
				? new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength)
				: toArrayLikeU8(msg);
			const f = decodeWire(u8);
			if (
				f &&
				f.opcode === WIRE_OP_CUSTOM &&
				f.payload &&
				!(f.flags & WIRE_FLAG_LZ4)
			) {
				if (handleOutboundCustom(f.payload)) return;
			}
			__rw_send_binary(u8);
			return;
		}
		if (msg && typeof msg === 'object' && '__stompTabId' in msg) {
			g.postMessage(msg.data);
			return;
		}
		// Forward plain object wire messages (e.g. binary WS_CMD ws_send from vdomWorker.ts).
		if (msg && typeof msg === 'object' && typeof msg.opcode === 'number') {
			const payload = {};
			for (const [k, v] of Object.entries(msg)) {
				if (k !== 'opcode' && k !== 'type') payload[k] = v;
			}
			__rw_send_binary(encodeWire(msg.opcode, payload));
			return;
		}
	};

	let navGen = 0;
	let activeTabId = 'default';
	g.__rw_state = {
		get url() {
			return activeOriginUrl || 'about:blank';
		},
		set url(v) {
			activeOriginUrl = String(v || '');
		},
		get tabId() {
			return activeTabId;
		},
		viewport: { width: 1280, height: 720, dpr: 1, fps: 30 },
		onViewportChange: null,
		onUrlChange: null,
		emitWireCustom(payload) {
			__rw_send_binary(encodeWire(WIRE_OP_CUSTOM, payload));
		},
		navigate(url, replace = false) {
			const next = String(url || '');
			activeOriginUrl = next;
			if (typeof g.__rw_state.onUrlChange === 'function') {
				g.__rw_state.onUrlChange(next);
			}
			__rw_send_binary(
				encodeWire(WIRE_OP_CUSTOM, {
					kind: 'URL_CHANGE',
					tabId: activeTabId,
					url: next,
					replace: !!replace,
				}),
			);
		},
	};
	function updateViewportFromPayload(p) {
		if (!p || typeof p !== 'object') return;
		let changed = false;
		const vp = g.__rw_state.viewport;
		const w = Number(p.viewportWidth ?? p.width);
		const h = Number(p.viewportHeight ?? p.height);
		const dpr = Number(p.devicePixelRatio ?? p.dpr);
		const fps = Number(p.paintFrameFps ?? p.fps);
		if (Number.isFinite(w) && w >= 16 && w !== vp.width) {
			vp.width = Math.round(w);
			changed = true;
		}
		if (Number.isFinite(h) && h >= 16 && h !== vp.height) {
			vp.height = Math.round(h);
			changed = true;
		}
		if (Number.isFinite(dpr) && dpr > 0 && dpr <= 8 && dpr !== vp.dpr) {
			vp.dpr = dpr;
			changed = true;
		}
		if (Number.isFinite(fps) && fps >= 1 && fps <= 120 && fps !== vp.fps) {
			vp.fps = Math.round(fps);
			changed = true;
		}
		if (changed && typeof g.__rw_state.onViewportChange === 'function') {
			g.__rw_state.onViewportChange(vp);
		}
	}
	async function handleRemoteNavigate(p) {
		const tabId = String(p.tabId || activeTabId || 'default');
		activeTabId = tabId;
		const targetUrl = String(p.url || '');
		activeOriginUrl = targetUrl;
		if (typeof p.adblockEnabled === 'boolean') {
			adblockActive = p.adblockEnabled;
		} else if (
			typeof p.adblockScript === 'string' &&
			p.adblockScript.trim().length > 0
		) {
			adblockActive = true;
		}
		const adblockScript =
			typeof p.adblockScript === 'string' ? p.adblockScript : '';
		if (typeof p.initialCookies === 'string' && p.initialCookies) {
			for (const part of p.initialCookies.split(';')) {
				const trimmed = part.trim();
				if (trimmed && trimmed.includes('=')) {
					try {
						__rw_cookie_set(targetUrl, trimmed);
					} catch {
						// Ignore malformed cookie seed.
					}
				}
			}
		}
		if (
			p.initialLocalStorage &&
			typeof p.initialLocalStorage === 'object' &&
			!Array.isArray(p.initialLocalStorage)
		) {
			try {
				const navOrigin = new URL(targetUrl).origin;
				if (navOrigin && navOrigin !== 'null') {
					for (const [k, v] of Object.entries(p.initialLocalStorage)) {
						if (typeof v === 'string') {
							__rw_storage_set(navOrigin, k, v, false);
						}
					}
				}
			} catch {
				// Ignore storage seed error.
			}
		}
		const myGen = ++navGen;
		__rw_send_binary(
			encodeWire(WIRE_OP_CUSTOM, { kind: 'LOAD_STATE', tabId, loading: true }),
		);
		try {
			const navMethod = String(p.method || 'GET').toUpperCase();
			const reqHeaders = new Headers(
				p.headers || {
					accept:
						'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
					'accept-language': 'en-US,en;q=0.9',
					'sec-fetch-dest': 'document',
					'sec-fetch-mode': 'navigate',
					'sec-fetch-site': 'none',
					'sec-fetch-user': '?1',
					'upgrade-insecure-requests': '1',
					priority: 'u=0, i',
				},
			);
			if (
				navMethod === 'POST' &&
				p.body !== undefined &&
				p.body !== null &&
				!reqHeaders.has('content-type') &&
				typeof p.body === 'string'
			) {
				reqHeaders.set('content-type', 'application/x-www-form-urlencoded');
			}
			if (!reqHeaders.has('cookie')) {
				try {
					const ck = __rw_cookie_get(targetUrl);
					if (ck) reqHeaders.set('cookie', ck);
				} catch {
					// Ignore cookie lookup error.
				}
			}
			const res = await g.fetch(targetUrl, {
				method: navMethod,
				headers: reqHeaders,
				body: p.body,
			});
			if (myGen !== navGen) return;
			const finalUrl = res.url || targetUrl;
			activeOriginUrl = finalUrl;
			const rawHtml = await res.text();
			const html =
				adblockActive && adblockScript
					? injectAdblockScript(rawHtml, adblockScript)
					: rawHtml;
			if (myGen !== navGen) return;
			__rw_send_binary(
				encodeWire(WIRE_OP_CUSTOM, {
					kind: 'URL_CHANGE',
					tabId,
					url: finalUrl,
					replace: finalUrl !== targetUrl,
				}),
			);
			let initialLocalStorage;
			try {
				const origin = new URL(finalUrl).origin;
				if (origin && origin !== 'null') {
					const raw = __rw_storage_get(origin, false);
					if (raw) {
						const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
						if (parsed && typeof parsed === 'object') {
							initialLocalStorage = parsed;
						}
					}
				}
			} catch {
				// Ignore storage seed error.
			}
			const loadPayload = {
				tabId,
				url: finalUrl,
				html,
				initialCookies: __rw_cookie_get(finalUrl),
			};
			if (initialLocalStorage) {
				loadPayload.initialLocalStorage = initialLocalStorage;
			}
			const loadFrame = encodeWire(WIRE_OP_LOAD_HTML, loadPayload);
			g.onmessage?.({ data: loadFrame.buffer, ports: [] });
		} catch (err) {
			if (myGen !== navGen) return;
			const MAX_ERR_JSON = 16384;
			const MAX_ERR_STACK = 4096;
			const formatError = (value) => {
				if (value === null || value === undefined) return String(value);
				if (typeof value !== 'object')
					return String(value).slice(0, MAX_ERR_JSON);
				const seen = new WeakSet();
				const replacer = (_k, v) => {
					if (v && typeof v === 'object') {
						if (seen.has(v)) return '[Circular]';
						seen.add(v);
					}
					if (typeof v === 'bigint') return v.toString();
					if (typeof v === 'string' && v.length > MAX_ERR_STACK) {
						return v.slice(0, MAX_ERR_STACK) + '...[truncated]';
					}
					return v;
				};
				const out = {};
				const ctor = value.constructor && value.constructor.name;
				if (ctor) out.constructor = ctor;
				if (value.name !== undefined) out.name = value.name;
				if (value.message !== undefined) out.message = value.message;
				if (value.stack !== undefined) {
					out.stack = String(value.stack).slice(0, MAX_ERR_STACK);
				}
				for (const key of [
					'detail',
					'reason',
					'cause',
					'data',
					'code',
					'status',
				]) {
					if (value[key] !== undefined) out[key] = value[key];
				}
				try {
					for (const key of Object.getOwnPropertyNames(value)) {
						if (!(key in out)) out[key] = value[key];
					}
				} catch {
					// Ignore non-enumerable inspection errors.
				}
				let serialized;
				try {
					serialized = JSON.stringify(out, replacer);
				} catch (jsonErr) {
					serialized = JSON.stringify({
						constructor: ctor || 'Object',
						message: value.message !== undefined ? String(value.message) : '',
						serializeError: String(jsonErr),
					});
				}
				if (serialized.length > MAX_ERR_JSON) {
					return serialized.slice(0, MAX_ERR_JSON - 16) + '...[truncated]"}';
				}
				return serialized;
			};
			const plainMsg =
				err && typeof err === 'object' && err.message !== undefined
					? String(err.message)
					: err && typeof err === 'object' && err.reason !== undefined
						? String(err.reason)
						: String(err);
			__rw_send_binary(
				encodeWire(WIRE_OP_ERROR, {
					tabId,
					message: formatError(err),
					errMessage: plainMsg.slice(0, MAX_ERR_STACK),
				}),
			);
		}
	}

	g.__rw_on_binary = (u8) => {
		bootWasmModules();
		const frame = decodeWire(u8);
		if (frame) {
			if (frame.opcode === WIRE_OP_PING) {
				__rw_send_binary(encodeWire(WIRE_OP_PONG, frame.payload, frame.seq));
				return true;
			}
			if (frame.opcode === WIRE_OP_INIT && frame.payload) {
				const p = frame.payload;
				if (typeof p.tabId === 'string' && p.tabId) activeTabId = p.tabId;
				if (typeof p.url === 'string' && p.url) {
					activeOriginUrl = p.url;
					if (typeof g.__rw_state.onUrlChange === 'function') {
						g.__rw_state.onUrlChange(activeOriginUrl);
					}
				}
				updateViewportFromPayload(p);
				if (p.hostEnv) updateViewportFromPayload(p.hostEnv);
				if (
					p.hostEnv &&
					typeof p.hostEnv.userAgent === 'string' &&
					p.hostEnv.userAgent
				) {
					activeUserAgent = p.hostEnv.userAgent;
				}
				const seeded = { ...p, useWireFetch: true };
				if (activeOriginUrl) {
					try {
						const ck = __rw_cookie_get(activeOriginUrl);
						if (ck) seeded.initialCookies = ck;
					} catch {
						// Ignore cookie lookup error.
					}
					try {
						const origin = new URL(activeOriginUrl).origin;
						if (origin && origin !== 'null') {
							const raw = __rw_storage_get(origin, false);
							if (raw) {
								const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
								if (parsed && typeof parsed === 'object') {
									seeded.initialLocalStorage = {
										...(p.initialLocalStorage &&
										typeof p.initialLocalStorage === 'object'
											? p.initialLocalStorage
											: {}),
										...parsed,
									};
								}
							}
						}
					} catch {
						// Ignore storage lookup error.
					}
				}
				if (typeof g.onmessage === 'function') {
					const initFrame = encodeWire(WIRE_OP_INIT, seeded, frame.seq);
					g.onmessage({ data: initFrame.buffer, ports: [] });
					return true;
				}
			}
			if (
				frame.opcode === WIRE_OP_CUSTOM &&
				frame.payload &&
				(frame.payload.kind === 'REMOTE_NAVIGATE' ||
					frame.payload.type === 'REMOTE_NAVIGATE')
			) {
				void handleRemoteNavigate(frame.payload);
				return true;
			}
		}
		if (typeof g.onmessage === 'function') {
			g.onmessage({ data: u8.slice().buffer, ports: [] });
			return true;
		}
		return false;
	};
})();
