/**
 * Singleton loader and single-call linear-memory ABI bridge for the pure-Rust
 * `scopedCss.wasm` stylesheet scoper (`rust/scoped_css/`).
 *
 * - In Node: loads `scopedCss.wasm` synchronously via `fs.readFileSync` on first use.
 * - In browsers / workers: supports eager async loading (`initScopedCssWasmAsync`)
 *   or synchronous init from preloaded bytes / `WebAssembly.Module` (`initScopedCssWasm`).
 * - Before WASM is ready, `scopeCssWithWasm` returns `null` so `ScopedCSS.ts`
 *   transparently falls back to the TypeScript implementation.
 */

import { fastCanonicalOrigin } from '../urlShape';
import type {
	CSSRuleNode,
	MediaQueryEnv,
	ScopeCSSOptions,
	ScopedCSSResult,
} from './ScopedCSS';
import { getOrLoadPrecompiledWasmModule } from './wasmModules';

interface ScopedCssWasmExports {
	memory: WebAssembly.Memory;
	alloc: (len: number) => number;
	dealloc: (ptr: number, len: number) => void;
	scope_css: (reqPtr: number, reqLen: number) => number;
	out_ptr: () => number;
	out_len: () => number;
}

interface UrlPatch {
	target: number;
	isFont: number;
	byteOffset: number;
	byteLen: number;
	rawUrl: string;
}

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

function resolveScopedCssWasmUrls(explicitUrl?: string): string[] {
	if (explicitUrl) return [explicitUrl];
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
			add(new URL('scopedCss.wasm', base).href);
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
	add('/stomp/scopedCss.wasm');
	add('/runtime/scopedCss.wasm');
	return out;
}

const MAX_RETAINED_SCRATCH_BYTES = 256 * 1024;
const DEFAULT_SCRATCH_BYTES = 64 * 1024;
const MAX_RETAINED_WASM_MEMORY_BYTES = 16 * 1024 * 1024;

let cachedModule: WebAssembly.Module | null = null;
let cachedExports: ScopedCssWasmExports | null = null;
let nodeLoadAttempted = false;
let browserInitPromise: Promise<boolean> | null = null;
let wasmDisabled = false;

/**
 * Enable or disable the Rust WASM fast path (useful for A/B benchmarking or tests).
 */
export function setScopedCssWasmEnabled(enabled: boolean): void {
	wasmDisabled = !enabled;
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

function getNativeScopedCssScope(): ((req: Uint8Array) => unknown) | null {
	const fn = (
		globalThis as unknown as {
			__rw_scoped_css_scope?: (req: Uint8Array) => unknown;
		}
	).__rw_scoped_css_scope;
	return typeof fn === 'function' ? fn : null;
}

/**
 * Returns true if `scopedCss.wasm` or native `__rw_scoped_css_scope` is ready.
 */
export function isScopedCssWasmReady(): boolean {
	return (
		!wasmDisabled &&
		(getNativeScopedCssScope() !== null || cachedExports !== null)
	);
}

/**
 * Synchronously initialize `scopedCss.wasm` from preloaded bytes or a compiled
 * `WebAssembly.Module`.
 */
export function initScopedCssWasm(
	input?: Uint8Array | ArrayBuffer | WebAssembly.Module,
): boolean {
	if (!input) {
		return tryLoadNodeSync() !== null;
	}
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
		const exp = inst.exports as unknown as Partial<ScopedCssWasmExports>;
		if (
			typeof exp.alloc !== 'function' ||
			typeof exp.dealloc !== 'function' ||
			typeof exp.scope_css !== 'function' ||
			!(exp.memory instanceof WebAssembly.Memory)
		) {
			return false;
		}
		cachedModule = mod;
		cachedExports = exp as ScopedCssWasmExports;
		return true;
	} catch {
		return false;
	}
}

/**
 * Asynchronously fetch and instantiate `scopedCss.wasm` in browser/worker
 * environments. Safe to call multiple times; deduplicates in-flight loads.
 */
