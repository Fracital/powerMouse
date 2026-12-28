/* Bootstrap environment for the native C11 + embedded V8 + js2wasm remote worker. */
(() => {
	const g = globalThis;
	g.self = g;
	g.global = g;
	g.window = undefined;
	g.document = undefined;

	/* ---- Builtin Error constructors on globalThis (for realm/proxy lookups) ---- */
	/* Keep bare js2wasm __rw_call_n unbound on globalThis until large-payload and
	 * high-frequency hooks (__rw_compartment_lower, __rw_scoped_css_scope,
	 * __rw_vdom_*, __rw_url_parse) avoid JSON round-trip allocations in js2wasm's
	 * non-GC linear heap. */
	const _hasOwn = Object.prototype.hasOwnProperty;
	const _ensureGlobal = (name, val) => {
		// Use hasOwnProperty instead of `g[name] === undefined` because js2wasm
		// compiles `g.<Builtin>` on `globalThis` aliases to the builtin getter
		// (never undefined), skipping the write and leaving `globalThis.<Builtin>`
		// missing for non-alias lookups like `(g => g.Symbol)(globalThis)`.
		if (!_hasOwn.call(g, name)) g[name] = val;
	};
	_ensureGlobal('Error', Error);
	_ensureGlobal('TypeError', TypeError);
	_ensureGlobal('RangeError', RangeError);
	_ensureGlobal('SyntaxError', SyntaxError);
	_ensureGlobal('ReferenceError', ReferenceError);
	_ensureGlobal('EvalError', EvalError);
	_ensureGlobal('URIError', URIError);
	_ensureGlobal('AggregateError', AggregateError);

	/* ---- Builtin TypedArray / core constructors on globalThis (for core-js globalThis[name] lookups) ---- */
	_ensureGlobal('ArrayBuffer', ArrayBuffer);
	_ensureGlobal('DataView', DataView);
	_ensureGlobal('Int8Array', Int8Array);
	_ensureGlobal('Uint8Array', Uint8Array);
	_ensureGlobal('Uint8ClampedArray', Uint8ClampedArray);
	_ensureGlobal('Int16Array', Int16Array);
	_ensureGlobal('Uint16Array', Uint16Array);
	_ensureGlobal('Int32Array', Int32Array);
	_ensureGlobal('Uint32Array', Uint32Array);
	_ensureGlobal('Float32Array', Float32Array);
	_ensureGlobal('Float64Array', Float64Array);
	_ensureGlobal('Object', Object);
	_ensureGlobal('Array', Array);
	_ensureGlobal('String', String);
	_ensureGlobal('Number', Number);
	_ensureGlobal('Boolean', Boolean);
	_ensureGlobal('Function', Function);
	_ensureGlobal('RegExp', RegExp);
	_ensureGlobal('Date', Date);
	_ensureGlobal('Map', Map);
	_ensureGlobal('Set', Set);
	_ensureGlobal('Promise', Promise);
	_ensureGlobal('Symbol', Symbol);

	/* ---- Builtin constructor .name and .prototype.constructor ---- */
	const _builtinCtors = [
		['ArrayBuffer', ArrayBuffer],
		['DataView', DataView],
		['Int8Array', Int8Array],
		['Uint8Array', Uint8Array],
		['Uint8ClampedArray', Uint8ClampedArray],
		['Int16Array', Int16Array],
		['Uint16Array', Uint16Array],
		['Int32Array', Int32Array],
		['Uint32Array', Uint32Array],
		['Float32Array', Float32Array],
		['Float64Array', Float64Array],
		['Object', Object],
		['Array', Array],
		['String', String],
		['Number', Number],
		['Boolean', Boolean],
		['Function', Function],
		['RegExp', RegExp],
		['Date', Date],
		['Map', Map],
		['Set', Set],
		['Promise', Promise],
		['Symbol', Symbol],
	];
	for (let _ci = 0; _ci < _builtinCtors.length; _ci++) {
		const _cname = _builtinCtors[_ci][0];
		const _ctor = _builtinCtors[_ci][1];
		if (typeof _ctor !== 'function') continue;
		if (_ctor.name !== _cname) {
			try {
				Object.defineProperty(_ctor, 'name', {
					value: _cname,
					writable: false,
					enumerable: false,
					configurable: true,
				});
			} catch {
				// Ignore non-configurable name in native engines.
			}
			if (_ctor.name !== _cname) {
				try {
					_ctor.name = _cname;
				} catch {
					// Ignore read-only name in native engines.
				}
			}
		}
		if (_ctor.prototype && _ctor.prototype.constructor !== _ctor) {
			try {
				Object.defineProperty(_ctor.prototype, 'constructor', {
					value: _ctor,
					writable: true,
					enumerable: false,
					configurable: true,
				});
			} catch {
				// Ignore non-configurable prototype.constructor in native engines.
			}
			if (_ctor.prototype.constructor !== _ctor) {
				try {
					_ctor.prototype.constructor = _ctor;
				} catch {
					// Ignore read-only prototype.constructor in native engines.
				}
			}
		}
	}

	/* ---- Function.prototype.{call,apply,bind} as real property values ---- */
	if (typeof Function !== 'undefined' && Function.prototype) {
		const fp = Function.prototype;
		if (typeof fp.call !== 'function') {
			fp.call = function (thisArg, ...args) {
				return this.apply(thisArg, args);
			};
		}
		if (typeof fp.apply !== 'function') {
			fp.apply = function (thisArg, args) {
				const a = args || [];
				return this.apply(thisArg, a);
			};
		}
		if (typeof fp.bind !== 'function') {
			fp.bind = function (thisArg, ...boundArgs) {
				const fn = this;
				const bound = function (...callArgs) {
					const allArgs = boundArgs.concat(callArgs);
					if (this instanceof bound) {
						return Reflect.construct(fn, allArgs, fn);
					}
					return fn.apply(thisArg, allArgs);
				};
				return bound;
			};
		}
	}

	/* ---- Array/String/Object/RegExp prototype methods as real property values ---- */
	if (typeof Array !== 'undefined' && Array.prototype) {
		const ap = Array.prototype;
		if (typeof ap.concat !== 'function') {
			ap.concat = function (...args) {
				const out = [];
				for (let i = 0; i < this.length; i++) out.push(this[i]);
				for (let i = 0; i < args.length; i++) {
					const a = args[i];
					if (Array.isArray(a)) {
						for (let j = 0; j < a.length; j++) out.push(a[j]);
					} else {
						out.push(a);
					}
				}
				return out;
			};
		}
		if (typeof ap.splice !== 'function') {
			ap.splice = function (...args) {
				if (args.length === 0) return [];
				if (args.length === 1) return this.splice(args[0]);
				if (args.length === 2) return this.splice(args[0], args[1]);
				const start = args[0];
				const del = args[1];
				const removed = this.splice(start, del);
				const len = this.length;
				const idx = start < 0 ? Math.max(len + start, 0) : Math.min(start, len);
				const ins = args.length - 2;
				for (let i = len - 1; i >= idx; i--) this[i + ins] = this[i];
				for (let i = 0; i < ins; i++) this[idx + i] = args[i + 2];
				return removed;
			};
		}
		if (typeof ap.push !== 'function') {
			ap.push = function (...args) {
				let n = this.length >>> 0;
				for (let i = 0; i < args.length; i++) this[n++] = args[i];
				this.length = n;
				return n;
			};
		}
		if (typeof ap.forEach !== 'function') {
			ap.forEach = function (fn, thisArg) {
				const len = this.length >>> 0;
				for (let i = 0; i < len; i++) {
					if (i in this) fn.call(thisArg, this[i], i, this);
				}
			};
		}
		if (typeof ap.map !== 'function') {
			ap.map = function (fn, thisArg) {
				const len = this.length >>> 0;
				const out = new Array(len);
				for (let i = 0; i < len; i++) {
					if (i in this) out[i] = fn.call(thisArg, this[i], i, this);
				}
				return out;
			};
		}
		if (typeof ap.filter !== 'function') {
			ap.filter = function (fn, thisArg) {
				const len = this.length >>> 0;
				const out = [];
				let k = 0;
				for (let i = 0; i < len; i++) {
					if (i in this) {
						const v = this[i];
						if (fn.call(thisArg, v, i, this)) out[k++] = v;
					}
				}
				out.length = k;
				return out;
			};
		}
		if (typeof ap.reduce !== 'function') {
			ap.reduce = function (fn, init) {
				const len = this.length >>> 0;
				let i = 0;
				let acc;
				if (arguments.length >= 2) {
					acc = init;
				} else {
					while (i < len && !(i in this)) i++;
					if (i >= len)
						throw new TypeError('Reduce of empty array with no initial value');
					acc = this[i++];
				}
				for (; i < len; i++) {
					if (i in this) acc = fn(acc, this[i], i, this);
				}
				return acc;
			};
		}
		if (typeof ap.reduceRight !== 'function') {
			ap.reduceRight = function (fn, init) {
				const len = this.length >>> 0;
				let i = len - 1;
				let acc;
				if (arguments.length >= 2) {
					acc = init;
				} else {
					while (i >= 0 && !(i in this)) i--;
					if (i < 0)
						throw new TypeError('Reduce of empty array with no initial value');
					acc = this[i--];
				}
				for (; i >= 0; i--) {
					if (i in this) acc = fn(acc, this[i], i, this);
				}
				return acc;
			};
		}
		if (typeof ap.find !== 'function') {
			ap.find = function (fn, thisArg) {
				const len = this.length >>> 0;
				for (let i = 0; i < len; i++) {
					const v = this[i];
					if (fn.call(thisArg, v, i, this)) return v;
				}
				return undefined;
			};
		}
		if (typeof ap.findIndex !== 'function') {
			ap.findIndex = function (fn, thisArg) {
				const len = this.length >>> 0;
				for (let i = 0; i < len; i++) {
					if (fn.call(thisArg, this[i], i, this)) return i;
				}
				return -1;
			};
		}
		if (typeof ap.some !== 'function') {
			ap.some = function (fn, thisArg) {
				const len = this.length >>> 0;
				for (let i = 0; i < len; i++) {
					if (i in this && fn.call(thisArg, this[i], i, this)) return true;
				}
				return false;
			};
		}
		if (typeof ap.every !== 'function') {
			ap.every = function (fn, thisArg) {
				const len = this.length >>> 0;
				for (let i = 0; i < len; i++) {
					if (i in this && !fn.call(thisArg, this[i], i, this)) return false;
				}
				return true;
			};
		}
		if (typeof ap.includes !== 'function') {
			ap.includes = function (val, from) {
				const len = this.length >>> 0;
				let i = from ? Math.trunc(from) : 0;
				if (i < 0) i = Math.max(len + i, 0);
				for (; i < len; i++) {
					const v = this[i];
					if (v === val || (v !== v && val !== val)) return true;
				}
				return false;
			};
		}
		if (typeof ap.indexOf !== 'function') {
			ap.indexOf = function (val, from) {
				const len = this.length >>> 0;
				let i = from ? Math.trunc(from) : 0;
				if (i < 0) i = Math.max(len + i, 0);
				for (; i < len; i++) {
					if (i in this && this[i] === val) return i;
				}
				return -1;
			};
		}
		if (typeof ap.lastIndexOf !== 'function') {
			ap.lastIndexOf = function (val, from) {
				const len = this.length >>> 0;
				if (len === 0) return -1;
				let i = arguments.length >= 2 ? Math.trunc(from) : len - 1;
				if (i >= len) i = len - 1;
				else if (i < 0) i = len + i;
				for (; i >= 0; i--) {
					if (i in this && this[i] === val) return i;
				}
				return -1;
			};
		}
		if (typeof ap.join !== 'function') {
			ap.join = function (sep) {
				const len = this.length >>> 0;
				const s = sep === undefined ? ',' : String(sep);
				let out = '';
				for (let i = 0; i < len; i++) {
					if (i > 0) out += s;
					const v = this[i];
					if (v !== null && v !== undefined) out += String(v);
				}
				return out;
			};
		}
		const _origSlice = typeof ap.slice === 'function' ? ap.slice : null;
		ap.slice = function (start, end) {
			if (_origSlice && Array.isArray(this)) {
				return _origSlice.call(this, start, end);
			}
			const len = this.length >>> 0;
			let s = start === undefined ? 0 : Math.trunc(start);
			if (s < 0) s = Math.max(len + s, 0);
			else if (s > len) s = len;
			let e = end === undefined ? len : Math.trunc(end);
			if (e < 0) e = Math.max(len + e, 0);
			else if (e > len) e = len;
			const out = [];
			let k = 0;
			for (let i = s; i < e; i++) {
				if (i in this) out[k] = this[i];
				k++;
			}
			out.length = k;
			return out;
		};
		if (typeof ap.pop !== 'function') {
			ap.pop = function () {
				const len = this.length >>> 0;
				if (len === 0) {
					this.length = 0;
					return undefined;
				}
				const idx = len - 1;
				const val = this[idx];
				delete this[idx];
				this.length = idx;
				return val;
			};
		}
		if (typeof ap.shift !== 'function') {
			ap.shift = function () {
				const len = this.length >>> 0;
				if (len === 0) {
					this.length = 0;
					return undefined;
				}
				const first = this[0];
				for (let i = 1; i < len; i++) {
					if (i in this) this[i - 1] = this[i];
					else delete this[i - 1];
				}
				delete this[len - 1];
				this.length = len - 1;
				return first;
			};
		}
		if (typeof ap.unshift !== 'function') {
			ap.unshift = function (...args) {
				const len = this.length >>> 0;
				const n = args.length;
				for (let i = len - 1; i >= 0; i--) {
					if (i in this) this[i + n] = this[i];
					else delete this[i + n];
				}
				for (let i = 0; i < n; i++) this[i] = args[i];
				this.length = len + n;
				return len + n;
			};
		}
		if (typeof ap.reverse !== 'function') {
			ap.reverse = function () {
				const len = this.length >>> 0;
				let l = 0;
				let r = len - 1;
				while (l < r) {
					const hasL = l in this;
					const hasR = r in this;
					const vl = this[l];
					const vr = this[r];
					if (hasR) this[l] = vr;
					else delete this[l];
					if (hasL) this[r] = vl;
					else delete this[r];
					l++;
					r--;
				}
				return this;
			};
		}
		if (typeof ap.sort !== 'function') {
			ap.sort = function (cmp) {
				const len = this.length >>> 0;
				const cmpFn =
					typeof cmp === 'function'
						? cmp
						: (a, b) => {
								const sa = String(a);
								const sb = String(b);
								return sa < sb ? -1 : sa > sb ? 1 : 0;
							};
				for (let i = 1; i < len; i++) {
					const cur = this[i];
					let j = i - 1;
					while (j >= 0 && cmpFn(this[j], cur) > 0) {
						this[j + 1] = this[j];
						j--;
					}
					this[j + 1] = cur;
				}
				return this;
			};
		}
		if (typeof ap.fill !== 'function') {
			ap.fill = function (val, start, end) {
				const len = this.length >>> 0;
				let s = start === undefined ? 0 : Math.trunc(start);
				if (s < 0) s = Math.max(len + s, 0);
				else if (s > len) s = len;
				let e = end === undefined ? len : Math.trunc(end);
				if (e < 0) e = Math.max(len + e, 0);
				else if (e > len) e = len;
				for (let i = s; i < e; i++) this[i] = val;
				return this;
			};
		}
		if (typeof ap.flat !== 'function') {
			ap.flat = function (depth) {
				const d = depth === undefined ? 1 : Math.trunc(depth);
				const out = [];
				let k = 0;
				const flatten = (arr, rem) => {
					const len = arr.length >>> 0;
					for (let i = 0; i < len; i++) {
						if (!(i in arr)) continue;
						const v = arr[i];
						if (rem > 0 && Array.isArray(v)) flatten(v, rem - 1);
						else out[k++] = v;
					}
				};
				flatten(this, d);
				out.length = k;
				return out;
			};
		}
		if (typeof ap.flatMap !== 'function') {
			ap.flatMap = function (fn, thisArg) {
				const len = this.length >>> 0;
				const out = [];
				let k = 0;
				for (let i = 0; i < len; i++) {
					if (!(i in this)) continue;
					const v = fn.call(thisArg, this[i], i, this);
					if (Array.isArray(v)) {
						const vlen = v.length >>> 0;
						for (let j = 0; j < vlen; j++) {
							if (j in v) out[k++] = v[j];
						}
					} else {
						out[k++] = v;
					}
				}
				out.length = k;
				return out;
			};
		}
		if (typeof ap.at !== 'function') {
			ap.at = function (idx) {
				const len = this.length >>> 0;
				let i = idx ? Math.trunc(idx) : 0;
				if (i < 0) i = len + i;
				return i < 0 || i >= len ? undefined : this[i];
			};
		}
		const arrayEntriesIterProto = {
			next() {
				if (this._closed) return { value: undefined, done: true };
				const arr = this._arr;
				const len = arr.length >>> 0;
				if (this._idx < len) {
					const i = this._idx++;
					return { value: [i, arr[i]], done: false };
				}
				this._closed = true;
				return { value: undefined, done: true };
			},
			return() {
				this._closed = true;
				return { value: undefined, done: true };
			},
			[Symbol.iterator]() {
				return this;
			},
		};
		const arrayKeysIterProto = {
			next() {
				if (this._closed) return { value: undefined, done: true };
				const len = this._arr.length >>> 0;
				if (this._idx < len) {
					return { value: this._idx++, done: false };
				}
				this._closed = true;
				return { value: undefined, done: true };
			},
			return() {
				this._closed = true;
				return { value: undefined, done: true };
			},
			[Symbol.iterator]() {
				return this;
			},
		};
		const arrayValuesIterProto = {
			next() {
				if (this._closed) return { value: undefined, done: true };
				const arr = this._arr;
				const len = arr.length >>> 0;
				if (this._idx < len) {
					return { value: arr[this._idx++], done: false };
				}
				this._closed = true;
				return { value: undefined, done: true };
			},
			return() {
				this._closed = true;
				return { value: undefined, done: true };
			},
			[Symbol.iterator]() {
				return this;
			},
		};
		if (typeof ap.entries !== 'function') {
			ap.entries = function () {
				const it = Object.create(arrayEntriesIterProto);
				it._arr = this;
				it._idx = 0;
				it._closed = false;
				return it;
			};
		}
		if (typeof ap.keys !== 'function') {
			ap.keys = function () {
				const it = Object.create(arrayKeysIterProto);
				it._arr = this;
				it._idx = 0;
				it._closed = false;
				return it;
			};
		}
		if (typeof ap.values !== 'function') {
			ap.values = function () {
				const it = Object.create(arrayValuesIterProto);
				it._arr = this;
				it._idx = 0;
				it._closed = false;
				return it;
			};
		}
	}
	if (typeof Promise !== 'undefined' && Promise.prototype) {
		// js2wasm fast-paths direct `.then`/`.catch`/`.finally` method calls on HEAP_TAG_PROMISE
		// (compiler.rs:15421), so defining them on Promise.prototype lets `typeof p.then === 'function'`
		// and `Promise.prototype.then.call(p, ...)` work without recursion.
		const pp = Promise.prototype;
		if (typeof pp.then !== 'function') {
			pp.then = function (onFulfilled, onRejected) {
				return this.then(onFulfilled, onRejected);
			};
		}
		if (typeof pp.catch !== 'function') {
			pp.catch = function (onRejected) {
				return this.catch(onRejected);
			};
		}
		if (typeof pp.finally !== 'function') {
			pp.finally = function (onFinally) {
				return this.finally(onFinally);
			};
		}
	}
	if (typeof Date !== 'undefined' && Date.prototype) {
		// js2wasm fast-paths direct `.getHours()` etc. on HEAP_TAG_DATE, so defining
		// them on Date.prototype lets `if (d.getHours && d.getMinutes && d.getSeconds)`
		// and `Date.prototype.getTime.call(d)` work without recursion.
		const dp = Date.prototype;
		const def0 = (name, fn) => {
			if (!Object.prototype.hasOwnProperty.call(dp, name)) dp[name] = fn;
		};
		def0('getFullYear', function () {
			return this.getFullYear();
		});
		def0('getMonth', function () {
			return this.getMonth();
		});
		def0('getDate', function () {
			return this.getDate();
		});
		def0('getDay', function () {
			return this.getDay();
		});
		def0('getHours', function () {
			return this.getHours();
		});
		def0('getMinutes', function () {
			return this.getMinutes();
		});
		def0('getSeconds', function () {
			return this.getSeconds();
		});
		def0('getMilliseconds', function () {
			return this.getMilliseconds();
		});
		def0('getTime', function () {
			return this.getTime();
		});
		def0('getTimezoneOffset', function () {
			return this.getTimezoneOffset();
		});
		def0('valueOf', function () {
			return this.getTime();
		});
		def0('toISOString', function () {
			return this.toISOString();
		});
		def0('toUTCString', function () {
			return this.toUTCString();
		});
		def0('toDateString', function () {
			return this.toDateString();
		});
		def0('toTimeString', function () {
			const t = this.getTime();
			if (t !== t) return 'Invalid Date';
			const p2 = (n) => (n < 10 ? '0' + n : '' + n);
			const off = -this.getTimezoneOffset();
			const sign = off >= 0 ? '+' : '-';
			const absOff = Math.abs(off);
			const offH = p2(Math.floor(absOff / 60));
			const offM = p2(absOff % 60);
			return (
				p2(this.getHours()) +
				':' +
				p2(this.getMinutes()) +
				':' +
				p2(this.getSeconds()) +
				' GMT' +
				sign +
				offH +
				offM +
				(off === 0 ? ' (Coordinated Universal Time)' : '')
			);
		});
		def0('toString', function () {
			const t = this.getTime();
			if (t !== t) return 'Invalid Date';
			return this.toDateString() + ' ' + this.toTimeString();
		});
		def0('toJSON', function () {
			return this.toJSON();
		});
		def0('getUTCFullYear', function () {
			return this.getUTCFullYear();
		});
		def0('getUTCMonth', function () {
			return this.getUTCMonth();
		});
		def0('getUTCDate', function () {
			return this.getUTCDate();
		});
		def0('getUTCDay', function () {
			return this.getUTCDay();
		});
		def0('getUTCHours', function () {
			return this.getUTCHours();
		});
		def0('getUTCMinutes', function () {
			return this.getUTCMinutes();
		});
		def0('getUTCSeconds', function () {
			return this.getUTCSeconds();
		});
		def0('getUTCMilliseconds', function () {
			return this.getUTCMilliseconds();
		});
		def0('setTime', function (v) {
			return this.setTime(v);
		});
		def0('setDate', function (a) {
			return this.setDate(a);
		});
		def0('setMilliseconds', function (a) {
			return this.setMilliseconds(a);
		});
		def0('setUTCDate', function (a) {
			return this.setUTCDate(a);
		});
		def0('setUTCMilliseconds', function (a) {
			return this.setUTCMilliseconds(a);
		});
		def0('setMonth', function (a, b) {
			return arguments.length < 2 ? this.setMonth(a) : this.setMonth(a, b);
		});
		def0('setUTCMonth', function (a, b) {
			return arguments.length < 2
				? this.setUTCMonth(a)
				: this.setUTCMonth(a, b);
		});
		def0('setSeconds', function (a, b) {
			return arguments.length < 2 ? this.setSeconds(a) : this.setSeconds(a, b);
		});
		def0('setUTCSeconds', function (a, b) {
			return arguments.length < 2
				? this.setUTCSeconds(a)
				: this.setUTCSeconds(a, b);
		});
		def0('setFullYear', function (a, b, c) {
			if (arguments.length === 1) return this.setFullYear(a);
			if (arguments.length === 2) return this.setFullYear(a, b);
			return this.setFullYear(a, b, c);
		});
		def0('setUTCFullYear', function (a, b, c) {
			if (arguments.length === 1) return this.setUTCFullYear(a);
			if (arguments.length === 2) return this.setUTCFullYear(a, b);
			return this.setUTCFullYear(a, b, c);
		});
		def0('setMinutes', function (a, b, c) {
			if (arguments.length === 1) return this.setMinutes(a);
			if (arguments.length === 2) return this.setMinutes(a, b);
			return this.setMinutes(a, b, c);
		});
		def0('setUTCMinutes', function (a, b, c) {
			if (arguments.length === 1) return this.setUTCMinutes(a);
			if (arguments.length === 2) return this.setUTCMinutes(a, b);
			return this.setUTCMinutes(a, b, c);
		});
		def0('setHours', function (a, b, c, d) {
			if (arguments.length === 1) return this.setHours(a);
			if (arguments.length === 2) return this.setHours(a, b);
			if (arguments.length === 3) return this.setHours(a, b, c);
			return this.setHours(a, b, c, d);
		});
		def0('setUTCHours', function (a, b, c, d) {
			if (arguments.length === 1) return this.setUTCHours(a);
			if (arguments.length === 2) return this.setUTCHours(a, b);
			if (arguments.length === 3) return this.setUTCHours(a, b, c);
			return this.setUTCHours(a, b, c, d);
		});
	}
	if (typeof String !== 'undefined' && String.prototype) {
		const stp = String.prototype;
		if (typeof stp.replace !== 'function') {
			stp.replace = function (search, repl) {
				return String(this).replace(search, repl);
			};
		}
		if (typeof stp.slice !== 'function') {
			stp.slice = function (start, end) {
				return String(this).slice(start, end);
			};
		}
		if (typeof stp.split !== 'function') {
			stp.split = function (sep, limit) {
				return String(this).split(sep, limit);
			};
		}
		if (typeof stp.indexOf !== 'function') {
			stp.indexOf = function (sub, pos) {
				return String(this).indexOf(sub, pos);
			};
		}
		if (typeof stp.charCodeAt !== 'function') {
			stp.charCodeAt = function (idx) {
				return String(this).charCodeAt(idx);
			};
		}
		if (typeof stp.toLowerCase !== 'function') {
			stp.toLowerCase = function () {
				return String(this).toLowerCase();
			};
		}
		if (typeof stp.toUpperCase !== 'function') {
			stp.toUpperCase = function () {
				return String(this).toUpperCase();
			};
		}
		if (typeof stp.toLocaleLowerCase !== 'function') {
			stp.toLocaleLowerCase = function () {
				return String(this).toLowerCase();
			};
		}
		if (typeof stp.toLocaleUpperCase !== 'function') {
			stp.toLocaleUpperCase = function () {
				return String(this).toUpperCase();
			};
		}
		if (typeof stp.trim !== 'function') {
			stp.trim = function () {
				return String(this).trim();
			};
		}
		if (typeof stp.trimStart !== 'function') {
			stp.trimStart = function () {
				return String(this).trimStart();
			};
		}
		if (typeof stp.trimEnd !== 'function') {
			stp.trimEnd = function () {
				return String(this).trimEnd();
			};
		}
		if (typeof stp.startsWith !== 'function') {
			stp.startsWith = function (search, pos) {
				return String(this).startsWith(search, pos);
			};
		}
		if (typeof stp.endsWith !== 'function') {
			stp.endsWith = function (search, end) {
				return String(this).endsWith(search, end);
			};
		}
		if (typeof stp.includes !== 'function') {
			stp.includes = function (search, pos) {
				return String(this).includes(search, pos);
			};
		}
		if (typeof stp.lastIndexOf !== 'function') {
			stp.lastIndexOf = function (search, pos) {
				return String(this).lastIndexOf(search, pos);
			};
		}
		if (typeof stp.substring !== 'function') {
			stp.substring = function (start, end) {
				return String(this).substring(start, end);
			};
		}
		if (typeof stp.substr !== 'function') {
			stp.substr = function (start, len) {
				return String(this).substr(start, len);
			};
		}
		if (typeof stp.replaceAll !== 'function') {
			stp.replaceAll = function (search, repl) {
				return String(this).replaceAll(search, repl);
			};
		}
		if (typeof stp.match !== 'function') {
			stp.match = function (re) {
				return String(this).match(re);
			};
		}
		if (typeof stp.search !== 'function') {
			stp.search = function (re) {
				return String(this).search(re);
			};
		}
		if (typeof stp.charAt !== 'function') {
			stp.charAt = function (idx) {
				return String(this).charAt(idx);
			};
		}
		if (typeof stp.codePointAt !== 'function') {
			stp.codePointAt = function (idx) {
				return String(this).codePointAt(idx);
			};
		}
		if (typeof stp.padStart !== 'function') {
			stp.padStart = function (len, fill) {
				return String(this).padStart(len, fill);
			};
		}
		if (typeof stp.padEnd !== 'function') {
			stp.padEnd = function (len, fill) {
				return String(this).padEnd(len, fill);
			};
		}
		if (typeof stp.repeat !== 'function') {
			stp.repeat = function (count) {
				return String(this).repeat(count);
			};
		}
		if (typeof stp.concat !== 'function') {
			stp.concat = function (...args) {
				let out = String(this);
				for (let i = 0; i < args.length; i++) out += String(args[i]);
				return out;
			};
		}
		if (typeof stp.at !== 'function') {
			stp.at = function (idx) {
				return String(this).at(idx);
			};
		}
	}
	if (typeof Object !== 'undefined' && Object.prototype) {
		const op = Object.prototype;
		if (typeof op.isPrototypeOf !== 'function') {
			Object.defineProperty(op, 'isPrototypeOf', {
				value: function (v) {
					if (
						v === null ||
						(typeof v !== 'object' && typeof v !== 'function')
					) {
						return false;
					}
					let p = Object.getPrototypeOf(v);
					while (p !== null && p !== undefined) {
						if (p === this) return true;
						p = Object.getPrototypeOf(p);
					}
					return false;
				},
				writable: true,
				enumerable: false,
				configurable: true,
			});
		}
	}
	if (typeof RegExp !== 'undefined' && RegExp.prototype) {
		const rp = RegExp.prototype;
		if (typeof rp.exec !== 'function') {
			rp.exec = function (str) {
				return this.exec(str);
			};
		}
		if (typeof rp.test !== 'function') {
			rp.test = function (str) {
				return this.test(str);
			};
		}
	}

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
	if (typeof Object.defineProperties !== 'function') {
		Object.defineProperties = function defineProperties(obj, props) {
			if (
				obj === null ||
				(typeof obj !== 'object' && typeof obj !== 'function')
			) {
				throw new TypeError('Object.defineProperties called on non-object');
			}
			if (props === null || props === undefined) {
				throw new TypeError('Cannot convert undefined or null to object');
			}
			const keys = Object.keys(props);
			for (let i = 0; i < keys.length; i++) {
				const k = keys[i];
				Object.defineProperty(obj, k, props[k]);
			}
			if (typeof Object.getOwnPropertySymbols === 'function') {
				const syms = Object.getOwnPropertySymbols(props);
				for (let i = 0; i < syms.length; i++) {
					const s = syms[i];
					const d = Object.getOwnPropertyDescriptor(props, s);
					if (d && d.enumerable) {
						Object.defineProperty(obj, s, props[s]);
					}
				}
			}
			return obj;
		};
	}
	if (typeof Object.getOwnPropertyDescriptors !== 'function') {
		Object.getOwnPropertyDescriptors = function (obj) {
			const out = {};
			if (obj === null || obj === undefined) return out;
			const names = Object.getOwnPropertyNames(obj);
			for (let i = 0; i < names.length; i++) {
				const k = names[i];
				const d = Object.getOwnPropertyDescriptor(obj, k);
				if (d !== undefined) out[k] = d;
			}
			return out;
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
	// Work around js2wasm CW_OBJ_IS_FROZEN checking tag_hi != TAG_HI_OBJ,
	// which wrongly marks arrays/functions/typed arrays as frozen/sealed.
	if (typeof Object.isFrozen === 'function' && Object.isFrozen([])) {
		Object.isFrozen = function isFrozen(v) {
			return !Object.isExtensible(v);
		};
	}
	if (typeof Object.isSealed === 'function' && Object.isSealed([])) {
		Object.isSealed = function isSealed(v) {
			return !Object.isExtensible(v);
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
	/* ---- Sync globalThis.Symbol well-known keys with js2wasm bare Symbol.* ---- */
	if (typeof g.Symbol !== 'function') {
		let symSeq = 0;
		g.Symbol = function Symbol(desc) {
			return `@@sym_${desc === undefined ? '' : String(desc)}_${++symSeq}`;
		};
	}
	// Bare Symbol.iterator / asyncIterator / hasInstance compile to "@@*" in js2wasm;
	// compartment-lowered scripts read __g.Symbol.iterator, so align them unconditionally.
	g.Symbol.iterator = Symbol.iterator;
	g.Symbol.asyncIterator = Symbol.asyncIterator;
	g.Symbol.hasInstance = Symbol.hasInstance;
	if (!g.Symbol.toStringTag) g.Symbol.toStringTag = '@@toStringTag';
	if (!g.Symbol.toPrimitive) g.Symbol.toPrimitive = '@@toPrimitive';
	if (!g.Symbol.species) g.Symbol.species = '@@species';
	if (!g.Symbol.isConcatSpreadable)
		g.Symbol.isConcatSpreadable = '@@isConcatSpreadable';
	if (!g.Symbol.unscopables) g.Symbol.unscopables = '@@unscopables';
	if (!g.Symbol.match) g.Symbol.match = '@@match';
	if (!g.Symbol.replace) g.Symbol.replace = '@@replace';
	if (!g.Symbol.search) g.Symbol.search = '@@search';
	if (!g.Symbol.split) g.Symbol.split = '@@split';

	// js2wasm's Object(sym) returns a plain object `{ "\x01prim": sym }` with
	// Object.prototype instead of Symbol.prototype, making
	// `Object(Symbol("symbol detection")) instanceof Symbol` evaluate to false.
	// That causes core-js `symbol-constructor-detection` (NATIVE_SYMBOL) to fail
	// and replace globalThis.Symbol / Symbol.for mid-load, breaking
	// `Symbol.for("react.forward_ref")` equality between React and react-is.
	if (
		typeof g.Symbol === 'function' &&
		!(Object(g.Symbol('symbol detection')) instanceof g.Symbol)
	) {
		try {
			Object.defineProperty(g.Symbol, Symbol.hasInstance, {
				value: function (inst) {
					if (inst && typeof inst === 'object') {
						if (typeof inst['\x01prim'] === 'symbol') return true;
						if (
							this &&
							this.prototype &&
							Object.prototype.isPrototypeOf.call(this.prototype, inst)
						) {
							return true;
						}
					}
					return false;
				},
				writable: false,
				enumerable: false,
				configurable: true,
			});
		} catch {
			// Native V8/Node already returns true for Object(sym) instanceof Symbol.
		}
	}

	/* ---- Standard [Symbol.iterator] polyfills for js2wasm ---- */
	const arrayIteratorProto = {
		next() {
			if (this._closed || this._idx >= this._arr.length) {
				this._closed = true;
				return { value: undefined, done: true };
			}
			const value = this._arr[this._idx++];
			return { value, done: false };
		},
		return() {
			this._closed = true;
			return { value: undefined, done: true };
		},
		[Symbol.iterator]() {
			return this;
		},
	};
	function makeArrayIterator(arr) {
		const it = Object.create(arrayIteratorProto);
		it._arr = arr;
		it._idx = 0;
		it._closed = false;
		return it;
	}
	if (typeof Array.prototype[Symbol.iterator] !== 'function') {
		Array.prototype[Symbol.iterator] = function () {
			return makeArrayIterator(this);
		};
	}
	if (typeof Array.prototype.values !== 'function') {
		Array.prototype.values = Array.prototype[Symbol.iterator];
	}
	const stringIteratorProto = {
		next() {
			const s = this._str;
			if (this._closed || this._idx >= s.length) {
				this._closed = true;
				return { value: undefined, done: true };
			}
			const c1 = s.charCodeAt(this._idx);
			let end = this._idx + 1;
			if (c1 >= 0xd800 && c1 <= 0xdbff && this._idx + 1 < s.length) {
				const c2 = s.charCodeAt(this._idx + 1);
				if (c2 >= 0xdc00 && c2 <= 0xdfff) end = this._idx + 2;
			}
			const value = s.slice(this._idx, end);
			this._idx = end;
			return { value, done: false };
		},
		return() {
			this._closed = true;
			return { value: undefined, done: true };
		},
		[Symbol.iterator]() {
			return this;
		},
	};
	if (typeof String.prototype[Symbol.iterator] !== 'function') {
		String.prototype[Symbol.iterator] = function () {
			const it = Object.create(stringIteratorProto);
			it._str = String(this);
			it._idx = 0;
			it._closed = false;
			return it;
		};
	}
	if (typeof Map.prototype[Symbol.iterator] !== 'function') {
		Map.prototype[Symbol.iterator] = function () {
			const pairs = [];
			this.forEach((v, k) => pairs.push([k, v]));
			return makeArrayIterator(pairs);
		};
	}
	if (typeof Set.prototype[Symbol.iterator] !== 'function') {
		Set.prototype[Symbol.iterator] = function () {
			const vals = [];
			this.forEach((v) => vals.push(v));
			return makeArrayIterator(vals);
		};
	}
	/* Polyfill BigInt and DataView-backed BigInt64Array / BigUint64Array when
	 * absent (js2wasm omits them, which breaks Emscripten HEAP64 / HEAPU64
	 * views such as SYSCALLS.writeStat in ___syscall_fstat64). Placed before
	 * the TypedArray loop below so both inherit [Symbol.iterator], .from, .of. */
	if (typeof g.BigInt === 'undefined') {
		/* js2wasm compiles bare BigInt(...) calls to native TAG_HI_BIGINT
		 * (compiler.rs:19158) even though globalThis.BigInt is unbound.
		 * Name this wrapper BigIntCtor so it does not shadow bare BigInt. */
		const hasNativeBareBigInt = (() => {
			try {
				return typeof BigInt(0) === 'bigint';
			} catch {
				return false;
			}
		})();
		const BigIntCtor = function BigIntCtor(v) {
			if (typeof v === 'bigint') return v;
			if (typeof v === 'boolean') {
				return hasNativeBareBigInt ? BigInt(v ? 1 : 0) : v ? 1 : 0;
			}
			if (typeof v === 'number') {
				if (!Number.isFinite(v)) {
					throw new RangeError(
						`The number ${v} cannot be converted to a BigInt because it is not an integer`,
					);
				}
				return hasNativeBareBigInt ? BigInt(Math.trunc(v)) : Math.trunc(v);
			}
			if (hasNativeBareBigInt) return BigInt(v);
			const n = Number(v);
			return Number.isFinite(n) ? Math.trunc(n) : 0;
		};
		try {
			Object.defineProperty(BigIntCtor, 'name', {
				value: 'BigInt',
				configurable: true,
			});
		} catch {}
		g.BigInt = BigIntCtor;
		g.BigInt.asIntN = function asIntN(bits, v) {
			const nb = Math.trunc(Number(bits));
			if (hasNativeBareBigInt) {
				const bi = typeof v === 'bigint' ? v : BigIntCtor(v);
				if (!Number.isFinite(nb) || nb <= 0) return BigIntCtor(0);
				const one = BigIntCtor(1);
				const mod = one << BigIntCtor(nb);
				const u = ((bi % mod) + mod) % mod;
				return u >= mod >> one ? u - mod : u;
			}
			const n = Number(v);
			if (nb === 32) return n | 0;
			return Math.trunc(n);
		};
		g.BigInt.asUintN = function asUintN(bits, v) {
			const nb = Math.trunc(Number(bits));
			if (hasNativeBareBigInt) {
				const bi = typeof v === 'bigint' ? v : BigIntCtor(v);
				if (!Number.isFinite(nb) || nb <= 0) return BigIntCtor(0);
				const mod = BigIntCtor(1) << BigIntCtor(nb);
				return ((bi % mod) + mod) % mod;
			}
			const n = Number(v);
			if (nb === 32) return n >>> 0;
			return Math.trunc(n);
		};
	}
	/* Polyfill DataView.prototype.{get,set}Big{Int,Uint}64 when absent
	 * (js2wasm omits them, breaking @noble/hashes SHA-1/SHA-2 and other
	 * 64-bit binary encoders). */
	if (typeof DataView === 'function' && DataView.prototype) {
		const dvProto = DataView.prototype;
		const dvUseBigInt =
			typeof g.BigInt === 'function' && typeof g.BigInt(0) === 'bigint';
		const DV_BI_32 = dvUseBigInt ? g.BigInt(32) : 32;
		const DV_BI_MASK32 = dvUseBigInt ? g.BigInt(4294967295) : 0xffffffff;
		const DV_BI_2P32 = dvUseBigInt ? g.BigInt(4294967296) : 4294967296;
		const dvToOffset = (dv, byteOffset) => {
			if (
				typeof dv !== 'object' ||
				dv === null ||
				typeof dv.byteLength !== 'number'
			) {
				throw new TypeError(
					'Method DataView.prototype called on incompatible receiver',
				);
			}
			const n = byteOffset === undefined ? 0 : Number(byteOffset);
			const off = Number.isNaN(n) ? 0 : Math.trunc(n);
			if (!Number.isFinite(off) || off < 0 || off + 8 > dv.byteLength) {
				throw new RangeError('Offset is outside the bounds of the DataView');
			}
			return off === 0 ? 0 : off;
		};
		const dvToBigInt = (value) => {
			if (typeof value === 'bigint') return value;
			if (!dvUseBigInt) return value;
			let v = value;
			if (typeof v === 'object' && v !== null) {
				if (typeof v.valueOf === 'function') v = v.valueOf();
				if (
					typeof v === 'object' &&
					v !== null &&
					typeof v.toString === 'function'
				) {
					v = v.toString();
				}
			}
			if (typeof v === 'bigint') return v;
			if (typeof v === 'boolean') return g.BigInt(v ? 1 : 0);
			if (typeof v === 'string') return g.BigInt(v);
			throw new TypeError(
				`Cannot convert ${typeof v === 'symbol' ? 'a Symbol value' : String(v)} to a BigInt`,
			);
		};
		const dvRead64 = (dv, byteOffset, littleEndian, signed) => {
			const off = dvToOffset(dv, byteOffset);
			const le = Boolean(littleEndian);
			let hi;
			let lo;
			if (le) {
				lo = dv.getUint32(off, true);
				hi = signed ? dv.getInt32(off + 4, true) : dv.getUint32(off + 4, true);
			} else {
				hi = signed ? dv.getInt32(off, false) : dv.getUint32(off, false);
				lo = dv.getUint32(off + 4, false);
			}
			if (dvUseBigInt) {
				return g.BigInt(hi) * DV_BI_2P32 + g.BigInt(lo);
			}
			return hi * 4294967296 + lo;
		};
		const dvWrite64 = (dv, byteOffset, value, littleEndian) => {
			const off = dvToOffset(dv, byteOffset);
			const val = dvToBigInt(value);
			const le = Boolean(littleEndian);
			let lo = 0;
			let hi = 0;
			if (typeof val === 'bigint') {
				lo = Number(val & DV_BI_MASK32);
				hi = Number((val >> DV_BI_32) & DV_BI_MASK32);
			} else {
				const n = Number(val);
				if (Number.isFinite(n)) {
					const t = Math.trunc(n);
					const h = Math.floor(t / 4294967296);
					lo = (t - h * 4294967296) >>> 0;
					hi = h >>> 0;
				}
			}
			if (le) {
				dv.setUint32(off, lo, true);
				dv.setUint32(off + 4, hi, true);
			} else {
				dv.setUint32(off, hi, false);
				dv.setUint32(off + 4, lo, false);
			}
		};
		const defineDvMethod = (name, fn) => {
			if (typeof dvProto[name] !== 'function') {
				Object.defineProperty(dvProto, name, {
					value: fn,
					writable: true,
					enumerable: false,
					configurable: true,
				});
			}
		};
		defineDvMethod(
			'getBigInt64',
			function getBigInt64(byteOffset, littleEndian = false) {
				return dvRead64(this, byteOffset, littleEndian, true);
			},
		);
		defineDvMethod(
			'getBigUint64',
			function getBigUint64(byteOffset, littleEndian = false) {
				return dvRead64(this, byteOffset, littleEndian, false);
			},
		);
		defineDvMethod(
			'setBigInt64',
			function setBigInt64(byteOffset, value, littleEndian = false) {
				dvWrite64(this, byteOffset, value, littleEndian);
			},
		);
		defineDvMethod(
			'setBigUint64',
			function setBigUint64(byteOffset, value, littleEndian = false) {
				dvWrite64(this, byteOffset, value, littleEndian);
			},
		);
	}
	if (
		typeof g.BigInt64Array !== 'function' ||
		typeof g.BigUint64Array !== 'function'
	) {
		const useBigInt =
			typeof g.BigInt === 'function' && typeof g.BigInt(0) === 'bigint';
		const BI_32 = useBigInt ? g.BigInt(32) : 32;
		const BI_MASK32 = useBigInt ? g.BigInt(4294967295) : 0xffffffff;
		const BI_2P32 = useBigInt ? g.BigInt(4294967296) : 4294967296;
		const parseArrayIndex = (prop) => {
			if (typeof prop !== 'string' || prop.length === 0) return -1;
			const c0 = prop.charCodeAt(0);
			if (c0 < 48 || c0 > 57) return -1;
			const n = Number(prop);
			if (!Number.isInteger(n) || n < 0 || String(n) !== prop) return -1;
			return n;
		};
		const write64 = (view, off, val) => {
			let lo = 0;
			let hi = 0;
			if (typeof val === 'bigint') {
				lo = Number(val & BI_MASK32);
				hi = Number((val >> BI_32) & BI_MASK32);
			} else {
				const n = Number(val);
				if (Number.isFinite(n)) {
					const t = Math.trunc(n);
					const h = Math.floor(t / 4294967296);
					lo = (t - h * 4294967296) >>> 0;
					hi = h >>> 0;
				}
			}
			view.setUint32(off, lo, true);
			view.setUint32(off + 4, hi, true);
		};
		const makeBigIntTypedArray = (name, signed) => {
			const read64 = (view, off) => {
				const lo = view.getUint32(off, true);
				const hi = signed
					? view.getInt32(off + 4, true)
					: view.getUint32(off + 4, true);
				if (useBigInt) {
					return g.BigInt(hi) * BI_2P32 + g.BigInt(lo);
				}
				return hi * 4294967296 + lo;
			};
			function BigIntTypedArray(arg0, byteOffset, length) {
				if (!(this instanceof BigIntTypedArray)) {
					throw new TypeError(`Constructor ${name} requires 'new'`);
				}
				let buf;
				let off = 0;
				let len = 0;
				let initSrc = null;
				const isBuf =
					arg0 instanceof ArrayBuffer ||
					(typeof SharedArrayBuffer === 'function' &&
						arg0 instanceof SharedArrayBuffer);
				if (isBuf) {
					buf = arg0;
					off =
						byteOffset === undefined ? 0 : Math.floor(Number(byteOffset) || 0);
					if (off < 0 || off > buf.byteLength || off % 8 !== 0) {
						throw new RangeError(
							`start offset of ${name} should be a multiple of 8`,
						);
					}
					if (length === undefined) {
						if ((buf.byteLength - off) % 8 !== 0) {
							throw new RangeError(
								`byte length of ${name} should be a multiple of 8`,
							);
						}
						len = (buf.byteLength - off) / 8;
					} else {
						len = Math.floor(Number(length) || 0);
						if (len < 0 || off + len * 8 > buf.byteLength) {
							throw new RangeError(`Invalid typed array length: ${length}`);
						}
					}
				} else if (arg0 != null && typeof arg0 === 'object') {
					if (typeof arg0.length === 'number') {
						initSrc = arg0;
						len = Math.max(0, Math.floor(arg0.length || 0));
					} else if (typeof arg0[Symbol.iterator] === 'function') {
						initSrc = [];
						for (const v of arg0) initSrc.push(v);
						len = initSrc.length;
					}
					buf = new ArrayBuffer(len * 8);
				} else {
					len = Math.max(0, Math.floor(Number(arg0) || 0));
					buf = new ArrayBuffer(len * 8);
				}
				const byteLen = len * 8;
				const view = new DataView(buf, off, byteLen);
				if (initSrc !== null) {
					for (let i = 0; i < len; i++) {
						write64(view, i * 8, initSrc[i]);
					}
				}
				this.buffer = buf;
				this.byteOffset = off;
				this.byteLength = byteLen;
				this.length = len;
				return new Proxy(this, {
					get(target, prop, receiver) {
						const idx = parseArrayIndex(prop);
						if (idx !== -1) {
							if (idx >= len) return undefined;
							return read64(view, idx * 8);
						}
						return Reflect.get(target, prop, receiver);
					},
					set(target, prop, value) {
						const idx = parseArrayIndex(prop);
						if (idx !== -1) {
							if (idx < len) {
								write64(view, idx * 8, value);
							}
							return true;
						}
						target[prop] = value;
						return true;
					},
					has(target, prop) {
						const idx = parseArrayIndex(prop);
						if (idx !== -1) return idx < len;
						return prop in target;
					},
				});
			}
			BigIntTypedArray.BYTES_PER_ELEMENT = 8;
			BigIntTypedArray.prototype.BYTES_PER_ELEMENT = 8;
			if (typeof Symbol === 'function' && Symbol.toStringTag) {
				BigIntTypedArray.prototype[Symbol.toStringTag] = name;
			}
			BigIntTypedArray.prototype.subarray = function subarray(begin, end) {
				const len = this.length;
				let start = begin === undefined ? 0 : Math.trunc(Number(begin) || 0);
				let finish = end === undefined ? len : Math.trunc(Number(end) || 0);
				if (start < 0) start = Math.max(len + start, 0);
				else start = Math.min(start, len);
				if (finish < 0) finish = Math.max(len + finish, 0);
				else finish = Math.min(finish, len);
				const newLen = Math.max(finish - start, 0);
				return new BigIntTypedArray(
					this.buffer,
					this.byteOffset + start * 8,
					newLen,
				);
			};
			BigIntTypedArray.prototype.slice = function slice(begin, end) {
				const sub = this.subarray(begin, end);
				const out = new BigIntTypedArray(sub.length);
				out.set(sub, 0);
				return out;
			};
			BigIntTypedArray.prototype.set = function set(src, offset) {
				const off = offset === undefined ? 0 : Math.floor(Number(offset) || 0);
				if (off < 0) {
					throw new RangeError('offset is out of bounds');
				}
				const srcLen = src
					? Math.max(0, Math.floor(Number(src.length) || 0))
					: 0;
				if (off + srcLen > this.length) {
					throw new RangeError('offset is out of bounds');
				}
				if (src && src.buffer === this.buffer && src.BYTES_PER_ELEMENT === 8) {
					new Uint8Array(
						this.buffer,
						this.byteOffset + off * 8,
						srcLen * 8,
					).set(new Uint8Array(src.buffer, src.byteOffset, srcLen * 8));
					return;
				}
				for (let i = 0; i < srcLen; i++) {
					this[off + i] = src[i];
				}
			};
			BigIntTypedArray.prototype.fill = function fill(value, start, end) {
				const len = this.length;
				let s = start === undefined ? 0 : Math.trunc(Number(start) || 0);
				let e = end === undefined ? len : Math.trunc(Number(end) || 0);
				if (s < 0) s = Math.max(len + s, 0);
				else s = Math.min(s, len);
				if (e < 0) e = Math.max(len + e, 0);
				else e = Math.min(e, len);
				for (let i = s; i < e; i++) {
					this[i] = value;
				}
				return this;
			};
			try {
				Object.defineProperty(BigIntTypedArray, 'name', {
					value: name,
					writable: false,
					enumerable: false,
					configurable: true,
				});
			} catch {}
			return BigIntTypedArray;
		};
		if (typeof g.BigInt64Array !== 'function') {
			g.BigInt64Array = makeBigIntTypedArray('BigInt64Array', true);
		}
		if (typeof g.BigUint64Array !== 'function') {
			g.BigUint64Array = makeBigIntTypedArray('BigUint64Array', false);
		}
		if (typeof ArrayBuffer.isView === 'function') {
			const origIsView = ArrayBuffer.isView;
			ArrayBuffer.isView = function isView(arg) {
				if (origIsView.call(ArrayBuffer, arg)) return true;
				return (
					(typeof g.BigInt64Array === 'function' &&
						arg instanceof g.BigInt64Array) ||
					(typeof g.BigUint64Array === 'function' &&
						arg instanceof g.BigUint64Array)
				);
			};
		}
	}
	for (const Ctor of [
		typeof Int8Array === 'function' ? Int8Array : null,
		typeof Uint8Array === 'function' ? Uint8Array : null,
		typeof Uint8ClampedArray === 'function' ? Uint8ClampedArray : null,
		typeof Int16Array === 'function' ? Int16Array : null,
		typeof Uint16Array === 'function' ? Uint16Array : null,
		typeof Int32Array === 'function' ? Int32Array : null,
		typeof Uint32Array === 'function' ? Uint32Array : null,
		typeof Float32Array === 'function' ? Float32Array : null,
		typeof Float64Array === 'function' ? Float64Array : null,
		typeof BigInt64Array === 'function' ? BigInt64Array : null,
		typeof BigUint64Array === 'function' ? BigUint64Array : null,
	]) {
		if (!Ctor) continue;
		if (
			Ctor.prototype &&
			typeof Ctor.prototype[Symbol.iterator] !== 'function'
		) {
			Ctor.prototype[Symbol.iterator] = function () {
				return makeArrayIterator(this);
			};
		}
		if (typeof Ctor.from !== 'function') {
			Ctor.from = function (source, mapFn, thisArg) {
				if (source == null) {
					throw new TypeError('Cannot convert undefined or null to object');
				}
				const Target = typeof this === 'function' ? this : Ctor;
				const hasMap = mapFn !== undefined;
				if (hasMap && typeof mapFn !== 'function') {
					throw new TypeError(`${mapFn} is not a function`);
				}
				let items;
				if (typeof source[Symbol.iterator] === 'function') {
					items = [];
					for (const v of source) {
						items.push(v);
					}
				} else if (typeof source === 'string') {
					items = [];
					for (let i = 0; i < source.length; i++) {
						items.push(source[i]);
					}
				} else {
					const len = Math.max(0, Math.floor(Number(source.length) || 0));
					items = new Array(len);
					for (let i = 0; i < len; i++) {
						items[i] = source[i];
					}
				}
				const out = new Target(items.length);
				for (let i = 0; i < items.length; i++) {
					out[i] = hasMap ? mapFn.call(thisArg, items[i], i) : items[i];
				}
				return out;
			};
		}
		if (typeof Ctor.of !== 'function') {
			Ctor.of = function (...items) {
				const Target = typeof this === 'function' ? this : Ctor;
				const out = new Target(items.length);
				for (let i = 0; i < items.length; i++) {
					out[i] = items[i];
				}
				return out;
			};
		}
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
	// Avoid JSON.stringify here: ES ToJSON invokes GetV(val, "toJSON"), which trips
	// strict Proxy validator traps on objects passed to console.* (e.g. Prebid).
	const safeFormatArg = (v, depth, seen) => {
		if (v === null) return 'null';
		const t = typeof v;
		if (t === 'string') return depth === 0 ? v : JSON.stringify(v);
		if (t === 'number' || t === 'boolean' || t === 'bigint' || t === 'symbol') {
			return String(v);
		}
		if (t === 'undefined') return 'undefined';
		if (t === 'function') return `[Function: ${v.name || 'anonymous'}]`;
		if (v instanceof Error) return v.stack || `${v.name}: ${v.message}`;
		if (depth >= 4) return Array.isArray(v) ? '[Array]' : '[Object]';
		if (seen.has(v)) return '[Circular]';
		seen.add(v);
		try {
			if (Array.isArray(v)) {
				const max = 64;
				const parts = [];
				for (let i = 0; i < v.length && i < max; i++) {
					try {
						parts.push(safeFormatArg(v[i], depth + 1, seen));
					} catch {
						parts.push('[Unreadable]');
					}
				}
				if (v.length > max) parts.push(`... +${v.length - max} more`);
				return `[${parts.join(',')}]`;
			}
			let keys;
			try {
				keys = Object.keys(v);
			} catch {
				return String(v);
			}
			const max = 32;
			const parts = [];
			for (let i = 0; i < keys.length && i < max; i++) {
				const k = keys[i];
				let val;
				try {
					val = safeFormatArg(v[k], depth + 1, seen);
				} catch {
					val = '[Unreadable]';
				}
				parts.push(`${JSON.stringify(k)}:${val}`);
			}
			if (keys.length > max) parts.push(`"...":+${keys.length - max} more`);
			return `{${parts.join(',')}}`;
		} finally {
			seen.delete(v);
		}
	};
	const fmt = (args) =>
		args
			.map((a) => {
				try {
					return safeFormatArg(a, 0, new WeakSet());
				} catch {
					try {
						return String(a);
					} catch {
						return '[Unserializable]';
					}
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
	let activeTimerId = 0;
	let activeTimerEntry = null;
	const formatActiveTimerInfo = () => {
		if (!activeTimerEntry) return '';
		const fn = activeTimerEntry.fn;
		const fnName = fn && fn.name ? fn.name : '';
		return (
			'id=' +
			activeTimerId +
			' ms=' +
			activeTimerEntry.ms +
			' name=' +
			fnName +
			' argc=' +
			activeTimerEntry.args.length +
			' fn=' +
			String(fn).slice(0, 180)
		);
	};
	Object.defineProperty(g, '__rw_active_timer_info', {
		configurable: true,
		enumerable: false,
		get: formatActiveTimerInfo,
	});
	g.__rw_disarm_timer = (id) => {
		timerCbs.delete(id);
	};
	// Distinct wrapper name avoids recursive resolution against g.__rw_gc_if_needed.
	g.__rw_request_gc = (mb) => __rw_gc_if_needed(mb);
	g.__rw_on_timer = (id) => {
		const entry = timerCbs.get(id);
		if (!entry) return;
		if (!entry.repeat) {
			timerCbs.delete(id);
		}
		const t0 = __rw_now_ms();
		activeTimerId = id;
		activeTimerEntry = entry;
		try {
			entry.fn(...entry.args);
		} catch (err) {
			const dtErr = __rw_now_ms() - t0;
			const errText =
				err && err.stack
					? err.stack
					: err && (err.name || err.message)
						? (err.name || 'Error') + ': ' + (err.message || '')
						: String(err);
			__rw_log(
				3,
				`[timer] ${formatActiveTimerInfo()} dt=${dtErr}ms err=${errText}`,
			);
		}
		if (entry.repeat && timerCbs.has(id)) {
			__rw_set_timer(id, entry.ms, true);
		}
		const dt = __rw_now_ms() - t0;
		if (dt > 1000) {
			__rw_log(2, `[timer-slow] ${formatActiveTimerInfo()} took ${dt}ms`);
		}
	};
	g.setTimeout = (fn, delay = 0, ...args) => {
		const id = nextTimerId++;
		const ms = Math.max(0, Number(delay) || 0);
		const cb = typeof fn === 'function' ? fn : () => {};
		timerCbs.set(id, { fn: cb, args, repeat: false, ms: 0 });
		__rw_set_timer(id, ms, false);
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
		timerCbs.set(id, { fn: cb, args, repeat: true, ms });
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
			if (typeof g.__rw_call_n === 'function') {
				try {
					const fast = g.__rw_call_n('__rw_random_uuid', []);
					if (typeof fast === 'string' && fast.length === 36) return fast;
				} catch {}
			}
			const b = new Uint8Array(16);
			fillRandomBytes(b);
			b[6] = (b[6] & 0x0f) | 0x40;
			b[8] = (b[8] & 0x3f) | 0x80;
			const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
			return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
		},
	};

	/* ---- Base64 (native C11 rw_webapi.c hook with JS fallback) ---- */
	const B64 =
		'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
	const hasNativeB64 = typeof g.__rw_call_n === 'function';
	g.btoa = (str) => {
		const s = String(str);
		if (hasNativeB64) {
			try {
				const fast = g.__rw_call_n('__rw_btoa', [s]);
				if (typeof fast === 'string') return fast;
			} catch {}
		}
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
		const s = String(str);
		if (hasNativeB64) {
			try {
				const fast = g.__rw_call_n('__rw_atob', [s]);
				if (typeof fast === 'string') return fast;
			} catch {}
		}
		const clean = s.replace(/[\t\n\f\r ]+/g, '');
		let out = '';
		for (let i = 0; i < clean.length; i += 4) {
			const a = B64.indexOf(clean[i]);
			const b = B64.indexOf(clean[i + 1]);
			const c = clean[i + 2] === '=' ? -1 : B64.indexOf(clean[i + 2]);
			const d = clean[i + 3] === '=' ? -1 : B64.indexOf(clean[i + 3]);
			const n =
				(a << 18) | (b << 12) | ((c > 0 ? c : 0) << 6) | (d > 0 ? d : 0);
			out += String.fromCharCode((n >> 16) & 255);
			if (c >= 0) out += String.fromCharCode((n >> 8) & 255);
			if (d >= 0) out += String.fromCharCode(n & 255);
		}
		return out;
	};
	/* Expose native ScopedCSS (sr_style.c) & compartmentLowerer hooks when host provides __rw_call_n. */
	if (typeof g.__rw_call_n === 'function') {
		g.__rw_css_parse_stats = (css) => {
			try {
				return g.__rw_call_n('__rw_css_parse_stats', [String(css ?? '')]);
			} catch {
				return null;
			}
		};
		g.__rw_compartment_lower = (src, url) => {
			try {
				return g.__rw_call_n('__rw_compartment_lower', [
					String(src ?? ''),
					String(url ?? ''),
				]);
			} catch {
				return null;
			}
		};
		/* Leave bulk-binary wrappers (__rw_vdom_tokenize_html, __rw_vdom_lz4_*,
		 * __rw_scoped_css_scope) unregistered until migrated off JSON/Base64
		 * __rw_call_n onto direct staged-bytes transfer: Discord's 300+ CSS/HTML
		 * payloads churn js2wasm's non-GC linear heap and hit the 10G cgroup limit. */
		g.__rw_scoped_css_eval_media = (
			query,
			width,
			height,
			dpr,
			darkMode,
			reducedMotion,
			pointerCoarse,
			hoverNone,
		) => {
			try {
				return g.__rw_call_n('__rw_scoped_css_eval_media', [
					String(query ?? ''),
					Number(width ?? 1280),
					Number(height ?? 720),
					Number(dpr ?? 1),
					darkMode ? 1 : 0,
					reducedMotion ? 1 : 0,
					pointerCoarse ? 1 : 0,
					hoverNone ? 1 : 0,
				]);
			} catch {
				return null;
			}
		};
	}

	/* ---- UTF-8 TextEncoder / TextDecoder ---- */
	let hasNativeUtf8Encode = false;
	try {
		const probe = __rw_utf8_encode('a');
		hasNativeUtf8Encode = Boolean(
			probe && probe.length === 1 && probe[0] === 97,
		);
	} catch {
		hasNativeUtf8Encode = false;
	}
	function encodeUtf8(s) {
		const len = s.length;
		if (len === 0) return new Uint8Array(0);
		if (hasNativeUtf8Encode) {
			const fast = __rw_utf8_encode(s);
			if (fast) return fast;
		}
		let out = new Uint8Array(len);
		let i = 0;
		for (; i < len; i++) {
			const c = s.charCodeAt(i);
			if (c >= 0x80) break;
			out[i] = c;
		}
		if (i === len) return out;
		let pos = i;
		let cap = len + Math.min(len >> 2, 65536) + 64;
		if (cap < pos + 4) cap = pos + 64;
		let grown = new Uint8Array(cap);
		grown.set(out.subarray(0, pos));
		out = grown;
		for (; i < len; i++) {
			let c = s.charCodeAt(i);
			if (c < 0x80) {
				if (pos >= cap) {
					cap = cap + (cap >> 1) + 64;
					const next = new Uint8Array(cap);
					next.set(out);
					out = next;
				}
				out[pos++] = c;
				continue;
			}
			if (pos + 4 > cap) {
				cap = Math.max(cap + (cap >> 1) + 64, pos + 4);
				const next = new Uint8Array(cap);
				next.set(out.subarray(0, pos));
				out = next;
			}
			if (c < 0x800) {
				out[pos++] = 0xc0 | (c >> 6);
				out[pos++] = 0x80 | (c & 0x3f);
			} else if (c >= 0xd800 && c <= 0xdbff) {
				if (i + 1 < len) {
					const d = s.charCodeAt(i + 1);
					if (d >= 0xdc00 && d <= 0xdfff) {
						c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
						i++;
						out[pos++] = 0xf0 | (c >> 18);
						out[pos++] = 0x80 | ((c >> 12) & 0x3f);
						out[pos++] = 0x80 | ((c >> 6) & 0x3f);
						out[pos++] = 0x80 | (c & 0x3f);
						continue;
					}
				}
				out[pos++] = 0xef;
				out[pos++] = 0xbf;
				out[pos++] = 0xbd;
			} else if (c >= 0xdc00 && c <= 0xdfff) {
				out[pos++] = 0xef;
				out[pos++] = 0xbf;
				out[pos++] = 0xbd;
			} else {
				out[pos++] = 0xe0 | (c >> 12);
				out[pos++] = 0x80 | ((c >> 6) & 0x3f);
				out[pos++] = 0x80 | (c & 0x3f);
			}
		}
		return pos === cap ? out : out.subarray(0, pos);
	}
	g.TextEncoder = class TextEncoder {
		constructor() {
			this.encoding = 'utf-8';
		}
		encode(input = '') {
			const s = input === undefined ? '' : String(input);
			const u8 = encodeUtf8(s);
			return u8.byteOffset === 0 && u8.buffer.byteLength === u8.byteLength
				? u8
				: u8.slice();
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
		if (
			norm === 'utf-16le' ||
			norm === 'utf-16' ||
			norm === 'ucs-2' ||
			norm === 'unicode' ||
			norm === 'csunicode' ||
			norm === 'iso-10646-ucs-2'
		) {
			return 'utf-16le';
		}
		if (norm === 'utf-16be') {
			return 'utf-16be';
		}
		return null;
	}
	let hasNativeUtf8Decode = false;
	try {
		hasNativeUtf8Decode = __rw_utf8_decode(new Uint8Array(0), 0) === '';
	} catch {
		hasNativeUtf8Decode = false;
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
			if (this.encoding === 'utf-16le' || this.encoding === 'utf-16be') {
				const isLE = this.encoding === 'utf-16le';
				let i = 0;
				if (!this.ignoreBOM && u8.length >= 2) {
					if (isLE && u8[0] === 0xff && u8[1] === 0xfe) i = 2;
					else if (!isLE && u8[0] === 0xfe && u8[1] === 0xff) i = 2;
				}
				const end = u8.length - ((u8.length - i) & 1);
				let out16 = '';
				for (; i < end; i += 2) {
					const cu = isLE ? u8[i] | (u8[i + 1] << 8) : (u8[i] << 8) | u8[i + 1];
					out16 += String.fromCharCode(cu);
				}
				if (i < u8.length) {
					if (this.fatal) {
						throw new TypeError(
							`The encoded data was not valid for encoding ${this.encoding}`,
						);
					}
					out16 += '\ufffd';
				}
				return out16;
			}
			if (hasNativeUtf8Decode) {
				const flags = (this.ignoreBOM ? 1 : 0) | (this.fatal ? 2 : 0);
				const fast = __rw_utf8_decode(u8, flags);
				if (fast === null) {
					throw new TypeError(
						'The encoded data was not valid for encoding utf-8',
					);
				}
				if (typeof fast === 'string') return fast;
			}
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
				return 0xfffd;
			};
			// Batch code units into chunks so js2wasm does not allocate an
			// intermediate string per byte on large HTML/SVG tokens.
			const CHUNK = 1024;
			const codes = [];
			let parts = null;
			const flushCodes = () => {
				if (codes.length === 0) return;
				const s = String.fromCharCode.apply(null, codes);
				codes.length = 0;
				if (parts === null) {
					parts = [s];
				} else {
					parts.push(s);
				}
			};
			while (i < u8.length) {
				const b0 = u8[i++];
				if (b0 < 0x80) {
					codes.push(b0);
				} else if (b0 >= 0xc2 && b0 <= 0xdf) {
					if (i >= u8.length || (u8[i] & 0xc0) !== 0x80) {
						codes.push(fail());
					} else {
						const b1 = u8[i++];
						codes.push(((b0 & 0x1f) << 6) | (b1 & 0x3f));
					}
				} else if (b0 >= 0xe0 && b0 <= 0xef) {
					if (i + 1 >= u8.length) {
						codes.push(fail());
					} else {
						const b1 = u8[i];
						const b2 = u8[i + 1];
						const minB1 = b0 === 0xe0 ? 0xa0 : 0x80;
						const maxB1 = b0 === 0xed ? 0x9f : 0xbf;
						if (b1 < minB1 || b1 > maxB1 || (b2 & 0xc0) !== 0x80) {
							codes.push(fail());
						} else {
							i += 2;
							codes.push(
								((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f),
							);
						}
					}
				} else if (b0 >= 0xf0 && b0 <= 0xf4) {
					if (i + 2 >= u8.length) {
						codes.push(fail());
					} else {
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
							codes.push(fail());
						} else {
							i += 3;
							const cp =
								((b0 & 0x07) << 18) |
								((b1 & 0x3f) << 12) |
								((b2 & 0x3f) << 6) |
								(b3 & 0x3f);
							const off = cp - 0x10000;
							codes.push(0xd800 + (off >> 10), 0xdc00 + (off & 0x3ff));
						}
					}
				} else {
					codes.push(fail());
				}
				if (codes.length >= CHUNK) {
					flushCodes();
				}
			}
			if (parts === null) {
				return codes.length === 0 ? '' : String.fromCharCode.apply(null, codes);
			}
			flushCodes();
			return parts.join('');
		}
	};

	/* ---- DOMException / AbortController ---- */
	if (typeof g.DOMException !== 'function') {
		g.DOMException = class DOMException extends Error {
			constructor(message = '', name = 'Error') {
				const msg = message === undefined ? '' : String(message);
				super(msg);
				this.name = name === undefined ? 'Error' : String(name);
				if (this.message === undefined) this.message = msg;
				if (!('stack' in this)) {
					try {
						const _e = new Error(msg);
						_e.name = 'DOMException';
						this.stack =
							typeof _e.stack === 'string' ? _e.stack : 'DOMException: ' + msg;
					} catch (_err) {
						this.stack = 'DOMException: ' + msg;
					}
				}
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

	/* ---- Expose URI and global numeric helpers on globalThis for interp.rs and dynamic reads ---- */
	if (typeof g.Proxy !== 'function') {
		g.Proxy = function (target, handler) {
			return new Proxy(target, handler);
		};
		g.Proxy.revocable = function (target, handler) {
			return { proxy: new Proxy(target, handler), revoke: function () {} };
		};
	}
	if (typeof g.encodeURI !== 'function') {
		g.encodeURI = function (str) {
			return encodeURI(str);
		};
	}
	if (typeof g.decodeURI !== 'function') {
		g.decodeURI = function (str) {
			return decodeURI(str);
		};
	}
	if (typeof g.encodeURIComponent !== 'function') {
		g.encodeURIComponent = function (str) {
			return encodeURIComponent(str);
		};
	}
	if (typeof g.decodeURIComponent !== 'function') {
		g.decodeURIComponent = function (str) {
			return decodeURIComponent(str);
		};
	}
	if (typeof g.isNaN !== 'function') {
		g.isNaN = function (v) {
			return isNaN(v);
		};
	}
	if (typeof g.isFinite !== 'function') {
		g.isFinite = function (v) {
			return isFinite(v);
		};
	}
	if (typeof g.parseInt !== 'function') {
		g.parseInt = function (s, r) {
			return r === undefined ? parseInt(s) : parseInt(s, r);
		};
	}
	if (typeof g.parseFloat !== 'function') {
		g.parseFloat = function (s) {
			return parseFloat(s);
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

	/* ---- Native C11 RFC 3986 URI codec fast paths with JS fallback ---- */
	if (typeof g.__rw_call_n === 'function') {
		const prevEncComp = g.encodeURIComponent;
		const prevDecComp = g.decodeURIComponent;
		const prevEncURI = g.encodeURI;
		const prevDecURI = g.decodeURI;
		g.encodeURIComponent = function encodeURIComponent(str) {
			const s = String(str);
			try {
				const fast = g.__rw_call_n('__rw_uri_encode', [s, 1]);
				if (typeof fast === 'string') return fast;
			} catch {}
			if (typeof prevEncComp === 'function') return prevEncComp(s);
			return s;
		};
		g.decodeURIComponent = function decodeURIComponent(str) {
			const s = String(str);
			try {
				const fast = g.__rw_call_n('__rw_uri_decode', [s, 1]);
				if (typeof fast === 'string') return fast;
			} catch {}
			if (typeof prevDecComp === 'function') return prevDecComp(s);
			throw new URIError('URI malformed');
		};
		g.encodeURI = function encodeURI(str) {
			const s = String(str);
			try {
				const fast = g.__rw_call_n('__rw_uri_encode', [s, 0]);
				if (typeof fast === 'string') return fast;
			} catch {}
			if (typeof prevEncURI === 'function') return prevEncURI(s);
			return s;
		};
		g.decodeURI = function decodeURI(str) {
			const s = String(str);
			try {
				const fast = g.__rw_call_n('__rw_uri_decode', [s, 0]);
				if (typeof fast === 'string') return fast;
			} catch {}
			if (typeof prevDecURI === 'function') return prevDecURI(s);
			throw new URIError('URI malformed');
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
		get size() {
			return this._e.length;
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
		sort() {
			// WHATWG URL Standard requires stable sort by UTF-16 code unit order of name.
			this._e.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
			this._syncUrl();
		}
		[Symbol.iterator]() {
			return this._e[Symbol.iterator]();
		}
		forEach(fn, thisArg) {
			let i = 0;
			while (i < this._e.length) {
				const prev = this._e;
				const pair = prev[i];
				fn.call(thisArg, pair[1], pair[0], this);
				if (this._e === prev) {
					i++;
				} else {
					const cur = this._e.indexOf(pair);
					if (cur >= 0) {
						i = cur + 1;
					} else {
						let next = -1;
						for (let j = i + 1; j < prev.length; j++) {
							const idx = this._e.indexOf(prev[j]);
							if (idx >= 0) {
								next = idx;
								break;
							}
						}
						if (next >= 0) {
							i = next;
						} else {
							let kept = 0;
							for (let j = 0; j < i; j++) {
								if (this._e.indexOf(prev[j]) >= 0) kept++;
							}
							i = kept;
						}
					}
				}
			}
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
	const HEX_UPPER = '0123456789ABCDEF';
	function pctByte(b) {
		return `%${HEX_UPPER[(b >> 4) & 0xf]}${HEX_UPPER[b & 0xf]}`;
	}
	// WHATWG fragment percent-encode set: C0 controls, space, ", <, >, `, and > U+007E.
	function encodeFragmentBody(str) {
		let out = '';
		for (let i = 0; i < str.length; i++) {
			let cp = str.charCodeAt(i);
			if (cp <= 0x7f) {
				if (
					cp <= 0x20 ||
					cp === 0x22 ||
					cp === 0x3c ||
					cp === 0x3e ||
					cp === 0x60 ||
					cp === 0x7f
				) {
					out += pctByte(cp);
				} else {
					out += str[i];
				}
				continue;
			}
			if (cp >= 0xd800 && cp <= 0xdbff) {
				if (i + 1 < str.length) {
					const lo = str.charCodeAt(i + 1);
					if (lo >= 0xdc00 && lo <= 0xdfff) {
						cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
						i++;
					} else {
						cp = 0xfffd;
					}
				} else {
					cp = 0xfffd;
				}
			} else if (cp >= 0xdc00 && cp <= 0xdfff) {
				cp = 0xfffd;
			}
			if (cp <= 0x7ff) {
				out += pctByte(0xc0 | (cp >> 6));
				out += pctByte(0x80 | (cp & 0x3f));
			} else if (cp <= 0xffff) {
				out += pctByte(0xe0 | (cp >> 12));
				out += pctByte(0x80 | ((cp >> 6) & 0x3f));
				out += pctByte(0x80 | (cp & 0x3f));
			} else {
				out += pctByte(0xf0 | (cp >> 18));
				out += pctByte(0x80 | ((cp >> 12) & 0x3f));
				out += pctByte(0x80 | ((cp >> 6) & 0x3f));
				out += pctByte(0x80 | (cp & 0x3f));
			}
		}
		return out;
	}
	function encodeUrlFragment(hash) {
		if (!hash || hash === '#') return '';
		const body = hash.startsWith('#') ? hash.slice(1) : hash;
		return `#${encodeFragmentBody(body)}`;
	}
	// RFC 3492 Punycode encoder for non-ASCII domain labels.
	function punycodeDigit(d) {
		return d < 26 ? d + 97 : d + 22;
	}
	function punycodeAdapt(delta, numPoints, firstTime) {
		delta = firstTime ? Math.floor(delta / 700) : delta >> 1;
		delta += Math.floor(delta / numPoints);
		let k = 0;
		while (delta > 455) {
			delta = Math.floor(delta / 35);
			k += 36;
		}
		return k + Math.floor((36 * delta) / (delta + 38));
	}
	function punycodeEncode(input) {
		const cps = [];
		for (let i = 0; i < input.length; i++) {
			let cp = input.charCodeAt(i);
			if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < input.length) {
				const lo = input.charCodeAt(i + 1);
				if (lo >= 0xdc00 && lo <= 0xdfff) {
					cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
					i++;
				}
			}
			cps.push(cp);
		}
		let out = '';
		for (let i = 0; i < cps.length; i++) {
			if (cps[i] < 0x80) out += String.fromCharCode(cps[i]);
		}
		let h = out.length;
		const b = h;
		if (b > 0) out += '-';
		let n = 128;
		let delta = 0;
		let bias = 72;
		while (h < cps.length) {
			let m = 0x110000;
			for (let i = 0; i < cps.length; i++) {
				if (cps[i] >= n && cps[i] < m) m = cps[i];
			}
			delta += (m - n) * (h + 1);
			n = m;
			for (let i = 0; i < cps.length; i++) {
				const c = cps[i];
				if (c < n) delta++;
				if (c === n) {
					let q = delta;
					for (let k = 36; ; k += 36) {
						const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias;
						if (q < t) break;
						out += String.fromCharCode(punycodeDigit(t + ((q - t) % (36 - t))));
						q = Math.floor((q - t) / (36 - t));
					}
					out += String.fromCharCode(punycodeDigit(q));
					bias = punycodeAdapt(delta, h + 1, h === b);
					delta = 0;
					h++;
				}
			}
			delta++;
			n++;
		}
		return out;
	}
	function toAsciiDomain(hostname) {
		if (!hostname || hostname.startsWith('[')) return hostname;
		let hasNonAscii = false;
		for (let i = 0; i < hostname.length; i++) {
			if (hostname.charCodeAt(i) >= 0x80) {
				hasNonAscii = true;
				break;
			}
		}
		if (!hasNonAscii) return hostname;
		const labels = hostname.split(/[.\u3002\uff0e\uff61]/);
		for (let i = 0; i < labels.length; i++) {
			const lbl = labels[i].toLowerCase();
			let nonAscii = false;
			for (let j = 0; j < lbl.length; j++) {
				if (lbl.charCodeAt(j) >= 0x80) {
					nonAscii = true;
					break;
				}
			}
			labels[i] = nonAscii ? `xn--${punycodeEncode(lbl)}` : lbl;
		}
		return labels.join('.');
	}
	class URL {
		constructor(input, base) {
			if (arguments.length < 1) {
				throw new TypeError("Failed to construct 'URL': 1 argument required.");
			}
			this._parse(input, base);
		}
		_parse(input, base) {
			if (typeof g.__rw_call_n === 'function') {
				try {
					const baseStr =
						base === undefined
							? ''
							: base instanceof URL
								? base.href
								: String(base);
					const parsed = g.__rw_call_n(
						'__rw_url_parse',
						base === undefined ? [String(input)] : [String(input), baseStr],
					);
					if (
						parsed &&
						typeof parsed === 'object' &&
						typeof parsed.href === 'string'
					) {
						const asciiHostname = toAsciiDomain(parsed.hostname || '');
						this._protocol = parsed.protocol;
						this._username = parsed.username;
						this._password = parsed.password;
						this._hostname = asciiHostname;
						this._port = parsed.port;
						this._host = parsed.port
							? `${asciiHostname}:${parsed.port}`
							: asciiHostname;
						this._pathname = parsed.pathname || '/';
						this._search = parsed.search || '';
						this._hash = encodeUrlFragment(parsed.hash || '');
						this._origin =
							parsed.origin && parsed.origin !== 'null'
								? `${this._protocol}//${this._host}`
								: 'null';
						if (this._searchParams) {
							this._searchParams._parseString(this._search);
						} else {
							this._searchParams = null;
						}
						return;
					}
				} catch {}
			}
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
			hostname = toAsciiDomain(hostname);
			this._protocol = proto;
			this._username = username;
			this._password = password;
			this._hostname = hostname;
			this._port = port;
			this._host = port ? `${hostname}:${port}` : hostname;
			this._pathname = pathname || '/';
			this._search = search;
			this._hash = encodeUrlFragment(hash);
			this._origin = isSpecial ? `${proto}//${this._host}` : 'null';
			if (this._searchParams) {
				this._searchParams._parseString(this._search);
			} else {
				this._searchParams = null;
			}
		}
		get protocol() {
			return this._protocol;
		}
		set protocol(val) {
			const s = String(val ?? '').trim();
			if (!s) return;
			const p = s.endsWith(':') ? s.toLowerCase() : `${s.toLowerCase()}:`;
			if (!/^[a-z][a-z0-9+.-]*:$/.test(p)) return;
			this._protocol = p;
			if (DEFAULT_PORTS[p] === this._port) this._port = '';
			this._host = this._port
				? `${this._hostname}:${this._port}`
				: this._hostname;
			const isSpecial =
				p === 'http:' || p === 'https:' || p === 'ws:' || p === 'wss:';
			this._origin = isSpecial ? `${p}//${this._host}` : 'null';
		}
		get username() {
			return this._username;
		}
		set username(val) {
			this._username = String(val ?? '');
		}
		get password() {
			return this._password;
		}
		set password(val) {
			this._password = String(val ?? '');
		}
		get hostname() {
			return this._hostname;
		}
		set hostname(val) {
			const h = toAsciiDomain(
				String(val ?? '')
					.trim()
					.toLowerCase(),
			);
			if (!h) return;
			this._hostname = h;
			this._host = this._port ? `${h}:${this._port}` : h;
			if (this._origin !== 'null') {
				this._origin = `${this._protocol}//${this._host}`;
			}
		}
		get port() {
			return this._port;
		}
		set port(val) {
			const s = String(val ?? '').trim();
			if (!s) {
				this._port = '';
			} else if (/^\d+$/.test(s) && Number(s) <= 65535) {
				this._port = DEFAULT_PORTS[this._protocol] === s ? '' : s;
			} else {
				return;
			}
			this._host = this._port
				? `${this._hostname}:${this._port}`
				: this._hostname;
			if (this._origin !== 'null') {
				this._origin = `${this._protocol}//${this._host}`;
			}
		}
		get host() {
			return this._host;
		}
		set host(val) {
			const s = String(val ?? '').trim();
			if (!s) return;
			let hostname = s;
			let port = this._port;
			if (s.startsWith('[')) {
				const rb = s.indexOf(']');
				if (rb < 0) return;
				hostname = s.slice(0, rb + 1).toLowerCase();
				if (s[rb + 1] === ':') port = s.slice(rb + 2);
			} else {
				const pIdx = s.indexOf(':');
				hostname = (pIdx >= 0 ? s.slice(0, pIdx) : s).toLowerCase();
				if (pIdx >= 0) port = s.slice(pIdx + 1);
			}
			if (port && (!/^\d+$/.test(port) || Number(port) > 65535)) return;
			if (port && DEFAULT_PORTS[this._protocol] === port) port = '';
			this._hostname = toAsciiDomain(hostname);
			this._port = port;
			this._host = port ? `${this._hostname}:${port}` : this._hostname;
			if (this._origin !== 'null') {
				this._origin = `${this._protocol}//${this._host}`;
			}
		}
		get origin() {
			return this._origin;
		}
		get searchParams() {
			if (!this._searchParams) {
				this._searchParams = new URLSearchParams(this._search);
				this._searchParams._url = this;
			}
			return this._searchParams;
		}
		get pathname() {
			return this._pathname;
		}
		set pathname(val) {
			let s = String(val ?? '');
			const isHierarchical =
				this.origin !== 'null' ||
				this.protocol === 'http:' ||
				this.protocol === 'https:' ||
				this.protocol === 'ws:' ||
				this.protocol === 'wss:' ||
				this.protocol === 'ftp:' ||
				this.protocol === 'file:';
			if (isHierarchical && !s.startsWith('/')) s = `/${s}`;
			this._pathname = s;
		}
		get hash() {
			return this._hash;
		}
		set hash(val) {
			this._hash = encodeUrlFragment(String(val ?? ''));
		}
		get search() {
			return this._search;
		}
		set search(val) {
			const s = String(val ?? '');
			this._search = s ? (s.startsWith('?') ? s : `?${s}`) : '';
			if (this._searchParams) {
				this._searchParams._parseString(this._search);
			}
		}
		get href() {
			if (this.origin === 'null')
				return `${this.protocol}${this._pathname}${this._search}${this._hash}`;
			const auth = this.username
				? `${this.username}${this.password ? `:${this.password}` : ''}@`
				: '';
			return `${this.protocol}//${auth}${this.host}${this._pathname}${this._search}${this._hash}`;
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
				if (typeof init.forEach === 'function') {
					init.forEach((v, k) => {
						this.append(k, v);
					});
				} else if (typeof init.entries === 'function') {
					for (const [k, v] of init.entries()) this.append(k, v);
				} else {
					for (const [k, v] of Object.entries(init)) this.set(k, v);
				}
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
		'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
	let activeColorScheme = '';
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
			this._stream = null;
			this._liveStream =
				opts._liveStream && typeof opts._liveStream === 'object'
					? opts._liveStream
					: null;
			this._rawHeaders = Array.isArray(opts.headers)
				? opts.headers
				: opts.headers instanceof Headers
					? [...opts.headers.entries()]
					: opts.headers && typeof opts.headers === 'object'
						? Object.entries(opts.headers)
						: [];
			this.headers = new Headers(this._rawHeaders);
			this._bodyId =
				typeof opts._bodyId === 'number' && opts._bodyId > 0 ? opts._bodyId : 0;
			if (this._bodyId > 0) {
				this._bodyRaw = null;
			} else if (body instanceof Uint8Array) {
				this._bodyRaw = body;
			} else if (Array.isArray(body)) {
				this._bodyRaw = new Uint8Array(body);
			} else if (body instanceof ArrayBuffer) {
				this._bodyRaw = new Uint8Array(body);
			} else if (ArrayBuffer.isView(body)) {
				this._bodyRaw = new Uint8Array(
					body.buffer,
					body.byteOffset,
					body.byteLength,
				);
			} else if (isArrayLikeByteView(body)) {
				this._bodyRaw = toArrayLikeU8(body);
			} else if (
				typeof g.FormData === 'function' &&
				body instanceof g.FormData
			) {
				this._bodyRaw = serializeFetchBody(body, this.headers);
			} else if (
				typeof g.URLSearchParams === 'function' &&
				body instanceof g.URLSearchParams
			) {
				this._bodyRaw = serializeFetchBody(body, this.headers);
			} else if (typeof g.Blob === 'function' && body instanceof g.Blob) {
				if (!this.headers.has('content-type') && body.type) {
					this.headers.set('content-type', body.type);
				}
				this._bodyRaw = body._u8 ? body._u8.slice() : new Uint8Array(0);
			} else if (body === null || body === undefined) {
				this._bodyRaw = new Uint8Array(0);
			} else {
				if (!this.headers.has('content-type')) {
					this.headers.set('content-type', 'text/plain;charset=UTF-8');
				}
				this._bodyRaw = enc.encode(String(body));
			}
		}
		get bodyUsed() {
			return this._bodyUsed;
		}
		get body() {
			if (this._liveStream) return this._liveStream;
			if (!this._stream && typeof g.ReadableStream === 'function') {
				const self = this;
				this._stream = new g.ReadableStream({
					start(controller) {
						const bytes = self._consumeBody();
						if (bytes && bytes.byteLength > 0) controller.enqueue(bytes);
						controller.close();
					},
				});
			}
			return this._stream;
		}
		get _body() {
			if (this._bodyId > 0) {
				const id = this._bodyId;
				this._bodyId = 0;
				const u8 = __rw_take_staged_bytes(id);
				this._bodyRaw = u8 || new Uint8Array(0);
			}
			return this._bodyRaw;
		}
		set _body(val) {
			this._bodyId = 0;
			this._bodyRaw = val;
		}
		_consumeBody() {
			if (this._bodyUsed) {
				throw new TypeError('Body has already been consumed.');
			}
			this._bodyUsed = true;
			if (this._bodyId > 0) {
				const id = this._bodyId;
				this._bodyId = 0;
				const u8 = __rw_take_staged_bytes(id);
				return u8 || new Uint8Array(0);
			}
			return this._bodyRaw;
		}
		_consumeArrayBuffer() {
			if (this._bodyUsed) {
				throw new TypeError('Body has already been consumed.');
			}
			this._bodyUsed = true;
			if (this._bodyId > 0) {
				const id = this._bodyId;
				this._bodyId = 0;
				const u8 = __rw_take_staged_bytes(id);
				return u8 ? u8.buffer : new ArrayBuffer(0);
			}
			return this._bodyRaw.slice().buffer;
		}
		_consumeText() {
			if (this._bodyUsed) {
				throw new TypeError('Body has already been consumed.');
			}
			this._bodyUsed = true;
			if (this._bodyId > 0) {
				const id = this._bodyId;
				this._bodyId = 0;
				const txt = __rw_take_staged_text(id);
				return typeof txt === 'string' ? txt : '';
			}
			return dec.decode(this._bodyRaw);
		}
		async arrayBuffer() {
			return this._consumeArrayBuffer();
		}
		async text() {
			return this._consumeText();
		}
		async json() {
			const text = this._consumeText();
			try {
				return JSON.parse(text);
			} catch (err) {
				const msg = err && err.message ? err.message : String(err);
				throw new SyntaxError(
					`${msg} (url=${this.url || ''} status=${this.status})`,
				);
			}
		}
		async blob() {
			const bytes = this._consumeBody();
			const ct = this.headers.get('content-type') || '';
			return new g.Blob([bytes], { type: ct });
		}
		clone() {
			if (this._bodyUsed) {
				throw new TypeError(
					'Cannot clone a Response whose body has already been used.',
				);
			}
			if (this._bodyId > 0) {
				const clonedId = __rw_clone_staged_bytes(this._bodyId);
				return new Response(null, {
					status: this.status,
					statusText: this.statusText,
					url: this.url,
					headers: this._rawHeaders,
					_bodyId: clonedId,
				});
			}
			return new Response(this._bodyRaw.slice(), {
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
			this._bodyUsed = false;
			if (input instanceof Request) {
				if (input.bodyUsed && init.body === undefined) {
					throw new TypeError(
						'Cannot construct a Request with a Request object that has already been used.',
					);
				}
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
			this._signal = init.signal || null;
		}
		get signal() {
			return this._signal;
		}
		get bodyUsed() {
			return Boolean(this._bodyUsed);
		}
		clone() {
			if (this.bodyUsed) {
				throw new TypeError(
					"Failed to execute 'clone' on 'Request': Request body is already used",
				);
			}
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
	function isYouTubeHost(hostname) {
		return /(^|\.)youtube\.com$/i.test(hostname);
	}
	function isYouTubeUrl(urlStr) {
		try {
			return isYouTubeHost(new g.URL(urlStr).hostname);
		} catch {
			return false;
		}
	}
	function maybeSeedYouTubeThemeCookie(urlStr) {
		if (activeColorScheme !== 'dark' || !isYouTubeUrl(urlStr)) return;
		try {
			const ck = __rw_cookie_get(urlStr) || '';
			if (/(?:^|;\s*)PREF=/.test(ck)) return;
			// YouTube ignores Sec-CH-Prefers-Color-Scheme without PREF and triggers
			// a client-side location.replace('/?themeRefresh=1') reload in dark mode.
			__rw_cookie_set(
				urlStr,
				'PREF=f6=40000000; Domain=.youtube.com; Path=/; Secure',
			);
		} catch {
			// Ignore cookie seed error.
		}
	}
	function isBlockedAdUrl(urlStr) {
		try {
			const parsed = new g.URL(urlStr, activeOriginUrl || undefined);
			const host = String(parsed.hostname || '').toLowerCase();
			if (
				host === 'doubleclick.net' ||
				host.endsWith('.doubleclick.net') ||
				host === 'googlesyndication.com' ||
				host.endsWith('.googlesyndication.com') ||
				host === 'googleadservices.com' ||
				host.endsWith('.googleadservices.com')
			) {
				return true;
			}
			if (
				host === 'cdn.ziffstatic.com' &&
				String(parsed.pathname || '').startsWith('/pg/')
			) {
				return true;
			}
			if (isYouTubeHost(host)) {
				const path = String(parsed.pathname || '');
				if (
					path.startsWith('/pagead/') ||
					path.startsWith('/api/stats/ads') ||
					path.startsWith('/get_midroll_info') ||
					path.startsWith('/ptracking') ||
					path.startsWith('/youtubei/v1/player/ad_break')
				) {
					return true;
				}
			}
		} catch {
			return false;
		}
		return false;
	}
	function isYouTubePlayerUrl(urlStr) {
		try {
			if (
				typeof urlStr !== 'string' ||
				(!urlStr.includes('/youtubei/v1/player') &&
					!urlStr.includes('/youtubei/v1/next') &&
					!urlStr.includes('/get_video_info') &&
					!urlStr.includes('pbj=1'))
			) {
				return false;
			}
			const parsed = new g.URL(urlStr, activeOriginUrl || undefined);
			if (!isYouTubeHost(parsed.hostname)) return false;
			if (
				parsed.pathname.startsWith('/youtubei/v1/player') ||
				parsed.pathname.startsWith('/youtubei/v1/next') ||
				parsed.pathname.startsWith('/get_video_info')
			) {
				return true;
			}
			if (
				parsed.pathname === '/watch' &&
				parsed.searchParams.get('pbj') === '1'
			) {
				return true;
			}
			return false;
		} catch {
			return false;
		}
	}
	function stripAdFieldsFromObject(obj) {
		if (!obj || typeof obj !== 'object') return false;
		let changed = false;
		if (Array.isArray(obj)) {
			for (let i = 0; i < obj.length; i++) {
				if (stripAdFieldsFromObject(obj[i])) changed = true;
			}
			return changed;
		}
		for (const key of [
			'adPlacements',
			'playerAds',
			'adSlots',
			'adBreakParams',
			'adBreakHeartbeatParams',
		]) {
			if (key in obj) {
				delete obj[key];
				changed = true;
			}
		}
		if (obj.playerResponse && typeof obj.playerResponse === 'object') {
			if (stripAdFieldsFromObject(obj.playerResponse)) {
				changed = true;
			}
		}
		if (
			obj.response &&
			typeof obj.response === 'object' &&
			!Array.isArray(obj.response) &&
			obj.response.playerResponse &&
			typeof obj.response.playerResponse === 'object'
		) {
			if (stripAdFieldsFromObject(obj.response.playerResponse)) {
				changed = true;
			}
		}
		return changed;
	}
	function stripYouTubeHtmlPlayerAds(html, urlStr) {
		if (!adblockActive || !html || typeof html !== 'string') return html;
		try {
			const parsed = new g.URL(urlStr, activeOriginUrl || undefined);
			if (!isYouTubeHost(parsed.hostname)) return html;
		} catch {
			return html;
		}
		const marker = 'ytInitialPlayerResponse';
		let out = html;
		let searchFrom = 0;
		while (searchFrom < out.length) {
			const idx = out.indexOf(marker, searchFrom);
			if (idx < 0) break;
			let eq = idx + marker.length;
			while (eq < out.length && /\s/.test(out[eq])) eq++;
			if (out[eq] !== '=') {
				searchFrom = idx + marker.length;
				continue;
			}
			let start = eq + 1;
			while (start < out.length && /\s/.test(out[start])) start++;
			if (out[start] !== '{') {
				searchFrom = start + 1;
				continue;
			}
			let depth = 0;
			let inStr = false;
			let esc = false;
			let end = -1;
			for (let i = start; i < out.length; i++) {
				const ch = out[i];
				if (inStr) {
					if (esc) {
						esc = false;
					} else if (ch === '\\') {
						esc = true;
					} else if (ch === '"') {
						inStr = false;
					}
					continue;
				}
				if (ch === '"') {
					inStr = true;
				} else if (ch === '{') {
					depth++;
				} else if (ch === '}') {
					depth--;
					if (depth === 0) {
						end = i + 1;
						break;
					}
				}
			}
			if (end < 0) break;
			try {
				const data = JSON.parse(out.slice(start, end));
				if (stripAdFieldsFromObject(data)) {
					const replaced = JSON.stringify(data).replace(/<\//g, '<\\/');
					out = out.slice(0, start) + replaced + out.slice(end);
					searchFrom = start + replaced.length;
					continue;
				}
			} catch {
				// Leave non-JSON assignment untouched.
			}
			searchFrom = end;
		}
		return out;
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
			if (stripAdFieldsFromObject(data)) {
				return enc.encode(JSON.stringify(data));
			}
		} catch {
			// Leave malformed or non-JSON bodies untouched.
		}
		return body;
	}

	let nextFetchId = 1;
	const pendingFetches = new Map();
	const activeStreams = new Map();
	g.__rw_on_fetch_stream_start = (reqId, info) => {
		const st = activeStreams.get(reqId);
		if (!st) return;
		st.started = true;
		const finalUrl = (info && info.url) || st.url;
		let ctrlRef = null;
		const stream =
			typeof g.ReadableStream === 'function'
				? new g.ReadableStream({
						start(controller) {
							ctrlRef = controller;
						},
						cancel() {
							activeStreams.delete(reqId);
							if (typeof __rw_fetch_abort === 'function') {
								try {
									__rw_fetch_abort(reqId);
								} catch {
									// Ignore abort error.
								}
							}
						},
					})
				: null;
		st.controller = ctrlRef;
		const resp = new Response(null, {
			status: (info && info.status) || 200,
			statusText: (info && info.statusText) || '',
			url: finalUrl,
			headers: (info && info.headers) || [],
			_liveStream: stream,
		});
		persistResponseCookies(finalUrl, resp);
		st.resolve(resp);
	};
	g.__rw_on_fetch_stream_chunk = (reqId, chunkId) => {
		const st = activeStreams.get(reqId);
		const bytes = chunkId > 0 ? __rw_take_staged_bytes(chunkId) : null;
		if (!st || !st.controller || !bytes || bytes.byteLength === 0) return;
		try {
			st.controller.enqueue(bytes);
		} catch {
			// Stream already closed or errored.
		}
	};
	g.__rw_on_fetch_stream_end = (reqId, rc, errMsg) => {
		const st = activeStreams.get(reqId);
		if (!st) return;
		activeStreams.delete(reqId);
		if (st.signal && st.onAbort) {
			try {
				st.signal.removeEventListener('abort', st.onAbort);
			} catch {
				// Ignore cleanup error.
			}
		}
		if (!st.started) {
			if (rc === -2) {
				st.reject(
					new g.DOMException('The operation was aborted.', 'AbortError'),
				);
			} else {
				st.reject(new TypeError(errMsg || 'Network stream failed'));
			}
			return;
		}
		if (st.controller) {
			try {
				if (rc === 0) {
					st.controller.close();
				} else if (rc === -2) {
					st.controller.error(
						new g.DOMException('The operation was aborted.', 'AbortError'),
					);
				} else {
					st.controller.error(new TypeError(errMsg || 'Network stream error'));
				}
			} catch {
				// Ignore close/error on already-closed controller.
			}
		}
	};
	g.__rw_on_fetch_done = (reqId, res) => {
		const p = pendingFetches.get(reqId);
		const bodyId =
			res && typeof res.bodyId === 'number' && res.bodyId > 0 ? res.bodyId : 0;
		if (!p) {
			if (bodyId > 0) __rw_drop_staged_bytes(bodyId);
			return;
		}
		pendingFetches.delete(reqId);
		if (!res || !res.ok) {
			if (bodyId > 0) __rw_drop_staged_bytes(bodyId);
			p.reject(new TypeError(res?.error || 'Network fetch failed'));
			return;
		}
		const finalUrl = res.url || p.url;
		if (bodyId > 0 && !(adblockActive && isYouTubePlayerUrl(finalUrl))) {
			const resp = new Response(null, {
				status: res.status || 200,
				statusText: res.statusText || '',
				url: finalUrl,
				headers: res.headers || [],
				_bodyId: bodyId,
			});
			persistResponseCookies(finalUrl, resp);
			p.resolve(resp);
			return;
		}
		const rawBody = bodyId > 0 ? __rw_take_staged_text(bodyId) : res.body;
		const body = stripYouTubePlayerAds(rawBody, finalUrl);
		const resp = new Response(body, {
			status: res.status || 200,
			statusText: res.statusText || '',
			url: finalUrl,
			headers: res.headers || [],
		});
		persistResponseCookies(finalUrl, resp);
		p.resolve(resp);
	};
	function bytesToBase64(u8) {
		if (!u8 || u8.length === 0) return '';
		let out = '';
		const len = u8.length;
		for (let i = 0; i < len; i += 3) {
			const a = u8[i];
			const b = i + 1 < len ? u8[i + 1] : 0;
			const c = i + 2 < len ? u8[i + 2] : 0;
			const n = (a << 16) | (b << 8) | c;
			out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
			out += i + 1 < len ? B64[(n >> 6) & 63] : '=';
			out += i + 2 < len ? B64[n & 63] : '=';
		}
		return out;
	}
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
		if (!hdrs.has('content-type')) {
			hdrs.set('content-type', 'text/plain;charset=UTF-8');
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
		if (adblockActive && isBlockedAdUrl(url)) {
			const isJsonAdEndpoint =
				url.includes('/youtubei/v1/player/ad_break') ||
				url.includes('/get_midroll_info');
			return Promise.resolve(
				new Response(isJsonAdEndpoint ? '{}' : '', {
					status: isJsonAdEndpoint ? 200 : 204,
					statusText: isJsonAdEndpoint ? 'OK' : 'No Content',
					url,
					headers: isJsonAdEndpoint
						? [['content-type', 'application/json; charset=UTF-8']]
						: [],
				}),
			);
		}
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
		const secFetchMode = String(hdrs.get('sec-fetch-mode') || '').toLowerCase();
		const secFetchSite = String(hdrs.get('sec-fetch-site') || '').toLowerCase();
		const isInitialNavigate =
			secFetchMode === 'navigate' && secFetchSite === 'none';
		if (
			!isInitialNavigate &&
			activeOriginUrl &&
			/^https?:\/\//i.test(activeOriginUrl)
		) {
			try {
				const pageUrl = new g.URL(activeOriginUrl);
				let reqUrl = null;
				try {
					reqUrl = new g.URL(url, activeOriginUrl);
				} catch {
					reqUrl = null;
				}
				const isSameOrigin = reqUrl && reqUrl.origin === pageUrl.origin;
				const isStateChanging = method !== 'GET' && method !== 'HEAD';
				if (!hdrs.has('origin') && (isStateChanging || isSameOrigin)) {
					hdrs.set('origin', pageUrl.origin);
				}
				if (!hdrs.has('referer') && (isStateChanging || isSameOrigin)) {
					hdrs.set('referer', pageUrl.href);
				}
			} catch {
				// Ignore invalid activeOriginUrl.
			}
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
		const signal = init.signal || (isReq ? input.signal : null) || null;
		if (signal && signal.aborted) {
			return Promise.reject(
				new g.DOMException('The operation was aborted.', 'AbortError'),
			);
		}
		const id = nextFetchId++;
		const acceptHdr = String(hdrs.get('accept') || '').toLowerCase();
		const wantsStream =
			typeof __rw_fetch_stream === 'function' &&
			(init._stream === true || acceptHdr.includes('text/event-stream'));
		if (wantsStream) {
			return new Promise((resolve, reject) => {
				const st = {
					resolve,
					reject,
					url,
					started: false,
					controller: null,
					signal,
					onAbort: null,
				};
				if (signal && typeof signal.addEventListener === 'function') {
					st.onAbort = () => {
						if (typeof __rw_fetch_abort === 'function') {
							try {
								__rw_fetch_abort(id);
							} catch {
								// Ignore abort error.
							}
						}
					};
					signal.addEventListener('abort', st.onAbort, { once: true });
				}
				activeStreams.set(id, st);
				const ok = __rw_fetch_stream(
					id,
					url,
					method,
					JSON.stringify([...hdrs.entries()]),
					bodyBytes ? bytesToBase64(bodyBytes) : null,
				);
				if (!ok) {
					activeStreams.delete(id);
					reject(new TypeError('Failed to start streaming fetch'));
				}
			});
		}
		return new Promise((resolve, reject) => {
			pendingFetches.set(id, { resolve, reject, url });
			__rw_fetch_async(
				id,
				url,
				method,
				JSON.stringify([...hdrs.entries()]),
				bodyBytes ? bytesToBase64(bodyBytes) : null,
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
	const WIRE_F64_BUF = new ArrayBuffer(8);
	const WIRE_F64_DV = new DataView(WIRE_F64_BUF);
	const WIRE_F64_U8 = new Uint8Array(WIRE_F64_BUF);

	function createWireWriter() {
		return {
			chunks: [],
			cur: new Uint8Array(256),
			start: 0,
			pos: 0,
			total: 0,
		};
	}
	function wireFlushCur(w) {
		if (w.pos > w.start) {
			w.chunks.push(w.cur.subarray(w.start, w.pos));
			w.total += w.pos - w.start;
			w.start = w.pos;
		}
	}
	function wireEnsure(w, n) {
		if (w.pos + n <= w.cur.length) return;
		wireFlushCur(w);
		const nextCap = n > 256 ? n : Math.min(w.cur.length * 2, 4096);
		w.cur = new Uint8Array(nextCap);
		w.start = 0;
		w.pos = 0;
	}
	function wirePushByte(w, b) {
		if (w.pos >= w.cur.length) wireEnsure(w, 1);
		w.cur[w.pos++] = b;
	}
	function wirePushBytes(w, u8) {
		const n = u8.length;
		if (n === 0) return;
		if (n <= 256 && w.pos + n <= w.cur.length) {
			w.cur.set(u8, w.pos);
			w.pos += n;
			return;
		}
		wireFlushCur(w);
		w.chunks.push(u8);
		w.total += n;
	}
	function writeVarUint(v, w) {
		let n = v >>> 0;
		if (w.pos + 5 > w.cur.length) wireEnsure(w, 5);
		const cur = w.cur;
		let p = w.pos;
		while (n >= 0x80) {
			cur[p++] = (n & 0x7f) | 0x80;
			n >>>= 7;
		}
		cur[p++] = n;
		w.pos = p;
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

	function encodeStr(str, w, table) {
		const prev = table.get(str);
		if (prev !== undefined) {
			wirePushByte(w, 7);
			writeVarUint(prev, w);
			return;
		}
		if (str.length <= 256) table.set(str, table.size);
		const sb = encodeUtf8(str);
		wirePushByte(w, 6);
		writeVarUint(sb.length, w);
		wirePushBytes(w, sb);
	}

	function encodeVal(val, w, table) {
		if (val === undefined) {
			wirePushByte(w, 0);
			return;
		}
		if (val === null) {
			wirePushByte(w, 1);
			return;
		}
		const t = typeof val;
		if (t === 'boolean') {
			wirePushByte(w, val ? 3 : 2);
			return;
		}
		if (t === 'number') {
			if (Number.isInteger(val) && val >= -2147483648 && val <= 2147483647) {
				wirePushByte(w, 4);
				writeVarUint((val << 1) ^ (val >> 31), w);
			} else {
				WIRE_F64_DV.setFloat64(0, val, true);
				wireEnsure(w, 9);
				w.cur[w.pos++] = 5;
				w.cur.set(WIRE_F64_U8, w.pos);
				w.pos += 8;
			}
			return;
		}
		if (t === 'string') {
			encodeStr(val, w, table);
			return;
		}
		if (val instanceof ArrayBuffer) {
			const u8 = new Uint8Array(val);
			wirePushByte(w, 8);
			writeVarUint(u8.length, w);
			wirePushBytes(w, u8);
			return;
		}
		if (ArrayBuffer.isView(val)) {
			const u8 = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
			wirePushByte(w, 8);
			writeVarUint(u8.length, w);
			wirePushBytes(w, u8);
			return;
		}
		if (isArrayLikeByteView(val)) {
			const n = val.length >>> 0;
			wirePushByte(w, 8);
			writeVarUint(n, w);
			const copy = new Uint8Array(n);
			for (let i = 0; i < n; i++) copy[i] = val[i] & 0xff;
			wirePushBytes(w, copy);
			return;
		}
		if (Array.isArray(val)) {
			wirePushByte(w, 9);
			writeVarUint(val.length, w);
			for (let i = 0; i < val.length; i++) encodeVal(val[i], w, table);
			return;
		}
		const entries = Object.entries(val);
		wirePushByte(w, 10);
		writeVarUint(entries.length, w);
		for (const [k, v] of entries) {
			encodeStr(k, w, table);
			encodeVal(v, w, table);
		}
	}

	function encodeWire(opcode, payload, seq = 0) {
		const w = createWireWriter();
		if (payload !== undefined) encodeVal(payload, w, new Map());
		wireFlushCur(w);
		const bodyLen = w.total;
		const buf = new Uint8Array(12 + bodyLen);
		buf[0] = WIRE_MAGIC_0;
		buf[1] = WIRE_MAGIC_1;
		buf[2] = 1;
		buf[3] = 0;
		buf[4] = opcode;
		buf[5] = 0;
		const dv = new DataView(buf.buffer);
		dv.setUint16(6, seq & 0xffff, true);
		dv.setUint32(8, bodyLen, true);
		let off = 12;
		const chunks = w.chunks;
		for (let i = 0; i < chunks.length; i++) {
			const c = chunks[i];
			buf.set(c, off);
			off += c.length;
		}
		return buf;
	}

	function lz4DecompressBlock(src, rawLen) {
		const dst = new Uint8Array(rawLen >>> 0);
		let s = 0;
		let d = 0;
		const srcEnd = src.length;
		while (s < srcEnd) {
			const token = src[s++];
			let litLen = token >>> 4;
			if (litLen === 15) {
				let extra = 255;
				while (extra === 255 && s < srcEnd) {
					extra = src[s++];
					litLen += extra;
				}
			}
			if (s + litLen > srcEnd || d + litLen > dst.length) return null;
			dst.set(src.subarray(s, s + litLen), d);
			s += litLen;
			d += litLen;
			if (s >= srcEnd) break;
			if (s + 2 > srcEnd) return null;
			const offset = src[s] | (src[s + 1] << 8);
			s += 2;
			if (offset === 0 || offset > d) return null;
			let matchLen = (token & 0x0f) + 4;
			if ((token & 0x0f) === 15) {
				let extra = 255;
				while (extra === 255 && s < srcEnd) {
					extra = src[s++];
					matchLen += extra;
				}
			}
			if (d + matchLen > dst.length) return null;
			for (let i = 0; i < matchLen; i++) {
				dst[d] = dst[d - offset];
				d++;
			}
		}
		return d === dst.length ? dst : null;
	}

	function dumpStorageOrigin(origin, isSess) {
		try {
			if (typeof __rw_storage_keys === 'function') {
				const rawKeys = __rw_storage_keys(origin, isSess);
				const keys =
					typeof rawKeys === 'string'
						? JSON.parse(rawKeys)
						: Array.isArray(rawKeys)
							? rawKeys
							: [];
				if (!Array.isArray(keys) || keys.length === 0) return undefined;
				const out = {};
				for (let i = 0; i < keys.length; i++) {
					const k = String(keys[i]);
					const v = __rw_storage_get(origin, k, isSess);
					if (typeof v === 'string') out[k] = v;
				}
				return Object.keys(out).length > 0 ? out : undefined;
			}
			const raw = __rw_storage_get(origin, isSess);
			if (raw) {
				const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
				if (parsed && typeof parsed === 'object') return parsed;
			}
		} catch {
			// Ignore storage dump error.
		}
		return undefined;
	}

	function decodeWire(u8) {
		if (!u8 || u8.length < 12) return null;
		if (isArrayLikeByteView(u8) && !(u8.buffer instanceof ArrayBuffer)) {
			u8 = toArrayLikeU8(u8);
		}
		if (u8[0] !== WIRE_MAGIC_0 || u8[1] !== WIRE_MAGIC_1) return null;
		let dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
		const flags = u8[3];
		const opcode = u8[4];
		const seq = dv.getUint16(6, true);
		const rawLen = dv.getUint32(8, true);
		let payload = undefined;
		if (flags & WIRE_FLAG_LZ4) {
			if (rawLen === 0) return { opcode, seq, flags, payload };
			const inflated = lz4DecompressBlock(u8.subarray(12), rawLen);
			if (!inflated) return { opcode, seq, flags, payload: undefined };
			dv = new DataView(
				inflated.buffer,
				inflated.byteOffset,
				inflated.byteLength,
			);
			const st = { o: 0 };
			payload = decodeVal(inflated, dv, st, []);
			return { opcode, seq, flags, payload };
		}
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
			if (src && typeof src === 'object' && src.buffer instanceof ArrayBuffer) {
				return new Uint8Array(
					src.buffer,
					src.byteOffset || 0,
					typeof src.byteLength === 'number'
						? src.byteLength
						: src.buffer.byteLength,
				);
			}
			throw new TypeError(
				`WebAssembly argument must be a BufferSource (ArrayBuffer or TypedArray, got typeof=${typeof src})`,
			);
		};
		const assertWasmResponse = (source) =>
			Promise.resolve(source)
				.then((res) => {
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
						typeof res.clone === 'function' && !res.bodyUsed
							? res.clone()
							: res;
					return r.arrayBuffer();
				})
				.then((buf) => toWasmBytes(buf));
		WA.Module = function Module(bytes) {
			return new NativeModule(toWasmBytes(bytes));
		};
		WA.Module.prototype = NativeModule.prototype;
		if (typeof NativeModule.exports === 'function') {
			WA.Module.exports = NativeModule.exports;
		}
		if (typeof NativeModule.imports === 'function') {
			WA.Module.imports = NativeModule.imports;
		}
		if (typeof NativeModule.customSections === 'function') {
			WA.Module.customSections = NativeModule.customSections;
		}
		WA.compile = (bytes) => {
			try {
				return Promise.resolve(new NativeModule(toWasmBytes(bytes)));
			} catch (err) {
				return Promise.reject(err);
			}
		};
		WA.instantiate = (bufferOrModule, importObject) => {
			try {
				if (
					bufferOrModule instanceof NativeModule ||
					bufferOrModule instanceof WA.Module
				) {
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
		WA.compileStreaming = (source) =>
			assertWasmResponse(source).then((bytes) => new NativeModule(bytes));
		WA.instantiateStreaming = (source, importObject) =>
			assertWasmResponse(source).then((bytes) => {
				const mod = new NativeModule(bytes);
				const inst = new NativeInstance(mod, importObject);
				return { module: mod, instance: inst };
			});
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
			/* Skip loading js2wasm.wasm (875 KB) into the bump heap when already
			 * running inside the native js2wasm backend (__rw_call_n active). */
			const inNativeJs2Wasm = typeof __rw_call_n === 'function';
			if (!inNativeJs2Wasm) {
				const j2w = __rw_read_file('js2wasm.wasm');
				if (j2w) {
					g.__stompJs2WasmBytes = j2w;
					msg.js2wasm = j2w;
					__rw_log(1, `[c11-v8] loaded js2wasm.wasm (${j2w.byteLength} bytes)`);
				}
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

	const activeServerStreams = new Map();

	function handleServerFetchResource(p, binary) {
		const requestId = Number(p.requestId);
		const targetUrl = String(p.url || '');
		const tabId = String(p.tabId || activeTabId || 'default');
		const wantsStream = binary && p.stream === true;
		const deliver = (data) => {
			if (typeof g.onmessage !== 'function') return;
			const payload = { ...data, tabId, requestId };
			g.onmessage({
				data: { __stompTabId: tabId, data: payload },
				ports: [],
			});
		};
		if (wantsStream) {
			const ac =
				typeof g.AbortController === 'function'
					? new g.AbortController()
					: null;
			if (ac) activeServerStreams.set(requestId, ac);
			g.fetch(targetUrl, {
				method: p.method || 'GET',
				headers: p.headers || undefined,
				body: p.body,
				signal: ac ? ac.signal : undefined,
				_stream: true,
			})
				.then((res) => {
					const hdrs = headersObjFromResponse(res);
					if (res.body && typeof res.body.getReader === 'function') {
						deliver({
							type: 'FETCH_STREAM_START',
							kind: 'FETCH_STREAM_START',
							status: res.status || 200,
							statusText: res.statusText || 'OK',
							url: res.url || targetUrl,
							headers: hdrs,
						});
						const reader = res.body.getReader();
						const pump = () =>
							reader.read().then((step) => {
								if (step.done) {
									activeServerStreams.delete(requestId);
									deliver({
										type: 'FETCH_STREAM_END',
										kind: 'FETCH_STREAM_END',
									});
									return;
								}
								if (step.value && step.value.byteLength > 0) {
									deliver({
										type: 'FETCH_STREAM_CHUNK',
										kind: 'FETCH_STREAM_CHUNK',
										chunk: step.value,
									});
								}
								return pump();
							});
						return pump().catch((err) => {
							activeServerStreams.delete(requestId);
							deliver({
								type: 'FETCH_STREAM_ERROR',
								kind: 'FETCH_STREAM_ERROR',
								error: String(err?.message || err),
							});
						});
					}
					return res.arrayBuffer().then((buf) => {
						activeServerStreams.delete(requestId);
						deliver({
							type: 'FETCH_BINARY_RESOURCE_RESULT',
							kind: 'FETCH_BINARY_RESOURCE_RESULT',
							ok: true,
							status: res.status || 200,
							statusText: res.statusText || 'OK',
							url: res.url || targetUrl,
							headers: hdrs,
							body: new Uint8Array(buf),
						});
					});
				})
				.catch((err) => {
					activeServerStreams.delete(requestId);
					__rw_log(3, `[fetch-stream-fail] ${targetUrl}: ${err?.message || err}`);
					deliver({
						type: 'FETCH_BINARY_RESOURCE_RESULT',
						kind: 'FETCH_BINARY_RESOURCE_RESULT',
						ok: false,
						error: String(err?.message || err),
					});
				});
			return;
		}
		g.fetch(targetUrl, {
			method: p.method || 'GET',
			headers: p.headers || undefined,
			body: p.body,
		})
			.then((res) => {
				if (binary) {
					return res.arrayBuffer().then((buf) => {
						const body = new Uint8Array(buf);
						if (/\/assets\/web\.|\.wasm($|\?)/i.test(targetUrl) || !res.ok) {
							__rw_log(
								res.ok ? 1 : 2,
								`[fetch-bin] ${res.status} ${body.byteLength}B ${targetUrl}`,
							);
						}
						return {
							type: 'FETCH_BINARY_RESOURCE_RESULT',
							kind: 'FETCH_BINARY_RESOURCE_RESULT',
							ok: true,
							status: res.status || 200,
							statusText: res.statusText || 'OK',
							url: res.url || targetUrl,
							headers: headersObjFromResponse(res),
							body,
						};
					});
				}
				if (!res.ok) {
					__rw_log(2, `[fetch-err] HTTP ${res.status} ${targetUrl}`);
					throw new Error(`HTTP ${res.status} for ${targetUrl}`);
				}
				return res.text().then((text) => {
					return {
						type: 'FETCH_RESOURCE_RESULT',
						kind: 'FETCH_RESOURCE_RESULT',
						ok: true,
						status: res.status || 200,
						finalUrl: res.url || targetUrl,
						text,
					};
				});
			})
			.then(
				(result) => result,
				(err) => {
					__rw_log(3, `[fetch-fail] ${targetUrl}: ${err?.message || err}`);
					return {
						type: binary
							? 'FETCH_BINARY_RESOURCE_RESULT'
							: 'FETCH_RESOURCE_RESULT',
						kind: binary
							? 'FETCH_BINARY_RESOURCE_RESULT'
							: 'FETCH_RESOURCE_RESULT',
						ok: false,
						error: String(err?.message || err),
					};
				},
			)
			.then((result) => {
				deliver(result);
			});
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
		if (kind === 'FETCH_STREAM_ABORT') {
			const reqId = Number(p.requestId);
			const ac = activeServerStreams.get(reqId);
			if (ac) {
				activeServerStreams.delete(reqId);
				try {
					ac.abort();
				} catch {
					// Ignore abort errors on already-settled stream.
				}
			}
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
			if (f && f.opcode === WIRE_OP_CUSTOM && f.payload) {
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
			if (f && f.opcode === WIRE_OP_CUSTOM && f.payload) {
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
	function parseMetaRefreshContent(value) {
		const len = value.length;
		const isWs = (c) => c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
		let i = 0;
		while (i < len && isWs(value.charCodeAt(i))) i++;
		const timeStart = i;
		while (i < len) {
			const c = value.charCodeAt(i);
			if (c === 59 || c === 44 || isWs(c)) break;
			i++;
		}
		const timeStr = value.slice(timeStart, i);
		const delay = parseInt(timeStr, 10);
		if (!Number.isFinite(delay) || delay < 0) return null;
		while (i < len && isWs(value.charCodeAt(i))) i++;
		if (i >= len) return null;
		const sep = value.charCodeAt(i);
		if (sep === 59 || sep === 44) i++;
		while (i < len && isWs(value.charCodeAt(i))) i++;
		if (i >= len) return null;
		if (
			i + 3 <= len &&
			(value.charCodeAt(i) | 32) === 117 &&
			(value.charCodeAt(i + 1) | 32) === 114 &&
			(value.charCodeAt(i + 2) | 32) === 108
		) {
			let j = i + 3;
			while (j < len && isWs(value.charCodeAt(j))) j++;
			if (j < len && value.charCodeAt(j) === 61) {
				i = j + 1;
				while (i < len && isWs(value.charCodeAt(i))) i++;
			}
		}
		let start = i;
		let end = len;
		if (start < end) {
			const q = value.charCodeAt(start);
			if (q === 34 || q === 39) {
				start++;
				const close = value.indexOf(q === 34 ? '"' : "'", start);
				if (close !== -1) end = close;
			}
		}
		while (start < end && value.charCodeAt(start) <= 0x20) start++;
		while (end > start && value.charCodeAt(end - 1) <= 0x20) end--;
		if (start === end) return null;
		return {
			delay,
			url: value.slice(start, end).replace(/&amp;/gi, '&'),
		};
	}

	function extractMetaRefresh(html) {
		if (typeof html !== 'string' || !html) return null;
		const headEnd = html.search(/<\/head\s*>/i);
		const slice = (
			headEnd !== -1 ? html.slice(0, headEnd) : html.slice(0, 32768)
		)
			.replace(/<!--[\s\S]*?-->/g, '')
			.replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/gi, '');
		const metaRe = /<meta\b[^>]*>/gi;
		const httpEquivRe =
			/\bhttp-equiv\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
		const contentRe = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
		let m;
		while ((m = metaRe.exec(slice)) !== null) {
			const tag = m[0];
			const eqMatch = httpEquivRe.exec(tag);
			if (!eqMatch) continue;
			const eqVal = (eqMatch[1] ?? eqMatch[2] ?? eqMatch[3] ?? '')
				.trim()
				.toLowerCase();
			if (eqVal !== 'refresh') continue;
			const ctMatch = contentRe.exec(tag);
			if (!ctMatch) continue;
			const ctVal = ctMatch[1] ?? ctMatch[2] ?? ctMatch[3] ?? '';
			const parsed = parseMetaRefreshContent(ctVal);
			if (parsed) return parsed;
		}
		return null;
	}

	async function handleRemoteNavigate(p) {
		const tabId = String(p.tabId || activeTabId || 'default');
		activeTabId = tabId;
		const targetUrl = String(p.url || '');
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
			maybeSeedYouTubeThemeCookie(targetUrl);
			if (!reqHeaders.has('cookie')) {
				try {
					const ck = __rw_cookie_get(targetUrl);
					if (ck) reqHeaders.set('cookie', ck);
				} catch {
					// Ignore cookie lookup error.
				}
			}
			const MAX_META_REFRESH = 5;
			let res = await g.fetch(targetUrl, {
				method: navMethod,
				headers: reqHeaders,
				body: p.body,
			});
			if (myGen !== navGen) return;
			const decodeHtmlResponse = async (response) => {
				try {
					const ab = await response.arrayBuffer();
					if (!ab || !ab.byteLength) return '';
					const bytes = new Uint8Array(ab);
					let enc = '';
					if (
						bytes.length >= 3 &&
						bytes[0] === 0xef &&
						bytes[1] === 0xbb &&
						bytes[2] === 0xbf
					) {
						enc = 'utf-8';
					} else if (
						bytes.length >= 2 &&
						bytes[0] === 0xff &&
						bytes[1] === 0xfe
					) {
						enc = 'utf-16le';
					} else if (
						bytes.length >= 2 &&
						bytes[0] === 0xfe &&
						bytes[1] === 0xff
					) {
						enc = 'utf-16be';
					}
					if (!enc) {
						const ct =
							response.headers && typeof response.headers.get === 'function'
								? response.headers.get('content-type') || ''
								: '';
						const mCt = /charset\s*=\s*["']?([a-zA-Z0-9._-]+)/i.exec(ct);
						if (mCt) enc = mCt[1].toLowerCase();
					}
					if (!enc) {
						const headLen = Math.min(bytes.length, 1024);
						let head = '';
						for (let i = 0; i < headLen; i++) {
							const b = bytes[i];
							head += b < 128 ? String.fromCharCode(b) : ' ';
						}
						const mMeta =
							/<meta\b[^>]*\bcharset\s*=\s*["']?([a-zA-Z0-9._-]+)/i.exec(
								head,
							) ||
							/<meta\b[^>]*http-equiv\s*=\s*["']?content-type["']?[^>]*content\s*=\s*["'][^"']*charset\s*=\s*([a-zA-Z0-9._-]+)/i.exec(
								head,
							);
						if (mMeta) enc = mMeta[1].toLowerCase();
					}
					if (!enc || enc === 'utf8') enc = 'utf-8';
					if (enc === 'utf-8') {
						return new g.TextDecoder('utf-8').decode(bytes);
					}
					return new g.TextDecoder(enc).decode(bytes);
				} catch {
					return response.text();
				}
			};
			let finalUrl = res.url || targetUrl;
			let rawHtml = await decodeHtmlResponse(res);
			for (let hop = 0; hop < MAX_META_REFRESH; hop++) {
				if (myGen !== navGen) return;
				const refresh = extractMetaRefresh(rawHtml);
				if (!refresh || refresh.delay !== 0 || !refresh.url) break;
				let nextUrl;
				try {
					const parsed = new URL(refresh.url, finalUrl);
					if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
						break;
					}
					nextUrl = parsed.href;
				} catch {
					break;
				}
				if (nextUrl === finalUrl) break;
				const redirHeaders = new Headers({
					accept:
						'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
					'accept-language': 'en-US,en;q=0.9',
					'sec-fetch-dest': 'document',
					'sec-fetch-mode': 'navigate',
					'sec-fetch-site': 'none',
					'upgrade-insecure-requests': '1',
					priority: 'u=0, i',
				});
				maybeSeedYouTubeThemeCookie(nextUrl);
				try {
					const ck = __rw_cookie_get(nextUrl);
					if (ck) redirHeaders.set('cookie', ck);
				} catch {
					// Ignore cookie lookup error.
				}
				res = await g.fetch(nextUrl, {
					method: 'GET',
					headers: redirHeaders,
				});
				if (myGen !== navGen) return;
				finalUrl = res.url || nextUrl;
				rawHtml = await decodeHtmlResponse(res);
			}
			activeOriginUrl = finalUrl;
			const strippedHtml = adblockActive
				? stripYouTubeHtmlPlayerAds(rawHtml, finalUrl)
				: rawHtml;
			const html =
				adblockActive && adblockScript && !isYouTubeUrl(finalUrl)
					? injectAdblockScript(strippedHtml, adblockScript)
					: strippedHtml;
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
					initialLocalStorage = dumpStorageOrigin(origin, false);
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
		if (typeof u8 === 'number' && u8 > 0) {
			u8 = __rw_take_staged_bytes(u8) || new Uint8Array(0);
		}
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
				if (p.colorScheme === 'dark' || p.colorScheme === 'light') {
					activeColorScheme = p.colorScheme;
				} else if (
					p.hostEnv &&
					(p.hostEnv.colorScheme === 'dark' ||
						p.hostEnv.colorScheme === 'light')
				) {
					activeColorScheme = p.hostEnv.colorScheme;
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
							const parsed = dumpStorageOrigin(origin, false);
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
