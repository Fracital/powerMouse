// Lightweight JS access runtime + virtual Location for direct frames.
// Implements the `<api>` contract emitted by `rwjs` in a compact object.

export interface DirectLocation {
	href: string;
	origin: string;
	protocol: string;
	host: string;
	hostname: string;
	port: string;
	pathname: string;
	search: string;
	hash: string;
	assign(url: string): void;
	replace(url: string): void;
	reload(): void;
	toString(): string;
	valueOf(): DirectLocation;
}

export interface DirectAccessContext {
	win: Window & typeof globalThis;
	virtualUrl: URL;
	topWin: Window;
	/** Unbound `win.eval` so identity checks (`eval === rawEval`) match */
	rawEval: typeof eval;
	rewriteScript: (code: string, url: string, isModule?: boolean) => string;
	navigate: (url: string, replace?: boolean) => void;
	importDynamic: (base: string, specifier: string) => Promise<unknown>;
	apiName: string;
	/** Shared registry mapping every direct Window to its DirectLocation */
	windowLocations: WeakMap<Window, DirectLocation>;
	/** Shared registry mapping every direct Window to its wrapped eval */
	windowEvals: WeakMap<Window, (code: unknown) => unknown>;
	resolveFrameName?: (targetWin: Window, name: string) => Window | undefined;
	ensureChildWinShimmed?: (childWin: Window) => void;
}

function isNil(v: unknown): v is null | undefined {
	return v === null || v === undefined;
}

function patchPostArgs(args: unknown[]): unknown[] {
	if (args.length < 2) return args;
	const second = args[1];
	if (typeof second === 'string') {
		const next = args.slice();
		next[1] = '*';
		return next;
	}
	if (
		second &&
		typeof second === 'object' &&
		'targetOrigin' in (second as Record<string, unknown>)
	) {
		const next = args.slice();
		next[1] = { ...(second as Record<string, unknown>), targetOrigin: '*' };
		return next;
	}
	return args;
}

export function createVirtualLocation(
	ctx: DirectAccessContext,
): DirectLocation {
	const loc: DirectLocation = {
		get href() {
			return ctx.virtualUrl.href;
		},
		set href(v: string) {
			ctx.navigate(String(v), false);
		},
		get origin() {
			return ctx.virtualUrl.origin;
		},
		get protocol() {
			return ctx.virtualUrl.protocol;
		},
		set protocol(v: string) {
			const next = new URL(ctx.virtualUrl.href);
			next.protocol = v;
			ctx.navigate(next.href, false);
		},
		get host() {
			return ctx.virtualUrl.host;
		},
		set host(v: string) {
			const next = new URL(ctx.virtualUrl.href);
			next.host = v;
			ctx.navigate(next.href, false);
		},
		get hostname() {
			return ctx.virtualUrl.hostname;
		},
		set hostname(v: string) {
			const next = new URL(ctx.virtualUrl.href);
			next.hostname = v;
			ctx.navigate(next.href, false);
		},
		get port() {
			return ctx.virtualUrl.port;
		},
		set port(v: string) {
			const next = new URL(ctx.virtualUrl.href);
			next.port = v;
			ctx.navigate(next.href, false);
		},
		get pathname() {
			return ctx.virtualUrl.pathname;
		},
		set pathname(v: string) {
			const next = new URL(ctx.virtualUrl.href);
			next.pathname = v;
			ctx.navigate(next.href, false);
		},
		get search() {
			return ctx.virtualUrl.search;
		},
		set search(v: string) {
			const next = new URL(ctx.virtualUrl.href);
			next.search = v;
			ctx.navigate(next.href, false);
		},
		get hash() {
			return ctx.virtualUrl.hash;
		},
		set hash(v: string) {
			const oldURL = ctx.virtualUrl.href;
			ctx.virtualUrl.hash = v;
			const newURL = ctx.virtualUrl.href;
			if (newURL !== oldURL) {
				try {
					ctx.win.dispatchEvent(
						new ctx.win.HashChangeEvent('hashchange', { oldURL, newURL }),
					);
				} catch {
					// ignore
				}
			}
		},
		assign(url: string) {
			ctx.navigate(String(url), false);
		},
		replace(url: string) {
			ctx.navigate(String(url), true);
		},
		reload() {
			ctx.navigate(ctx.virtualUrl.href, true);
		},
		toString() {
			return ctx.virtualUrl.href;
		},
		valueOf() {
			return loc;
		},
	};
	return loc;
}

