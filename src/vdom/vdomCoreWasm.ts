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
	clear_out?: () => void;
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
			(!base.startsWith('https://') && !base.startsWith('http://'))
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
		const inst = new WebAssembly.Instance(mod, {});
		const exp = inst.exports as unknown as Partial<VdomCoreWasmExports>;
		if (
			typeof exp.alloc !== 'function' ||
			typeof exp.dealloc !== 'function' ||
			typeof exp.tokenize_html !== 'function' ||
			!(exp.memory instanceof WebAssembly.Memory)
		) {
			wasmInitAttempted = true;
			return false;
		}
		wasmModule = mod;
		wasmExports = exp as VdomCoreWasmExports;
		wasmInitAttempted = true;
		return true;
	} catch {
		wasmInitAttempted = true;
		return false;
	}
}

interface NativeVdomCoreGlobals {
	__rw_vdom_tokenize_html?: (html: string) => unknown;
	__rw_vdom_lz4_compress?: (input: Uint8Array) => unknown;
	__rw_vdom_lz4_decompress?: (
		input: Uint8Array,
		maxOutputBytes?: number,
	) => unknown;
}

function getNativeVdomCore(): NativeVdomCoreGlobals {
	return globalThis as unknown as NativeVdomCoreGlobals;
}

function normalizeNativeBytes(res: unknown): Uint8Array | null {
	if (res instanceof Uint8Array) return res;
	if (res instanceof ArrayBuffer) return new Uint8Array(res);
	if (ArrayBuffer.isView(res)) {
		return new Uint8Array(res.buffer, res.byteOffset, res.byteLength);
	}
	if (Array.isArray(res)) {
		return Uint8Array.from(res);
	}
	return null;
}

export function isVdomCoreWasmReady(): boolean {
	const native = getNativeVdomCore();
	return (
		wasmExports !== null || typeof native.__rw_vdom_tokenize_html === 'function'
	);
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
	let currentPromise: Promise<boolean> | null = null;
	currentPromise = (async () => {
		let ok = false;
		try {
			const nodeBytes = loadVdomCoreWasmNode();
			if (nodeBytes) {
				if (wasmExports !== null) {
					ok = true;
					return true;
				}
				ok = initVdomCoreWasm(nodeBytes);
				return ok;
			}
			if (
				typeof globalThis.fetch !== 'function' ||
				typeof WebAssembly !== 'object'
			) {
				ok = wasmExports !== null;
				return ok;
			}
			for (const url of resolveVdomCoreWasmUrls()) {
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
					const resp = await globalThis.fetch(url);
					if (wasmExports !== null) {
						void resp.body?.cancel?.().catch(() => {});
						ok = true;
						return true;
					}
					if (!resp.ok) {
						await resp.body?.cancel?.().catch(() => {});
						continue;
					}
					const buf = await resp.arrayBuffer();
					if (wasmExports !== null) {
						ok = true;
						return true;
					}
					if (initVdomCoreWasm(buf)) {
						ok = true;
						return true;
					}
				} catch {
					// Try next candidate URL.
				}
			}
			ok = wasmExports !== null;
			return ok;
		} finally {
			if (!ok && wasmExports === null && wasmFetchPromise === currentPromise) {
				wasmFetchPromise = null;
			}
		}
	})();
	wasmFetchPromise = currentPromise;
	return currentPromise;
}

