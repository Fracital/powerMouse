// Native function toString() and Symbol.toStringTag spoofing utilities for
// Worker-DOM realms. Zero side effects on module import.

const NATIVE_FN_NAMES = new WeakMap<Function, string>();
const HOOKED_FN_PROTOS = new WeakSet<object>();
const MARKED_PROTOS = new WeakSet<object>();

const FUNDAMENTAL_PROTOTYPES = new Set<object>([
	Object.prototype,
	Function.prototype,
	Array.prototype,
	Error.prototype,
]);

const STOP_PROTOTYPES = new Set<object>(FUNDAMENTAL_PROTOTYPES);
let stopPrototypesInitialized = false;

function isLazyNodeBuiltin(name: string): boolean {
	return (
		name === 'FormData' ||
		name === 'Headers' ||
		name === 'Request' ||
		name === 'Response'
	);
}

function ensureStopPrototypes(): void {
	if (stopPrototypesInitialized) return;
	stopPrototypesInitialized = true;
	for (const builtin of [
		globalThis.EventTarget,
		globalThis.URL,
		globalThis.URLSearchParams,
		globalThis.AbortController,
		globalThis.AbortSignal,
		globalThis.Blob,
		globalThis.File,
		globalThis.DOMException,
		globalThis.TextEncoder,
		globalThis.TextDecoder,
		globalThis.ReadableStream,
		globalThis.WritableStream,
		globalThis.TransformStream,
	]) {
		if (typeof builtin === 'function' && builtin.prototype) {
			STOP_PROTOTYPES.add(builtin.prototype);
		}
	}
}

function isStopPrototype(proto: object): boolean {
	if (FUNDAMENTAL_PROTOTYPES.has(proto)) return true;
	ensureStopPrototypes();
	if (STOP_PROTOTYPES.has(proto)) return true;
	// Avoid reading lazy fetch/undici globals (FormData/Headers/Request/Response)
	// in Node unless a prototype chain actually ends on one of them.
	const ctor = (proto as { constructor?: unknown }).constructor;
	if (typeof ctor === 'function' && isLazyNodeBuiltin(ctor.name)) {
		const builtin = (globalThis as Record<string, unknown>)[ctor.name];
		if (
			typeof builtin === 'function' &&
			proto === (builtin as { prototype?: unknown }).prototype
		) {
			STOP_PROTOTYPES.add(proto);
			return true;
		}
	}
	return false;
}

function setNonEnumConfigurable(
	obj: object,
	key: string | symbol,
	value: unknown,
): void {
	try {
		const desc = Object.getOwnPropertyDescriptor(obj, key);
		if (!desc || desc.configurable) {
			Object.defineProperty(obj, key, {
				value,
				writable: false,
				enumerable: false,
				configurable: true,
			});
		}
	} catch {
		// Ignore non-configurable or proxy-restricted descriptors.
	}
}

function keyDisplayName(key: string | symbol): string {
	if (typeof key === 'string') return key;
	return key.description ? `[${key.description}]` : '';
}

function markOwnMembersNative(obj: object, skipConstructor = false): void {
	let keys: (string | symbol)[];
	try {
		keys = Reflect.ownKeys(obj);
	} catch {
		return;
	}
	for (const key of keys) {
		if (key === 'prototype' || key === 'arguments' || key === 'caller') {
			continue;
		}
		if (skipConstructor && key === 'constructor') {
			continue;
		}
		let desc: PropertyDescriptor | undefined;
		try {
			desc = Object.getOwnPropertyDescriptor(obj, key);
		} catch {
			continue;
		}
		if (!desc) continue;
		const propName = keyDisplayName(key);
		if (typeof desc.value === 'function') {
			if (key === 'constructor') {
				if (!NATIVE_FN_NAMES.has(desc.value)) {
					markNative(desc.value);
				}
			} else {
				markNative(desc.value, propName);
			}
		}
		if (typeof desc.get === 'function') {
			markNative(desc.get, `get ${propName}`);
		}
		if (typeof desc.set === 'function') {
			markNative(desc.set, `set ${propName}`);
		}
	}
}

function hookPrototypeToString(
	fnProto: Record<string | symbol, unknown>,
	ErrorCtor: ErrorConstructor,
): void {
	if (HOOKED_FN_PROTOS.has(fnProto)) return;
	let desc: PropertyDescriptor | undefined;
	try {
		desc = Object.getOwnPropertyDescriptor(fnProto, 'toString');
	} catch {
		return;
	}
	if (desc && !desc.configurable && !desc.writable) return;

	const origToString =
		typeof fnProto.toString === 'function'
			? (fnProto.toString as (this: unknown) => string)
			: Function.prototype.toString;

	const hookedToString = function toString(this: unknown): string {
		if (typeof this !== 'function') {
			throw new ErrorCtor(
				"Function.prototype.toString requires that 'this' be a Function",
			);
		}
		const nativeName = NATIVE_FN_NAMES.get(this);
		if (nativeName !== undefined) {
			return `function ${nativeName}() { [native code] }`;
		}
		return origToString.call(this);
	};
	markNative(hookedToString, 'toString', 0);

	try {
		Object.defineProperty(fnProto, 'toString', {
			value: hookedToString,
			writable: desc ? desc.writable : true,
			enumerable: desc ? desc.enumerable : false,
			configurable: desc ? desc.configurable : true,
		});
		HOOKED_FN_PROTOS.add(fnProto);
	} catch {
		// Skip if Function.prototype.toString cannot be redefined.
	}
}

/**
 * Registers `fn` so `Function.prototype.toString` reports
 * `function <name>() { [native code] }`, and optionally updates its `name`
 * and `length` descriptors when configurable.
 */
