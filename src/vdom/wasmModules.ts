/**
 * Host-side single-fetch, single-compile cache for STomp's Rust/WASM modules
 * (`lowerer.wasm`, `scopedCss.wasm`, `vdomCore.wasm`).
 *
 * Pre-compiled `WebAssembly.Module` objects are structured-cloned directly into
 * VDOM Web Workers via `postMessage`, eliminating duplicate per-tab fetches and
 * ensuring every worker runs Rust/WASM from script #1 and stylesheet #1.
 */

import { initBrotliDecWasmAsync } from '../edgeBundleWire';
import { initScopedCssWasm } from './scopedCssWasm';
import { initVdomCoreWasm } from './vdomCoreWasm';

export interface PrecompiledVdomWasmModules {
	lowerer?: WebAssembly.Module;
	scopedCss?: WebAssembly.Module;
	vdomCore?: WebAssembly.Module;
}

const WASM_FILES: Array<[keyof PrecompiledVdomWasmModules, string]> = [
	['lowerer', 'lowerer.wasm'],
	['scopedCss', 'scopedCss.wasm'],
	['vdomCore', 'vdomCore.wasm'],
];

const WASM_FILENAMES: Record<keyof PrecompiledVdomWasmModules, string> = {
	lowerer: 'lowerer.wasm',
	scopedCss: 'scopedCss.wasm',
	vdomCore: 'vdomCore.wasm',
};

const WASM_CACHE_SYMBOL = Symbol.for('stomp.vdomWasmModules');

interface VdomWasmModuleCache {
	compiledModules: PrecompiledVdomWasmModules;
	modulePromises: Partial<
		Record<
			keyof PrecompiledVdomWasmModules,
			Promise<WebAssembly.Module | undefined>
		>
	>;
	loadPromise: Promise<PrecompiledVdomWasmModules> | null;
}

function getSharedWasmCache(): VdomWasmModuleCache {
	const host = globalThis as Record<symbol, unknown>;
	const existing = host[WASM_CACHE_SYMBOL] as VdomWasmModuleCache | undefined;
	if (existing && typeof existing === 'object') {
		return existing;
	}
	const created: VdomWasmModuleCache = {
		compiledModules: {},
		modulePromises: {},
		loadPromise: null,
	};
	host[WASM_CACHE_SYMBOL] = created;
	return created;
}

const localInited = new Set<keyof PrecompiledVdomWasmModules>();

function initModuleLocally(
	key: keyof PrecompiledVdomWasmModules,
	mod: WebAssembly.Module | undefined,
): void {
	if (!mod || localInited.has(key)) return;
	if (key === 'scopedCss') {
		try {
			initScopedCssWasm(mod);
			localInited.add(key);
		} catch {
			// Ignore if instantiation fails on host thread.
		}
	} else if (key === 'vdomCore') {
		try {
			initVdomCoreWasm(mod);
			localInited.add(key);
		} catch {
			// Ignore if instantiation fails on host thread.
		}
	} else {
		localInited.add(key);
	}
}

function initCachedModulesLocally(mods: PrecompiledVdomWasmModules): void {
	for (const [key] of WASM_FILES) {
		initModuleLocally(key, mods[key]);
	}
}

function isHttpOrHttps(s: string): boolean {
	if (s.length < 7 || s.charCodeAt(0) !== 104) return false;
	if (
		s.charCodeAt(1) !== 116 ||
		s.charCodeAt(2) !== 116 ||
		s.charCodeAt(3) !== 112
	)
		return false;
	const c4 = s.charCodeAt(4);
	if (c4 === 115) {
		return (
			s.length >= 8 &&
			s.charCodeAt(5) === 58 &&
			s.charCodeAt(6) === 47 &&
			s.charCodeAt(7) === 47
		);
	}
	return c4 === 58 && s.charCodeAt(5) === 47 && s.charCodeAt(6) === 47;
}

function resolveCandidateUrls(filename: string, scope?: string): string[] {
	const out: string[] = [];
	const add = (u: string) => {
		if (u && !out.includes(u)) out.push(u);
	};
	if (scope) {
		try {
			const base = scope.endsWith('/') ? scope : `${scope}/`;
			add(`${base}${filename}`);
		} catch {
			// Ignore malformed scope.
		}
	}
	try {
		const metaUrl = import.meta.url;
		if (typeof metaUrl === 'string' && isHttpOrHttps(metaUrl)) {
			add(new URL(filename, metaUrl).href);
		}
	} catch {
		// Ignore environments without import.meta.url.
	}
	add(`/runtime/${filename}`);
	add(`/stomp/${filename}`);
	return out;
}

function isFileScheme(url: string): boolean {
	const len = url.length;
	let ws = 0;
	while (ws < len && url.charCodeAt(ws) <= 32) ws++;
	if (ws < len && url.charCodeAt(ws) > 127) {
		return url.trim().toLowerCase().startsWith('file:');
	}
	return (
		len - ws >= 5 &&
		(url.charCodeAt(ws) | 32) === 102 &&
		(url.charCodeAt(ws + 1) | 32) === 105 &&
		(url.charCodeAt(ws + 2) | 32) === 108 &&
		(url.charCodeAt(ws + 3) | 32) === 101 &&
		url.charCodeAt(ws + 4) === 58
	);
}

