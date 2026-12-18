/**
 * Zero-dependency Rust/WASM core loader for `vdomCore.wasm` (`rust/vdom_core/`).
 *
 * Provides fast raw LZ4 block compress/decompress and HTML5 flat-buffer
 * tokenization with transparent fallback when WASM is unavailable:
 * - In Node: loads `vdomCore.wasm` synchronously via `fs.readFileSync` on first use.
 * - In browser/worker: accepts pre-compiled `WebAssembly.Module` via
 *   `initVdomCoreWasm(mod)` (handed off on `INIT` from host) or lazy-fetches
 *   `vdomCore.wasm` from the runtime scope.
 */

interface VdomCoreWasmExports {
	memory: WebAssembly.Memory;
	alloc: (len: number) => number;
	dealloc: (ptr: number, len: number) => void;
	out_ptr: () => number;
	out_len: () => number;
	lz4_compress: (ptr: number, len: number) => number;
	lz4_decompress: (ptr: number, len: number, maxOutputBytes: number) => number;
	tokenize_html: (ptr: number, len: number) => number;
}

export const VDOM_TOK_START_TAG = 1;
export const VDOM_TOK_END_TAG = 2;
export const VDOM_TOK_TEXT = 3;
export const VDOM_TOK_COMMENT = 4;
export const VDOM_TOK_DOCTYPE = 5;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const CURRENT_SCRIPT_URL = (() => {
	try {
		const doc = (
			globalThis as unknown as {
				document?: { currentScript?: { src?: string } | null };
			}
		).document;
		return typeof doc?.currentScript?.src === 'string'
			? doc.currentScript.src
			: '';
	} catch {
		return '';
	}
})();

let wasmModule: WebAssembly.Module | null = null;
let wasmExports: VdomCoreWasmExports | null = null;
let wasmInitAttempted = false;
let wasmFetchPromise: Promise<boolean> | null = null;

function resolveVdomCoreWasmUrls(): string[] {
	const out: string[] = [];
	const add = (candidate: string) => {
		if (candidate && !out.includes(candidate)) out.push(candidate);
	};
	const addRelativeTo = (base: string) => {
		if (
			!base ||
			(!base.startsWith('http://') && !base.startsWith('https://'))
		) {
			return;
		}
		try {
			add(new URL('vdomCore.wasm', base).href);
		} catch {
			// Ignore malformed base URL.
		}
	};
	try {
		const metaUrl = import.meta.url;
		if (typeof metaUrl === 'string') addRelativeTo(metaUrl);
	} catch {
		// Ignore environments without import.meta.url.
	}
	if (CURRENT_SCRIPT_URL) addRelativeTo(CURRENT_SCRIPT_URL);
	const g = globalThis as unknown as {
		document?: unknown;
		location?: { href?: string };
	};
	if (
		typeof g.document === 'undefined' &&
		typeof g.location?.href === 'string'
	) {
		addRelativeTo(g.location.href);
	}
	add('/stomp/vdomCore.wasm');
	add('/runtime/vdomCore.wasm');
	return out;
}

export function initVdomCoreWasm(
	input: Uint8Array | ArrayBuffer | WebAssembly.Module,
): boolean {
	try {
		const mod =
			input instanceof WebAssembly.Module
				? input
				: new WebAssembly.Module(
						input instanceof Uint8Array
							? (input.buffer.slice(
									input.byteOffset,
									input.byteOffset + input.byteLength,
								) as ArrayBuffer)
							: input,
					);
		wasmModule = mod;
		const inst = new WebAssembly.Instance(mod, {});
		wasmExports = inst.exports as unknown as VdomCoreWasmExports;
		wasmInitAttempted = true;
		return true;
	} catch {
		wasmInitAttempted = true;
		return false;
	}
}

export function isVdomCoreWasmReady(): boolean {
	return wasmExports !== null;
}

export function getVdomCoreWasmModule(): WebAssembly.Module | null {
	return wasmModule;
}

