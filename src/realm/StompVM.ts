// node:vm-compatible execution API backed by StompRealm's isolated realm
// backends, virtualized RealmEnvironment, and content-hash compilation cache.

import {
	BytecodeEngine,
	compileToBytecode,
	deserializeEstg,
	serializeEstg,
	type BytecodeRuntimeStats,
	type CompiledBytecodeModule,
	type ExecutionMode,
} from './BytecodeEngine';
import { RealmEnvironment, type RealmEnvironmentOptions } from './environment';
import {
	createRealmBackend,
	hashContent,
	normalizeRewriterResult,
	tryGetNodeVM,
	type ConsoleLevel,
	type IsolationMode,
	type NodeVMLike,
	type RealmBackend,
	type StompRewriter,
} from './StompRealm';

export interface StompVMContextOptions extends RealmEnvironmentOptions {
	/** Optional context name for diagnostics. */
	name?: string;
	/** Isolation backend selection. Defaults to `'auto'`. */
	isolationMode?: IsolationMode;
	/** Expose virtualized environment globals (`fetch`, `location`, timers, storage). Defaults to false for bare node:vm compatibility unless network/origin/csp is configured, or explicitly set. */
	exposeEnvironment?: boolean;
	/** Freeze realm intrinsics on context creation. */
	freezeIntrinsics?: boolean;
	/** Optional console hook for CDP integration. */
	consoleHook?: (level: ConsoleLevel, args: unknown[]) => void;
}

export interface StompVMScriptOptions {
	filename?: string;
	rewriter?: StompRewriter;
	/** Optional ESTG v1 binary cachedData buffer produced by `createCachedData()`. */
	cachedData?: Uint8Array | ArrayBuffer;
	/** When true, eagerly builds and caches an ESTG v1 binary buffer (plus V8 cachedData in Node). */
	produceCachedData?: boolean;
	/** Call + loop-backedge threshold before Tier 2 JIT promotion (default 20). */
	hotThreshold?: number;
	/** Execution engine mode: `'tiered'` (default), `'bytecode'` (zero eval/CSP safe), or `'native'`. */
	executionMode?: ExecutionMode;
}

export interface StompVMRunOptions {
	filename?: string;
	timeout?: number;
}

export type StompVMContext = Record<string, unknown>;

interface ContextRecord {
	readonly backend: RealmBackend;
	readonly environment: RealmEnvironment;
	vmGlobalThis?: Record<string, unknown>;
	disposed: boolean;
}

interface CompiledEntry {
	readonly source: string;
	readonly originalSource: string;
	readonly originalHash: string;
	readonly prelowered: boolean;
	readonly vmScript: InstanceType<NodeVMLike['Script']> | null;
	readonly compiledFn: ((scope: Record<string, unknown>) => unknown) | null;
}

const REWRITER_IDS = new WeakMap<StompRewriter, number>();
let nextRewriterId = 1;
function getRewriterId(rewriter?: StompRewriter): string {
	if (!rewriter) return 'none';
	let id = REWRITER_IDS.get(rewriter);
	if (id === undefined) {
		id = nextRewriterId++;
		REWRITER_IDS.set(rewriter, id);
	}
	return String(id);
}

const CONTEXT_REGISTRY = new WeakMap<object, ContextRecord>();
const MAX_SCRIPT_CACHE = 512;
const SCRIPT_COMPILE_CACHE = new Map<string, CompiledEntry>();
const SCRIPT_BY_CODE = new Map<
	string,
	{
		filename: string;
		executionMode: ExecutionMode;
		rewriterId: string;
		contentHash: string;
		entry: CompiledEntry;
	}
>();

/** Checks whether `obj` has been contextualized by `createContext()`. */
export function isContext(obj: unknown): obj is StompVMContext {
	return typeof obj === 'object' && obj !== null && CONTEXT_REGISTRY.has(obj);
}

/**
 * Contextualizes `sandbox` (or a fresh object if omitted) with an isolated
 * realm backend (fresh `Object`, `Array`, `Promise`, `Uint8Array`, etc.) and
 * a virtualized `RealmEnvironment`.
 */
