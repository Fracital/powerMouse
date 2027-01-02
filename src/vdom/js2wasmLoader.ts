/**
 * Singleton loader and ABI bridge for the Rust/OXC `js2wasm.wasm` compiler
 * (`rust/js2wasm/`).
 *
 * Powers both:
 * - `compileJsWithRust(source, scriptUrl)` -> MVP WebAssembly binary + debug info
 * - `liftScopesWithRust(source, scriptId)` -> AST scope-lifted JS + metadata
 */

import type { WasmDebugInfo } from './JsToWasm';

interface Js2WasmExports {
	memory: WebAssembly.Memory;
	alloc: (len: number) => number;
	dealloc: (ptr: number, len: number) => void;
	compile_js: (
		srcPtr: number,
		srcLen: number,
		urlPtr: number,
		urlLen: number,
	) => number;
	lift_scopes: (
		srcPtr: number,
		srcLen: number,
		idPtr: number,
		idLen: number,
	) => number;
	out_ptr: () => number;
	out_len: () => number;
	meta_ptr: () => number;
	meta_len: () => number;
}

export interface RustCompileResult {
	wasmBinary: Uint8Array;
	functionCount: number;
	staticStringCount: number;
	initialHeapTop: number;
	debugInfo: WasmDebugInfo;
}

export interface RustLiftResult {
	code: string;
	lifted: boolean;
	fnIds: string[];
	reason?: string;
}

const textEncoder = new TextEncoder();

function encodeAsciiOrUtf8(text: string): Uint8Array {
	const len = text.length;
	if (len <= 128) {
		const out = new Uint8Array(len);
		for (let i = 0; i < len; i++) {
			const c = text.charCodeAt(i);
			if (c >= 0x80) return textEncoder.encode(text);
			out[i] = c;
		}
		return out;
	}
	return textEncoder.encode(text);
}

let cachedMemBuf: ArrayBufferLike | null = null;
let cachedMemU8: Uint8Array | null = null;

function cachedMemoryU8(memory: WebAssembly.Memory): Uint8Array {
	const buf = memory.buffer;
	if (cachedMemBuf !== buf || cachedMemU8 === null) {
		cachedMemBuf = buf;
		cachedMemU8 = new Uint8Array(buf);
	}
	return cachedMemU8;
}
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

