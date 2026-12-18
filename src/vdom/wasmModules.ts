/**
 * Host-side single-fetch, single-compile cache for STomp's Rust/WASM modules
 * (`lowerer.wasm`, `scopedCss.wasm`, `vdomCore.wasm`).
 *
 * Pre-compiled `WebAssembly.Module` objects are structured-cloned directly into
 * VDOM Web Workers via `postMessage`, eliminating duplicate per-tab fetches and
 * ensuring every worker runs Rust/WASM from script #1 and stylesheet #1.
 */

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

const compiledModules: PrecompiledVdomWasmModules = {};
const modulePromises: Partial<
	Record<
		keyof PrecompiledVdomWasmModules,
		Promise<WebAssembly.Module | undefined>
	>
> = {};
let loadPromise: Promise<PrecompiledVdomWasmModules> | null = null;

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
		if (
			typeof metaUrl === 'string' &&
			(metaUrl.startsWith('http://') || metaUrl.startsWith('https://'))
		) {
			add(new URL(filename, metaUrl).href);
		}
	} catch {
		// Ignore environments without import.meta.url.
	}
	add(`/runtime/${filename}`);
	add(`/stomp/${filename}`);
	return out;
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
		try {
			const resp = await globalThis.fetch(url);
			if (!resp.ok) continue;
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
	if (compiledModules[key]) return Promise.resolve(compiledModules[key]);
	const existing = modulePromises[key];
	if (existing) return existing;
	const filename = WASM_FILENAMES[key];
	const promise = fetchAndCompile(filename, scope).then((mod) => {
		if (mod) {
			compiledModules[key] = mod;
			if (key === 'scopedCss') {
				try {
					initScopedCssWasm(mod);
				} catch {
					// Ignore if instantiation fails on host thread.
				}
			} else if (key === 'vdomCore') {
				try {
					initVdomCoreWasm(mod);
				} catch {
					// Ignore if instantiation fails on host thread.
				}
			}
		} else {
			delete modulePromises[key];
		}
		return mod;
	});
	modulePromises[key] = promise;
	return promise;
}

/**
 * Fetches and compiles `lowerer.wasm`, `scopedCss.wasm`, and `vdomCore.wasm`
 * once per host page. Safe to call concurrently from multiple tabs.
 */
export function loadPrecompiledVdomWasmModules(
	scope?: string,
): Promise<PrecompiledVdomWasmModules> {
	if (loadPromise) return loadPromise;
	loadPromise = (async () => {
		await Promise.all(
			WASM_FILES.map(([key]) => getOrLoadPrecompiledWasmModule(key, scope)),
		);
		return compiledModules;
	})();
	return loadPromise;
}

/** Returns any already-compiled modules synchronously (non-blocking). */
export function getCachedVdomWasmModules(): PrecompiledVdomWasmModules {
	return compiledModules;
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
	if (
		compiledModules.lowerer &&
		compiledModules.scopedCss &&
		compiledModules.vdomCore
	) {
		post(compiledModules);
		return;
	}
	void loadPrecompiledVdomWasmModules(scope).then(post);
}