function loadVdomCoreWasmNode(): Uint8Array | null {
	const proc = (
		globalThis as unknown as {
			process?: {
				getBuiltinModule?: (id: string) => unknown;
				cwd?: () => string;
			};
		}
	).process;
	if (!proc || typeof proc.getBuiltinModule !== 'function') return null;
	const fs = proc.getBuiltinModule('node:fs') as
		| {
				existsSync?: (p: string) => boolean;
				readFileSync?: (p: string) => Uint8Array;
		  }
		| undefined;
	const pathMod = proc.getBuiltinModule('node:path') as
		| {
				resolve?: (...paths: string[]) => string;
				dirname?: (p: string) => string;
		  }
		| undefined;
	const urlMod = proc.getBuiltinModule('node:url') as
		| {
				fileURLToPath?: (u: string) => string;
		  }
		| undefined;
	if (!fs?.existsSync || !fs?.readFileSync || !pathMod?.resolve) return null;

	const candidates: string[] = [];
	try {
		const metaUrl = import.meta.url;
		if (metaUrl && metaUrl.startsWith('file:') && urlMod?.fileURLToPath) {
			const here = pathMod.dirname?.(urlMod.fileURLToPath(metaUrl));
			if (here) {
				candidates.push(
					pathMod.resolve(here, 'vdomCore.wasm'),
					pathMod.resolve(here, '../wasm/vdomCore.wasm'),
					pathMod.resolve(here, '../../dist/vdomCore.wasm'),
					pathMod.resolve(here, '../../src/wasm/vdomCore.wasm'),
				);
			}
		}
	} catch {
		// Ignore environments without file: import.meta.url.
	}
	if (typeof proc.cwd === 'function') {
		const cwd = proc.cwd();
		candidates.push(
			pathMod.resolve(cwd, 'dist/vdomCore.wasm'),
			pathMod.resolve(cwd, 'src/wasm/vdomCore.wasm'),
		);
	}
	for (const candidate of candidates) {
		if (fs.existsSync(candidate)) {
			const raw = fs.readFileSync(candidate);
			return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
		}
	}
	return null;
}

export function preloadVdomCoreWasm(): Promise<boolean> {
	if (wasmExports !== null) return Promise.resolve(true);
	if (wasmFetchPromise) return wasmFetchPromise;
	wasmFetchPromise = (async () => {
		const nodeBytes = loadVdomCoreWasmNode();
		if (nodeBytes) {
			return initVdomCoreWasm(nodeBytes);
		}
		if (
			typeof globalThis.fetch !== 'function' ||
			typeof WebAssembly !== 'object'
		) {
			return false;
		}
		for (const url of resolveVdomCoreWasmUrls()) {
			try {
				const resp = await globalThis.fetch(url);
				if (!resp.ok) continue;
				const buf = await resp.arrayBuffer();
				if (initVdomCoreWasm(buf)) return true;
			} catch {
				// Try next candidate URL.
			}
		}
		return false;
	})();
	return wasmFetchPromise;
}

function ensureWasmExports(): VdomCoreWasmExports | null {
	if (wasmExports !== null) return wasmExports;
	if (!wasmInitAttempted) {
		const nodeBytes = loadVdomCoreWasmNode();
		if (nodeBytes) {
			initVdomCoreWasm(nodeBytes);
			return wasmExports;
		}
		wasmInitAttempted = true;
		void preloadVdomCoreWasm();
	}
	return wasmExports;
}

function copyOut(ex: VdomCoreWasmExports): Uint8Array {
	const outPtr = ex.out_ptr();
	const outLen = ex.out_len();
	const out = new Uint8Array(outLen);
	if (outLen > 0) {
		out.set(new Uint8Array(ex.memory.buffer, outPtr, outLen));
	}
	return out;
}

/** Compresses `input` into a raw LZ4 block using `vdomCore.wasm`, or returns null if unavailable. */
export function lz4CompressWasm(input: Uint8Array): Uint8Array | null {
	const ex = ensureWasmExports();
	if (!ex) return null;
	const len = input.byteLength;
	const ptr = len > 0 ? ex.alloc(len) : 0;
	if (len > 0 && ptr === 0) return null;
	try {
		if (len > 0) {
			new Uint8Array(ex.memory.buffer, ptr, len).set(input);
		}
		if (ex.lz4_compress(ptr, len) !== 0) return null;
		return copyOut(ex);
	} finally {
		if (len > 0) ex.dealloc(ptr, len);
	}
}