export function createContext(
	sandbox: Record<string, unknown> = Object.create(null),
	options: StompVMContextOptions | null = {},
): StompVMContext {
	if (typeof sandbox !== 'object' || sandbox === null) {
		throw new TypeError('sandbox must be an object');
	}
	if (CONTEXT_REGISTRY.has(sandbox)) {
		return sandbox;
	}
	// Strip host Object.prototype so vm.createContext(sandbox) never exposes
	// host Object.prototype / host Function via `this.constructor.constructor`.
	if (Object.getPrototypeOf(sandbox) === Object.prototype) {
		Object.setPrototypeOf(sandbox, null);
	}

	const opts = options ?? {};
	const environment = new RealmEnvironment(opts);
	const backend = createRealmBackend(opts.isolationMode ?? 'auto', sandbox);

	const shouldExposeEnv =
		opts.exposeEnvironment ??
		Boolean(
			opts.origin || opts.url || opts.network || opts.csp || opts.consoleHook,
		);

	if (shouldExposeEnv) {
		backend.installEnvironment(environment, opts.consoleHook);
	}
	if (opts.freezeIntrinsics) {
		backend.freezeIntrinsics();
	}

	CONTEXT_REGISTRY.set(sandbox, {
		backend,
		environment,
		disposed: false,
	});
	return sandbox;
}

/** Returns the virtualized `RealmEnvironment` attached to a StompVM context. */
export function getContextEnvironment(
	ctx: StompVMContext,
): RealmEnvironment | undefined {
	return CONTEXT_REGISTRY.get(ctx)?.environment;
}

/**
 * Deterministically disposes a StompVM context, cancelling all timers,
 * microtasks, animation frames, in-flight fetches, and tracked sockets.
 */
export function disposeContext(ctx: StompVMContext): void {
	const record = CONTEXT_REGISTRY.get(ctx);
	if (!record || record.disposed) return;
	record.disposed = true;
	try {
		record.environment.dispose();
	} catch {
		// Ignore environment teardown errors during context dispose.
	}
	try {
		record.backend.dispose();
	} catch {
		// Ignore backend teardown errors during context dispose.
	}
}

/**
 * Compiles JS once (keyed by content hash) and runs it across StompVM contexts
 * or the current host context.
 */
export class Script {
	readonly filename: string;
	readonly contentHash: string;
	readonly cacheHit: boolean;
	readonly cachedDataProduced: boolean;
	readonly cachedDataRejected: boolean;
	readonly executionMode: ExecutionMode;
	readonly #entry: CompiledEntry;
	readonly #bytecodeModule: CompiledBytecodeModule | null;
	readonly #bytecodeEngine: BytecodeEngine | null;
	#cachedDataBuffer: Uint8Array | null = null;