export function markNative<T extends Function>(
	fn: T,
	name?: string,
	length?: number,
): T {
	if (typeof fn !== 'function') return fn;
	const resolvedName = name !== undefined ? String(name) : fn.name || '';
	NATIVE_FN_NAMES.set(fn, resolvedName);
	if (name !== undefined) {
		setNonEnumConfigurable(fn, 'name', resolvedName);
	}
	if (length !== undefined) {
		setNonEnumConfigurable(fn, 'length', length);
	}
	return fn;
}

/**
 * Marks a constructor, its own static members, its `prototype` methods and
 * accessors, and its inherited virtual prototype methods as `[native code]`,
 * and sets `[Symbol.toStringTag]` on `ctor.prototype`.
 */
export function markNativePrototype(ctor: unknown, tagName: string): void {
	if (typeof ctor !== 'function') return;
	markNative(ctor, tagName);
	markOwnMembersNative(ctor, true);

	const proto = (ctor as { prototype?: unknown }).prototype;
	if (!proto || (typeof proto !== 'object' && typeof proto !== 'function')) {
		return;
	}
	if (FUNDAMENTAL_PROTOTYPES.has(proto)) {
		return;
	}
	setNonEnumConfigurable(proto, Symbol.toStringTag, tagName);
	markOwnMembersNative(proto, true);
	MARKED_PROTOS.add(proto);

	// Walk inherited virtual prototypes (stopping before host built-in prototypes).
	let parent = Object.getPrototypeOf(proto) as object | null;
	while (parent && !isStopPrototype(parent)) {
		if (!MARKED_PROTOS.has(parent)) {
			MARKED_PROTOS.add(parent);
			markOwnMembersNative(parent, true);
		}
		parent = Object.getPrototypeOf(parent) as object | null;
	}
}

/**
 * Sets `[Symbol.toStringTag]: tagName` (non-enumerable, configurable) on `obj`
 * and marks all own methods and accessors on `obj` as `[native code]`.
 */
export function markNativeObject(obj: unknown, tagName: string): void {
	if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) {
		return;
	}
	if (FUNDAMENTAL_PROTOTYPES.has(obj)) {
		return;
	}
	setNonEnumConfigurable(obj, Symbol.toStringTag, tagName);
	markOwnMembersNative(obj, true);
}

interface NodeVMLike {
	isContext(obj: unknown): boolean;
	Script: new (code: string) => {
		runInContext(context: Record<string, unknown>): unknown;
	};
}

let cachedVmInfoScript: {
	runInContext(context: Record<string, unknown>): unknown;
} | null = null;

function resolveTargetFnProtoAndTypeError(target: Record<string, unknown>): {
	fnProto: Record<string | symbol, unknown>;
	typeError: ErrorConstructor;
} {
	const targetFnCtor = target.Function as
		| (FunctionConstructor & { prototype?: Record<string | symbol, unknown> })
		| undefined;
	if (
		targetFnCtor &&
		typeof targetFnCtor.prototype === 'object' &&
		targetFnCtor.prototype !== null
	) {
		return {
			fnProto: targetFnCtor.prototype as unknown as Record<
				string | symbol,
				unknown
			>,
			typeError:
				typeof target.TypeError === 'function'
					? (target.TypeError as ErrorConstructor)
					: TypeError,
		};
	}

	try {
		const proc = (
			globalThis as {
				process?: { getBuiltinModule?: (id: string) => unknown };
			}
		).process;
		const vm =
			proc && typeof proc.getBuiltinModule === 'function'
				? (proc.getBuiltinModule('node:vm') as NodeVMLike | undefined)
				: undefined;
		if (vm && typeof vm.isContext === 'function' && vm.isContext(target)) {
			if (!cachedVmInfoScript) {
				cachedVmInfoScript = new vm.Script(
					'({ fnProto: Function.prototype, TypeError: TypeError })',
				);
			}
			const info = cachedVmInfoScript.runInContext(target) as {
				fnProto?: Record<string | symbol, unknown>;
				TypeError?: ErrorConstructor;
			};
			if (info && info.fnProto) {
				return {
					fnProto: info.fnProto,
					typeError:
						typeof info.TypeError === 'function' ? info.TypeError : TypeError,
				};
			}
		}
	} catch {
		// Fall back to host Function.prototype when node:vm is unavailable.
	}

	return {
		fnProto: Function.prototype as unknown as Record<string | symbol, unknown>,
		typeError: TypeError,
	};
}

/**
 * Installs a hooked `Function.prototype.toString` onto `target`'s `Function`
 * prototype (and the host `Function.prototype` when bridged functions inherit
 * from it), delegating unregistered functions to the original `toString`.
 */
export function installNativeToString(target: Record<string, unknown>): void {
	const { fnProto, typeError } = resolveTargetFnProtoAndTypeError(target);

	if (fnProto === (Function.prototype as unknown)) {
		hookPrototypeToString(
			Function.prototype as unknown as Record<string | symbol, unknown>,
			TypeError,
		);
		return;
	}

	hookPrototypeToString(fnProto, typeError);
	hookPrototypeToString(
		Function.prototype as unknown as Record<string | symbol, unknown>,
		TypeError,
	);
}

/**
 * Returns the spoofed `[native code]` string for `fn` if registered via
 * `markNative`, or `undefined` otherwise.
 */
export function nativeToStringFor(fn: unknown): string | undefined {
	if (typeof fn !== 'function') return undefined;
	const name = NATIVE_FN_NAMES.get(fn);
	if (name === undefined) return undefined;
	return `function ${name}() { [native code] }`;
}
