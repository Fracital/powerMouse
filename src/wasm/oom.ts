// WebAssembly out-of-memory detection, idle-resource reclamation, and
// retry-after-cleanup wrappers for WASM compilation and instantiation.
//
// Chromium/ChromeOS/Windows reserve 4-10 GiB of virtual address space per
// WebAssembly.Memory guard region. When multiple workers or stale WASM
// instances accumulate, WebAssembly.instantiate() / new WebAssembly.Instance()
// throws RangeError ("Out of memory" / "Cannot allocate Wasm memory for new
// instance"). Registering idle-worker and instance-cache reclaimers here lets
// any WASM call site evict idle address space, yield a macrotask for V8/JSC
// to reclaim unmapped guard pages, and retry once cleanly.

export interface WasmOomRecoveryOptions {
	/** Optional caller-specific cleanup invoked on OOM before retrying. */
	onOom?: (error: unknown) => void | Promise<void>;
	/** Macrotask delay (ms) before retrying async instantiation (default: 0). */
	retryDelayMs?: number;
	/** Label included in the error if the retry also fails with OOM. */
	label?: string;
}

const WASM_OOM_PATTERN =
	/out of memory|cannot allocate wasm memory|unable to grow|could not allocate.*memory|webassembly\.memory/i;

const WASM_DIRECT_OOM_PATTERN =
	/webassembly\.(instantiate|compile|instance|memory).*out of memory|cannot allocate wasm memory/i;

const reclaimers = new Set<() => void>();

/**
 * Returns true when `error` indicates a WebAssembly memory allocation or
 * virtual-address-space exhaustion failure (`RangeError: WebAssembly.instantiate():
 * Out of memory`, `Cannot allocate Wasm memory for new instance`, etc.).
 */
export function isWasmOomError(error: unknown): boolean {
	if (!error || typeof error !== 'object') return false;
	const name = (error as { name?: unknown }).name;
	const message =
		typeof (error as { message?: unknown }).message === 'string'
			? (error as { message: string }).message
			: '';
	if (
		(error instanceof RangeError || name === 'RangeError') &&
		WASM_OOM_PATTERN.test(message)
	) {
		return true;
	}
	return WASM_DIRECT_OOM_PATTERN.test(message);
}

/**
 * Registers a synchronous cleanup callback (e.g. evicting idle WorkerPool
 * workers or cached WASM instances) invoked whenever a WASM OOM is caught.
 * Returns an unregister function.
 */
export function registerWasmOomReclaimer(reclaimer: () => void): () => void {
	reclaimers.add(reclaimer);
	return () => {
		reclaimers.delete(reclaimer);
	};
}

/**
 * Runs every registered OOM reclaimer to release idle WASM instances and
 * idle worker virtual address space. Returns the number of reclaimers invoked.
 */
export function reclaimWasmMemory(): number {
	const sz = reclaimers.size;
	if (sz === 0) return 0;
	if (sz === 1) {
		const reclaimer = reclaimers.values().next().value!;
		try {
			reclaimer();
			return 1;
		} catch {
			return 0;
		}
	}
	let count = 0;
	for (const reclaimer of Array.from(reclaimers)) {
		try {
			reclaimer();
			count++;
		} catch {
			// Best-effort cleanup; never let one reclaimer block others.
		}
	}
	return count;
}

function yieldMacrotask(delayMs: number): Promise<void> {
	if (typeof setTimeout === 'function') {
		return new Promise<void>((resolve) => {
			setTimeout(resolve, Math.max(0, delayMs));
		});
	}
	return Promise.resolve();
}

function formatOomError(label: string | undefined, error: unknown): RangeError {
	const detail = error instanceof Error ? error.message : String(error);
	const prefix = label ? `WebAssembly OOM (${label})` : 'WebAssembly OOM';
	const wrapped = new RangeError(
		`${prefix}: ${detail}. Evicted idle workers and WASM caches, but virtual address space remains exhausted; close unused tabs or reduce concurrent workers.`,
	);
	(wrapped as RangeError & { cause?: unknown }).cause = error;
	return wrapped;
}

/**
 * Runs an async WebAssembly compile/instantiate operation. On a WASM OOM
 * (`RangeError` / `Out of memory` / `Cannot allocate Wasm memory`), invokes
 * `options.onOom` and all registered reclaimers, yields a macrotask so V8/JSC
 * can reclaim unmapped guard regions, and retries once before surfacing an
 * actionable `RangeError`.
 */
export async function instantiateWithOomRecovery<T>(
	factory: () => Promise<T>,
	options?: WasmOomRecoveryOptions,
): Promise<T> {
	try {
		return await factory();
	} catch (firstError) {
		if (!isWasmOomError(firstError)) throw firstError;
		try {
			await options?.onOom?.(firstError);
		} catch {
			// Continue with global reclaimers even if local hook throws.
		}
		reclaimWasmMemory();
		await yieldMacrotask(options?.retryDelayMs ?? 0);
		try {
			return await factory();
		} catch (retryError) {
			if (isWasmOomError(retryError)) {
				throw formatOomError(options?.label, retryError);
			}
			throw retryError;
		}
	}
}

/**
 * Synchronous counterpart of `instantiateWithOomRecovery` for
 * `new WebAssembly.Instance(...)` / `new WebAssembly.Module(...)` call sites.
 * Reclaims idle caches/workers synchronously and retries once on WASM OOM.
 */
export function instantiateSyncWithOomRecovery<T>(
	factory: () => T,
	options?: Pick<WasmOomRecoveryOptions, 'label'> & {
		onOom?: (error: unknown) => void;
	},
): T {
	try {
		return factory();
	} catch (firstError) {
		if (!isWasmOomError(firstError)) throw firstError;
		try {
			options?.onOom?.(firstError);
		} catch {
			// Continue with global reclaimers.
		}
		reclaimWasmMemory();
		try {
			return factory();
		} catch (retryError) {
			if (isWasmOomError(retryError)) {
				throw formatOomError(options?.label, retryError);
			}
			throw retryError;
		}
	}
}

/**
 * Caps the number of concurrent `RewriteWorkers` on low-memory devices
 * (`navigator.deviceMemory <= 4`, such as 4 GB Chromebooks) so multiple
 * rewrite workers never exhaust WASM virtual address space.
 */
export function capRewriteWorkers(
	requested: number,
	deviceMemory?: number,
): number {
	const count = Math.max(0, Math.floor(requested));
	if (count === 0) return 0;
	const mem =
		typeof deviceMemory === 'number'
			? deviceMemory
			: typeof navigator === 'object' && navigator !== null
				? (navigator as Navigator & { deviceMemory?: number }).deviceMemory
				: undefined;
	if (typeof mem === 'number' && mem > 0 && mem <= 2) {
		return Math.min(1, count);
	}
	if (typeof mem === 'number' && mem > 0 && mem <= 4) {
		const cores =
			typeof navigator === 'object' && navigator !== null
				? navigator.hardwareConcurrency
				: undefined;
		return Math.min(typeof cores === 'number' && cores >= 4 ? 2 : 1, count);
	}
	return Math.min(16, count);
}
