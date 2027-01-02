// WHATWG HTML §7.2.3 cross-origin WindowProxy and Location wrappers.
// Enforces SecurityError (DOMException name='SecurityError', code=18) for
// cross-origin property access while dynamically delegating to the live
// same-origin Window object when same-origin. Zero side effects on import.

import { markNative } from './nativeSpoof';

export interface RestrictedLocationProxy {
	href: string;
	replace(url: string): void;
}

export interface RestrictedWindowProxyOptions {
	getCallerOrigin: () => string;
	getTargetOrigin: () => string;
	isSameOrigin?: () => boolean;
	getSameOriginWindow?: () => Record<string, unknown> | null;
	sameOriginTarget?: Record<string, unknown>;
	getParent?: () => unknown;
	getTop?: () => unknown;
	getOpener?: () => unknown;
	getLength?: () => number;
	getNamedOrIndexedChild?: (prop: string) => unknown;
	isClosed?: () => boolean;
	navigateFn: (url: string) => void;
	closeFn?: () => void;
	focusFn?: () => void;
	blurFn?: () => void;
	postMessageFn?: (
		message: unknown,
		targetOriginOrOptions?:
			string | { targetOrigin?: string; transfer?: unknown[] },
		transfer?: unknown[],
	) => void;
}

function isCrossOriginWindowReadKey(prop: string): boolean {
	switch (prop) {
		case 'window':
		case 'self':
		case 'frames':
		case 'parent':
		case 'top':
		case 'opener':
		case 'length':
		case 'closed':
		case 'location':
		case 'blur':
		case 'close':
		case 'focus':
		case 'postMessage':
			return true;
		default:
			return false;
	}
}

/**
 * Creates a WHATWG-compliant `SecurityError` DOMException (with `code === 18`).
 */
export function createSecurityError(
	callerOrigin: string,
	targetOrigin: string,
	prop?: string,
): Error {
	void targetOrigin;
	void prop;
	const message = `Blocked a frame with origin "${callerOrigin}" from accessing a cross-origin frame.`;
	let err: Error;
	if (typeof DOMException === 'function') {
		err = new DOMException(message, 'SecurityError');
	} else {
		err = new Error(message);
		err.name = 'SecurityError';
	}
	if ((err as { code?: number }).code !== 18) {
		try {
			Object.defineProperty(err, 'code', {
				value: 18,
				configurable: true,
			});
		} catch {
			// Ignore if code is non-configurable.
		}
	}
	return err;
}

/**
 * Creates a WHATWG cross-origin `Location` proxy that exposes only the `href`
 * setter, `replace(url)`, and `then: undefined`. All other reads, writes, and
 * introspection traps throw `SecurityError`.
 */
export function createRestrictedLocationProxy(
	getCallerOrigin: () => string,
	getTargetOrigin: () => string,
	navigateFn: (url: string) => void,
): RestrictedLocationProxy {
	const target: Record<string, unknown> = {};
	const replaceFn = markNative(
		function replace(url: string): void {
			navigateFn(String(url));
		},
		'replace',
		1,
	);
	const setHrefFn = markNative(
		function setHref(value: unknown): void {
			navigateFn(String(value));
		},
		'set href',
		1,
	);

	const throwSec = (prop?: string | symbol): never => {
		throw createSecurityError(
			getCallerOrigin(),
			getTargetOrigin(),
			typeof prop === 'symbol' ? prop.toString() : prop,
		);
	};

	const proxy = new Proxy(target, {
		get(_t, prop) {
			if (prop === 'then') return undefined;
			if (prop === 'replace') return replaceFn;
			throwSec(prop);
		},
		set(_t, prop, value) {
			if (prop === 'href') {
				navigateFn(String(value));
				return true;
			}
			return throwSec(prop);
		},
		has(_t, prop) {
			if (prop === 'href' || prop === 'replace') return true;
			if (prop === 'then') return false;
			return throwSec(prop);
		},
		getOwnPropertyDescriptor(_t, prop) {
			if (prop === 'href') {
				return {
					get: undefined,
					set: setHrefFn,
					enumerable: false,
					configurable: true,
				};
			}
			if (prop === 'replace') {
				return {
					value: replaceFn,
					writable: false,
					enumerable: false,
					configurable: true,
				};
			}
			throwSec(prop);
		},
		ownKeys() {
			return throwSec();
		},
		defineProperty(_t, prop) {
			return throwSec(prop);
		},
		deleteProperty(_t, prop) {
			return throwSec(prop);
		},
		getPrototypeOf() {
			return null;
		},
		setPrototypeOf() {
			return throwSec();
		},
		preventExtensions() {
			return throwSec();
		},
	});

	return proxy as unknown as RestrictedLocationProxy;
}