function ensureWasmExports(): VdomCoreWasmExports | null {
	if (wasmExports !== null) return wasmExports;
	if (wasmModule !== null) {
		try {
			const inst = new WebAssembly.Instance(wasmModule, {});
			wasmExports = inst.exports as unknown as VdomCoreWasmExports;
			return wasmExports;
		} catch {
			wasmModule = null;
		}
	}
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

function dropPoisonedWasm(ex: VdomCoreWasmExports): void {
	if (wasmExports === ex) {
		wasmExports = null;
	}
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
	const nativeFn = getNativeVdomCore().__rw_vdom_lz4_compress;
	if (typeof nativeFn === 'function') {
		try {
			const res = normalizeNativeBytes(nativeFn(input));
			if (res) return res;
		} catch {
			// Fall back to WASM module.
		}
	}
	const ex = ensureWasmExports();
	if (!ex) return null;
	const len = input.byteLength;
	const ptr = len > 0 ? ex.alloc(len) : 0;
	if (len > 0 && ptr === 0) return null;
	let trapped = false;
	try {
		if (len > 0) {
			new Uint8Array(ex.memory.buffer, ptr, len).set(input);
		}
		if (ex.lz4_compress(ptr, len) !== 0) return null;
		return copyOut(ex);
	} catch {
		trapped = true;
		dropPoisonedWasm(ex);
		return null;
	} finally {
		if (!trapped) {
			try {
				if (len > 0) ex.dealloc(ptr, len);
				ex.clear_out?.();
			} catch {
				dropPoisonedWasm(ex);
			}
		}
	}
}

/** Decompresses a raw LZ4 block using `vdomCore.wasm`, or returns null if unavailable/invalid. */
export function lz4DecompressWasm(
	input: Uint8Array,
	maxOutputBytes = 32 * 1024 * 1024,
): Uint8Array | null {
	const nativeFn = getNativeVdomCore().__rw_vdom_lz4_decompress;
	if (typeof nativeFn === 'function') {
		try {
			const res = normalizeNativeBytes(nativeFn(input, maxOutputBytes));
			if (res) return res;
		} catch {
			// Fall back to WASM module.
		}
	}
	const ex = ensureWasmExports();
	if (!ex) return null;
	const len = input.byteLength;
	const ptr = len > 0 ? ex.alloc(len) : 0;
	if (len > 0 && ptr === 0) return null;
	let trapped = false;
	try {
		if (len > 0) {
			new Uint8Array(ex.memory.buffer, ptr, len).set(input);
		}
		if (ex.lz4_decompress(ptr, len, maxOutputBytes) !== 0) return null;
		return copyOut(ex);
	} catch {
		trapped = true;
		dropPoisonedWasm(ex);
		return null;
	} finally {
		if (!trapped) {
			try {
				if (len > 0) ex.dealloc(ptr, len);
				ex.clear_out?.();
			} catch {
				dropPoisonedWasm(ex);
			}
		}
	}
}

const ENCODE_INTO_MAX_BYTES = 1024 * 1024;

function readU16LE(buf: Uint8Array, off: number): number {
	return buf[off] | (buf[off + 1] << 8);
}

function readU32LE(buf: Uint8Array, off: number): number {
	return (
		(buf[off] |
			(buf[off + 1] << 8) |
			(buf[off + 2] << 16) |
			(buf[off + 3] << 24)) >>>
		0
	);
}

/**
 * Tokenizes UTF-8 HTML into the flat binary buffer produced by `rust/vdom_core`.
 * Returns null if `vdomCore.wasm` is not ready.
 */
export function tokenizeHtmlWasm(html: string): Uint8Array | null {
	const nativeFn = getNativeVdomCore().__rw_vdom_tokenize_html;
	if (typeof nativeFn === 'function') {
		try {
			const res = normalizeNativeBytes(nativeFn(html));
			if (res) return res;
		} catch {
			// Fall back to WASM module.
		}
	}
	const ex = ensureWasmExports();
	if (!ex) return null;
	const htmlLen = html.length;
	const maxLen = htmlLen * 3;
	let ptr = 0;
	let allocLen = 0;
	let len = 0;
	if (htmlLen > 0) {
		if (maxLen <= ENCODE_INTO_MAX_BYTES) {
			const directPtr = ex.alloc(maxLen);
			if (directPtr !== 0) {
				ptr = directPtr;
				allocLen = maxLen;
				len =
					textEncoder.encodeInto(
						html,
						new Uint8Array(ex.memory.buffer, ptr, maxLen),
					).written ?? 0;
			}
		}
		if (ptr === 0) {
			const bytes = textEncoder.encode(html);
			len = bytes.byteLength;
			allocLen = len;
			ptr = len > 0 ? ex.alloc(len) : 0;
			if (len > 0 && ptr === 0) return null;
			if (len > 0) {
				cachedMemoryU8(ex.memory).set(bytes, ptr);
			}
		}
	}
	let trapped = false;
	try {
		if (ex.tokenize_html(ptr, len) !== 0) return null;
		return copyOut(ex);
	} catch {
		trapped = true;
		dropPoisonedWasm(ex);
		return null;
	} finally {
		if (!trapped) {
			try {
				if (allocLen > 0) ex.dealloc(ptr, allocLen);
				ex.clear_out?.();
			} catch {
				dropPoisonedWasm(ex);
			}
		}
	}
}

export interface VdomHtmlToken {
	kind: number;
	name?: string;
	selfClosing?: boolean;
	attrs?: Array<[string, string]>;
	text?: string;
}

const SHORT_ASCII_MAX = 32;

function decodeTokenSlice(buf: Uint8Array, start: number, len: number): string {
	if (len === 0) return '';
	if (len <= SHORT_ASCII_MAX) {
		const end = start + len;
		let or = 0;
		for (let i = start; i < end; i++) {
			or |= buf[i];
		}
		if (or < 0x80) {
			switch (len) {
				case 1:
					return String.fromCharCode(buf[start]);
				case 2:
					return String.fromCharCode(buf[start], buf[start + 1]);
				case 3:
					return String.fromCharCode(
						buf[start],
						buf[start + 1],
						buf[start + 2],
					);
				case 4:
					return String.fromCharCode(
						buf[start],
						buf[start + 1],
						buf[start + 2],
						buf[start + 3],
					);
				case 5:
					return String.fromCharCode(
						buf[start],
						buf[start + 1],
						buf[start + 2],
						buf[start + 3],
						buf[start + 4],
					);
				case 6:
					return String.fromCharCode(
						buf[start],
						buf[start + 1],
						buf[start + 2],
						buf[start + 3],
						buf[start + 4],
						buf[start + 5],
					);
				case 7:
					return String.fromCharCode(
						buf[start],
						buf[start + 1],
						buf[start + 2],
						buf[start + 3],
						buf[start + 4],
						buf[start + 5],
						buf[start + 6],
					);
				case 8:
					return String.fromCharCode(
						buf[start],
						buf[start + 1],
						buf[start + 2],
						buf[start + 3],
						buf[start + 4],
						buf[start + 5],
						buf[start + 6],
						buf[start + 7],
					);
			}
			let out = '';
			let i = start;
			for (; i + 7 < end; i += 8) {
				out += String.fromCharCode(
					buf[i],
					buf[i + 1],
					buf[i + 2],
					buf[i + 3],
					buf[i + 4],
					buf[i + 5],
					buf[i + 6],
					buf[i + 7],
				);
			}
			for (; i < end; i++) {
				out += String.fromCharCode(buf[i]);
			}
			return out;
		}
	}
	return textDecoder.decode(buf.subarray(start, start + len));
}

export interface VdomHtmlTokenCursor {
	kind: number;
	selfClosing: boolean;
	attrCount: number;
	attrKey: string;
	attrVal: string;
	readName(): string;
	readText(): string;
	nextAttr(): boolean;
}

/**
 * Iterates the flat binary token stream returned by `tokenizeHtmlWasm` using a
 * single reused cursor object (zero per-token JS object or attr-array allocation).
 */
const DATAVIEW_THRESHOLD_BYTES = 256;

function forEachVdomHtmlTokenDirect(
	buf: Uint8Array,
	totalLen: number,
	visitor: (cursor: VdomHtmlTokenCursor) => void,
): number {
	const count = readU32LE(buf, 0);
	let p = 4;
	let outIdx = 0;
	let sliceStart = 0;
	let sliceLen = 0;
	let attrRemaining = 0;
	let attrPos = 0;

	const cursor: VdomHtmlTokenCursor = {
		kind: 0,
		selfClosing: false,
		attrCount: 0,
		attrKey: '',
		attrVal: '',
		readName(): string {
			return decodeTokenSlice(buf, sliceStart, sliceLen);
		},
		readText(): string {
			return decodeTokenSlice(buf, sliceStart, sliceLen);
		},
		nextAttr(): boolean {
			if (attrRemaining <= 0) return false;
			if (attrPos + 2 > totalLen) {
				attrRemaining = 0;
				return false;
			}
			const kl = readU16LE(buf, attrPos);
			attrPos += 2;
			if (attrPos + kl + 4 > totalLen) {
				attrRemaining = 0;
				return false;
			}
			cursor.attrKey = decodeTokenSlice(buf, attrPos, kl);
			attrPos += kl;
			const vl = readU32LE(buf, attrPos);
			attrPos += 4;
			if (attrPos + vl > totalLen) {
				attrRemaining = 0;
				return false;
			}
			cursor.attrVal = decodeTokenSlice(buf, attrPos, vl);
			attrPos += vl;
			attrRemaining--;
			return true;
		},
	};

	while (p < totalLen && outIdx < count) {
		const kind = buf[p++];
		cursor.kind = kind;
		cursor.selfClosing = false;
		cursor.attrCount = 0;
		attrRemaining = 0;

		if (kind === VDOM_TOK_START_TAG) {
			if (p + 2 > totalLen) break;
			const nameLen = readU16LE(buf, p);
			p += 2;
			if (p + nameLen + 3 > totalLen) break;
			sliceStart = p;
			sliceLen = nameLen;
			p += nameLen;
			cursor.selfClosing = buf[p++] === 1;
			const attrCount = readU16LE(buf, p);
			p += 2;
			cursor.attrCount = attrCount;
			attrRemaining = attrCount;
			attrPos = p;
			let skip = p;
			let ok = true;
			for (let a = 0; a < attrCount; a++) {
				if (skip + 2 > totalLen) {
					ok = false;
					break;
				}
				const kl = readU16LE(buf, skip);
				skip += 2 + kl;
				if (skip + 4 > totalLen) {
					ok = false;
					break;
				}
				const vl = readU32LE(buf, skip);
				skip += 4 + vl;
				if (skip > totalLen) {
					ok = false;
					break;
				}
			}
			if (!ok) break;
			p = skip;
		} else if (kind === VDOM_TOK_END_TAG || kind === VDOM_TOK_DOCTYPE) {
			if (p + 2 > totalLen) break;
			const nameLen = readU16LE(buf, p);
			p += 2;
			if (p + nameLen > totalLen) break;
			sliceStart = p;
			sliceLen = nameLen;
			p += nameLen;
		} else if (kind === VDOM_TOK_TEXT || kind === VDOM_TOK_COMMENT) {
			if (p + 4 > totalLen) break;
			const textLen = readU32LE(buf, p);
			p += 4;
			if (p + textLen > totalLen) break;
			sliceStart = p;
			sliceLen = textLen;
			p += textLen;
		} else {
			break;
		}

		visitor(cursor);
		outIdx++;
	}
	return outIdx;
}

export function forEachVdomHtmlToken(
	buf: Uint8Array,
	visitor: (cursor: VdomHtmlTokenCursor) => void,
): number {
	const totalLen = buf.byteLength;
	if (totalLen < 4) return 0;
	if (totalLen < DATAVIEW_THRESHOLD_BYTES) {
		return forEachVdomHtmlTokenDirect(buf, totalLen, visitor);
	}
	const view = new DataView(buf.buffer, buf.byteOffset, totalLen);
	const count = view.getUint32(0, true);
	let p = 4;
	let outIdx = 0;
	let sliceStart = 0;
	let sliceLen = 0;
	let attrRemaining = 0;
	let attrPos = 0;

	const cursor: VdomHtmlTokenCursor = {
		kind: 0,
		selfClosing: false,
		attrCount: 0,
		attrKey: '',
		attrVal: '',
		readName(): string {
			return decodeTokenSlice(buf, sliceStart, sliceLen);
		},
		readText(): string {
			return decodeTokenSlice(buf, sliceStart, sliceLen);
		},
		nextAttr(): boolean {
			if (attrRemaining <= 0) return false;
			if (attrPos + 2 > totalLen) {
				attrRemaining = 0;
				return false;
			}
			const kl = view.getUint16(attrPos, true);
			attrPos += 2;
			if (attrPos + kl + 4 > totalLen) {
				attrRemaining = 0;
				return false;
			}
			cursor.attrKey = decodeTokenSlice(buf, attrPos, kl);
			attrPos += kl;
			const vl = view.getUint32(attrPos, true);
			attrPos += 4;
			if (attrPos + vl > totalLen) {
				attrRemaining = 0;
				return false;
			}
			cursor.attrVal = decodeTokenSlice(buf, attrPos, vl);
			attrPos += vl;
			attrRemaining--;
			return true;
		},
	};

	while (p < totalLen && outIdx < count) {
		const kind = buf[p++];
		cursor.kind = kind;
		cursor.selfClosing = false;
		cursor.attrCount = 0;
		attrRemaining = 0;

		if (kind === VDOM_TOK_START_TAG) {
			if (p + 2 > totalLen) break;
			const nameLen = view.getUint16(p, true);
			p += 2;
			if (p + nameLen + 3 > totalLen) break;
			sliceStart = p;
			sliceLen = nameLen;
			p += nameLen;
			cursor.selfClosing = buf[p++] === 1;
			const attrCount = view.getUint16(p, true);
			p += 2;
			cursor.attrCount = attrCount;
			attrRemaining = attrCount;
			attrPos = p;
			// Pre-compute next token offset so visitor need not consume all attrs.
			let skip = p;
			let ok = true;
			for (let a = 0; a < attrCount; a++) {
				if (skip + 2 > totalLen) {
					ok = false;
					break;
				}
				const kl = view.getUint16(skip, true);
				skip += 2 + kl;
				if (skip + 4 > totalLen) {
					ok = false;
					break;
				}
				const vl = view.getUint32(skip, true);
				skip += 4 + vl;
				if (skip > totalLen) {
					ok = false;
					break;
				}
			}
			if (!ok) break;
			p = skip;
		} else if (kind === VDOM_TOK_END_TAG || kind === VDOM_TOK_DOCTYPE) {
			if (p + 2 > totalLen) break;
			const nameLen = view.getUint16(p, true);
			p += 2;
			if (p + nameLen > totalLen) break;
			sliceStart = p;
			sliceLen = nameLen;
			p += nameLen;
		} else if (kind === VDOM_TOK_TEXT || kind === VDOM_TOK_COMMENT) {
			if (p + 4 > totalLen) break;
			const textLen = view.getUint32(p, true);
			p += 4;
			if (p + textLen > totalLen) break;
			sliceStart = p;
			sliceLen = textLen;
			p += textLen;
		} else {
			break;
		}

		visitor(cursor);
		outIdx++;
	}
	return outIdx;
}

/** Decodes the binary token stream returned by `tokenizeHtmlWasm`. */
export function decodeVdomHtmlTokens(buf: Uint8Array): VdomHtmlToken[] {
	if (buf.byteLength < 4) return [];
	const count = readU32LE(buf, 0);
	const tokens: VdomHtmlToken[] = new Array(
		Math.min(count, buf.byteLength - 4),
	);
	let outIdx = 0;
	forEachVdomHtmlToken(buf, (tok) => {
		const kind = tok.kind;
		if (kind === VDOM_TOK_START_TAG) {
			const attrs: Array<[string, string]> = new Array(
				Math.min(tok.attrCount, buf.byteLength - 4),
			);
			let a = 0;
			while (tok.nextAttr()) {
				attrs[a++] = [tok.attrKey, tok.attrVal];
			}
			attrs.length = a;
			tokens[outIdx++] = {
				kind,
				name: tok.readName(),
				selfClosing: tok.selfClosing,
				attrs,
			};
		} else if (kind === VDOM_TOK_END_TAG || kind === VDOM_TOK_DOCTYPE) {
			tokens[outIdx++] = { kind, name: tok.readName() };
		} else if (kind === VDOM_TOK_TEXT || kind === VDOM_TOK_COMMENT) {
			tokens[outIdx++] = { kind, text: tok.readText() };
		}
	});
	tokens.length = outIdx;
	return tokens;
}
