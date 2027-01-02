// Built-in Hot Module Reloading (HMR) engine for Stomp interfaces and user code.
// Tracks module dependency graphs, performs incremental AOT recompilation via
// StompVM/BytecodeEngine, runs state-preserving live hot-swap callbacks,
// automatically rolls back on compile/runtime error, and disposes cleanly.

import type {
	BytecodeRuntimeStats,
	ExecutionMode,
} from '../realm/BytecodeEngine';
import {
	createContext,
	disposeContext,
	Script,
	type StompVMContext,
} from '../realm/StompVM';
import type { KernelSubsystem, SubsystemContext } from './Kernel';

export interface HmrHotApi {
	readonly id: string;
	readonly data: Record<string, unknown>;
	accept(cb?: (nextExports: Record<string, unknown>) => void): void;
	dispose(cb: (data: Record<string, unknown>) => void): void;
}

export interface HmrSwapEvent {
	readonly id: string;
	readonly version: number;
	readonly previousExports: Record<string, unknown> | null;
	readonly exports: Record<string, unknown>;
	readonly state: Record<string, unknown>;
	readonly affectedModules: string[];
	readonly stats: BytecodeRuntimeStats;
	readonly cachedDataBytes: number;
}

export interface HmrRollbackEvent {
	readonly id: string;
	readonly version: number;
	readonly phase: 'compile' | 'runtime' | 'swap';
	readonly error: unknown;
	readonly rolledBack: boolean;
}

export interface HmrUpdateResult {
	readonly ok: boolean;
	readonly id: string;
	readonly version: number;
	readonly rolledBack: boolean;
	readonly affectedModules: string[];
	readonly exports?: Record<string, unknown>;
	readonly state?: Record<string, unknown>;
	readonly stats?: BytecodeRuntimeStats;
	readonly cachedDataBytes?: number;
	readonly error?: unknown;
}

export interface HmrLoadOptions {
	dependencies?: readonly string[];
	initialState?: Record<string, unknown>;
	globals?: Record<string, unknown>;
}

export interface HmrEngineOptions {
	executionMode?: ExecutionMode;
	hotThreshold?: number;
	produceCachedData?: boolean;
	debounceMs?: number;
	globals?: Record<string, unknown>;
	onHotSwap?: (event: HmrSwapEvent) => void;
	onRollback?: (event: HmrRollbackEvent) => void;
}

export interface HmrModuleSnapshot {
	readonly id: string;
	readonly version: number;
	readonly source: string;
	readonly dependencies: string[];
	readonly dependents: string[];
	readonly exports: Record<string, unknown>;
	readonly state: Record<string, unknown>;
	readonly stats: BytecodeRuntimeStats;
	readonly cachedDataBytes: number;
	readonly updatedAt: number;
}

interface ModuleRecord {
	id: string;
	source: string;
	version: number;
	dependencies: Set<string>;
	script: Script;
	cachedData: Uint8Array | null;
	context: StompVMContext;
	exports: Record<string, unknown>;
	state: Record<string, unknown>;
	acceptCallbacks: Array<(nextExports: Record<string, unknown>) => void>;
	disposeCallbacks: Array<(data: Record<string, unknown>) => void>;
	updatedAt: number;
}

interface NodeFsWatcherLike {
	close(): void;
}

interface NodeFsLike {
	readFileSync(path: string, encoding: 'utf8'): string;
	watch(
		filename: string,
		listener: (eventType: string, filename: string | null) => void,
	): NodeFsWatcherLike;
}

function tryGetNodeFs(): NodeFsLike | null {
	try {
		const proc = (
			globalThis as {
				process?: { getBuiltinModule?: (id: string) => unknown };
			}
		).process;
		if (proc && typeof proc.getBuiltinModule === 'function') {
			const fsMod = proc.getBuiltinModule('node:fs') as NodeFsLike | undefined;
			if (fsMod && typeof fsMod.readFileSync === 'function') {
				return fsMod;
			}
		}
	} catch {
		// Not running in Node.
	}
	return null;
}