async function fetchAndCompile(
	filename: string,
	scope?: string,
): Promise<WebAssembly.Module | undefined> {
	if (
		typeof globalThis.fetch !== 'function' ||
		typeof WebAssembly !== 'object'
	) {
		return undefined;
	}
	for (const url of resolveCandidateUrls(filename, scope)) {
		if (isFileScheme(url)) continue;
		try {
			const resp = await globalThis.fetch(url);
			if (!resp.ok) {
				resp.body?.cancel().catch(() => {});
				continue;
			}
			if (typeof WebAssembly.compileStreaming === 'function') {
				try {
					return await WebAssembly.compileStreaming(resp.clone());
				} catch {
					// Fall back to ArrayBuffer compile when MIME type is generic.
				}
			}
			const bytes = await resp.arrayBuffer();
			return await WebAssembly.compile(bytes);
		} catch {
			// Try next candidate URL.
		}
	}
	return undefined;
}

/**
 * Returns the compiled `WebAssembly.Module` for `key`, reusing any cached
 * module or in-flight host-thread fetch/compile promise.
 */
export function getOrLoadPrecompiledWasmModule(
	key: keyof PrecompiledVdomWasmModules,
	scope?: string,
): Promise<WebAssembly.Module | undefined> {
	const cache = getSharedWasmCache();
	if (cache.compiledModules[key]) {
		initModuleLocally(key, cache.compiledModules[key]);
		return Promise.resolve(cache.compiledModules[key]);
	}
	const existing = cache.modulePromises[key];
	if (existing) {
		return existing.then((mod) => {
			initModuleLocally(key, mod);
			return mod;
		});
	}
	const filename = WASM_FILENAMES[key];
	const promise = fetchAndCompile(filename, scope).then((mod) => {
		if (mod) {
			cache.compiledModules[key] = mod;
			initModuleLocally(key, mod);
		} else {
			delete cache.modulePromises[key];
		}
		return mod;
	});
	cache.modulePromises[key] = promise;
	return promise;
}

/**
 * Fetches and compiles `lowerer.wasm`, `scopedCss.wasm`, and `vdomCore.wasm`
 * once per host page. Safe to call concurrently from multiple tabs.
 */
export function loadPrecompiledVdomWasmModules(
	scope?: string,
): Promise<PrecompiledVdomWasmModules> {
	const cache = getSharedWasmCache();
	if (cache.loadPromise) {
		return cache.loadPromise.then((mods) => {
			initCachedModulesLocally(mods);
			return mods;
		});
	}
	cache.loadPromise = (async () => {
		await Promise.all(
			WASM_FILES.map(([key]) => getOrLoadPrecompiledWasmModule(key, scope)),
		);
		const mods = cache.compiledModules;
		if (!mods.lowerer || !mods.scopedCss || !mods.vdomCore) {
			cache.loadPromise = null;
		}
		return mods;
	})();
	return cache.loadPromise;
}

/**
 * Kicks off parallel fetch and compile of `lowerer.wasm`, `scopedCss.wasm`,
 * and `vdomCore.wasm` into the shared host cache so subsequent
 * `loadPrecompiledVdomWasmModules()` calls resolve immediately. Safe to call in
 * non-browser environments or when `fetch` / `WebAssembly` are unavailable.
 */
export function prewarmVdomWasmModules(
	scope?: string,
): Promise<PrecompiledVdomWasmModules> {
	const cache = getSharedWasmCache();
	if (
		typeof globalThis.fetch !== 'function' ||
		typeof WebAssembly !== 'object'
	) {
		return Promise.resolve(cache.compiledModules);
	}
	void initBrotliDecWasmAsync(
		scope
			? `${scope.endsWith('/') ? scope : `${scope}/`}brotliDec.wasm`
			: undefined,
	);
	return loadPrecompiledVdomWasmModules(scope);
}

/** Returns any already-compiled modules synchronously (non-blocking). */
export function getCachedVdomWasmModules(): PrecompiledVdomWasmModules {
	return getSharedWasmCache().compiledModules;
}

/**
 * Sends pre-compiled `WebAssembly.Module` objects to a worker using structured
 * clone (outside TLV `WireProtocol`, which carries plain bytes/values only).
 */
export function sendWasmModulesToWorker(
	worker: { postMessage(message: unknown): void },
	tabId: string,
	scope?: string,
): void {
	const post = (mods: PrecompiledVdomWasmModules) => {
		if (!mods.lowerer && !mods.scopedCss && !mods.vdomCore) return;
		try {
			worker.postMessage({
				type: 'STOMP_WASM_MODULES',
				tabId,
				lowerer: mods.lowerer,
				scopedCss: mods.scopedCss,
				vdomCore: mods.vdomCore,
			});
		} catch {
			// Ignore terminated worker errors.
		}
	};
	const { compiledModules } = getSharedWasmCache();
	if (
		compiledModules.lowerer &&
		compiledModules.scopedCss &&
		compiledModules.vdomCore
	) {
		initCachedModulesLocally(compiledModules);
		post(compiledModules);
		return;
	}
	void loadPrecompiledVdomWasmModules(scope)
		.then(post)
		.catch(() => {
			// Ignore background precompiled WASM preload errors.
		});
}