export function createDirectAccess(
	ctx: DirectAccessContext,
	vLoc: DirectLocation,
): Record<string, unknown> {
	const { win, rawEval, windowLocations, windowEvals } = ctx;
	const nativeLoc = win.location;
	const nativeDoc = win.document;

	const wrappedEval = (code: unknown): unknown => {
		if (typeof code !== 'string') return code;
		const rewritten = ctx.rewriteScript(code, ctx.virtualUrl.href, false);
		return Reflect.apply(rawEval, win, [rewritten]);
	};
	windowEvals.set(win, wrappedEval);

	const locationForTarget = (target: unknown): DirectLocation | undefined => {
		if (target === win || target === nativeDoc) return vLoc;
		if (target && typeof target === 'object') {
			const winLoc = windowLocations.get(target as Window);
			if (winLoc) return winLoc;
			try {
				const dv = (target as Document).defaultView;
				if (dv) return windowLocations.get(dv);
			} catch {
				// cross-origin Window throws SecurityError on defaultView in Firefox
			}
		}
		return undefined;
	};

	const resolveProp = (target: unknown, key: unknown): unknown => {
		if (key === 'location') {
			const targetLoc = locationForTarget(target);
			if (targetLoc) return targetLoc;
		}
		if (key === 'eval' && target && typeof target === 'object') {
			const targetEval = windowEvals.get(target as Window);
			if (targetEval) return targetEval;
		}
		const isDirectWin =
			target === win ||
			(target !== null &&
				typeof target === 'object' &&
				windowLocations.has(target as Window));
		if (isDirectWin) {
			if (key === 'top') return ctx.topWin;
			if (key === 'parent') {
				return target === ctx.topWin ? ctx.topWin : (target as Window).parent;
			}
			if (key === 'frameElement' && target === ctx.topWin) {
				return null;
			}
		}
		let val = (target as Record<PropertyKey, unknown>)[key as PropertyKey];
		if (isDirectWin) {
			if (
				val === undefined &&
				typeof key === 'string' &&
				ctx.resolveFrameName
			) {
				const named = ctx.resolveFrameName(target as Window, key);
				if (named) val = named;
			}
			if (
				val &&
				typeof val === 'object' &&
				val !== target &&
				ctx.ensureChildWinShimmed
			) {
				try {
					if (
						'document' in val &&
						'Window' in val &&
						!windowLocations.has(val as unknown as Window)
					) {
						ctx.ensureChildWinShimmed(val as unknown as Window);
					}
				} catch {
					// cross-origin window
				}
			}
		}
		return val;
	};

	const deliverPostMessage = (target: unknown, args: unknown[]): unknown => {
		if (
			target &&
			typeof target === 'object' &&
			windowLocations.has(target as Window)
		) {
			const targetWin = target as Window & typeof globalThis;
			const origin = ctx.virtualUrl.origin;
			const rawData = args[0];
			const transfer =
				args.length >= 3 && Array.isArray(args[2])
					? (args[2] as Transferable[])
					: args.length >= 2 &&
						  args[1] &&
						  typeof args[1] === 'object' &&
						  Array.isArray((args[1] as WindowPostMessageOptions).transfer)
						? (args[1] as WindowPostMessageOptions).transfer
						: undefined;
			const isPort = (t: unknown): t is MessagePort =>
				(typeof win.MessagePort === 'function' &&
					t instanceof win.MessagePort) ||
				(typeof targetWin.MessagePort === 'function' &&
					t instanceof targetWin.MessagePort) ||
				(typeof MessagePort === 'function' && t instanceof MessagePort);
			const rawPorts: MessagePort[] = [];
			if (transfer && transfer.length > 0) {
				for (let i = 0; i < transfer.length; i++) {
					const item = transfer[i];
					if (isPort(item)) rawPorts.push(item);
				}
			}
			let data: unknown = rawData;
			let ports: MessagePort[] = rawPorts;
			try {
				if (typeof structuredClone === 'function') {
					if (transfer && transfer.length > 0) {
						const cloned = structuredClone(
							{ data: rawData, ports: rawPorts },
							{ transfer },
						);
						data = cloned.data;
						ports = cloned.ports;
					} else {
						data =
							rawData === null ||
							rawData === undefined ||
							typeof rawData === 'string' ||
							typeof rawData === 'number' ||
							typeof rawData === 'boolean' ||
							typeof rawData === 'bigint'
								? rawData
								: structuredClone(rawData);
					}
				}
			} catch {
				// fallback to direct reference if non-cloneable
			}
			setTimeout(() => {
				try {
					targetWin.dispatchEvent(
						new targetWin.MessageEvent('message', {
							data,
							origin,
							source: win,
							ports,
						}),
					);
				} catch {
					// target window closed or navigated
				}
			}, 0);
			return undefined;
		}
		const fn = (target as { postMessage?: Function }).postMessage;
		if (typeof fn !== 'function') return undefined;
		return Reflect.apply(fn, target, patchPostArgs(args));
	};

	const api: Record<string, unknown> = {
		get(value: unknown, name: string): unknown {
			if (name === 'location' && value === nativeLoc) return vLoc;
			if (name === 'top' && value === win.top) return ctx.topWin;
			if (name === 'parent' && value === win.parent && win === ctx.topWin) {
				return ctx.topWin;
			}
			if (name === 'eval' && value === rawEval) return wrappedEval;
			return value;
		},
		get2(
			target: unknown,
			key: unknown,
			_partial?: unknown,
			optional?: boolean,
		): unknown {
			if (isNil(target)) {
				if (optional || _partial === true) return undefined;
				throw new TypeError(
					`Cannot read properties of ${String(target)} (reading '${String(key)}')`,
				);
			}
			return resolveProp(target, key);
		},
		set1(
			current: unknown,
			name: string,
			operate:
				| ((target: unknown, property: unknown, val: unknown) => unknown)
				| null
				| undefined,
			write: (v: unknown) => unknown,
			value: unknown,
		): unknown {
			const isLocation = name === 'location' && current === nativeLoc;
			let val = isLocation ? vLoc : current;
			if (typeof operate !== 'function') {
				if (isLocation) {
					vLoc.href = String(value);
					return value;
				}
				return write(value);
			}
			const property = Symbol();
			let assigned = false;
			const wrapper = {
				get [property]() {
					return val;
				},
				set [property](v: unknown) {
					val = v;
					assigned = true;
				},
			};
			const result = operate(wrapper, property, value);
			if (!assigned) return result;
			if (isLocation) {
				vLoc.href = String(val);
				return result;
			}
			write(val);
			return result;
		},
		set2(
			target: unknown,
			key: unknown,
			assign: (t: unknown, p: unknown, v: unknown) => unknown,
			value: unknown,
		): unknown {
			if (key === 'location') {
				const targetLoc = locationForTarget(target);
				if (targetLoc) {
					const property = Symbol();
					let assigned = false;
					let next: unknown = targetLoc;
					const wrapper = {
						get [property]() {
							return targetLoc;
						},
						set [property](v: unknown) {
							next = v;
							assigned = true;
						},
					};
					const result = assign(wrapper, property, value);
					if (!assigned) return result;
					targetLoc.href = String(next);
					return result;
				}
			}
			return assign(target, key, value);
		},
		call2(
			target: unknown,
			key: unknown,
			args: unknown[],
			_partial?: unknown,
			optional?: boolean,
		): unknown {
			if (isNil(target)) {
				if (optional) return undefined;
				throw new TypeError(
					`Cannot read properties of ${String(target)} (reading '${String(key)}')`,
				);
			}
			if (key === 'postMessage') {
				const fn = (target as { postMessage?: Function }).postMessage;
				if (typeof fn !== 'function') {
					if (optional && isNil(fn)) return undefined;
					throw new TypeError('postMessage is not a function');
				}
				return deliverPostMessage(target, args);
			}
			const fn = resolveProp(target, key);
			if (typeof fn !== 'function') {
				if (optional && isNil(fn)) return undefined;
				throw new TypeError(`${String(key)} is not a function`);
			}
			return Reflect.apply(fn, target, args);
		},
		call3(
			target: unknown,
			key: unknown,
			method: string,
			args: unknown[],
		): unknown {
			const fn = resolveProp(target, key) as Record<string, Function>;
			return Reflect.apply(fn[method]!, fn, args);
		},
		fn2(target: unknown, key: unknown): unknown {
			if (isNil(target)) return undefined;
			if (key === 'postMessage') {
				const fn = (target as { postMessage?: Function }).postMessage;
				if (typeof fn !== 'function') return fn;
				return (...args: unknown[]) => deliverPostMessage(target, args);
			}
			const fn = resolveProp(target, key);
			if (typeof fn !== 'function') return fn;
			return (...args: unknown[]) => Reflect.apply(fn, target, args);
		},
		fcall(fn: unknown, args: unknown[]): unknown {
			return Reflect.apply(fn as Function, undefined, args);
		},
		method(target: unknown, optObj?: boolean, optCall?: boolean) {
			if (isNil(target)) {
				if (optObj) return undefined;
				throw new TypeError(`Cannot read properties of ${String(target)}`);
			}
			return (key: unknown) => {
				if (key === 'postMessage') {
					const fn = (target as { postMessage?: Function }).postMessage;
					if (isNil(fn) && optCall) return undefined;
					return (...args: unknown[]) => deliverPostMessage(target, args);
				}
				const fn = resolveProp(target, key);
				if (isNil(fn) && optCall) return undefined;
				return (...args: unknown[]) =>
					Reflect.apply(fn as Function, target, args);
			};
		},
		new2(target: unknown, key: unknown, args: unknown[]): unknown {
			const ctor = resolveProp(target, key) as new (...a: unknown[]) => unknown;
			return Reflect.construct(ctor, args);
		},
		fnew(ctor: unknown, args: unknown[]): unknown {
			return Reflect.construct(ctor as new (...a: unknown[]) => unknown, args);
		},
		lazy(target: unknown) {
			if (isNil(target)) return undefined;
			return (key: unknown) => resolveProp(target, key);
		},
		arg(argsObj: unknown, index: unknown): unknown {
			return (argsObj as Record<PropertyKey, unknown>)[index as PropertyKey];
		},
		post(target: unknown, args: unknown[], mode?: number | boolean): unknown {
			if (isNil(target)) {
				if (mode === 2 || mode === 0 || mode === true) return undefined;
				throw new TypeError('Cannot call postMessage on null/undefined');
			}
			return deliverPostMessage(target, args);
		},
		poster(target: unknown) {
			if (isNil(target)) return undefined;
			return (...args: unknown[]) =>
				api.post instanceof Function && api.post(target, args, 1);
		},
		isEval(fn: unknown): boolean {
			return fn === rawEval || fn === wrappedEval;
		},
		evalScope(code: unknown): unknown {
			if (typeof code !== 'string') return code;
			return ctx.rewriteScript(code, ctx.virtualUrl.href, false);
		},
		import(base: string, specifier: string): Promise<unknown> {
			return ctx.importDynamic(base || ctx.virtualUrl.href, String(specifier));
		},
		meta(url: string) {
			return {
				url: url || ctx.virtualUrl.href,
				resolve: (spec: string) =>
					new URL(spec, url || ctx.virtualUrl.href).href,
			};
		},
		has(key: PropertyKey, obj: object): boolean {
			if (obj === win && key === ctx.apiName) return false;
			return Reflect.has(obj, key);
		},
		spread(obj: unknown): unknown {
			return obj;
		},
		pattern(obj: unknown): unknown {
			if (locationForTarget(obj) !== undefined) {
				return new Proxy(obj as object, {
					get(t, p) {
						return resolveProp(t, p);
					},
				});
			}
			return obj;
		},
		iter(obj: unknown): unknown {
			return obj;
		},
		coerce(obj: unknown): unknown {
			return obj;
		},
		source(obj: unknown): unknown {
			return obj;
		},
		ref1(current: unknown, write: (v: unknown) => unknown, name = 'location') {
			return {
				get value() {
					return api.get instanceof Function ? api.get(current, name) : current;
				},
				set value(v: unknown) {
					if (name === 'location' && current === nativeLoc)
						vLoc.href = String(v);
					else write(v);
				},
			};
		},
		ref2(
			target: unknown,
			key: unknown,
			assign: (t: unknown, p: unknown, v: unknown) => unknown,
		) {
			return {
				get value() {
					return resolveProp(target, key);
				},
				set value(v: unknown) {
					if (key === 'location') {
						const targetLoc = locationForTarget(target);
						if (targetLoc) {
							targetLoc.href = String(v);
							return;
						}
					}
					assign(target, key, v);
				},
			};
		},
		key(k: unknown): unknown {
			return k;
		},
		smethod(fn: unknown, thisArg: unknown) {
			return (...args: unknown[]) =>
				Reflect.apply(fn as Function, thisArg, args);
		},
		sset(
			key: unknown,
			_thisArg: unknown,
			read: (k: unknown) => unknown,
			write: (k: unknown, v: unknown) => unknown,
			operate:
				| ((target: unknown, property: unknown, value: unknown) => unknown)
				| null
				| undefined,
			value: unknown,
		) {
			if (typeof operate !== 'function') return write(key, value);
			const property = Symbol();
			const wrapper = {
				get [property]() {
					return read(key);
				},
				set [property](v: unknown) {
					write(key, v);
				},
			};
			return operate(wrapper, property, value);
		},
		sref(
			key: unknown,
			_thisArg: unknown,
			read: (k: unknown) => unknown,
			write: (k: unknown, v: unknown) => unknown,
		) {
			return {
				get value() {
					return read(key);
				},
				set value(v: unknown) {
					write(key, v);
				},
			};
		},
		scope(obj: unknown): unknown {
			return obj;
		},
		scoped(): Record<string, never> {
			return {};
		},
	};
	return api;
}