/** Decompresses a raw LZ4 block using `vdomCore.wasm`, or returns null if unavailable/invalid. */
export function lz4DecompressWasm(
	input: Uint8Array,
	maxOutputBytes = 32 * 1024 * 1024,
): Uint8Array | null {
	const ex = ensureWasmExports();
	if (!ex) return null;
	const len = input.byteLength;
	const ptr = len > 0 ? ex.alloc(len) : 0;
	if (len > 0 && ptr === 0) return null;
	try {
		if (len > 0) {
			new Uint8Array(ex.memory.buffer, ptr, len).set(input);
		}
		if (ex.lz4_decompress(ptr, len, maxOutputBytes) !== 0) return null;
		return copyOut(ex);
	} finally {
		if (len > 0) ex.dealloc(ptr, len);
	}
}

/**
 * Tokenizes UTF-8 HTML into the flat binary buffer produced by `rust/vdom_core`.
 * Returns null if `vdomCore.wasm` is not ready.
 */
export function tokenizeHtmlWasm(html: string): Uint8Array | null {
	const ex = ensureWasmExports();
	if (!ex) return null;
	const bytes = textEncoder.encode(html);
	const len = bytes.byteLength;
	const ptr = len > 0 ? ex.alloc(len) : 0;
	if (len > 0 && ptr === 0) return null;
	try {
		if (len > 0) {
			new Uint8Array(ex.memory.buffer, ptr, len).set(bytes);
		}
		if (ex.tokenize_html(ptr, len) !== 0) return null;
		return copyOut(ex);
	} finally {
		if (len > 0) ex.dealloc(ptr, len);
	}
}

export interface VdomHtmlToken {
	kind: number;
	name?: string;
	selfClosing?: boolean;
	attrs?: Array<[string, string]>;
	text?: string;
}

/** Decodes the binary token stream returned by `tokenizeHtmlWasm`. */
export function decodeVdomHtmlTokens(buf: Uint8Array): VdomHtmlToken[] {
	if (buf.byteLength < 4) return [];
	const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	const count = view.getUint32(0, true);
	const tokens: VdomHtmlToken[] = new Array(count);
	let p = 4;
	let outIdx = 0;
	while (p < buf.byteLength && outIdx < count) {
		const kind = buf[p++];
		if (kind === VDOM_TOK_START_TAG) {
			const nameLen = view.getUint16(p, true);
			p += 2;
			const name = textDecoder.decode(buf.subarray(p, p + nameLen));
			p += nameLen;
			const selfClosing = buf[p++] === 1;
			const attrCount = view.getUint16(p, true);
			p += 2;
			const attrs: Array<[string, string]> = new Array(attrCount);
			for (let a = 0; a < attrCount; a++) {
				const kl = view.getUint16(p, true);
				p += 2;
				const key = textDecoder.decode(buf.subarray(p, p + kl));
				p += kl;
				const vl = view.getUint32(p, true);
				p += 4;
				const val = textDecoder.decode(buf.subarray(p, p + vl));
				p += vl;
				attrs[a] = [key, val];
			}
			tokens[outIdx++] = { kind, name, selfClosing, attrs };
		} else if (kind === VDOM_TOK_END_TAG || kind === VDOM_TOK_DOCTYPE) {
			const nameLen = view.getUint16(p, true);
			p += 2;
			const name = textDecoder.decode(buf.subarray(p, p + nameLen));
			p += nameLen;
			tokens[outIdx++] = { kind, name };
		} else if (kind === VDOM_TOK_TEXT || kind === VDOM_TOK_COMMENT) {
			const textLen = view.getUint32(p, true);
			p += 4;
			const text = textDecoder.decode(buf.subarray(p, p + textLen));
			p += textLen;
			tokens[outIdx++] = { kind, text };
		} else {
			break;
		}
	}
	tokens.length = outIdx;
	return tokens;
}
