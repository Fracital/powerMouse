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
		Promise.resolve().then(fn);
	};

	/* ---- Crypto ---- */
	g.crypto = {
		getRandomValues(arr) {
			__rw_random_bytes(arr);
			return arr;
		},
		randomUUID() {
			const b = new Uint8Array(16);
			__rw_random_bytes(b);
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
			const s = String(input);
			const out = [];
			for (let i = 0; i < s.length; i++) {
				let c = s.charCodeAt(i);
				if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
					const d = s.charCodeAt(i + 1);
					if (d >= 0xdc00 && d <= 0xdfff) {
						c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
						i++;
					}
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
			const enc = this.encode(source);
			const n = Math.min(enc.length, dest.length);
			dest.set(enc.subarray(0, n));
			return { read: n, written: n };
		}
	};
	g.TextDecoder = class TextDecoder {
		constructor(label = 'utf-8') {
			this.encoding = String(label || 'utf-8').toLowerCase();
		}
		decode(input) {
			if (!input) return '';
			const u8 =
				input instanceof Uint8Array
					? input
					: ArrayBuffer.isView(input)
						? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
						: new Uint8Array(input);
			let out = '';
			let i = 0;
			while (i < u8.length) {
				const b0 = u8[i++];
				if (b0 < 0x80) {
					out += String.fromCharCode(b0);
				} else if ((b0 & 0xe0) === 0xc0 && i < u8.length) {
					out += String.fromCharCode(((b0 & 0x1f) << 6) | (u8[i++] & 0x3f));
				} else if ((b0 & 0xf0) === 0xe0 && i + 1 < u8.length) {
					out += String.fromCharCode(
						((b0 & 0x0f) << 12) | ((u8[i++] & 0x3f) << 6) | (u8[i++] & 0x3f),
					);
				} else if ((b0 & 0xf8) === 0xf0 && i + 2 < u8.length) {
					const cp =
						((b0 & 0x07) << 18) |
						((u8[i++] & 0x3f) << 12) |
						((u8[i++] & 0x3f) << 6) |
						(u8[i++] & 0x3f);
					const off = cp - 0x10000;
					out += String.fromCharCode(
						0xd800 + (off >> 10),
						0xdc00 + (off & 0x3ff),
					);
				} else {
					out += '\ufffd';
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

	/* ---- URLSearchParams / URL ---- */
	class URLSearchParams {
		constructor(init = '') {
			this._e = [];
			if (typeof init === 'string') {
				const q = init.startsWith('?') ? init.slice(1) : init;
				if (q) {
					for (const part of q.split('&')) {
						const eq = part.indexOf('=');
						const k = decodeURIComponent(
							(eq >= 0 ? part.slice(0, eq) : part).replace(/\+/g, ' '),
						);
						const v = decodeURIComponent(
							(eq >= 0 ? part.slice(eq + 1) : '').replace(/\+/g, ' '),
						);
						this._e.push([k, v]);
					}
				}
			} else if (Array.isArray(init)) {
				for (const [k, v] of init) this._e.push([String(k), String(v)]);
			} else if (init && typeof init === 'object') {
				for (const [k, v] of Object.entries(init)) this._e.push([k, String(v)]);
			}
		}
		get(k) {
			const f = this._e.find((p) => p[0] === String(k));
			return f ? f[1] : null;
		}
		getAll(k) {
			return this._e.filter((p) => p[0] === String(k)).map((p) => p[1]);
		}
		has(k) {
			return this._e.some((p) => p[0] === String(k));
		}
		set(k, v) {
			const sk = String(k);
			const sv = String(v);
			const idx = this._e.findIndex((p) => p[0] === sk);
			if (idx >= 0) {
				this._e[idx][1] = sv;
				this._e = this._e.filter((p, i) => i === idx || p[0] !== sk);
			} else {
				this._e.push([sk, sv]);
			}
		}
		append(k, v) {
			this._e.push([String(k), String(v)]);
		}
		delete(k) {
			const sk = String(k);
			this._e = this._e.filter((p) => p[0] !== sk);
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
				.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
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
	class URL {
		constructor(input, base) {
			let s = String(input);
			const mAbs = s.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):(\/\/)?/);
			let proto,
				rest,
				host = '',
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
					host = sl >= 0 ? rest.slice(0, sl) : rest;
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
				if (s.startsWith('//')) {
					const u2 = new URL(`${proto}${s}`);
					Object.assign(this, u2);
					this.searchParams = new URLSearchParams(this.search);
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
			this.protocol = proto;
			this.host = host;
			const pIdx = host.indexOf(':');
			this.hostname = pIdx >= 0 ? host.slice(0, pIdx) : host;
			this.port = pIdx >= 0 ? host.slice(pIdx + 1) : '';
			this.pathname = pathname || '/';
			this.search = search;
			this.hash = hash;
			this.origin =
				proto === 'http:' ||
				proto === 'https:' ||
				proto === 'ws:' ||
				proto === 'wss:'
					? `${proto}//${host}`
					: 'null';
			this.searchParams = new URLSearchParams(search);
		}
		get href() {
			if (this.origin === 'null')
				return `${this.protocol}${this.pathname}${this.search}${this.hash}`;
			return `${this.protocol}//${this.host}${this.pathname}${this.search}${this.hash}`;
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
	class Headers {
		constructor(init) {
			this._m = new Map();
			if (init instanceof Headers) {
				for (const [k, v] of init._m) this._m.set(k, v);
			} else if (Array.isArray(init)) {
				for (const [k, v] of init) this.append(k, v);
			} else if (init && typeof init === 'object') {
				for (const [k, v] of Object.entries(init)) this.set(k, v);
			}
		}
		get(k) {
			return this._m.get(String(k).toLowerCase()) ?? null;
		}
		has(k) {
			return this._m.has(String(k).toLowerCase());
		}
		set(k, v) {
			this._m.set(String(k).toLowerCase(), String(v));
		}
		append(k, v) {
			const lk = String(k).toLowerCase();
			const prev = this._m.get(lk);
			this._m.set(lk, prev ? `${prev}, ${v}` : String(v));
		}
		delete(k) {
			this._m.delete(String(k).toLowerCase());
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
		constructor(body = null, init = {}) {
			this.status = init.status ?? 200;
			this.statusText = init.statusText ?? '';
			this.ok = this.status >= 200 && this.status < 300;
			this.url = init.url ?? '';
			this._rawHeaders = Array.isArray(init.headers)
				? init.headers
				: init.headers instanceof Headers
					? [...init.headers.entries()]
					: init.headers && typeof init.headers === 'object'
						? Object.entries(init.headers)
						: [];
			this.headers = new Headers(this._rawHeaders);
			this._body =
				body instanceof Uint8Array
					? body
					: body === null || body === undefined
						? new Uint8Array(0)
						: enc.encode(String(body));
		}
		async arrayBuffer() {
			return this._body.slice().buffer;
		}
		async text() {
			return dec.decode(this._body);
		}
		async json() {
			return JSON.parse(dec.decode(this._body));
		}
		clone() {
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
			constructor(parts = [], options = {}) {
				const chunks = [];
				let total = 0;
				for (const p of parts) {
					const u8 =
						p instanceof Uint8Array
							? p
							: p instanceof ArrayBuffer
								? new Uint8Array(p)
								: p instanceof Blob
									? p._u8
									: enc.encode(String(p));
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
				this.type = String(options.type || '').toLowerCase();
			}
			async arrayBuffer() {
				return this._u8.slice().buffer;
			}
			async text() {
				return dec.decode(this._u8);
			}
			slice(start = 0, end = this.size, contentType = '') {
				return new Blob([this._u8.slice(start, end)], { type: contentType });
			}
		};
	}

	if (typeof g.Event !== 'function') {
		g.Event = class Event {
			constructor(type, init = {}) {
				this.type = String(type);
				this.bubbles = !!init.bubbles;
				this.cancelable = !!init.cancelable;
				this.defaultPrevented = false;
			}
			preventDefault() {
				if (this.cancelable) this.defaultPrevented = true;
			}
			stopPropagation() {}
			stopImmediatePropagation() {}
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
		const resp = new Response(res.body, {
			status: res.status || 200,
			statusText: res.statusText || '',
			url: res.url || p.url,
			headers: res.headers || [],
		});
		persistResponseCookies(resp.url || p.url, resp);
		p.resolve(resp);
	};
	g.fetch = (input, init = {}) => {
		const url = typeof input === 'string' ? input : input?.url || String(input);
		const method = String(init.method || 'GET').toUpperCase();
		const hdrs = new Headers(init.headers);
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
		let bodyBytes = null;
		if (init.body !== undefined && init.body !== null) {
			if (init.body instanceof Uint8Array) bodyBytes = init.body;
			else if (init.body instanceof ArrayBuffer)
				bodyBytes = new Uint8Array(init.body);
			else bodyBytes = enc.encode(String(init.body));
		}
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
		if (ArrayBuffer.isView(msg)) {
			const u8 = new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength);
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
	async function handleRemoteNavigate(p) {
		const tabId = String(p.tabId || activeTabId || 'default');
		activeTabId = tabId;
		const targetUrl = String(p.url || '');
		activeOriginUrl = targetUrl;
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
			const reqHeaders = new Headers(
				p.headers || {
					accept:
						'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
					'accept-language': 'en-US,en;q=0.9',
				},
			);
			if (!reqHeaders.has('cookie')) {
				try {
					const ck = __rw_cookie_get(targetUrl);
					if (ck) reqHeaders.set('cookie', ck);
				} catch {
					// Ignore cookie lookup error.
				}
			}
			const res = await g.fetch(targetUrl, {
				method: p.method || 'GET',
				headers: reqHeaders,
				body: p.body,
			});
			if (myGen !== navGen) return;
			const finalUrl = res.url || targetUrl;
			activeOriginUrl = finalUrl;
			const html = await res.text();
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
			__rw_send_binary(
				encodeWire(WIRE_OP_ERROR, {
					tabId,
					message: String(err?.message || err),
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
				if (typeof p.url === 'string' && p.url) activeOriginUrl = p.url;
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