const REQUIRE_DEP_RE = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const IMPORT_DEP_RE =
	/\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT_DEP_RE = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*(?:,|\))/g;

function canStartRegex(source: string, slashIndex: number): boolean {
	let j = slashIndex - 1;
	while (j >= 0 && source.charCodeAt(j) <= 32) j--;
	if (j < 0) return true;
	const ch = source.charCodeAt(j);
	if (
		ch === 40 || // (
		ch === 91 || // [
		ch === 123 || // {
		ch === 44 || // ,
		ch === 59 || // ;
		ch === 58 || // :
		ch === 61 || // =
		ch === 63 || // ?
		ch === 33 || // !
		ch === 38 || // &
		ch === 124 || // |
		ch === 94 || // ^
		ch === 126 || // ~
		ch === 43 || // +
		ch === 45 || // -
		ch === 42 || // *
		ch === 47 || // /
		ch === 37 || // %
		ch === 60 || // <
		ch === 62 // >
	) {
		return true;
	}
	// Check trailing identifier keyword that allows a following regex literal.
	const end = j + 1;
	while (j >= 0) {
		const kc = source.charCodeAt(j);
		if (
			(kc >= 97 && kc <= 122) ||
			(kc >= 65 && kc <= 90) ||
			(kc >= 48 && kc <= 57) ||
			kc === 95 ||
			kc === 36
		) {
			j--;
			continue;
		}
		break;
	}
	const word = source.slice(j + 1, end);
	return (
		word === 'return' ||
		word === 'case' ||
		word === 'throw' ||
		word === 'typeof' ||
		word === 'void' ||
		word === 'delete' ||
		word === 'in' ||
		word === 'of' ||
		word === 'new' ||
		word === 'yield' ||
		word === 'await' ||
		word === 'else' ||
		word === 'do' ||
		word === 'instanceof'
	);
}

function isDepStringContext(source: string, quoteIdx: number): boolean {
	let j = quoteIdx - 1;
	while (j >= 0) {
		const c = source.charCodeAt(j);
		if (c === 32 || c === 9 || c === 10 || c === 13) {
			j--;
			continue;
		}
		break;
	}
	if (j < 0) return false;
	if (source.charCodeAt(j) === 40) {
		j--;
		while (j >= 0) {
			const c = source.charCodeAt(j);
			if (c === 32 || c === 9 || c === 10 || c === 13) {
				j--;
				continue;
			}
			break;
		}
		const end = j + 1;
		while (j >= 0) {
			const c = source.charCodeAt(j);
			if (
				(c >= 97 && c <= 122) ||
				(c >= 65 && c <= 90) ||
				(c >= 48 && c <= 57) ||
				c === 95 ||
				c === 36
			) {
				j--;
				continue;
			}
			break;
		}
		const word = source.slice(j + 1, end);
		return word === 'require' || word === 'import';
	}
	const end = j + 1;
	while (j >= 0) {
		const c = source.charCodeAt(j);
		if (
			(c >= 97 && c <= 122) ||
			(c >= 65 && c <= 90) ||
			(c >= 48 && c <= 57) ||
			c === 95 ||
			c === 36
		) {
			j--;
			continue;
		}
		break;
	}
	const word = source.slice(j + 1, end);
	return word === 'from' || word === 'import';
}