/**
 * Creates a dynamic `WindowProxy` that delegates to the live same-origin Window
 * when `isSameOrigin()` holds, and enforces WHATWG §7.2.3 cross-origin
 * restrictions (`SecurityError`) whenever cross-origin or sandboxed.
 */
export function createRestrictedWindowProxy(
	options: RestrictedWindowProxyOptions,
): Record<string, unknown> {
	const target: Record<string, unknown> = {};
	const restrictedLocation = createRestrictedLocationProxy(
		options.getCallerOrigin,
		options.getTargetOrigin,
		options.navigateFn,
	);

	const checkSameOrigin = (): boolean => {
		if (options.isSameOrigin) {
			return Boolean(options.isSameOrigin());
		}
		const caller = options.getCallerOrigin();
		const targetOrig = options.getTargetOrigin();
		return caller !== 'null' && targetOrig !== 'null' && caller === targetOrig;
	};

	const resolveSameOriginView = (): Record<string, unknown> | null => {
		if (!checkSameOrigin()) return null;
		return options.getSameOriginWindow?.() ?? options.sameOriginTarget ?? null;
	};

	const throwSec = (prop?: string | symbol): never => {
		throw createSecurityError(
			options.getCallerOrigin(),
			options.getTargetOrigin(),
			typeof prop === 'symbol' ? prop.toString() : prop,
		);
	};

	const blurFn = markNative(
		function blur(): void {
			const view = resolveSameOriginView();
			if (view && typeof view.blur === 'function') {
				(view.blur as () => void).call(view);
				return;
			}
			options.blurFn?.();
		},
		'blur',
		0,
	);

	const closeFn = markNative(
		function close(): void {
			const view = resolveSameOriginView();
			if (view && typeof view.close === 'function') {
				(view.close as () => void).call(view);
				return;
			}
			options.closeFn?.();
		},
		'close',
		0,
	);

	const focusFn = markNative(
		function focus(): void {
			const view = resolveSameOriginView();
			if (view && typeof view.focus === 'function') {
				(view.focus as () => void).call(view);
				return;
			}
			options.focusFn?.();
		},
		'focus',
		0,
	);

	const postMessageFn = markNative(
		function postMessage(
			message: unknown,
			targetOriginOrOptions:
				string | { targetOrigin?: string; transfer?: unknown[] } = '*',
			transfer?: unknown[],
		): void {
			if (options.postMessageFn) {
				options.postMessageFn(message, targetOriginOrOptions, transfer);
				return;
			}
			const view = resolveSameOriginView();
			if (view && typeof view.postMessage === 'function') {
				(
					view.postMessage as (
						msg: unknown,
						targetOrig?:
							string | { targetOrigin?: string; transfer?: unknown[] },
						xfer?: unknown[],
					) => void
				).call(view, message, targetOriginOrOptions, transfer);
			}
		},
		'postMessage',
		2,
	);

	const setLocationFn = markNative(
		function setLocation(value: unknown): void {
			options.navigateFn(String(value));
		},
		'set location',
		1,
	);

	const getCrossOriginValue = (prop: string, proxyObj: unknown): unknown => {
		switch (prop) {
			case 'window':
			case 'self':
			case 'frames':
				return proxyObj;
			case 'parent':
				return options.getParent ? options.getParent() : proxyObj;
			case 'top':
				return options.getTop ? options.getTop() : proxyObj;
			case 'opener':
				return options.getOpener ? options.getOpener() : null;
			case 'length':
				return options.getLength ? options.getLength() : 0;
			case 'closed':
				return options.isClosed ? Boolean(options.isClosed()) : false;
			case 'location':
				return restrictedLocation;
			case 'blur':
				return blurFn;
			case 'close':
				return closeFn;
			case 'focus':
				return focusFn;
			case 'postMessage':
				return postMessageFn;
			default:
				return undefined;
		}
	};

	const proxy: Record<string, unknown> = new Proxy(target, {
		get(_t, prop) {
			if (prop === 'postMessage' && options.postMessageFn) {
				return postMessageFn;
			}
			const view = resolveSameOriginView();
			if (view) {
				if (prop === 'window' || prop === 'self' || prop === 'frames') {
					return proxy;
				}
				return Reflect.get(view, prop, view);
			}
			if (prop === 'then') return undefined;
			if (prop === Symbol.toStringTag) return 'Window';
			if (
				prop === Symbol.toPrimitive ||
				prop === Symbol.isConcatSpreadable ||
				prop === Symbol.hasInstance
			) {
				return undefined;
			}
			if (typeof prop === 'string' && isCrossOriginWindowReadKey(prop)) {
				return getCrossOriginValue(prop, proxy);
			}
			if (typeof prop === 'string' && options.getNamedOrIndexedChild) {
				const child = options.getNamedOrIndexedChild(prop);
				if (child !== undefined) return child;
			}
			throwSec(prop);
		},
		set(_t, prop, value) {
			const view = resolveSameOriginView();
			if (view) {
				return Reflect.set(view, prop, value, view);
			}
			if (prop === 'location') {
				options.navigateFn(String(value));
				return true;
			}
			return throwSec(prop);
		},
		has(_t, prop) {
			const view = resolveSameOriginView();
			if (view) {
				return Reflect.has(view, prop);
			}
			if (prop === 'then') return false;
			if (prop === Symbol.toStringTag) return true;
			if (typeof prop === 'string' && isCrossOriginWindowReadKey(prop)) {
				return true;
			}
			if (
				typeof prop === 'string' &&
				options.getNamedOrIndexedChild &&
				options.getNamedOrIndexedChild(prop) !== undefined
			) {
				return true;
			}
			return throwSec(prop);
		},
		getOwnPropertyDescriptor(_t, prop) {
			if (prop === 'postMessage' && options.postMessageFn) {
				return {
					value: postMessageFn,
					writable: false,
					enumerable: false,
					configurable: true,
				};
			}
			const view = resolveSameOriginView();
			if (view) {
				const desc = Reflect.getOwnPropertyDescriptor(view, prop);
				if (!desc) return undefined;
				// Target object has no non-configurable properties; preserve Proxy invariant.
				return desc.configurable ? desc : { ...desc, configurable: true };
			}
			if (prop === 'then') return undefined;
			if (prop === Symbol.toStringTag) {
				return {
					value: 'Window',
					writable: false,
					enumerable: false,
					configurable: true,
				};
			}
			if (typeof prop === 'string' && isCrossOriginWindowReadKey(prop)) {
				if (prop === 'location') {
					return {
						get: () => restrictedLocation,
						set: setLocationFn,
						enumerable: false,
						configurable: true,
					};
				}
				return {
					value: getCrossOriginValue(prop, proxy),
					writable: false,
					enumerable: false,
					configurable: true,
				};
			}
			if (typeof prop === 'string' && options.getNamedOrIndexedChild) {
				const child = options.getNamedOrIndexedChild(prop);
				if (child !== undefined) {
					return {
						value: child,
						writable: false,
						enumerable: false,
						configurable: true,
					};
				}
			}
			throwSec(prop);
		},
		ownKeys() {
			const view = resolveSameOriginView();
			if (view) {
				return Reflect.ownKeys(view);
			}
			return throwSec();
		},
		defineProperty(_t, prop, descriptor) {
			const view = resolveSameOriginView();
			if (view) {
				return Reflect.defineProperty(view, prop, descriptor);
			}
			return throwSec(prop);
		},
		deleteProperty(_t, prop) {
			const view = resolveSameOriginView();
			if (view) {
				return Reflect.deleteProperty(view, prop);
			}
			return throwSec(prop);
		},
		getPrototypeOf() {
			const view = resolveSameOriginView();
			if (view) {
				return Reflect.getPrototypeOf(view);
			}
			return null;
		},
		setPrototypeOf(_t, proto) {
			const view = resolveSameOriginView();
			if (view) {
				return Reflect.setPrototypeOf(view, proto);
			}
			return throwSec();
		},
		preventExtensions() {
			return throwSec();
		},
	});

	return proxy;
}