export function initScopedCssWasmAsync(url?: string): Promise<boolean> {
	if (isScopedCssWasmReady() || cachedExports !== null) {
		return Promise.resolve(true);
	}
	if (tryLoadNodeSync()) return Promise.resolve(true);
	if (browserInitPromise) return browserInitPromise;

	browserInitPromise = (async () => {
		let ok = false;
		try {
			const isHostThread =
				typeof (globalThis as unknown as { document?: unknown }).document !==
				'undefined';
			if (!url && isHostThread) {
				try {
					const sharedMod = await getOrLoadPrecompiledWasmModule('scopedCss');
					if (cachedExports !== null) {
						ok = true;
						return true;
					}
					if (sharedMod) {
						ok = initScopedCssWasm(sharedMod);
						return ok;
					}
				} catch {
					// Fall through to direct fetch candidates.
				}
			}

			const fetchFn = (
				globalThis as unknown as {
					fetch?: (input: string) => Promise<{
						ok: boolean;
						body?: ReadableStream<Uint8Array> | null;
						arrayBuffer: () => Promise<ArrayBuffer>;
					}>;
				}
			).fetch;
			if (typeof fetchFn !== 'function') return false;

			const urls = resolveScopedCssWasmUrls(url);
			for (const candidate of urls) {
				if (cachedExports !== null) {
					ok = true;
					return true;
				}
				let ws = 0;
				const cLen = candidate.length;
				while (ws < cLen && candidate.charCodeAt(ws) <= 32) ws++;
				if (
					(cLen - ws >= 5 &&
						(candidate.charCodeAt(ws) | 32) === 102 &&
						(candidate.charCodeAt(ws + 1) | 32) === 105 &&
						(candidate.charCodeAt(ws + 2) | 32) === 108 &&
						(candidate.charCodeAt(ws + 3) | 32) === 101 &&
						candidate.charCodeAt(ws + 4) === 58) ||
					(ws < cLen &&
						candidate.charCodeAt(ws) > 127 &&
						candidate.trim().toLowerCase().startsWith('file:'))
				) {
					continue;
				}
				try {
					const resp = await fetchFn(candidate);
					if (cachedExports !== null) {
						void resp.body?.cancel().catch(() => {});
						ok = true;
						return true;
					}
					if (!resp.ok) {
						await resp.body?.cancel().catch(() => {});
						continue;
					}
					const buf = await resp.arrayBuffer();
					if (cachedExports !== null) {
						ok = true;
						return true;
					}
					const bytes = new Uint8Array(buf);
					if (
						bytes.byteLength > 8 &&
						bytes[0] === 0x00 &&
						bytes[1] === 0x61 &&
						bytes[2] === 0x73 &&
						bytes[3] === 0x6d
					) {
						const mod = await WebAssembly.compile(buf);
						if (cachedExports !== null) {
							ok = true;
							return true;
						}
						const instance = await WebAssembly.instantiate(mod, {});
						if (cachedExports !== null) {
							ok = true;
							return true;
						}
						cachedModule = mod;
						cachedExports = instance.exports as unknown as ScopedCssWasmExports;
						ok = true;
						return true;
					}
				} catch {
					// Try next candidate URL.
				}
			}
			ok = cachedExports !== null;
			return ok;
		} finally {
			if (!ok && cachedExports === null) browserInitPromise = null;
		}
	})();

	return browserInitPromise;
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
					pathMod.resolve(here, 'scopedCss.wasm'),
					pathMod.resolve(here, '../wasm/scopedCss.wasm'),
					pathMod.resolve(here, '../../src/wasm/scopedCss.wasm'),
					pathMod.resolve(here, '../../assets/scopedCss.wasm'),
					pathMod.resolve(here, '../../dist/scopedCss.wasm'),
				);
			}
		}
	} catch {
		// Ignore environments without file: import.meta.url.
	}

	if (typeof proc.cwd === 'function') {
		const cwd = proc.cwd();
		candidates.push(
			pathMod.resolve(cwd, 'src/wasm/scopedCss.wasm'),
			pathMod.resolve(cwd, 'dist/scopedCss.wasm'),
			pathMod.resolve(cwd, 'assets/scopedCss.wasm'),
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

function tryLoadNodeSync(): ScopedCssWasmExports | null {
	if (cachedExports) return cachedExports;
	if (nodeLoadAttempted) return null;
	nodeLoadAttempted = true;
	const bytes = loadWasmBytesNode();
	if (!bytes) {
		// In browser/worker environments, kick off eager background load so
		// subsequent stylesheets use the WASM fast path automatically.
		void initScopedCssWasmAsync();
		return null;
	}
	try {
		initScopedCssWasm(bytes);
		return cachedExports;
	} catch {
		return null;
	}
}

function encodePointerCode(p?: 'fine' | 'coarse' | 'none'): number {
	if (p === 'coarse') return 1;
	if (p === 'none') return 2;
	return 0;
}

function encodeContrastCode(
	c?: 'no-preference' | 'more' | 'less' | 'custom',
): number {
	if (c === 'more') return 1;
	if (c === 'less') return 2;
	if (c === 'custom') return 3;
	return 0;
}

function encodeColorGamutCode(g?: 'srgb' | 'p3' | 'rec2020'): number {
	if (g === 'rec2020') return 2;
	if (g === 'p3') return 1;
	return 0;
}

function encodeMediaEnvFlags(env: MediaQueryEnv): [number, number, number] {
	const hover = env.hover ?? 'hover';
	const anyHover = env.anyHover ?? hover;
	const pointer = env.pointer ?? 'fine';
	const anyPointer = env.anyPointer ?? pointer;

	let mf = 0;
	if (env.colorScheme === 'dark') mf |= 1;
	if (env.mediaType === 'print') mf |= 2;
	if (env.reducedMotion === 'reduce') mf |= 4;
	if (env.forcedColors === 'active') mf |= 8;
	if (hover === 'none') mf |= 1 << 4;
	if (anyHover === 'none') mf |= 1 << 6;

	let pf =
		encodePointerCode(pointer) |
		(encodePointerCode(anyPointer) << 2) |
		(encodeContrastCode(env.prefersContrast) << 4);
	if (env.prefersReducedTransparency === 'reduce') pf |= 1 << 6;
	if (env.invertedColors === 'inverted') pf |= 1 << 7;

	const gf = encodeColorGamutCode(env.colorGamut);
	return [mf, pf, gf];
}

// Reusable scratch buffer for encoding request packets without per-call churn.
let reqScratch = new Uint8Array(DEFAULT_SCRATCH_BYTES);

function ensureScratch(needed: number): Uint8Array {
	if (reqScratch.byteLength < needed) {
		let cap = reqScratch.byteLength;
		while (cap < needed) cap *= 2;
		reqScratch = new Uint8Array(cap);
	}
	return reqScratch;
}

function isBumpHeapRuntime(): boolean {
	return (
		typeof (globalThis as unknown as { __rw_lower_compartment_wasm?: unknown })
			.__rw_lower_compartment_wasm === 'function'
	);
}

// eslint-disable-next-line no-control-regex
const NON_ASCII_RE = /[^\x00-\x7f]/;
let utf8LenEncoder: TextEncoder | null = null;
let utf8LenScratch: Uint8Array | null = null;

function utf8ByteLength(s: string): number {
	const len = s.length;
	if (len === 0 || !NON_ASCII_RE.test(s)) return len;
	if (len * 3 <= 8192 && typeof TextEncoder === 'function') {
		const enc = (utf8LenEncoder ??= new TextEncoder());
		const scratch = (utf8LenScratch ??= new Uint8Array(8192));
		const res = enc.encodeInto(s, scratch);
		if (res.read === len) return res.written;
	}
	let bytes = 0;
	for (let i = 0; i < len; i++) {
		const c = s.charCodeAt(i);
		if (c <= 0x7f) {
			bytes += 1;
		} else if (c <= 0x7ff) {
			bytes += 2;
		} else if (c >= 0xd800 && c <= 0xdbff) {
			if (i + 1 < len) {
				const c2 = s.charCodeAt(i + 1);
				if (c2 >= 0xdc00 && c2 <= 0xdfff) {
					bytes += 4;
					i++;
					continue;
				}
			}
			bytes += 3;
		} else {
			bytes += 3;
		}
	}
	return bytes;
}

function maybeShrinkScratch(): void {
	if (
		!isBumpHeapRuntime() &&
		reqScratch.byteLength > MAX_RETAINED_SCRATCH_BYTES
	) {
		reqScratch = new Uint8Array(DEFAULT_SCRATCH_BYTES);
	}
}

const MAX_RETAINED_WASM_REQ_BYTES = 16 * 1024;
let wasmReqOwner: ScopedCssWasmExports | null = null;
let wasmReqPtr = 0;
let wasmReqCap = 0;

function maybeTrimWasmInstance(ex: ScopedCssWasmExports): void {
	if (ex.memory.buffer.byteLength > MAX_RETAINED_WASM_MEMORY_BYTES) {
		cachedExports = null;
		wasmReqOwner = null;
		wasmReqPtr = 0;
		wasmReqCap = 0;
	}
}

function isSimpleRootRelativeUrl(raw: string): boolean {
	const len = raw.length;
	if (len === 0 || raw.charCodeAt(0) !== 47) return false;
	if (len > 1 && raw.charCodeAt(1) === 47) return false;
	let prevSlash = true;
	for (let i = 1; i < len; i++) {
		const c = raw.charCodeAt(i);
		if (
			c <= 0x20 ||
			c >= 0x7f ||
			c === 92 ||
			c === 34 ||
			c === 39 ||
			c === 60 ||
			c === 62 ||
			c === 96
		) {
			return false;
		}
		if (c === 46 && prevSlash) return false;
		prevSlash = c === 47;
	}
	return true;
}

function spliceUrlPatches(
	bytes: Uint8Array,
	patches: UrlPatch[],
	baseUrl: string | undefined,
	resolver: (rawUrl: string, baseUrl?: string) => string,
	fontResolver: (rawUrl: string, baseUrl?: string) => string,
	isUnsafeCssUrl: (rawUrl: string) => boolean,
	defaultResolveUrl: (rawUrl: string, baseUrl?: string) => string,
): string {
	if (patches.length === 0) {
		return bytes.byteLength > 0 ? textDecoder.decode(bytes) : '';
	}
	const full = textDecoder.decode(bytes);
	// Valid UTF-8 maps 1 byte to 1 UTF-16 code unit iff every byte is ASCII.
	const isAscii = full.length === bytes.byteLength;
	const baseOrigin = baseUrl ? fastCanonicalOrigin(baseUrl) : null;
	let out = '';
	let cursor = 0;
	for (let i = 0; i < patches.length; i++) {
		const p = patches[i];
		if (p.byteOffset > cursor) {
			out += isAscii
				? full.slice(cursor, p.byteOffset)
				: textDecoder.decode(bytes.subarray(cursor, p.byteOffset));
		}
		const fn = p.isFont ? fontResolver : resolver;
		let safe: string;
		if (fn === defaultResolveUrl) {
			const raw = p.rawUrl;
			safe =
				baseOrigin !== null && isSimpleRootRelativeUrl(raw)
					? baseOrigin + raw
					: defaultResolveUrl(raw, baseUrl);
		} else {
			const resolved = isUnsafeCssUrl(p.rawUrl)
				? 'data:,'
				: fn(p.rawUrl, baseUrl);
			safe = isUnsafeCssUrl(resolved) ? 'data:,' : resolved;
		}
		let escaped = safe;
		let dqIdx = safe.indexOf('"');
		if (dqIdx !== -1) {
			let buf = '';
			let last = 0;
			while (dqIdx !== -1) {
				buf += safe.slice(last, dqIdx) + '\\"';
				last = dqIdx + 1;
				dqIdx = safe.indexOf('"', last);
			}
			escaped = buf + safe.slice(last);
		}
		let styleIdx = escaped.indexOf('</');
		if (styleIdx !== -1) {
			const eLen = escaped.length;
			let buf = '';
			let last = 0;
			while (styleIdx !== -1 && styleIdx + 7 <= eLen) {
				if (
					(escaped.charCodeAt(styleIdx + 2) | 32) === 115 &&
					(escaped.charCodeAt(styleIdx + 3) | 32) === 116 &&
					(escaped.charCodeAt(styleIdx + 4) | 32) === 121 &&
					(escaped.charCodeAt(styleIdx + 5) | 32) === 108 &&
					(escaped.charCodeAt(styleIdx + 6) | 32) === 101
				) {
					buf += escaped.slice(last, styleIdx) + '<\\/style';
					last = styleIdx + 7;
					styleIdx = escaped.indexOf('</', last);
				} else {
					styleIdx = escaped.indexOf('</', styleIdx + 2);
				}
			}
			if (last !== 0) escaped = buf + escaped.slice(last);
		}
		out += escaped;
		cursor = p.byteOffset + p.byteLen;
	}
	if (cursor < bytes.byteLength) {
		out += isAscii ? full.slice(cursor) : textDecoder.decode(bytes.subarray(cursor));
	}
	return out;
}

const f64Scratch = new ArrayBuffer(8);
const f64View = new DataView(f64Scratch);
const f64Bytes = new Uint8Array(f64Scratch);

function readU32LE(buf: Uint8Array, off: number): number {
	return (
		(buf[off] |
			(buf[off + 1] << 8) |
			(buf[off + 2] << 16) |
			(buf[off + 3] << 24)) >>>
		0
	);
}

function writeU32LE(buf: Uint8Array, off: number, val: number): void {
	buf[off] = val & 0xff;
	buf[off + 1] = (val >>> 8) & 0xff;
	buf[off + 2] = (val >>> 16) & 0xff;
	buf[off + 3] = (val >>> 24) & 0xff;
}

function writeF64LE(buf: Uint8Array, off: number, val: number): void {
	f64View.setFloat64(0, val, true);
	buf[off] = f64Bytes[0];
	buf[off + 1] = f64Bytes[1];
	buf[off + 2] = f64Bytes[2];
	buf[off + 3] = f64Bytes[3];
	buf[off + 4] = f64Bytes[4];
	buf[off + 5] = f64Bytes[5];
	buf[off + 6] = f64Bytes[6];
	buf[off + 7] = f64Bytes[7];
}

function writeStrField(
	buf: Uint8Array,
	pos: number,
	s: string,
	byteLen: number,
): number {
	writeU32LE(buf, pos, byteLen);
	pos += 4;
	if (byteLen === 0) return pos;
	if (byteLen === s.length && byteLen < 64) {
		for (let i = 0; i < byteLen; i++) {
			buf[pos + i] = s.charCodeAt(i);
		}
	} else {
		textEncoder.encodeInto(s, buf.subarray(pos, pos + byteLen));
	}
	return pos + byteLen;
}

function writeStrFieldAuto(buf: Uint8Array, pos: number, s: string): number {
	const len = s.length;
	const start = pos + 4;
	if (len >= 64) {
		const res = textEncoder.encodeInto(s, buf.subarray(start));
		const written = res.written ?? 0;
		writeU32LE(buf, pos, written);
		return start + written;
	}
	let i = 0;
	for (; i < len; i++) {
		const c = s.charCodeAt(i);
		if (c > 0x7f) break;
		buf[start + i] = c;
	}
	if (i === len) {
		writeU32LE(buf, pos, len);
		return start + len;
	}
	const res = textEncoder.encodeInto(s, buf.subarray(start));
	const written = res.written ?? 0;
	writeU32LE(buf, pos, written);
	return start + written;
}

export function scopeCssWithWasm(
	css: string,
	options: ScopeCSSOptions,
	prefix: string,
	defaultResolveUrl: (rawUrl: string, baseUrl?: string) => string,
	isUnsafeCssUrl: (rawUrl: string) => boolean,
	parseStylesheetFallback: (rawCss: string) => CSSRuleNode[],
): ScopedCSSResult | null {
	if (wasmDisabled) return null;
	const nativeScope = getNativeScopedCssScope();
	let ex: ScopedCssWasmExports | null = null;
	if (!nativeScope) {
		if (!cachedExports && cachedModule) {
			const inst = new WebAssembly.Instance(cachedModule, {});
			cachedExports = inst.exports as unknown as ScopedCssWasmExports;
		}
		ex = cachedExports ?? tryLoadNodeSync();
		if (!ex) return null;
	}

	const namespaceCustomProps = options.namespaceCustomProps === true;
	const scopeViewportUnits = options.scopeViewportUnits === true;
	const scopeRemUnits = options.scopeRemUnits !== false;
	const hoistFontFaces = options.hoistFontFaces === true;
	const hoistProperties = options.hoistProperties === true;
	const mediaEnv = options.mediaEnv;
	const hasCustomResolver =
		options.resolveUrl !== undefined ||
		options.resolveFontUrl !== undefined ||
		(options.baseUrl !== undefined && options.baseUrl.length > 0);

	const htmlClass = options.htmlClass ?? 'vdom-html';
	const bodyClass = options.bodyClass ?? 'vdom-body';
	const keyframes = options.sharedKeyframes ?? new Map<string, string>();
	const fonts = options.sharedFonts ?? new Map<string, string>();

	const prefixByteLen = utf8ByteLength(prefix);
	const htmlByteLen = utf8ByteLength(htmlClass);
	const bodyByteLen = utf8ByteLength(bodyClass);
	const cssMaxBytes = css.length * 3;
	const useCssEncodeInto =
		!nativeScope && css.length > 256 && cssMaxBytes <= 1024 * 1024;
	const cssByteLen = useCssEncodeInto ? cssMaxBytes : utf8ByteLength(css);

	let mapBytesLen = 0;
	if (keyframes.size > 0) {
		for (const [k, v] of keyframes) {
			mapBytesLen += 8 + utf8ByteLength(k) + utf8ByteLength(v);
		}
	}
	if (fonts.size > 0) {
		for (const [k, v] of fonts) {
			mapBytesLen += 8 + utf8ByteLength(k) + utf8ByteLength(v);
		}
	}

	const headerLen =
		4 + // flags
		(mediaEnv ? 27 : 0) +
		4 +
		prefixByteLen +
		4 +
		htmlByteLen +
		4 +
		bodyByteLen +
		4 + // kf count
		4 + // font count
		mapBytesLen +
		4;
	const allocLen = headerLen + cssByteLen;

	let reqPtr = 0;
	let reqReused = false;
	let buf: Uint8Array;
	if (nativeScope) {
		buf = ensureScratch(allocLen);
	} else {
		const wasmEx = ex!;
		if (allocLen <= MAX_RETAINED_WASM_REQ_BYTES) {
			if (wasmReqOwner !== wasmEx) {
				wasmReqOwner = wasmEx;
				wasmReqPtr = 0;
				wasmReqCap = 0;
			}
			if (wasmReqCap < allocLen) {
				if (wasmReqPtr !== 0) {
					wasmEx.dealloc(wasmReqPtr, wasmReqCap);
					wasmReqPtr = 0;
					wasmReqCap = 0;
				}
				const cap = Math.max(4096, allocLen);
				const nextPtr = wasmEx.alloc(cap);
				if (nextPtr === 0) return null;
				wasmReqPtr = nextPtr;
				wasmReqCap = cap;
			}
			reqPtr = wasmReqPtr;
			reqReused = true;
		} else {
			reqPtr = wasmEx.alloc(allocLen);
			if (reqPtr === 0) return null;
		}
		buf = new Uint8Array(wasmEx.memory.buffer, reqPtr, allocLen);
	}
	let pos = 0;

	let flags = 0;
	if (namespaceCustomProps) flags |= 1;
	if (scopeViewportUnits) flags |= 2;
	if (scopeRemUnits) flags |= 4;
	if (hoistFontFaces) flags |= 8;
	if (hoistProperties) flags |= 16;
	if (mediaEnv) flags |= 32;
	if (hasCustomResolver) flags |= 64;
	if (options.shadowRootMode === true) flags |= 128;
	writeU32LE(buf, pos, flags);
	pos += 4;

	if (mediaEnv) {
		const rawDpr = mediaEnv.dpr ?? mediaEnv.devicePixelRatio;
		const dpr = rawDpr !== undefined && rawDpr > 0 ? rawDpr : 1;
		writeF64LE(buf, pos, mediaEnv.width);
		pos += 8;
		writeF64LE(buf, pos, mediaEnv.height);
		pos += 8;
		writeF64LE(buf, pos, dpr);
		pos += 8;
		const [mf, pf, gf] = encodeMediaEnvFlags(mediaEnv);
		buf[pos++] = mf;
		buf[pos++] = pf;
		buf[pos++] = gf;
	}

	pos = writeStrField(buf, pos, prefix, prefixByteLen);
	pos = writeStrField(buf, pos, htmlClass, htmlByteLen);
	pos = writeStrField(buf, pos, bodyClass, bodyByteLen);

	writeU32LE(buf, pos, keyframes.size);
	pos += 4;
	if (keyframes.size > 0) {
		for (const [k, v] of keyframes) {
			pos = writeStrFieldAuto(buf, pos, k);
			pos = writeStrFieldAuto(buf, pos, v);
		}
	}

	writeU32LE(buf, pos, fonts.size);
	pos += 4;
	if (fonts.size > 0) {
		for (const [k, v] of fonts) {
			pos = writeStrFieldAuto(buf, pos, k);
			pos = writeStrFieldAuto(buf, pos, v);
		}
	}

	let totalLen: number;
	if (useCssEncodeInto) {
		const cssWritten =
			css.length > 0
				? (textEncoder.encodeInto(css, buf.subarray(pos + 4)).written ?? 0)
				: 0;
		writeU32LE(buf, pos, cssWritten);
		totalLen = pos + 4 + cssWritten;
	} else {
		writeStrField(buf, pos, css, cssByteLen);
		totalLen = allocLen;
	}

	let memBytes: Uint8Array;
	if (nativeScope) {
		let nativeOut: Uint8Array | null;
		try {
			nativeOut = normalizeNativeBytes(nativeScope(buf.subarray(0, totalLen)));
		} catch {
			return null;
		} finally {
			maybeShrinkScratch();
		}
		if (!nativeOut || nativeOut.byteLength < 4) return null;
		memBytes = nativeOut;
	} else {
		const wasmEx = ex!;
		let status: number;
		try {
			status = wasmEx.scope_css(reqPtr, totalLen);
		} finally {
			if (!reqReused) wasmEx.dealloc(reqPtr, allocLen);
		}
		if (status !== 0) {
			maybeTrimWasmInstance(wasmEx);
			return null;
		}

		const oPtr = wasmEx.out_ptr();
		const oLen = wasmEx.out_len();
		memBytes = new Uint8Array(wasmEx.memory.buffer, oPtr, oLen);
	}
	const totalOutBytes = memBytes.byteLength;
	if (totalOutBytes < 4) return null;
	let rpos = 0;

	const outFlags = readU32LE(memBytes, rpos);
	rpos += 4;
	const hasMediaRules = (outFlags & 1) !== 0;

	const readSlice = (): Uint8Array | null => {
		if (rpos + 4 > totalOutBytes) return null;
		const n = readU32LE(memBytes, rpos);
		rpos += 4;
		if (rpos + n > totalOutBytes) return null;
		const s = memBytes.subarray(rpos, rpos + n);
		rpos += n;
		return s;
	};
	const readStr = (): string | null => {
		const s = readSlice();
		if (!s) return null;
		return s.byteLength > 0 ? textDecoder.decode(s) : '';
	};

	const outCssBytes = readSlice();
	const outFontFacesBytes = readSlice();
	const outPropsBytes = readSlice();
	if (!outCssBytes || !outFontFacesBytes || !outPropsBytes) return null;

	const resolver = options.resolveUrl ?? defaultResolveUrl;
	const fontResolver = options.resolveFontUrl ?? resolver;

	if (rpos + 4 > totalOutBytes) return null;
	const importsCount = readU32LE(memBytes, rpos);
	rpos += 4;
	const imports: string[] = [];
	for (let i = 0; i < importsCount; i++) {
		const rawUrl = readStr();
		if (rawUrl === null) return null;
		const resolved = resolver(rawUrl, options.baseUrl);
		if (!isUnsafeCssUrl(resolved)) imports.push(resolved);
	}

	if (rpos + 4 > totalOutBytes) return null;
	const newKfCount = readU32LE(memBytes, rpos);
	rpos += 4;
	for (let i = 0; i < newKfCount; i++) {
		const k = readStr();
		const v = readStr();
		if (k === null || v === null) return null;
		keyframes.set(k, v);
	}

	if (rpos + 4 > totalOutBytes) return null;
	const newFontsCount = readU32LE(memBytes, rpos);
	rpos += 4;
	for (let i = 0; i < newFontsCount; i++) {
		const k = readStr();
		const v = readStr();
		if (k === null || v === null) return null;
		fonts.set(k, v);
	}

	if (rpos + 4 > totalOutBytes) return null;
	const patchCount = readU32LE(memBytes, rpos);
	rpos += 4;

	let finalCss: string;
	let finalFontFacesCss: string;
	let finalPropertiesCss: string;

	if (patchCount === 0) {
		finalCss =
			outCssBytes.byteLength > 0 ? textDecoder.decode(outCssBytes) : '';
		finalFontFacesCss =
			outFontFacesBytes.byteLength > 0
				? textDecoder.decode(outFontFacesBytes)
				: '';
		finalPropertiesCss =
			outPropsBytes.byteLength > 0 ? textDecoder.decode(outPropsBytes) : '';
	} else {
		const cssPatches: UrlPatch[] = [];
		const fontPatches: UrlPatch[] = [];
		const propPatches: UrlPatch[] = [];
		for (let i = 0; i < patchCount; i++) {
			if (rpos + 10 > totalOutBytes) return null;
			const target = memBytes[rpos++];
			const isFont = memBytes[rpos++];
			const byteOffset = readU32LE(memBytes, rpos);
			rpos += 4;
			const byteLen = readU32LE(memBytes, rpos);
			rpos += 4;
			const rawUrl = readStr();
			if (rawUrl === null) return null;
			const patch: UrlPatch = { target, isFont, byteOffset, byteLen, rawUrl };
			if (target === 0) cssPatches.push(patch);
			else if (target === 1) fontPatches.push(patch);
			else propPatches.push(patch);
		}
		finalCss = spliceUrlPatches(
			outCssBytes,
			cssPatches,
			options.baseUrl,
			resolver,
			fontResolver,
			isUnsafeCssUrl,
			defaultResolveUrl,
		);
		finalFontFacesCss = spliceUrlPatches(
			outFontFacesBytes,
			fontPatches,
			options.baseUrl,
			resolver,
			fontResolver,
			isUnsafeCssUrl,
			defaultResolveUrl,
		);
		finalPropertiesCss = spliceUrlPatches(
			outPropsBytes,
			propPatches,
			options.baseUrl,
			resolver,
			fontResolver,
			isUnsafeCssUrl,
			defaultResolveUrl,
		);
	}

	// Lazily parse JS AST `rules` only if a caller explicitly accesses `.rules`
	// (e.g. ScopedStyleEngine). Hot-path callers like ViewportHost never read it.
	let cachedRules: CSSRuleNode[] | null = null;
	const result: ScopedCSSResult = {
		css: finalCss,
		fontFacesCss: finalFontFacesCss,
		propertiesCss: finalPropertiesCss,
		get rules(): CSSRuleNode[] {
			if (cachedRules === null) {
				cachedRules = parseStylesheetFallback(css);
			}
			return cachedRules;
		},
		imports,
		keyframes,
		fonts,
		hasMediaRules,
	};
	if (ex) maybeTrimWasmInstance(ex);
	return result;
}