function resolveJs2WasmUrls(): string[] {
	const out: string[] = [];
	const add = (candidate: string) => {
		if (candidate && !out.includes(candidate)) out.push(candidate);
	};
	const addRelativeTo = (base: string) => {
		if (
			!base ||
			(!base.startsWith('https://') && !base.startsWith('http://'))
		) {
			return;
		}
		try {
			add(new URL('js2wasm.wasm', base).href);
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
	if (CURRENT_SCRIPT_URL) {
		addRelativeTo(CURRENT_SCRIPT_URL);
	}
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
	add('/stomp/js2wasm.wasm');
	add('/runtime/js2wasm.wasm');
	return out;
}

const MAX_RETAINED_WASM_MEMORY_BYTES = 16 * 1024 * 1024;

let cachedModule: WebAssembly.Module | null = null;
let cachedExports: Js2WasmExports | null = null;

/**
 * Explicitly initialize the Rust/OXC `js2wasm.wasm` module from preloaded bytes
 * or a compiled `WebAssembly.Module` (recommended for browser/worker callers).
 */
export function initJs2Wasm(
	input: Uint8Array | ArrayBuffer | WebAssembly.Module,
): void {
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
	cachedModule = mod;
	const inst = new WebAssembly.Instance(mod, {});
	cachedExports = inst.exports as unknown as Js2WasmExports;
}

/**
 * Releases the live `js2wasm.wasm` instance (and its grown linear memory) while
 * keeping the compiled `WebAssembly.Module` cached for fast re-instantiation.
 */
export function resetJs2WasmInstance(): void {
	cachedExports = null;
}

function maybeTrimWasmInstance(ex: Js2WasmExports): void {
	if (ex.memory.buffer.byteLength > MAX_RETAINED_WASM_MEMORY_BYTES) {
		cachedExports = null;
	}
}

function loadWasmBytesNode(): Uint8Array | null {
	const proc = (
		globalThis as unknown as {
			process?: {
				getBuiltinModule?: (id: string) => unknown;
				cwd?: () => string;
			};
		}
	).process;
	if (!proc || typeof proc.getBuiltinModule !== 'function') {
		return null;
	}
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
	if (!fs?.existsSync || !fs?.readFileSync || !pathMod?.resolve) {
		return null;
	}

	const candidates: string[] = [];
	try {
		const metaUrl = import.meta.url;
		if (metaUrl && metaUrl.startsWith('file:') && urlMod?.fileURLToPath) {
			const here = pathMod.dirname?.(urlMod.fileURLToPath(metaUrl));
			if (here) {
				candidates.push(
					pathMod.resolve(here, 'js2wasm.wasm'),
					pathMod.resolve(here, '../wasm/js2wasm.wasm'),
					pathMod.resolve(here, '../../assets/js2wasm.wasm'),
					pathMod.resolve(here, '../../dist/js2wasm.wasm'),
				);
			}
		}
	} catch {
		// Ignore environments without file: import.meta.url.
	}

	if (typeof proc.cwd === 'function') {
		const cwd = proc.cwd();
		candidates.push(
			pathMod.resolve(cwd, 'dist/js2wasm.wasm'),
			pathMod.resolve(cwd, 'assets/js2wasm.wasm'),
			pathMod.resolve(cwd, 'src/wasm/js2wasm.wasm'),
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

function loadWasmBytesSyncXhr(): Uint8Array | null {
	const Xhr = (
		globalThis as unknown as {
			XMLHttpRequest?: new () => {
				open: (method: string, url: string, async: boolean) => void;
				overrideMimeType?: (mime: string) => void;
				send: () => void;
				status: number;
				responseText: string;
			};
		}
	).XMLHttpRequest;
	if (typeof Xhr !== 'function') return null;

	const urls = resolveJs2WasmUrls();
	for (const url of urls) {
		let ws = 0;
		const uLen = url.length;
		while (ws < uLen && url.charCodeAt(ws) <= 32) ws++;
		if (
			(uLen - ws >= 5 &&
				(url.charCodeAt(ws) | 32) === 102 &&
				(url.charCodeAt(ws + 1) | 32) === 105 &&
				(url.charCodeAt(ws + 2) | 32) === 108 &&
				(url.charCodeAt(ws + 3) | 32) === 101 &&
				url.charCodeAt(ws + 4) === 58) ||
			(ws < uLen &&
				url.charCodeAt(ws) > 127 &&
				url.trim().toLowerCase().startsWith('file:'))
		) {
			continue;
		}
		try {
			const xhr = new Xhr();
			xhr.open('GET', url, false);
			xhr.overrideMimeType?.('text/plain; charset=x-user-defined');
			xhr.send();
			if (
				xhr.status >= 200 &&
				xhr.status < 300 &&
				xhr.responseText.length > 8
			) {
				const text = xhr.responseText;
				if (
					(text.charCodeAt(0) & 0xff) === 0x00 &&
					(text.charCodeAt(1) & 0xff) === 0x61 &&
					(text.charCodeAt(2) & 0xff) === 0x73 &&
					(text.charCodeAt(3) & 0xff) === 0x6d
				) {
					const NodeBuf = (
						globalThis as {
							Buffer?: { from(s: string, enc: string): Uint8Array };
						}
					).Buffer;
					if (NodeBuf && typeof NodeBuf.from === 'function') {
						const buf = NodeBuf.from(text, 'latin1');
						return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
					}
					const bytes = new Uint8Array(text.length);
					for (let i = 0; i < text.length; i++) {
						bytes[i] = text.charCodeAt(i) & 0xff;
					}
					return bytes;
				}
			}
		} catch {
			// Try next URL.
		}
	}
	return null;
}

function getExports(): Js2WasmExports {
	if (cachedExports) return cachedExports;
	if (cachedModule) {
		const inst = new WebAssembly.Instance(cachedModule, {});
		cachedExports = inst.exports as unknown as Js2WasmExports;
		return cachedExports;
	}

	const bytes = loadWasmBytesNode() ?? loadWasmBytesSyncXhr();
	if (!bytes) {
		throw new Error(
			'js2wasm.wasm could not be loaded; call initJs2Wasm(bytes) or ensure dist/js2wasm.wasm is present',
		);
	}
	initJs2Wasm(bytes);
	return cachedExports!;
}

function writeBytes(ex: Js2WasmExports, bytes: Uint8Array): number {
	if (bytes.byteLength === 0) return 0;
	const ptr = ex.alloc(bytes.byteLength);
	if (ptr === 0) {
		throw new Error(`js2wasm.wasm alloc(${bytes.byteLength}) failed`);
	}
	cachedMemoryU8(ex.memory).set(bytes, ptr);
	return ptr;
}

export function compileJsWithRust(
	source: string,
	scriptUrl: string,
): RustCompileResult {
	const ex = getExports();
	const srcBytes = textEncoder.encode(source);
	const urlBytes = encodeAsciiOrUtf8(scriptUrl);

	let srcPtr = 0;
	let urlPtr = 0;
	try {
		srcPtr = writeBytes(ex, srcBytes);
		urlPtr = writeBytes(ex, urlBytes);
		const status = ex.compile_js(
			srcPtr,
			srcBytes.byteLength,
			urlPtr,
			urlBytes.byteLength,
		);
		const mPtr = ex.meta_ptr();
		const mLen = ex.meta_len();
		const metaStr =
			mLen > 0
				? textDecoder.decode(new Uint8Array(ex.memory.buffer, mPtr, mLen))
				: '';

		if (status !== 0) {
			throw new Error(metaStr || 'JsToWasm: Rust/OXC compilation failed');
		}

		const oPtr = ex.out_ptr();
		const oLen = ex.out_len();
		const wasmBinary = new Uint8Array(ex.memory.buffer, oPtr, oLen).slice();
		const meta = JSON.parse(metaStr) as {
			functionCount: number;
			staticStringCount: number;
			initialHeapTop: number;
			debugInfo: WasmDebugInfo;
		};
		return {
			wasmBinary,
			functionCount: meta.functionCount,
			staticStringCount: meta.staticStringCount,
			initialHeapTop: meta.initialHeapTop,
			debugInfo: meta.debugInfo,
		};
	} finally {
		if (urlPtr !== 0) ex.dealloc(urlPtr, urlBytes.byteLength);
		if (srcPtr !== 0) ex.dealloc(srcPtr, srcBytes.byteLength);
		maybeTrimWasmInstance(ex);
	}
}

export function liftScopesWithRust(
	source: string,
	scriptId: string,
): RustLiftResult {
	if (!source || !source.trim()) {
		return { code: source, lifted: false, fnIds: [] };
	}

	const ex = getExports();
	const srcBytes = textEncoder.encode(source);
	const idBytes = encodeAsciiOrUtf8(scriptId);

	let srcPtr = 0;
	let idPtr = 0;
	try {
		srcPtr = writeBytes(ex, srcBytes);
		idPtr = writeBytes(ex, idBytes);
		const status = ex.lift_scopes(
			srcPtr,
			srcBytes.byteLength,
			idPtr,
			idBytes.byteLength,
		);
		const mPtr = ex.meta_ptr();
		const mLen = ex.meta_len();
		const metaStr =
			mLen > 0
				? textDecoder.decode(new Uint8Array(ex.memory.buffer, mPtr, mLen))
				: '';
		if (status !== 0) {
			return {
				code: source,
				lifted: false,
				fnIds: [],
				reason: metaStr || 'Rust/OXC scope lift failed',
			};
		}

		let meta: {
			lifted: boolean;
			fnIds: string[];
			reason?: string;
		};
		try {
			meta = JSON.parse(metaStr) as {
				lifted: boolean;
				fnIds: string[];
				reason?: string;
			};
		} catch {
			return {
				code: source,
				lifted: false,
				fnIds: [],
				reason: 'Rust/OXC scope lift returned invalid metadata',
			};
		}
		if (!meta || typeof meta !== 'object' || !meta.lifted) {
			const res: RustLiftResult = {
				code: source,
				lifted: false,
				fnIds: Array.isArray(meta?.fnIds) ? meta.fnIds : [],
			};
			if (meta?.reason !== undefined) res.reason = meta.reason;
			return res;
		}

		const oPtr = ex.out_ptr();
		const oLen = ex.out_len();
		const code =
			oLen > 0
				? textDecoder.decode(new Uint8Array(ex.memory.buffer, oPtr, oLen))
				: '';
		return {
			code,
			lifted: true,
			fnIds: meta.fnIds ?? [],
		};
	} finally {
		if (idPtr !== 0) ex.dealloc(idPtr, idBytes.byteLength);
		if (srcPtr !== 0) ex.dealloc(srcPtr, srcBytes.byteLength);
		maybeTrimWasmInstance(ex);
	}
}