	constructor(code: string, options: StompVMScriptOptions | null = {}) {
		if (typeof code !== 'string') {
			throw new TypeError('Script code must be a string');
		}
		const opts = options ?? {};
		this.filename = opts.filename ?? 'stomp-vm.js';
		this.executionMode = opts.executionMode ?? 'tiered';
		const rewriterId = getRewriterId(opts.rewriter);
		const hasInputCachedData = opts.cachedData !== undefined;
		const direct = !hasInputCachedData ? SCRIPT_BY_CODE.get(code) : undefined;
		let entry: CompiledEntry;
		if (
			direct !== undefined &&
			direct.filename === this.filename &&
			direct.executionMode === this.executionMode &&
			direct.rewriterId === rewriterId
		) {
			this.contentHash = direct.contentHash;
			this.cacheHit = true;
			entry = direct.entry;
		} else {
			const originalHash = hashContent(code);
			const cacheKey = `${this.filename}\0${this.executionMode}\0${rewriterId}\0${originalHash}`;
			this.contentHash = hashContent(cacheKey);

			const existing = SCRIPT_COMPILE_CACHE.get(this.contentHash);

			if (existing && existing.originalSource === code && !hasInputCachedData) {
				this.cacheHit = true;
				entry = existing;
				SCRIPT_BY_CODE.set(code, {
					filename: this.filename,
					executionMode: this.executionMode,
					rewriterId,
					contentHash: this.contentHash,
					entry,
				});
			} else {
				const rewrittenOut = opts.rewriter
					? normalizeRewriterResult(
							opts.rewriter(code, {
								type: 'script',
								specifier: this.filename,
							}),
						)
					: { code };
				const rewritten = rewrittenOut.code;
				const prelowered = rewrittenOut.prelowered === true;

				this.cacheHit = Boolean(existing && existing.originalSource === code);
				const vm = tryGetNodeVM();
				let vmScript: InstanceType<NodeVMLike['Script']> | null = null;
				let compiledFn: ((scope: Record<string, unknown>) => unknown) | null =
					null;

				// Validate/compile native handle when not in strict bytecode-only mode.
				if (this.executionMode !== 'bytecode') {
					if (vm) {
						vmScript = new vm.Script(rewritten, { filename: this.filename });
					} else {
						compiledFn = prelowered
							? (new Function('__vdom_env__', rewritten) as (
									scope: Record<string, unknown>,
								) => unknown)
							: (new Function(
									'__scope__',
									`with (__scope__) { return eval(${JSON.stringify(rewritten)}); }`,
								) as (scope: Record<string, unknown>) => unknown);
					}
				}

				entry = {
					source: rewritten,
					originalSource: code,
					originalHash,
					prelowered,
					vmScript,
					compiledFn,
				};
				if (SCRIPT_COMPILE_CACHE.size >= MAX_SCRIPT_CACHE) {
					const oldest = SCRIPT_COMPILE_CACHE.keys().next().value;
					if (oldest !== undefined) {
						const oldEntry = SCRIPT_COMPILE_CACHE.get(oldest);
						SCRIPT_COMPILE_CACHE.delete(oldest);
						if (oldEntry) {
							const byCode = SCRIPT_BY_CODE.get(oldEntry.originalSource);
							if (byCode !== undefined && byCode.contentHash === oldest) {
								SCRIPT_BY_CODE.delete(oldEntry.originalSource);
							}
						}
					}
				}
				SCRIPT_COMPILE_CACHE.set(this.contentHash, entry);
				SCRIPT_BY_CODE.set(code, {
					filename: this.filename,
					executionMode: this.executionMode,
					rewriterId,
					contentHash: this.contentHash,
					entry,
				});
			}
		}
		this.#entry = entry;

		// Handle ESTG v1 cachedData deserialization or fresh AOT bytecode compilation.
		let bcMod: CompiledBytecodeModule | null = null;
		let rejected = false;
		let fromCache = false;
		if (opts.cachedData !== undefined) {
			bcMod = deserializeEstg(opts.cachedData, entry.source);
			if (bcMod) {
				fromCache = true;
			} else {
				rejected = true;
			}
		}

		if (!bcMod && this.executionMode !== 'native') {
			let v8Buf: Uint8Array | undefined;
			if (
				opts.produceCachedData &&
				entry.vmScript &&
				typeof entry.vmScript.createCachedData === 'function'
			) {
				try {
					const raw = entry.vmScript.createCachedData();
					v8Buf = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
				} catch {
					// Non-fatal if V8 cachedData unavailable.
				}
			}
			bcMod = compileToBytecode(entry.source, this.filename, v8Buf);
		}

		this.cachedDataRejected = rejected;
		this.#bytecodeModule = bcMod;
		if (bcMod) {
			const engine = new BytecodeEngine(
				bcMod,
				{
					hotThreshold: opts.hotThreshold,
					executionMode: this.executionMode,
				},
				fromCache,
			);
			if (rejected) engine.markCachedDataRejected();
			this.#bytecodeEngine = engine;
		} else {
			this.#bytecodeEngine = null;
		}

		if (opts.produceCachedData && bcMod) {
			this.#cachedDataBuffer = serializeEstg(bcMod);
			this.cachedDataProduced = true;
		} else {
			this.cachedDataProduced = false;
		}
	}

