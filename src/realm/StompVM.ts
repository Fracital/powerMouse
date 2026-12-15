// node:vm-compatible execution API backed by StompRealm's isolated realm
// backends, virtualized RealmEnvironment, and content-hash compilation cache.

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
}

export interface StompVMRunOptions {
	filename?: string;
	timeout?: number;
}

export type StompVMContext = Record<string, unknown>;

interface ContextRecord {
	readonly backend: RealmBackend;
	readonly environment: RealmEnvironment;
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
	sandbox: Record<string, unknown> = {},
	options: StompVMContextOptions = {},
): StompVMContext {
	if (typeof sandbox !== 'object' || sandbox === null) {
		throw new TypeError('sandbox must be an object');
	}
	if (CONTEXT_REGISTRY.has(sandbox)) {
		return sandbox;
	}

	const environment = new RealmEnvironment(options);
	const backend = createRealmBackend(options.isolationMode ?? 'auto', sandbox);

	const shouldExposeEnv =
		options.exposeEnvironment ??
		Boolean(
			options.origin ||
			options.url ||
			options.network ||
			options.csp ||
			options.consoleHook,
		);

	if (shouldExposeEnv) {
		backend.installEnvironment(environment, options.consoleHook);
	}
	if (options.freezeIntrinsics) {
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
	record.environment.dispose();
	record.backend.dispose();
}

/**
 * Compiles JS once (keyed by content hash) and runs it across StompVM contexts
 * or the current host context.
 */
export class Script {
	readonly filename: string;
	readonly contentHash: string;
	readonly cacheHit: boolean;
	readonly #entry: CompiledEntry;

	constructor(code: string, options: StompVMScriptOptions = {}) {
		if (typeof code !== 'string') {
			throw new TypeError('Script code must be a string');
		}
		this.filename = options.filename ?? 'stomp-vm.js';
		const originalHash = hashContent(code);
		const cacheKey = `${this.filename}\0${getRewriterId(options.rewriter)}\0${originalHash}`;
		this.contentHash = hashContent(cacheKey);

		const existing = SCRIPT_COMPILE_CACHE.get(this.contentHash);
		if (existing && existing.originalSource === code) {
			this.cacheHit = true;
			this.#entry = existing;
			return;
		}

		const rewrittenOut = options.rewriter
			? normalizeRewriterResult(
					options.rewriter(code, { type: 'script', specifier: this.filename }),
				)
			: { code };
		const rewritten = rewrittenOut.code;
		const prelowered = rewrittenOut.prelowered === true;

		this.cacheHit = false;
		const vm = tryGetNodeVM();
		const vmScript = vm
			? new vm.Script(rewritten, { filename: this.filename })
			: null;

		let compiledFn: ((scope: Record<string, unknown>) => unknown) | null = null;
		if (!vmScript) {
			compiledFn = prelowered
				? (new Function('__stomp_env__', rewritten) as (
						scope: Record<string, unknown>,
					) => unknown)
				: (new Function(
						'__scope__',
						`with (__scope__) { return eval(${JSON.stringify(rewritten)}); }`,
					) as (scope: Record<string, unknown>) => unknown);
		}

		const entry: CompiledEntry = {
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
				SCRIPT_COMPILE_CACHE.delete(oldest);
			}
		}
		SCRIPT_COMPILE_CACHE.set(this.contentHash, entry);
		this.#entry = entry;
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
		sandbox: Record<string, unknown> = {},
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
	sandbox: Record<string, unknown> = {},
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