function stripCommentsPreservingStrings(source: string): string {
	const len = source.length;
	let out = '';
	let lastCopy = 0;
	let i = 0;
	while (i < len) {
		const c = source.charCodeAt(i);
		// String / template literals: mask interiors unless in a dependency specifier context.
		if (c === 34 || c === 39 || c === 96) {
			const quote = c;
			const start = i;
			i++;
			while (i < len) {
				const qc = source.charCodeAt(i);
				if (qc === 92 && i + 1 < len) {
					i += 2;
					continue;
				}
				if (qc === quote) {
					i++;
					break;
				}
				i++;
			}
			if (i - start > 2 && !isDepStringContext(source, start)) {
				const q = source[start];
				out += source.slice(lastCopy, start) + q + q;
				lastCopy = i;
			}
			continue;
		}
		if (c === 47 && i + 1 < len) {
			const next = source.charCodeAt(i + 1);
			if (next === 47) {
				out += source.slice(lastCopy, i) + ' ';
				i += 2;
				while (i < len && source.charCodeAt(i) !== 10) i++;
				lastCopy = i;
				continue;
			}
			if (next === 42) {
				out += source.slice(lastCopy, i) + ' ';
				i += 2;
				while (
					i + 1 < len &&
					!(source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47)
				) {
					i++;
				}
				i = i + 1 < len ? i + 2 : len;
				lastCopy = i;
				continue;
			}
			// Regex literal: keep intact so quotes like /"/ do not enter string scanning.
			if (canStartRegex(source, i)) {
				i++;
				let inClass = false;
				while (i < len) {
					const rc = source.charCodeAt(i);
					if (rc === 92 && i + 1 < len) {
						i += 2;
						continue;
					}
					if (rc === 91) {
						inClass = true;
						i++;
						continue;
					}
					if (rc === 93 && inClass) {
						inClass = false;
						i++;
						continue;
					}
					if (rc === 10 || rc === 13) {
						break;
					}
					if (rc === 47 && !inClass) {
						i++;
						break;
					}
					i++;
				}
				continue;
			}
		}
		i++;
	}
	if (lastCopy === 0) return source;
	return lastCopy < len ? out + source.slice(lastCopy) : out;
}

/** Extracts static require(), import/export, and string-literal dynamic import() specifiers from JS source. */
export function extractModuleDependencies(source: string): string[] {
	const cleaned = stripCommentsPreservingStrings(source);
	const found = new Set<string>();

	let match: RegExpExecArray | null;
	REQUIRE_DEP_RE.lastIndex = 0;
	while ((match = REQUIRE_DEP_RE.exec(cleaned)) !== null) {
		found.add(match[1]);
	}
	IMPORT_DEP_RE.lastIndex = 0;
	while ((match = IMPORT_DEP_RE.exec(cleaned)) !== null) {
		found.add(match[1]);
	}
	DYNAMIC_IMPORT_DEP_RE.lastIndex = 0;
	while ((match = DYNAMIC_IMPORT_DEP_RE.exec(cleaned)) !== null) {
		found.add(match[1]);
	}
	return Array.from(found);
}

const PLAIN_CLONE_FALLBACK = Symbol('plain-clone-fallback');

function clonePlain(
	value: unknown,
	depth: number,
	seen: Set<object> | null,
): unknown {
	if (depth > 16) return PLAIN_CLONE_FALLBACK;
	if (
		value === null ||
		value === undefined ||
		typeof value === 'string' ||
		typeof value === 'number' ||
		typeof value === 'boolean'
	) {
		return value;
	}
	if (typeof value !== 'object') return PLAIN_CLONE_FALLBACK;
	let visited = seen;
	if (visited !== null) {
		if (visited.has(value)) return PLAIN_CLONE_FALLBACK;
		visited.add(value);
	}
	if (Array.isArray(value)) {
		const len = value.length;
		const out = new Array(len);
		for (let i = 0; i < len; i++) {
			if (!Object.prototype.hasOwnProperty.call(value, i)) {
				return PLAIN_CLONE_FALLBACK;
			}
			const elem = value[i];
			if (elem !== null && typeof elem === 'object' && visited === null) {
				visited = new Set<object>();
				visited.add(value);
			}
			const c = clonePlain(elem, depth + 1, visited);
			if (c === PLAIN_CLONE_FALLBACK) return PLAIN_CLONE_FALLBACK;
			out[i] = c;
		}
		return out;
	}
	if (Object.getPrototypeOf(value) !== Object.prototype) {
		return PLAIN_CLONE_FALLBACK;
	}
	const rec = value as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const k in rec) {
		if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
		const desc = Object.getOwnPropertyDescriptor(rec, k);
		if (!desc || desc.get || desc.set) return PLAIN_CLONE_FALLBACK;
		const prop = desc.value;
		if (prop !== null && typeof prop === 'object' && visited === null) {
			visited = new Set<object>();
			visited.add(value);
		}
		const c = clonePlain(prop, depth + 1, visited);
		if (c === PLAIN_CLONE_FALLBACK) return PLAIN_CLONE_FALLBACK;
		if (k === '__proto__') {
			Object.defineProperty(out, k, {
				value: c,
				enumerable: true,
				configurable: true,
				writable: true,
			});
		} else {
			out[k] = c;
		}
	}
	return out;
}

