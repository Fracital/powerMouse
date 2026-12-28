// TC39 ShadowRealm callable boundary membrane.
// Only primitives and wrapped callable functions cross the boundary. Raw
// objects, prototypes, and cross-realm error instances never leak across.

export type BoundaryPrimitive =
	string | number | boolean | undefined | null | bigint | symbol;

export type WrappedFunction = (...args: BoundaryValue[]) => BoundaryValue;

export type BoundaryValue = BoundaryPrimitive | WrappedFunction;

export interface MembraneDebugEvent {
	readonly realmId: string;
	readonly direction: 'realm-to-host' | 'host-to-realm';
	readonly message: string;
	readonly stack?: string;
}

export type MembraneDebugHook = (event: MembraneDebugEvent) => void;

export interface MembraneRealmAdapter {
	readonly id: string;
	readonly TypeErrorCtor: ErrorConstructor;
	/** Optional realm-local DOMException constructor for preserving DOMException identity across the boundary. */
	readonly DOMExceptionCtor?: typeof DOMException;
	/**
	 * Creates a non-constructible function inside this realm whose prototype
	 * is this realm's own Function.prototype, preventing host/realm prototype
	 * leakage across the callable boundary.
	 */
	createWrappedFunction(
		invoke: (args: unknown[]) => unknown,
		name: string,
		length: number,
	): WrappedFunction;
}

/** True if `value` is a JS primitive allowed to cross a ShadowRealm boundary directly. */
export function isBoundaryPrimitive(
	value: unknown,
): value is BoundaryPrimitive {
	return (
		value === null || (typeof value !== 'object' && typeof value !== 'function')
	);
}

/** Extracts a safe primitive string message from an arbitrary thrown value without leaking the object. */
export function extractSafeErrorMessage(error: unknown): string {
	if (typeof error === 'string') return error;
	if (error === null || error === undefined) return String(error);
	if (typeof error === 'object' || typeof error === 'function') {
		try {
			const maybeMessage = (error as { message?: unknown }).message;
			const maybeName = (error as { name?: unknown }).name;
			const nameStr =
				typeof maybeName === 'string' && maybeName ? maybeName : '';
			const msgStr =
				typeof maybeMessage === 'string' && maybeMessage ? maybeMessage : '';
			if (nameStr && msgStr) return `${nameStr}: ${msgStr}`;
			if (msgStr) return msgStr;
			if (nameStr) return nameStr;
		} catch {
			return 'Cross-realm exception';
		}
	}
	try {
		return String(error);
	} catch {
		return 'Cross-realm exception';
	}
}

/** Extracts a safe primitive stack string for optional debug hooks. */
function extractSafeErrorStack(error: unknown): string | undefined {
	if (
		error === null ||
		(typeof error !== 'object' && typeof error !== 'function')
	) {
		return undefined;
	}
	try {
		const stack = (error as { stack?: unknown }).stack;
		return typeof stack === 'string' ? stack : undefined;
	} catch {
		return undefined;
	}
}

/** Extracts DOMException name/message/code primitives without leaking cross-realm objects. */
function extractDomExceptionMeta(
	error: unknown,
	targetDomExceptionCtor?: typeof DOMException,
): { name: string; message: string; code?: number } | null {
	if (
		error === null ||
		(typeof error !== 'object' && typeof error !== 'function')
	) {
		return null;
	}
	try {
		const name = (error as { name?: unknown }).name;
		const code = (error as { code?: unknown }).code;
		const rawMessage = (error as { message?: unknown }).message;
		const isInstance =
			(typeof DOMException === 'function' && error instanceof DOMException) ||
			(typeof targetDomExceptionCtor === 'function' &&
				error instanceof targetDomExceptionCtor) ||
			Object.prototype.toString.call(error) === '[object DOMException]';
		const isDomShape =
			typeof name === 'string' &&
			name.length > 0 &&
			(name === 'SecurityError' ||
				(typeof code === 'number' && Number.isFinite(code) && code > 0));
		if (!isInstance && !isDomShape) return null;
		const domName =
			typeof name === 'string' && name.length > 0 ? name : 'Error';
		const domMessage = typeof rawMessage === 'string' ? rawMessage : '';
		const domCode =
			typeof code === 'number' && Number.isFinite(code) ? code : undefined;
		return { name: domName, message: domMessage, code: domCode };
	} catch {
		return null;
	}
}

/**
 * Default host realm adapter. Uses an arrow function so wrapped functions on
 * the host side are non-constructible and inherit the host Function.prototype.
 */
export function createHostMembraneAdapter(id = 'host'): MembraneRealmAdapter {
	return {
		id,
		TypeErrorCtor: TypeError,
		DOMExceptionCtor:
			typeof DOMException === 'function' ? DOMException : undefined,
		createWrappedFunction(
			invoke: (args: unknown[]) => unknown,
			name: string,
			length: number,
		): WrappedFunction {
			const wrapped = (...args: BoundaryValue[]): BoundaryValue =>
				invoke(args) as BoundaryValue;
			try {
				Object.defineProperty(wrapped, 'name', {
					value: name,
					configurable: true,
				});
				Object.defineProperty(wrapped, 'length', {
					value: length,
					configurable: true,
				});
			} catch {
				// Non-critical metadata definition failure.
			}
			return wrapped;
		},
	};
}