	/** Produces a portable ESTG v1 binary cachedData buffer (embedding V8 cachedData in Node). */
	createCachedData(): Uint8Array {
		if (this.#cachedDataBuffer) {
			return new Uint8Array(this.#cachedDataBuffer);
		}
		let mod = this.#bytecodeModule;
		if (!mod) {
			let v8Buf: Uint8Array | undefined;
			if (
				this.#entry.vmScript &&
				typeof this.#entry.vmScript.createCachedData === 'function'
			) {
				try {
					const raw = this.#entry.vmScript.createCachedData();
					v8Buf = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
				} catch {
					// ignore
				}
			}
			mod = compileToBytecode(this.#entry.source, this.filename, v8Buf);
		}
		if (!mod) {
			throw new TypeError(
				'Cannot produce ESTG cachedData for syntax outside the bytecode subset',
			);
		}
		this.#cachedDataBuffer = serializeEstg(mod);
		return new Uint8Array(this.#cachedDataBuffer);
	}

	/** Execution telemetry for AOT passes, Tier 1 IC hits, Tier 2 JIT promotions, and cachedData. */
	stats(): BytecodeRuntimeStats {
		if (this.#bytecodeEngine) {
			return this.#bytecodeEngine.stats();
		}
		return {
			tier: 'native',
			aotOptimizedOps: 0,
			jitPromotions: 0,
			icHits: 0,
			icMisses: 0,
			cachedDataHits: 0,
			cachedDataRejected: this.cachedDataRejected ? 1 : 0,
			bytecodeSize: 0,
			originalOps: 0,
			optimizedOps: 0,
		};
	}

	/** Runs the compiled script inside an existing StompVM context. */
	runInContext(
		contextifiedObject: StompVMContext,
		options?: StompVMRunOptions,
	): unknown {
		const record = CONTEXT_REGISTRY.get(contextifiedObject);
		if (!record) {
			throw new TypeError(
				'contextifiedObject must be a context created by createContext()',
			);
		}
		if (record.disposed) {
			throw new TypeError('StompVM context has been disposed');
		}
		if (
			!record.environment.checkCSP({
				directive: 'script-src',
				text: this.#entry.originalSource,
			})
		) {
			throw new TypeError('Blocked by virtual CSP (script-src)');
		}

		if (
			this.#bytecodeEngine &&
			(this.executionMode === 'bytecode' || this.executionMode === 'tiered')
		) {
			let env = record.backend.globalObject;
			let compileJit:
				| ((source: string) => (e: Record<string, unknown>) => unknown)
				| undefined;
			if (record.backend.mode === 'vm') {
				if (!record.vmGlobalThis) {
					record.vmGlobalThis = record.backend.evalRaw(
						'globalThis',
						'stomp-vm-global.js',
					) as Record<string, unknown>;
				}
				env = record.vmGlobalThis;
				compileJit = (src: string) =>
					record.backend.evalRaw(
						`(function(__vdom_env__) { ${src} })`,
						`${this.filename}:jit`,
					) as (e: Record<string, unknown>) => unknown;
			}
			return this.#bytecodeEngine.execute(env, {
				timeoutMs: options?.timeout,
				compileJit,
			});
		}

		if (record.backend.mode === 'vm' && this.#entry.vmScript) {
			return this.#entry.vmScript.runInContext(record.backend.globalObject, {
				timeout: options?.timeout,
			});
		}
		if (record.backend.mode === 'compartment' && this.#entry.compiledFn) {
			return this.#entry.compiledFn(record.backend.globalObject);
		}
		return record.backend.evalRaw(
			this.#entry.source,
			options?.filename ?? this.filename,
			this.#entry.prelowered,
		);
	}

	/** Creates a fresh context from `sandbox` and runs the compiled script in it. */
	runInNewContext(
		sandbox: Record<string, unknown> = Object.create(null),
		options?: StompVMRunOptions & StompVMContextOptions,
	): unknown {
		const ctx = createContext(sandbox, options);
		return this.runInContext(ctx, options);
	}

	/** Runs the compiled script in the current host global context. */
	runInThisContext(options?: StompVMRunOptions): unknown {
		if (this.#entry.vmScript) {
			return this.#entry.vmScript.runInThisContext({
				timeout: options?.timeout,
			});
		}
		return (0, eval)(this.#entry.source);
	}
}

/** Compiles and runs `code` inside an existing StompVM context. */
export function runInContext(
	code: string,
	contextifiedObject: StompVMContext,
	options?: StompVMRunOptions & StompVMScriptOptions,
): unknown {
	return new Script(code, options).runInContext(contextifiedObject, options);
}

/** Compiles and runs `code` inside a new StompVM context. */
export function runInNewContext(
	code: string,
	sandbox: Record<string, unknown> = Object.create(null),
	options?: StompVMRunOptions & StompVMScriptOptions & StompVMContextOptions,
): unknown {
	return new Script(code, options).runInNewContext(sandbox, options);
}

/** Compiles and runs `code` inside the current host global context. */
export function runInThisContext(
	code: string,
	options?: StompVMRunOptions & StompVMScriptOptions,
): unknown {
	return new Script(code, options).runInThisContext(options);
}

/** Convenience namespace matching `node:vm` shape. */
export const StompVM = {
	Script,
	createContext,
	isContext,
	getContextEnvironment,
	disposeContext,
	runInContext,
	runInNewContext,
	runInThisContext,
} as const;