function cloneStateSafe(
	state: Record<string, unknown>,
): Record<string, unknown> {
	const fast = clonePlain(state, 0, null);
	if (fast !== PLAIN_CLONE_FALLBACK) {
		return fast as Record<string, unknown>;
	}
	try {
		return structuredClone(state);
	} catch {
		return { ...state };
	}
}

function setToArray<T>(s: ReadonlySet<T>): T[] {
	const n = s.size;
	if (n === 0) return [];
	if (n === 1) return [s.values().next().value!];
	const out: T[] = new Array(n);
	let i = 0;
	for (const item of s) out[i++] = item;
	return out;
}

export class HmrEngine implements KernelSubsystem {
	readonly name = 'hmr';
	readonly version = '1.0.0';

	readonly #executionMode: ExecutionMode;
	readonly #hotThreshold: number;
	readonly #produceCachedData: boolean;
	readonly #debounceMs: number;
	readonly #baseGlobals: Record<string, unknown>;

	#modules = new Map<string, ModuleRecord>();
	#dependents = new Map<string, Set<string>>();
	#swapListeners = new Set<(event: HmrSwapEvent) => void>();
	#rollbackListeners = new Set<(event: HmrRollbackEvent) => void>();
	#watchers = new Map<string, NodeFsWatcherLike>();
	#debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
	#disposed = false;

	constructor(options: HmrEngineOptions = {}) {
		this.#executionMode = options.executionMode ?? 'tiered';
		const rawHotThreshold = options.hotThreshold ?? 20;
		this.#hotThreshold = Number.isFinite(rawHotThreshold)
			? Math.max(1, Math.floor(rawHotThreshold))
			: 20;
		this.#produceCachedData = options.produceCachedData ?? true;
		const rawDebounceMs = options.debounceMs ?? 30;
		this.#debounceMs = Number.isFinite(rawDebounceMs)
			? Math.max(0, rawDebounceMs)
			: 30;
		this.#baseGlobals = options.globals ? { ...options.globals } : {};

		if (options.onHotSwap) {
			this.#swapListeners.add(options.onHotSwap);
		}
		if (options.onRollback) {
			this.#rollbackListeners.add(options.onRollback);
		}
	}

	get isDisposed(): boolean {
		return this.#disposed;
	}

	init(_ctx: SubsystemContext): void {
		// Zero-overhead init; modules load lazily on demand.
	}

	stop(_ctx: SubsystemContext): void {
		this.#stopWatchers();
	}

	/** Subscribes to live hot-swap notifications. Returns an unsubscribe function. */
	onHotSwap(listener: (event: HmrSwapEvent) => void): () => void {
		this.#assertAlive();
		this.#swapListeners.add(listener);
		return () => {
			this.#swapListeners.delete(listener);
		};
	}

	/** Subscribes to compile/runtime rollback notifications. Returns an unsubscribe function. */
	onRollback(listener: (event: HmrRollbackEvent) => void): () => void {
		this.#assertAlive();
		this.#rollbackListeners.add(listener);
		return () => {
			this.#rollbackListeners.delete(listener);
		};
	}