/**
 * Bidirectional callable boundary membrane between a host realm and a target
 * StompRealm.
 */
export class CallableMembrane {
	readonly #host: MembraneRealmAdapter;
	readonly #realm: MembraneRealmAdapter;
	readonly #debugHook?: MembraneDebugHook;
	readonly #realmToHostCache = new WeakMap<Function, WrappedFunction>();
	readonly #hostToRealmCache = new WeakMap<Function, WrappedFunction>();
	#disposed = false;

	constructor(
		host: MembraneRealmAdapter,
		realm: MembraneRealmAdapter,
		debugHook?: MembraneDebugHook,
	) {
		this.#host = host;
		this.#realm = realm;
		this.#debugHook = debugHook;
	}

	/** Marks the membrane disposed so all previously wrapped functions reject calls. */
	dispose(): void {
		this.#disposed = true;
	}

	/** Wraps a value leaving the realm for consumption by the host. */
	wrapForHost(value: unknown): BoundaryValue {
		if (isBoundaryPrimitive(value)) {
			return value;
		}
		if (typeof value === 'function') {
			return this.#wrapFunction(
				value,
				this.#realm,
				this.#host,
				this.#realmToHostCache,
				'realm-to-host',
			);
		}
		throw new this.#host.TypeErrorCtor(
			'StompRealm boundary violation: non-callable objects cannot cross from realm to host',
		);
	}

	/** Wraps a value leaving the host for consumption inside the realm. */
	wrapForRealm(value: unknown): BoundaryValue {
		if (isBoundaryPrimitive(value)) {
			return value;
		}
		if (typeof value === 'function') {
			return this.#wrapFunction(
				value,
				this.#host,
				this.#realm,
				this.#hostToRealmCache,
				'host-to-realm',
			);
		}
		throw new this.#realm.TypeErrorCtor(
			'StompRealm boundary violation: non-callable objects cannot cross from host to realm',
		);
	}

	/** Converts an arbitrary error thrown in the realm into a host DOMException (when applicable) or TypeError. */
	toHostError(error: unknown): Error {
		const message = extractSafeErrorMessage(error);
		if (this.#debugHook) {
			try {
				this.#debugHook({
					realmId: this.#realm.id,
					direction: 'realm-to-host',
					message,
					stack: extractSafeErrorStack(error),
				});
			} catch {
				// Never let a debug hook break membrane error conversion.
			}
		}
		return this.#convertError(
			error,
			message,
			this.#host,
			typeof DOMException === 'function' ? DOMException : undefined,
		);
	}

	/** Converts an arbitrary error thrown in the host into a realm DOMException (when applicable) or TypeError. */
	toRealmError(error: unknown): Error {
		const message = extractSafeErrorMessage(error);
		if (this.#debugHook) {
			try {
				this.#debugHook({
					realmId: this.#realm.id,
					direction: 'host-to-realm',
					message,
					stack: extractSafeErrorStack(error),
				});
			} catch {
				// Never let a debug hook break membrane error conversion.
			}
		}
		return this.#convertError(error, message, this.#realm, undefined);
	}

	#convertError(
		error: unknown,
		formattedMessage: string,
		target: MembraneRealmAdapter,
		fallbackDomExceptionCtor: typeof DOMException | undefined,
	): Error {
		const domMeta = extractDomExceptionMeta(error, target.DOMExceptionCtor);
		if (domMeta) {
			const DomExceptionCtor =
				target.DOMExceptionCtor ?? fallbackDomExceptionCtor;
			if (typeof DomExceptionCtor === 'function') {
				try {
					const out = new DomExceptionCtor(domMeta.message, domMeta.name);
					if (
						typeof domMeta.code === 'number' &&
						Number.isFinite(domMeta.code) &&
						(out as { code?: unknown }).code !== domMeta.code
					) {
						try {
							Object.defineProperty(out, 'code', {
								value: domMeta.code,
								configurable: true,
								writable: true,
							});
						} catch {
							// Ignore if code is non-configurable.
						}
					}
					return out;
				} catch {
					// Fall through to TypeError fallback if construction fails.
				}
			}
			const fallbackOut = new target.TypeErrorCtor(
				domMeta.message || `Cross-realm error: ${formattedMessage}`,
			);
			return this.#applyDomExceptionMeta(fallbackOut, domMeta);
		}
		if (error && typeof error === 'object') {
			const errName = (error as { name?: unknown }).name;
			const errMsg = (error as { message?: unknown }).message;
			if (
				typeof errName === 'string' &&
				(errName === 'Error' ||
					errName === 'RangeError' ||
					errName === 'ReferenceError' ||
					errName === 'SyntaxError' ||
					errName === 'TypeError' ||
					errName === 'URIError')
			) {
				const msgText = typeof errMsg === 'string' ? errMsg : formattedMessage;
				const globalErrCtor = (
					globalThis as unknown as Record<string, unknown>
				)[errName];
				const Ctor =
					errName === 'TypeError'
						? target.TypeErrorCtor
						: typeof globalErrCtor === 'function'
							? (globalErrCtor as new (m: string) => Error)
							: target.TypeErrorCtor;
				try {
					return new Ctor(msgText);
				} catch {
					// Fall through to TypeError fallback if construction fails.
				}
			}
		}
		return new target.TypeErrorCtor(`Cross-realm error: ${formattedMessage}`);
	}

	#applyDomExceptionMeta(
		out: TypeError,
		domMeta: { name: string; message: string; code?: number },
	): TypeError {
		try {
			Object.defineProperty(out, 'name', {
				value: domMeta.name,
				configurable: true,
				writable: true,
			});
			if (typeof domMeta.code === 'number' && Number.isFinite(domMeta.code)) {
				Object.defineProperty(out, 'code', {
					value: domMeta.code,
					configurable: true,
					writable: true,
				});
			}
		} catch {
			// Ignore descriptor errors on restricted objects.
		}
		return out;
	}

	#wrapFunction(
		target: Function,
		source: MembraneRealmAdapter,
		destination: MembraneRealmAdapter,
		cache: WeakMap<Function, WrappedFunction>,
		direction: 'realm-to-host' | 'host-to-realm',
	): WrappedFunction {
		const existing = cache.get(target);
		if (existing) return existing;

		let targetLength = 0;
		let targetName = '';
		try {
			const rawLength = (target as { length?: unknown }).length;
			if (
				typeof rawLength === 'number' &&
				Number.isFinite(rawLength) &&
				rawLength > 0
			) {
				targetLength = Math.floor(rawLength);
			}
			const rawName = (target as { name?: unknown }).name;
			if (typeof rawName === 'string') {
				targetName = rawName;
			}
		} catch {
			// Per TC39 ShadowRealm CopyNameAndLength, ignore exotic getter failures.
		}

		const wrappedName = `wrapped ${targetName}`;

		const wrapped = destination.createWrappedFunction(
			(args: unknown[]): BoundaryValue => {
				if (this.#disposed) {
					throw new destination.TypeErrorCtor(
						`StompRealm "${this.#realm.id}" has been disposed`,
					);
				}
				// Zero-allocation fast paths for 0/1/2/3 primitive arguments.
				const argc = args.length;
				let result: unknown;
				if (argc === 0) {
					try {
						result = (target as () => unknown)();
					} catch (thrown) {
						throw direction === 'realm-to-host'
							? this.toHostError(thrown)
							: this.toRealmError(thrown);
					}
				} else if (argc === 1 && isBoundaryPrimitive(args[0])) {
					try {
						result = (target as (a: unknown) => unknown)(args[0]);
					} catch (thrown) {
						throw direction === 'realm-to-host'
							? this.toHostError(thrown)
							: this.toRealmError(thrown);
					}
				} else if (
					argc === 2 &&
					isBoundaryPrimitive(args[0]) &&
					isBoundaryPrimitive(args[1])
				) {
					try {
						result = (target as (a: unknown, b: unknown) => unknown)(
							args[0],
							args[1],
						);
					} catch (thrown) {
						throw direction === 'realm-to-host'
							? this.toHostError(thrown)
							: this.toRealmError(thrown);
					}
				} else if (
					argc === 3 &&
					isBoundaryPrimitive(args[0]) &&
					isBoundaryPrimitive(args[1]) &&
					isBoundaryPrimitive(args[2])
				) {
					try {
						result = (
							target as (a: unknown, b: unknown, c: unknown) => unknown
						)(args[0], args[1], args[2]);
					} catch (thrown) {
						throw direction === 'realm-to-host'
							? this.toHostError(thrown)
							: this.toRealmError(thrown);
					}
				} else {
					// General path: wrap arguments from destination -> source. Reject raw
					// objects with a destination TypeError before entering the source realm.
					const wrappedArgs: BoundaryValue[] = new Array(argc);
					for (let i = 0; i < argc; i++) {
						const arg = args[i];
						if (isBoundaryPrimitive(arg)) {
							wrappedArgs[i] = arg;
						} else if (typeof arg === 'function') {
							wrappedArgs[i] =
								direction === 'realm-to-host'
									? this.wrapForRealm(arg)
									: this.wrapForHost(arg);
						} else {
							throw new destination.TypeErrorCtor(
								'StompRealm boundary violation: arguments must be primitives or callable functions',
							);
						}
					}
					try {
						result = Reflect.apply(target, undefined, wrappedArgs);
					} catch (thrown) {
						throw direction === 'realm-to-host'
							? this.toHostError(thrown)
							: this.toRealmError(thrown);
					}
				}

				if (isBoundaryPrimitive(result)) {
					return result;
				}
				if (typeof result === 'function') {
					return direction === 'realm-to-host'
						? this.wrapForHost(result)
						: this.wrapForRealm(result);
				}
				throw new destination.TypeErrorCtor(
					`StompRealm boundary violation: return value from ${source.id} must be primitive or callable`,
				);
			},
			wrappedName,
			targetLength,
		);

		cache.set(target, wrapped);
		return wrapped;
	}
}