	/** Loads a module for the first time or updates it if already registered. */
	loadModule(
		id: string,
		source: string,
		options: HmrLoadOptions = {},
	): HmrUpdateResult {
		this.#assertAlive();
		if (this.#modules.has(id)) {
			return this.updateModule(id, source, options);
		}
		return this.#compileAndApply(id, source, null, options);
	}

	/** Incrementally recompiles and hot-swaps an existing module with rollback on error. */
	updateModule(
		id: string,
		nextSource: string,
		options: HmrLoadOptions = {},
	): HmrUpdateResult {
		this.#assertAlive();
		const prev = this.#modules.get(id) ?? null;
		return this.#compileAndApply(id, nextSource, prev, options);
	}

	/** Returns direct dependencies of a module. */
	getDependencies(id: string): string[] {
		const mod = this.#modules.get(id);
		return mod ? setToArray(mod.dependencies) : [];
	}

	/** Returns direct dependents of a module. */
	getDependents(id: string): string[] {
		const deps = this.#dependents.get(id);
		return deps ? setToArray(deps) : [];
	}

	/** Computes transitive affected modules (BFS starting at `id`). */
	getAffectedModules(id: string): string[] {
		const visited = new Set<string>([id]);
		const queue: string[] = [id];
		let head = 0;
		while (head < queue.length) {
			const current = queue[head++];
			const deps = this.#dependents.get(current);
			if (deps) {
				for (const d of deps) {
					if (!visited.has(d)) {
						visited.add(d);
						queue.push(d);
					}
				}
			}
		}
		return queue;
	}

	/** Returns a read-only snapshot of a loaded module. */
	getModule(id: string): HmrModuleSnapshot | undefined {
		const mod = this.#modules.get(id);
		if (!mod) return undefined;
		return {
			id: mod.id,
			version: mod.version,
			source: mod.source,
			dependencies: setToArray(mod.dependencies),
			dependents: this.getDependents(id),
			exports: mod.exports,
			state: mod.state,
			stats: mod.script.stats(),
			cachedDataBytes: mod.cachedData ? mod.cachedData.byteLength : 0,
			updatedAt: mod.updatedAt,
		};
	}

	/** Returns all registered module IDs. */
	listModules(): string[] {
		const n = this.#modules.size;
		if (n === 0) return [];
		if (n === 1) return [this.#modules.keys().next().value!];
		const out: string[] = new Array(n);
		let i = 0;
		for (const k of this.#modules.keys()) out[i++] = k;
		return out;
	}

	/**
	 * Watches a file on disk (Node only) and triggers `updateModule` on change.
	 * Returns an unwatch function.
	 */
	watchFile(
		filePath: string,
		onResult?: (result: HmrUpdateResult) => void,
	): () => void {
		this.#assertAlive();
		const fsMod = tryGetNodeFs();
		if (!fsMod) {
			throw new Error('watchFile requires Node.js fs support');
		}

		// Perform initial load if not already loaded.
		if (!this.#modules.has(filePath)) {
			const initialSource = fsMod.readFileSync(filePath, 'utf8');
			const initialResult = this.loadModule(filePath, initialSource);
			onResult?.(initialResult);
		}

		if (this.#watchers.has(filePath)) {
			return () => this.unwatchFile(filePath);
		}

		const watcher = fsMod.watch(filePath, () => {
			if (this.#disposed) return;
			const existingTimer = this.#debounceTimers.get(filePath);
			if (existingTimer) {
				clearTimeout(existingTimer);
			}
			const timer = setTimeout(() => {
				this.#debounceTimers.delete(filePath);
				if (this.#disposed) return;
				try {
					const nextSource = fsMod.readFileSync(filePath, 'utf8');
					const result = this.updateModule(filePath, nextSource);
					onResult?.(result);
				} catch (err) {
					const prev = this.#modules.get(filePath);
					const fallback: HmrUpdateResult = {
						ok: false,
						id: filePath,
						version: prev?.version ?? 0,
						rolledBack: Boolean(prev),
						affectedModules: [],
						error: err,
					};
					onResult?.(fallback);
				}
			}, this.#debounceMs);
			this.#debounceTimers.set(filePath, timer);
		});

		this.#watchers.set(filePath, watcher);
		return () => this.unwatchFile(filePath);
	}

	/** Stops watching a specific file. */
	unwatchFile(filePath: string): void {
		const timer = this.#debounceTimers.get(filePath);
		if (timer) {
			clearTimeout(timer);
			this.#debounceTimers.delete(filePath);
		}
		const watcher = this.#watchers.get(filePath);
		if (watcher) {
			watcher.close();
			this.#watchers.delete(filePath);
		}
	}

	/** Deterministically disposes watchers, timers, VM contexts, and graph state. */
	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#stopWatchers();
		for (const mod of this.#modules.values()) {
			disposeContext(mod.context);
		}
		this.#modules.clear();
		this.#dependents.clear();
		this.#swapListeners.clear();
		this.#rollbackListeners.clear();
	}

	#compileAndApply(
		id: string,
		source: string,
		prev: ModuleRecord | null,
		options: HmrLoadOptions,
	): HmrUpdateResult {
		const nextVersion = prev ? prev.version + 1 : 1;

		// 1. Incremental AOT compile via StompVM.Script + BytecodeEngine.
		let script: Script;
		let cachedData: Uint8Array | null = null;
		try {
			script = new Script(source, {
				filename: id,
				executionMode: this.#executionMode,
				hotThreshold: this.#hotThreshold,
				produceCachedData: this.#produceCachedData,
			});
			if (script.cachedDataProduced) {
				cachedData = script.createCachedData();
			}
		} catch (err) {
			this.#emitRollback({
				id,
				version: prev?.version ?? 0,
				phase: 'compile',
				error: err,
				rolledBack: Boolean(prev),
			});
			return {
				ok: false,
				id,
				version: prev?.version ?? 0,
				rolledBack: Boolean(prev),
				affectedModules: [],
				error: err,
			};
		}

		// 2. Snapshot state so runtime or swap errors can roll back cleanly.
		const prevStateSnapshot = prev ? cloneStateSafe(prev.state) : null;
		const nextState: Record<string, unknown> = prev
			? cloneStateSafe(prev.state)
			: options.initialState
				? cloneStateSafe(options.initialState)
				: {};

		const nextExports: Record<string, unknown> = {};
		const moduleObj = { exports: nextExports };
		const nextAcceptCallbacks: Array<
			(nextExports: Record<string, unknown>) => void
		> = [];
		const nextDisposeCallbacks: Array<(data: Record<string, unknown>) => void> =
			[];

		// Run previous dispose hooks against nextState so the module can persist state.
		if (prev) {
			for (const disposeCb of prev.disposeCallbacks) {
				try {
					disposeCb(nextState);
				} catch {
					// Keep going; rollback snapshot protects previous state.
				}
			}
		}

		const hotApi: HmrHotApi = {
			id,
			data: nextState,
			accept(cb) {
				if (cb) nextAcceptCallbacks.push(cb);
			},
			dispose(cb) {
				nextDisposeCallbacks.push(cb);
			},
		};

		const requireFn = (specifier: string): Record<string, unknown> => {
			const dep = this.#modules.get(specifier);
			if (!dep) {
				throw new Error(`HMR module '${specifier}' is not loaded`);
			}
			return dep.exports;
		};

		const sandbox: Record<string, unknown> = { ...this.#baseGlobals };
		if (options.globals) Object.assign(sandbox, options.globals);
		sandbox.exports = nextExports;
		sandbox.module = moduleObj;
		sandbox.hot = hotApi;
		sandbox.require = requireFn;
		const nextCtx = createContext(sandbox, {
			name: `hmr:${id}@${nextVersion}`,
		});

		// 3. Execute compiled script in isolated StompVM context.
		try {
			script.runInContext(nextCtx);
		} catch (err) {
			disposeContext(nextCtx);
			if (prev && prevStateSnapshot) {
				prev.state = prevStateSnapshot;
			}
			this.#emitRollback({
				id,
				version: prev?.version ?? 0,
				phase: 'runtime',
				error: err,
				rolledBack: Boolean(prev),
			});
			return {
				ok: false,
				id,
				version: prev?.version ?? 0,
				rolledBack: Boolean(prev),
				affectedModules: [],
				error: err,
			};
		}

		const resolvedExports =
			typeof moduleObj.exports === 'object' && moduleObj.exports !== null
				? (moduleObj.exports as Record<string, unknown>)
				: { default: moduleObj.exports };

		// 4. Compute dependency edges and affected dependents.
		const nextDeps = new Set<string>(extractModuleDependencies(source));
		if (options.dependencies) {
			for (const dep of options.dependencies) {
				nextDeps.add(dep);
			}
		}
		const affectedModules = this.getAffectedModules(id);
		const stats = script.stats();
		const cachedDataBytes = cachedData ? cachedData.byteLength : 0;

		const swapEvent: HmrSwapEvent = {
			id,
			version: nextVersion,
			previousExports: prev ? prev.exports : null,
			exports: resolvedExports,
			state: nextState,
			affectedModules,
			stats,
			cachedDataBytes,
		};

		// 5. Run live hot-swap callbacks; roll back if any callback throws.
		try {
			if (prev) {
				for (const acceptCb of prev.acceptCallbacks) {
					acceptCb(resolvedExports);
				}
			}
			for (const listener of this.#swapListeners) {
				listener(swapEvent);
			}
		} catch (err) {
			disposeContext(nextCtx);
			if (prev && prevStateSnapshot) {
				prev.state = prevStateSnapshot;
			}
			this.#emitRollback({
				id,
				version: prev?.version ?? 0,
				phase: 'swap',
				error: err,
				rolledBack: Boolean(prev),
			});
			return {
				ok: false,
				id,
				version: prev?.version ?? 0,
				rolledBack: Boolean(prev),
				affectedModules: [],
				error: err,
			};
		}

		// 6. Commit the new module record and update dependency graph edges.
		if (prev) {
			for (const oldDep of prev.dependencies) {
				this.#dependents.get(oldDep)?.delete(id);
			}
			disposeContext(prev.context);
		}
		for (const dep of nextDeps) {
			let set = this.#dependents.get(dep);
			if (!set) {
				set = new Set<string>();
				this.#dependents.set(dep, set);
			}
			set.add(id);
		}

		const nextRecord: ModuleRecord = {
			id,
			source,
			version: nextVersion,
			dependencies: nextDeps,
			script,
			cachedData,
			context: nextCtx,
			exports: resolvedExports,
			state: nextState,
			acceptCallbacks: nextAcceptCallbacks,
			disposeCallbacks: nextDisposeCallbacks,
			updatedAt: Date.now(),
		};
		this.#modules.set(id, nextRecord);

		return {
			ok: true,
			id,
			version: nextVersion,
			rolledBack: false,
			affectedModules,
			exports: resolvedExports,
			state: nextState,
			stats,
			cachedDataBytes,
		};
	}

	#stopWatchers(): void {
		for (const timer of this.#debounceTimers.values()) {
			clearTimeout(timer);
		}
		this.#debounceTimers.clear();
		for (const watcher of this.#watchers.values()) {
			try {
				watcher.close();
			} catch {
				// Ignore watcher close errors.
			}
		}
		this.#watchers.clear();
	}

	#emitRollback(event: HmrRollbackEvent): void {
		for (const listener of this.#rollbackListeners) {
			listener(event);
		}
	}

	#assertAlive(): void {
		if (this.#disposed) {
			throw new Error('HmrEngine has been disposed');
		}
	}
}
