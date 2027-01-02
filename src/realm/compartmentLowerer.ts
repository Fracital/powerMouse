// Fast static lexical analyzer and pre-lowerer for StompRealm compartment
// scripts. Rewrites free global reads/writes, hoists top-level declarations,
// and normalizes sloppy `this` so scripts execute via `new Function(...)` with
// zero `with(Proxy)` overhead while preserving full JS semantics and CRIT-5
// isolation.

export interface CompartmentLowerOptions {
	allowSloppy?: boolean;
}

export interface CompartmentLowerResult {
	readonly code: string;
	readonly prelowered: boolean;
	readonly reason?: string;
}

const CLASSIC_TRAILER = '\n;undefined;';

const LOWER_CACHE_MAX_ENTRIES = 512;
const LOWER_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const LOWER_CACHE_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const LOWER_CACHE_STORE = 'stomp-lowerer-cache-v1';
const LOWER_CACHE_ORIGIN = 'https://lowerer-cache.invalid/v1/';
const LOWER_CACHE_PERSIST_MAX_ENTRIES = 512;
const LOWER_CACHE_PERSIST_MIN_CHARS = 4096;
const LOWER_CACHE_HYDRATE_BATCH = 64;
const LOWER_CACHE_PERSIST_HASH_HEADER = 'x-content-hash';
const MAX_RETAINED_LOWERER_WASM_BYTES = 64 * 1024 * 1024;

interface LowerCacheEntry {
	readonly source: string | null;
	readonly fullHash?: string;
	readonly result: CompartmentLowerResult;
	readonly bytes: number;
}

const lowerCache = new Map<string, LowerCacheEntry>();
const lowerCacheBySource = new Map<
	string,
	{ allowSloppy: boolean; cacheKey: string; result: CompartmentLowerResult }
>();
let lowerCacheBytes = 0;
let lastLowerCacheKey = '';
let persistentCacheHydration: Promise<void> | null = null;
let persistentLowerCachePromise: Promise<Cache | null> | null = null;

function openPersistentLowerCache(): Promise<Cache | null> {
	if (persistentLowerCachePromise !== null) return persistentLowerCachePromise;
	if (typeof caches === 'undefined') {
		persistentLowerCachePromise = Promise.resolve(null);
		return persistentLowerCachePromise;
	}
	persistentLowerCachePromise = caches.open(LOWER_CACHE_STORE).catch(() => {
		persistentLowerCachePromise = null;
		return null;
	});
	return persistentLowerCachePromise;
}

const FAST_HASH_THRESHOLD = 4 * 1024;
const HEX_LUT: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX_LUT[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;
const u32hex = (w: number): string =>
	HEX_LUT[(w >>> 24) & 255]! +
	HEX_LUT[(w >>> 16) & 255]! +
	HEX_LUT[(w >>> 8) & 255]! +
	HEX_LUT[w & 255]!;
const HEX_MIN: string[] = new Array(256);
for (let i = 0; i < 16; i++) HEX_MIN[i] = '0123456789abcdef'[i]!;
for (let i = 16; i < 256; i++)
	HEX_MIN[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;

function hexMin(c: number): string {
	return c < 256 ? HEX_MIN[c]! : c.toString(16);
}

const FAST_HASH_WINDOWS = 16;
const FAST_HASH_WINDOW_LEN = 64;

function hashLowerSourceFull(input: string): string {
	const len = input.length;
	let h1 = 0x811c9dc5 ^ len;
	let h2 = 0x050c5d1f ^ (len >>> 16);
	let i = 0;
	for (; i + 3 < len; i += 4) {
		const c0 = input.charCodeAt(i);
		const c1 = input.charCodeAt(i + 1);
		const c2 = input.charCodeAt(i + 2);
		const c3 = input.charCodeAt(i + 3);
		h1 = Math.imul(h1 ^ (c0 | (c1 << 16)), 0x01000193);
		h2 = Math.imul(h2 ^ (c2 | (c3 << 16)), 0x85ebca6b);
	}
	for (; i < len; i++) {
		const ch = input.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 0x01000193);
		h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b);
	}
	return `${u32hex(h1)}_${u32hex(h2)}_${u32hex(len)}`;
}

function hashLowerSource(input: string): string {
	const len = input.length;
	if (len <= FAST_HASH_THRESHOLD) {
		return hashLowerSourceFull(input);
	}
	let h1 = 0x811c9dc5 ^ len;
	let h2 = 0x050c5d1f ^ (len >>> 16);
	const maxStart = len - FAST_HASH_WINDOW_LEN;
	const step = Math.max(1, Math.floor(maxStart / (FAST_HASH_WINDOWS - 1)));
	for (let w = 0; w < FAST_HASH_WINDOWS; w++) {
		const start = w === FAST_HASH_WINDOWS - 1 ? maxStart : w * step;
		const end = start + FAST_HASH_WINDOW_LEN;
		for (let i = start; i < end; i++) {
			const ch = input.charCodeAt(i);
			h1 ^= ch & 0xff;
			h1 = Math.imul(h1, 0x01000193);
			h2 ^= (ch >>> 8) ^ (i & 0xff);
			h2 = Math.imul(h2, 0x01000193);
		}
	}
	if (len === 0) {
		return `${u32hex(h1)}_${u32hex(h2)}_0_0_0_0`;
	}
	const c0 = hexMin(input.charCodeAt(0));
	const c7 = hexMin(input.charCodeAt(len > 7 ? 7 : len - 1));
	const cm = hexMin(input.charCodeAt(len >>> 1));
	const ct = hexMin(input.charCodeAt(len > 8 ? len - 8 : 0));
	const cl = hexMin(input.charCodeAt(len - 1));
	return `${u32hex(h1)}_${u32hex(h2)}_${u32hex(len)}_${c0}.${c7}_${cm}_${ct}.${cl}`;
}

export function hydratePersistentLowerCache(): Promise<void> {
	if (persistentCacheHydration !== null) return persistentCacheHydration;
	if (typeof caches === 'undefined') {
		persistentCacheHydration = Promise.resolve();
		return persistentCacheHydration;
	}
	persistentCacheHydration = (async () => {
		try {
			const cache = await openPersistentLowerCache();
			if (!cache) return;
			const keys = await cache.keys();
			// Hydrate most recently persisted scripts first so the 32 MB budget
			// favors active bundles over older entries.
			const startIdx = Math.max(
				0,
				keys.length - LOWER_CACHE_PERSIST_MAX_ENTRIES,
			);
			const recentKeys = keys.slice(startIdx).reverse();
			const limit = recentKeys.length;
			for (let start = 0; start < limit; start += LOWER_CACHE_HYDRATE_BATCH) {
				if (
					lowerCache.size >= LOWER_CACHE_MAX_ENTRIES ||
					lowerCacheBytes >= LOWER_CACHE_MAX_TOTAL_BYTES
				) {
					break;
				}
				const end = Math.min(start + LOWER_CACHE_HYDRATE_BATCH, limit);
				const batch = await Promise.all(
					recentKeys.slice(start, end).map(async (req) => {
						if (!req.url.startsWith(LOWER_CACHE_ORIGIN)) return null;
						const raw = req.url.slice(LOWER_CACHE_ORIGIN.length);
						let cacheKey: string;
						if (!raw.includes('%')) {
							cacheKey = raw;
						} else {
							try {
								cacheKey = decodeURIComponent(raw);
							} catch {
								return null;
							}
						}
						if (!cacheKey || lowerCache.has(cacheKey)) return null;
						const res = await cache.match(req);
						if (!res) return null;
						const fullHash = res.headers.get(LOWER_CACHE_PERSIST_HASH_HEADER);
						if (!fullHash) return null;
						const loweredCode = await res.text();
						return { cacheKey, fullHash, loweredCode };
					}),
				);
				for (const item of batch) {
					if (!item) continue;
					if (
						lowerCache.size >= LOWER_CACHE_MAX_ENTRIES ||
						lowerCacheBytes >= LOWER_CACHE_MAX_TOTAL_BYTES
					) {
						break;
					}
					const entryBytes = item.loweredCode.length;
					if (
						entryBytes === 0 ||
						entryBytes > LOWER_CACHE_MAX_BYTES ||
						lowerCacheBytes + entryBytes > LOWER_CACHE_MAX_TOTAL_BYTES ||
						lowerCache.has(item.cacheKey)
					) {
						continue;
					}
					lowerCache.set(item.cacheKey, {
						source: null,
						fullHash: item.fullHash,
						result: { code: item.loweredCode, prelowered: true },
						bytes: entryBytes,
					});
					lowerCacheBytes += entryBytes;
				}
			}
		} catch {
			// Ignore Cache API errors (restricted context, quota, or opaque origin).
		}
	})();
	return persistentCacheHydration;
}

function persistLoweredEntry(
	cacheKey: string,
	fullHash: string,
	loweredCode: string,
): void {
	if (
		typeof caches === 'undefined' ||
		loweredCode.length < LOWER_CACHE_PERSIST_MIN_CHARS ||
		loweredCode.length > LOWER_CACHE_MAX_BYTES
	) {
		return;
	}
	try {
		void openPersistentLowerCache()
			.then((c) => {
				if (!c) return;
				return c.put(
					LOWER_CACHE_ORIGIN + encodeURIComponent(cacheKey),
					new Response(loweredCode, {
						headers: {
							'content-type': 'text/plain; charset=utf-8',
							[LOWER_CACHE_PERSIST_HASH_HEADER]: fullHash,
						},
					}),
				);
			})
			.catch(() => {
				/* ignore */
			});
	} catch {
		/* ignore */
	}
}

export function clearCompartmentLowerCache(): void {
	lowerCache.clear();
	lowerCacheBySource.clear();
	lowerCacheBytes = 0;
	lastLowerCacheKey = '';
}

export function getCompartmentLowerCacheSize(): number {
	return lowerCache.size;
}

interface LowererWasmExports {
	memory: WebAssembly.Memory;
	alloc: (len: number) => number;
	dealloc: (ptr: number, len: number) => void;
	lower: (ptr: number, len: number, flags: number) => number;
	out_ptr: () => number;
	out_len: () => number;
	clear_out?: () => void;
}

const FLAG_ALLOW_SLOPPY = 1;
const wasmEncoder = new TextEncoder();
const wasmDecoder = new TextDecoder();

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

function resolveLowererWasmUrls(): string[] {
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
			add(new URL('lowerer.wasm', base).href);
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
	add('/stomp/lowerer.wasm');
	add('/runtime/lowerer.wasm');
	return out;
}

let wasmModule: WebAssembly.Module | null = null;
let wasmExports: LowererWasmExports | null = null;
let wasmInitAttempted = false;
let wasmBrowserFetchStarted = false;

export function initCompartmentLowererWasm(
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
	wasmModule = mod;
	const hostLower = (
		globalThis as unknown as {
			__rw_lower_compartment_wasm?: (
				modId: number,
				code: string,
				allowSloppy: number,
			) => unknown;
		}
	).__rw_lower_compartment_wasm;
	const modId = (mod as unknown as { __wasm_mod_id?: unknown }).__wasm_mod_id;
	if (typeof hostLower === 'function' && typeof modId === 'number') {
		wasmInitAttempted = true;
		void hydratePersistentLowerCache();
		return;
	}
	const inst = new WebAssembly.Instance(mod, {});
	wasmExports = inst.exports as unknown as LowererWasmExports;
	wasmInitAttempted = true;
	void hydratePersistentLowerCache();
}

export function isCompartmentLowererWasmReady(): boolean {
	return wasmExports !== null || wasmModule !== null;
}

function loadLowererWasmNode(): Uint8Array | null {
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
					pathMod.resolve(here, 'lowerer.wasm'),
					pathMod.resolve(here, '../wasm/lowerer.wasm'),
					pathMod.resolve(here, '../../dist/lowerer.wasm'),
					pathMod.resolve(here, '../../src/wasm/lowerer.wasm'),
				);
			}
		}
	} catch {
		// Ignore environments without file: import.meta.url.
	}

	if (typeof proc.cwd === 'function') {
		const cwd = proc.cwd();
		candidates.push(
			pathMod.resolve(cwd, 'dist/lowerer.wasm'),
			pathMod.resolve(cwd, 'src/wasm/lowerer.wasm'),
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

function startBrowserLowererWasmFetch(): void {
	if (wasmBrowserFetchStarted || wasmExports !== null) return;
	wasmBrowserFetchStarted = true;
	const g = globalThis as unknown as {
		fetch?: (url: string) => Promise<{
			ok: boolean;
			arrayBuffer: () => Promise<ArrayBuffer>;
		}>;
		WebAssembly?: typeof WebAssembly;
	};
	if (typeof g.fetch !== 'function' || typeof g.WebAssembly !== 'object') {
		return;
	}
	const urls = resolveLowererWasmUrls();
	void (async () => {
		for (const url of urls) {
			if (wasmExports !== null) return;
			try {
				const resp = await g.fetch!(url);
				if (wasmExports !== null) return;
				if (!resp.ok) continue;
				const buf = await resp.arrayBuffer();
				if (wasmExports !== null) return;
				const bytes = new Uint8Array(buf);
				if (
					bytes.byteLength > 8 &&
					bytes[0] === 0x00 &&
					bytes[1] === 0x61 &&
					bytes[2] === 0x73 &&
					bytes[3] === 0x6d
				) {
					const mod = await WebAssembly.compile(bytes);
					if (wasmExports === null) initCompartmentLowererWasm(mod);
					return;
				}
			} catch {
				// Try next candidate URL; TS fallback remains active.
			}
		}
	})();
}

function getLowererWasmExports(): LowererWasmExports | null {
	if (wasmExports !== null) return wasmExports;
	if (wasmModule !== null) {
		const inst = new WebAssembly.Instance(wasmModule, {});
		wasmExports = inst.exports as unknown as LowererWasmExports;
		return wasmExports;
	}
	if (!wasmInitAttempted) {
		wasmInitAttempted = true;
		try {
			const bytes = loadLowererWasmNode();
			if (bytes) {
				initCompartmentLowererWasm(bytes);
				return wasmExports;
			}
		} catch {
			// Fall back to TS implementation.
		}
		startBrowserLowererWasmFetch();
	}
	return wasmExports;
}

function lowerWithWasm(
	ex: LowererWasmExports,
	code: string,
	allowSloppy: boolean,
): CompartmentLowerResult | null {
	const maxBytes = code.length * 3;
	const ptr = maxBytes > 0 ? ex.alloc(maxBytes) : 0;
	if (maxBytes > 0 && ptr === 0) {
		return null;
	}
	let oLen = 0;
	try {
		const len =
			maxBytes > 0
				? (wasmEncoder.encodeInto(
						code,
						new Uint8Array(ex.memory.buffer, ptr, maxBytes),
					).written ?? 0)
				: 0;
		const status = ex.lower(ptr, len, allowSloppy ? FLAG_ALLOW_SLOPPY : 0);
		const oPtr = ex.out_ptr();
		oLen = ex.out_len();
		const outText =
			oLen > 0
				? wasmDecoder.decode(new Uint8Array(ex.memory.buffer, oPtr, oLen))
				: '';
		if (status === 0) {
			return { code: outText, prelowered: true };
		}
		if (status === 1) {
			return { code, prelowered: false, reason: outText };
		}
		return null;
	} catch {
		return null;
	} finally {
		if (ptr !== 0) {
			ex.dealloc(ptr, maxBytes);
		}
		if (oLen > 256 * 1024) {
			ex.clear_out?.();
		}
		if (ex.memory.buffer.byteLength > MAX_RETAINED_LOWERER_WASM_BYTES) {
			wasmExports = null;
		}
	}
}

const ID_START_RE = /[\p{ID_Start}]/u;
const ID_CONTINUE_RE = /[\p{ID_Continue}\u200c\u200d]/u;

const _asciiChars: string[] = new Array(128);
for (let c = 0; c < 128; c++) _asciiChars[c] = String.fromCharCode(c);
const ASCII_CHARS: readonly string[] = _asciiChars;

const enum TokKind {
	Ident,
	PrivateIdent,
	Number,
	String,
	TemplateNoSub,
	TemplateHead,
	TemplateMid,
	TemplateTail,
	Regex,
	Punct,
	EOF,
}

interface Token {
	readonly kind: TokKind;
	readonly start: number;
	readonly end: number;
	readonly value: string;
	readonly line: number;
	readonly hasNewlineBefore: boolean;
	readonly afterDot: boolean;
	readonly isStmtCondCloseParen: boolean;
	readonly isStmtBlockCloseBrace: boolean;
}

interface DelimEntry {
	readonly type: 'paren' | 'brace' | 'bracket' | 'tplBrace';
	readonly isStmtCond: boolean;
	readonly isStmtBlock: boolean;
	readonly openTokenIdx: number;
}

const REGEX_PRECEDER_PUNCT = new Set([
	'(',
	'[',
	'{',
	',',
	';',
	':',
	'?',
	'!',
	'~',
	'&',
	'&&',
	'|',
	'||',
	'??',
	'^',
	'+',
	'-',
	'*',
	'**',
	'/',
	'%',
	'<',
	'<=',
	'<<',
	'>',
	'>=',
	'>>',
	'>>>',
	'=',
	'==',
	'===',
	'!=',
	'!==',
	'+=',
	'-=',
	'*=',
	'**=',
	'/=',
	'%=',
	'&=',
	'&&=',
	'|=',
	'||=',
	'??=',
	'^=',
	'<<=',
	'>>=',
	'>>>=',
	'=>',
]);

function isRegexPrecederKeyword(kw: string): boolean {
	switch (kw) {
		case 'return':
		case 'throw':
		case 'case':
		case 'delete':
		case 'void':
		case 'typeof':
		case 'yield':
		case 'await':
		case 'in':
		case 'instanceof':
		case 'new':
		case 'else':
		case 'do':
		case 'of':
		case 'export':
		case 'default':
		case 'extends':
			return true;
		default:
			return false;
	}
}

function isNonStmtBlockKeyword(kw: string): boolean {
	switch (kw) {
		case 'return':
		case 'throw':
		case 'case':
		case 'delete':
		case 'void':
		case 'typeof':
		case 'yield':
		case 'await':
		case 'in':
		case 'instanceof':
		case 'new':
		case 'of':
		case 'export':
		case 'default':
		case 'extends':
			return true;
		default:
			return false;
	}
}

const JS_KEYWORDS = new Set([
	'await',
	'break',
	'case',
	'catch',
	'class',
	'const',
	'continue',
	'debugger',
	'default',
	'delete',
	'do',
	'else',
	'enum',
	'export',
	'extends',
	'false',
	'finally',
	'for',
	'function',
	'if',
	'import',
	'in',
	'instanceof',
	'new',
	'null',
	'return',
	'super',
	'switch',
	'this',
	'throw',
	'true',
	'try',
	'typeof',
	'var',
	'void',
	'while',
	'with',
	'yield',
]);

function isReservedInternalName(name: string): boolean {
	return (
		name === '__vdom_env__' ||
		name === '__vdom_this__' ||
		name === '__vdom_lex__'
	);
}

const BINARY_OPS = new Set([
	'+',
	'-',
	'*',
	'/',
	'%',
	'**',
	'<<',
	'>>',
	'>>>',
	'<',
	'<=',
	'>',
	'>=',
	'==',
	'!=',
	'===',
	'!==',
	'&',
	'^',
	'|',
	'&&',
	'||',
	'??',
	'in',
	'instanceof',
	'=',
	'+=',
	'-=',
	'*=',
	'/=',
	'%=',
	'**=',
	'<<=',
	'>>=',
	'>>>=',
	'&=',
	'^=',
	'|=',
	'&&=',
	'||=',
	'??=',
]);

function isLineTerminator(ch: number): boolean {
	return ch === 10 || ch === 13 || (ch >= 0x2028 && ch <= 0x2029);
}

function isWhitespace(ch: number): boolean {
	if (ch === 32 || ch === 9) return true;
	if (ch < 128) return ch === 11 || ch === 12;
	return (
		ch === 0xa0 ||
		ch === 0xfeff ||
		ch === 0x1680 ||
		(ch >= 0x2000 && ch <= 0x200a) ||
		ch === 0x202f ||
		ch === 0x205f ||
		ch === 0x3000
	);
}

function isAsciiDigit(ch: number): boolean {
	return ch >= 48 && ch <= 57;
}

function isHexDigit(ch: number): boolean {
	return (
		(ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 70) || (ch >= 97 && ch <= 102)
	);
}

function isIdentStart(ch: number): boolean {
	if (
		(ch >= 65 && ch <= 90) ||
		(ch >= 97 && ch <= 122) ||
		ch === 95 ||
		ch === 36
	) {
		return true;
	}
	return ch >= 128 && ID_START_RE.test(String.fromCharCode(ch));
}

function isIdentPart(ch: number): boolean {
	if (
		(ch >= 65 && ch <= 90) ||
		(ch >= 97 && ch <= 122) ||
		(ch >= 48 && ch <= 57) ||
		ch === 95 ||
		ch === 36
	) {
		return true;
	}
	return ch >= 128 && ID_CONTINUE_RE.test(String.fromCharCode(ch));
}

function tokenize(src: string): {
	tokens: Token[];
	parenMatches: Map<number, number>;
	error?: string;
} {
	const n = src.length;
	const tokens: Token[] = [];
	const parenMatches = new Map<number, number>();
	const delimStack: DelimEntry[] = [];
	let i = 0;
	let line = 1;
	let pendingNewline = false;

	const prev = {
		kind: TokKind.EOF as TokKind,
		val: '',
		afterDot: false,
		parenStmtCond: false,
		braceStmtBlock: false,
	};
	// Tracks whether a `{` at this point can be a block/declaration body vs
	// an object literal or function expression body.
	let atStmtBoundary = true;
	// Tracks `function` / `async function` / `class` declaration context so its
	// body `{` is classified as a statement block.
	let pendingDeclHeader = false;
	let pendingCondHeader = false;
	let pendingCatchHeader = false;

	const pushToken = (
		kind: TokKind,
		start: number,
		end: number,
		value: string,
		tokLine: number,
		isStmtCondCloseParen = false,
		isStmtBlockCloseBrace = false,
	): void => {
		const afterDot =
			prev.kind === TokKind.Punct && (prev.val === '.' || prev.val === '?.');
		tokens.push({
			kind,
			start,
			end,
			value,
			line: tokLine,
			hasNewlineBefore: pendingNewline,
			afterDot,
			isStmtCondCloseParen,
			isStmtBlockCloseBrace,
		});
		prev.kind = kind;
		prev.val = value;
		prev.afterDot = afterDot;
		prev.parenStmtCond = isStmtCondCloseParen;
		prev.braceStmtBlock = isStmtBlockCloseBrace;
		pendingNewline = false;
	};

	const scanTemplateSegment = (
		segStart: number,
		isStartQuote: boolean,
	): string | null => {
		let p = segStart;
		const startLine = line;
		while (p < n) {
			const c = src.charCodeAt(p);
			if (c === 92) {
				// '\\'
				p++;
				if (p < n) {
					const esc = src.charCodeAt(p);
					if (esc === 13 && src.charCodeAt(p + 1) === 10) {
						line++;
						p += 2;
					} else if (isLineTerminator(esc)) {
						line++;
						p++;
					} else {
						p++;
					}
				}
				continue;
			}
			if (c === 96) {
				// '`'
				const end = p + 1;
				pushToken(
					isStartQuote ? TokKind.TemplateNoSub : TokKind.TemplateTail,
					isStartQuote ? segStart - 1 : segStart - 1,
					end,
					src.slice(isStartQuote ? segStart - 1 : segStart - 1, end),
					startLine,
				);
				atStmtBoundary = false;
				i = end;
				return null;
			}
			if (c === 36 && src.charCodeAt(p + 1) === 123) {
				// '${'
				const end = p + 2;
				pushToken(
					isStartQuote ? TokKind.TemplateHead : TokKind.TemplateMid,
					segStart - 1,
					end,
					src.slice(segStart - 1, end),
					startLine,
				);
				delimStack.push({
					type: 'tplBrace',
					isStmtCond: false,
					isStmtBlock: false,
					openTokenIdx: -1,
				});
				atStmtBoundary = false;
				pendingDeclHeader = false;
				pendingCondHeader = false;
				pendingCatchHeader = false;
				i = end;
				return null;
			}
			if (c === 13 && src.charCodeAt(p + 1) === 10) {
				line++;
				p += 2;
				continue;
			}
			if (isLineTerminator(c)) {
				line++;
			}
			p++;
		}
		return 'unterminated-template';
	};

	while (i < n) {
		const ch = src.charCodeAt(i);
		if (isLineTerminator(ch)) {
			if (ch === 13 && src.charCodeAt(i + 1) === 10) i++;
			line++;
			i++;
			pendingNewline = true;
			continue;
		}
		if (isWhitespace(ch)) {
			i++;
			continue;
		}

		// Comments
		if (ch === 47 && i + 1 < n) {
			const nxt = src.charCodeAt(i + 1);
			if (nxt === 47) {
				i += 2;
				while (i < n && !isLineTerminator(src.charCodeAt(i))) i++;
				continue;
			}
			if (nxt === 42) {
				i += 2;
				let closed = false;
				while (i < n) {
					const c = src.charCodeAt(i);
					if (c === 42 && src.charCodeAt(i + 1) === 47) {
						i += 2;
						closed = true;
						break;
					}
					if (c === 13 && src.charCodeAt(i + 1) === 10) {
						line++;
						pendingNewline = true;
						i += 2;
						continue;
					}
					if (isLineTerminator(c)) {
						line++;
						pendingNewline = true;
					}
					i++;
				}
				if (!closed) {
					return { tokens, parenMatches, error: 'unterminated-comment' };
				}
				continue;
			}
		}

		// HTML-like classic comments: `<!--` and line-leading `-->`
		if (
			ch === 60 &&
			src.charCodeAt(i + 1) === 33 &&
			src.charCodeAt(i + 2) === 45 &&
			src.charCodeAt(i + 3) === 45
		) {
			i += 4;
			while (i < n && !isLineTerminator(src.charCodeAt(i))) i++;
			continue;
		}
		if (
			(pendingNewline || prev.kind === TokKind.EOF) &&
			ch === 45 &&
			src.charCodeAt(i + 1) === 45 &&
			src.charCodeAt(i + 2) === 62
		) {
			i += 3;
			while (i < n && !isLineTerminator(src.charCodeAt(i))) i++;
			continue;
		}

		// String literals
		if (ch === 39 || ch === 34) {
			const quote = ch;
			const start = i;
			const startLine = line;
			i++;
			let closed = false;
			while (i < n) {
				const c = src.charCodeAt(i);
				if (c === 92) {
					i++;
					if (i < n) {
						const esc = src.charCodeAt(i);
						if (esc === 13 && src.charCodeAt(i + 1) === 10) {
							line++;
							i += 2;
						} else if (isLineTerminator(esc)) {
							line++;
							i++;
						} else {
							i++;
						}
					}
					continue;
				}
				if (c === quote) {
					i++;
					closed = true;
					break;
				}
				if (isLineTerminator(c)) {
					return { tokens, parenMatches, error: 'unterminated-string' };
				}
				i++;
			}
			if (!closed)
				return { tokens, parenMatches, error: 'unterminated-string' };
			pushToken(TokKind.String, start, i, src.slice(start, i), startLine);
			atStmtBoundary = false;
			pendingDeclHeader = false;
			pendingCondHeader = false;
			pendingCatchHeader = false;
			continue;
		}

		// Template literals
		if (ch === 96) {
			i++;
			const err = scanTemplateSegment(i, true);
			if (err) return { tokens, parenMatches, error: err };
			pendingDeclHeader = false;
			pendingCondHeader = false;
			pendingCatchHeader = false;
			continue;
		}

		// Regex vs division
		if (ch === 47) {
			const canBeRegex =
				prev.kind === TokKind.EOF ||
				(prev.kind === TokKind.Punct &&
					(prev.val === ')'
						? prev.parenStmtCond
						: prev.val === '}'
							? prev.braceStmtBlock
							: REGEX_PRECEDER_PUNCT.has(prev.val))) ||
				(prev.kind === TokKind.Ident &&
					!prev.afterDot &&
					isRegexPrecederKeyword(prev.val));
			if (canBeRegex) {
				const start = i;
				const startLine = line;
				i++;
				let inClass = false;
				let closed = false;
				while (i < n) {
					const c = src.charCodeAt(i);
					if (c === 92) {
						i++;
						if (i < n && !isLineTerminator(src.charCodeAt(i))) {
							i++;
						} else {
							return { tokens, parenMatches, error: 'unterminated-regex' };
						}
						continue;
					}
					if (isLineTerminator(c)) {
						return { tokens, parenMatches, error: 'unterminated-regex' };
					}
					if (c === 91) {
						inClass = true;
					} else if (c === 93 && inClass) {
						inClass = false;
					} else if (c === 47 && !inClass) {
						i++;
						while (i < n && isIdentPart(src.charCodeAt(i))) i++;
						closed = true;
						break;
					}
					i++;
				}
				if (!closed)
					return { tokens, parenMatches, error: 'unterminated-regex' };
				pushToken(TokKind.Regex, start, i, src.slice(start, i), startLine);
				atStmtBoundary = false;
				pendingDeclHeader = false;
				pendingCondHeader = false;
				pendingCatchHeader = false;
				continue;
			}
		}

		// Numbers (including `.5`)
		if (
			isAsciiDigit(ch) ||
			(ch === 46 && i + 1 < n && isAsciiDigit(src.charCodeAt(i + 1)))
		) {
			const start = i;
			const startLine = line;
			if (ch === 48 && i + 1 < n) {
				const next = src.charCodeAt(i + 1);
				if (next === 120 || next === 88) {
					// 0x
					i += 2;
					while (
						i < n &&
						(isHexDigit(src.charCodeAt(i)) || src.charCodeAt(i) === 95)
					) {
						i++;
					}
				} else if (next === 98 || next === 66) {
					// 0b
					i += 2;
					while (
						i < n &&
						(src.charCodeAt(i) === 48 ||
							src.charCodeAt(i) === 49 ||
							src.charCodeAt(i) === 95)
					) {
						i++;
					}
				} else if (next === 111 || next === 79) {
					// 0o
					i += 2;
					while (
						i < n &&
						((src.charCodeAt(i) >= 48 && src.charCodeAt(i) <= 55) ||
							src.charCodeAt(i) === 95)
					) {
						i++;
					}
				} else {
					while (
						i < n &&
						(isAsciiDigit(src.charCodeAt(i)) || src.charCodeAt(i) === 95)
					) {
						i++;
					}
				}
			} else {
				while (
					i < n &&
					(isAsciiDigit(src.charCodeAt(i)) || src.charCodeAt(i) === 95)
				) {
					i++;
				}
			}
			// Fractional part (only if `.` is not followed by `.` like `1..toString()`)
			if (i < n && src.charCodeAt(i) === 46 && src.charCodeAt(i + 1) !== 46) {
				i++;
				while (
					i < n &&
					(isAsciiDigit(src.charCodeAt(i)) || src.charCodeAt(i) === 95)
				) {
					i++;
				}
			}
			// Exponent
			if (i < n && (src.charCodeAt(i) === 101 || src.charCodeAt(i) === 69)) {
				const expSign = src.charCodeAt(i + 1);
				const expDigit =
					expSign === 43 || expSign === 45 ? src.charCodeAt(i + 2) : expSign;
				if (isAsciiDigit(expDigit)) {
					i++;
					if (expSign === 43 || expSign === 45) i++;
					while (
						i < n &&
						(isAsciiDigit(src.charCodeAt(i)) || src.charCodeAt(i) === 95)
					) {
						i++;
					}
				}
			}
			// BigInt suffix
			if (i < n && src.charCodeAt(i) === 110) {
				i++;
			}
			pushToken(TokKind.Number, start, i, src.slice(start, i), startLine);
			atStmtBoundary = false;
			pendingDeclHeader = false;
			pendingCondHeader = false;
			pendingCatchHeader = false;
			continue;
		}

		// Private identifiers `#name`
		if (ch === 35) {
			const start = i;
			const startLine = line;
			i++;
			if (i >= n || !isIdentStart(src.charCodeAt(i))) {
				return { tokens, parenMatches, error: 'unexpected-hash' };
			}
			while (i < n && isIdentPart(src.charCodeAt(i))) i++;
			pushToken(TokKind.PrivateIdent, start, i, src.slice(start, i), startLine);
			atStmtBoundary = false;
			pendingDeclHeader = false;
			pendingCondHeader = false;
			pendingCatchHeader = false;
			continue;
		}

		// Identifiers (bail on unicode escape `\u` in identifier to keep lowering exact)
		if (ch === 92) {
			return { tokens, parenMatches, error: 'unicode-escape-ident' };
		}
		if (isIdentStart(ch)) {
			const start = i;
			const startLine = line;
			i++;
			while (i < n) {
				const c = src.charCodeAt(i);
				if (c === 92)
					return { tokens, parenMatches, error: 'unicode-escape-ident' };
				if (!isIdentPart(c)) break;
				i++;
			}
			const word = src.slice(start, i);
			const wasAfterDot =
				prev.kind === TokKind.Punct && (prev.val === '.' || prev.val === '?.');
			const wasAtStmtBoundary = atStmtBoundary;
			pushToken(TokKind.Ident, start, i, word, startLine);

			if (!wasAfterDot) {
				if (
					word === 'if' ||
					word === 'while' ||
					word === 'for' ||
					word === 'with' ||
					word === 'catch'
				) {
					pendingCondHeader = true;
					pendingDeclHeader = false;
					pendingCatchHeader = word === 'catch';
					atStmtBoundary = false;
				} else if (
					(word === 'function' || word === 'class') &&
					wasAtStmtBoundary
				) {
					pendingDeclHeader = true;
					pendingCondHeader = false;
					pendingCatchHeader = false;
					atStmtBoundary = false;
				} else if (word === 'async' && wasAtStmtBoundary) {
					pendingDeclHeader = true;
					pendingCondHeader = false;
					pendingCatchHeader = false;
					atStmtBoundary = false;
				} else if (
					word === 'else' ||
					word === 'do' ||
					word === 'try' ||
					word === 'finally'
				) {
					atStmtBoundary = true;
					pendingDeclHeader = false;
					pendingCondHeader = false;
					pendingCatchHeader = false;
				} else if (word === 'await' && pendingCondHeader) {
					// `for await (...)` preserves pendingCondHeader
					atStmtBoundary = false;
				} else if (pendingDeclHeader) {
					// `function name` or `class Name` preserves pendingDeclHeader
					atStmtBoundary = false;
				} else {
					atStmtBoundary = false;
					pendingCondHeader = false;
					pendingCatchHeader = false;
				}
			} else {
				atStmtBoundary = false;
				pendingDeclHeader = false;
				pendingCondHeader = false;
				pendingCatchHeader = false;
			}
			continue;
		}

		// Delimiters and punctuators
		const start = i;
		const startLine = line;
		if (ch === 40) {
			// '('
			i++;
			delimStack.push({
				type: 'paren',
				isStmtCond: pendingCondHeader,
				isStmtBlock: pendingDeclHeader,
				openTokenIdx: tokens.length,
			});
			pendingCondHeader = false;
			pendingCatchHeader = false;
			atStmtBoundary = false;
			pushToken(TokKind.Punct, start, i, '(', startLine);
			continue;
		}
		if (ch === 41) {
			// ')'
			i++;
			const popped = delimStack.pop();
			if (!popped || popped.type !== 'paren') {
				return { tokens, parenMatches, error: 'unbalanced-paren' };
			}
			parenMatches.set(popped.openTokenIdx, tokens.length);
			pendingDeclHeader = popped.isStmtBlock;
			atStmtBoundary = false;
			pushToken(TokKind.Punct, start, i, ')', startLine, popped.isStmtCond);
			continue;
		}
		if (ch === 91) {
			// '['
			i++;
			delimStack.push({
				type: 'bracket',
				isStmtCond: false,
				isStmtBlock: false,
				openTokenIdx: -1,
			});
			pendingDeclHeader = false;
			pendingCondHeader = false;
			pendingCatchHeader = false;
			atStmtBoundary = false;
			pushToken(TokKind.Punct, start, i, '[', startLine);
			continue;
		}
		if (ch === 93) {
			// ']'
			i++;
			const popped = delimStack.pop();
			if (!popped || popped.type !== 'bracket') {
				return { tokens, parenMatches, error: 'unbalanced-bracket' };
			}
			atStmtBoundary = false;
			pushToken(TokKind.Punct, start, i, ']', startLine);
			continue;
		}
		if (ch === 123) {
			// '{'
			i++;
			const isBlock: boolean =
				atStmtBoundary ||
				pendingDeclHeader ||
				pendingCatchHeader ||
				(prev.kind === TokKind.Punct &&
					((prev.val === ')' && prev.parenStmtCond) || prev.val === '=>')) ||
				(prev.kind === TokKind.Ident &&
					!prev.afterDot &&
					(prev.val === 'else' ||
						prev.val === 'do' ||
						prev.val === 'try' ||
						prev.val === 'finally'));
			// Wait: an expression object literal after `(` or `=` or `return` or `:` or `,` is NOT a block.
			const blockFlag: boolean =
				isBlock &&
				!(
					prev.kind === TokKind.Ident &&
					!prev.afterDot &&
					isNonStmtBlockKeyword(prev.val)
				);
			delimStack.push({
				type: 'brace',
				isStmtCond: false,
				isStmtBlock: blockFlag,
				openTokenIdx: -1,
			});
			pendingDeclHeader = false;
			pendingCondHeader = false;
			pendingCatchHeader = false;
			atStmtBoundary = blockFlag;
			pushToken(TokKind.Punct, start, i, '{', startLine);
			continue;
		}
		if (ch === 125) {
			// '}'
			i++;
			const top = delimStack.pop();
			if (!top) {
				return { tokens, parenMatches, error: 'unbalanced-brace' };
			}
			if (top.type === 'tplBrace') {
				const err = scanTemplateSegment(i, false);
				if (err) return { tokens, parenMatches, error: err };
				pendingDeclHeader = false;
				pendingCondHeader = false;
				pendingCatchHeader = false;
				continue;
			}
			if (top.type !== 'brace') {
				return { tokens, parenMatches, error: 'unbalanced-brace' };
			}
			atStmtBoundary = top.isStmtBlock;
			pendingDeclHeader = false;
			pendingCondHeader = false;
			pendingCatchHeader = false;
			pushToken(
				TokKind.Punct,
				start,
				i,
				'}',
				startLine,
				false,
				top.isStmtBlock,
			);
			continue;
		}

		// Multi-char punctuators
		let puncLen = 1;
		const c1 = src.charCodeAt(i + 1);
		const c2 = src.charCodeAt(i + 2);
		const c3 = src.charCodeAt(i + 3);

		if (ch === 63) {
			// '?'
			if (c1 === 46 && !isAsciiDigit(c2))
				puncLen = 2; // '?.'
			else if (c1 === 63) puncLen = c2 === 61 ? 3 : 2; // '??=', '??'
		} else if (ch === 46) {
			// '.'
			if (c1 === 46 && c2 === 46) puncLen = 3; // '...'
		} else if (ch === 61) {
			// '='
			if (c1 === 61)
				puncLen = c2 === 61 ? 3 : 2; // '===', '=='
			else if (c1 === 62) puncLen = 2; // '=>'
		} else if (ch === 33) {
			// '!'
			if (c1 === 61) puncLen = c2 === 61 ? 3 : 2; // '!==', '!='
		} else if (ch === 60) {
			// '<'
			if (c1 === 60)
				puncLen = c2 === 61 ? 3 : 2; // '<<=', '<<'
			else if (c1 === 61) puncLen = 2; // '<='
		} else if (ch === 62) {
			// '>'
			if (c1 === 62) {
				if (c2 === 62)
					puncLen = c3 === 61 ? 4 : 3; // '>>>=', '>>>'
				else puncLen = c2 === 61 ? 3 : 2; // '>>=', '>>'
			} else if (c1 === 61) puncLen = 2; // '>='
		} else if (ch === 43) {
			// '+'
			if (c1 === 43 || c1 === 61) puncLen = 2; // '++', '+='
		} else if (ch === 45) {
			// '-'
			if (c1 === 45 || c1 === 61) puncLen = 2; // '--', '-='
		} else if (ch === 42) {
			// '*'
			if (c1 === 42)
				puncLen = c2 === 61 ? 3 : 2; // '**=', '**'
			else if (c1 === 61) puncLen = 2; // '*='
		} else if (ch === 47 || ch === 37 || ch === 94) {
			// '/', '%', '^'
			if (c1 === 61) puncLen = 2; // '/=', '%=', '^='
		} else if (ch === 38) {
			// '&'
			if (c1 === 38)
				puncLen = c2 === 61 ? 3 : 2; // '&&=', '&&'
			else if (c1 === 61) puncLen = 2; // '&='
		} else if (ch === 124) {
			// '|'
			if (c1 === 124)
				puncLen = c2 === 61 ? 3 : 2; // '||=', '||'
			else if (c1 === 61) puncLen = 2; // '|='
		}

		i += puncLen;
		const punc =
			puncLen === 1 && ch < 128 ? ASCII_CHARS[ch] : src.slice(start, i);
		if (punc === ';') {
			atStmtBoundary = true;
			pendingDeclHeader = false;
			pendingCondHeader = false;
			pendingCatchHeader = false;
		} else if (punc === '*' && pendingDeclHeader) {
			// `function*` keeps pendingDeclHeader
			atStmtBoundary = false;
		} else {
			atStmtBoundary = false;
			pendingDeclHeader = false;
			pendingCondHeader = false;
			pendingCatchHeader = false;
		}
		pushToken(TokKind.Punct, start, i, punc, startLine);
	}

	if (delimStack.length > 0) {
		return { tokens, parenMatches, error: 'unclosed-delimiter' };
	}

	tokens.push({
		kind: TokKind.EOF,
		start: n,
		end: n,
		value: '',
		line,
		hasNewlineBefore: pendingNewline,
		afterDot: false,
		isStmtCondCloseParen: false,
		isStmtBlockCloseBrace: false,
	});
	return { tokens, parenMatches };
}

type BindingStorage = 'local' | 'var' | 'lex';

interface Scope {
	readonly kind:
		| 'script'
		| 'function'
		| 'method'
		| 'arrow'
		| 'block'
		| 'for'
		| 'catch'
		| 'class';
	readonly parent: Scope | null;
	readonly bindings: Map<string, BindingStorage>;
	isStrict: boolean;
	isThisStrict: boolean;
	readonly hasArgumentsBinding: boolean;
}

type IdentRole =
	| 'ref'
	| 'call-callee'
	| 'shorthand-prop'
	| 'delete-target'
	| 'top-var-target'
	| 'top-var-shorthand'
	| 'top-lex-target'
	| 'top-lex-shorthand';

interface IdentOccurrence {
	readonly token: Token;
	readonly scope: Scope;
	readonly role: IdentRole;
	readonly needsLeadingSemi: boolean;
}

interface ThisOccurrence {
	readonly token: Token;
	readonly scope: Scope;
	readonly needsLeadingSemi: boolean;
}

interface HoistedFunction {
	readonly name: string;
	readonly start: number;
	readonly end: number;
	readonly isAsync: boolean;
}

interface TextEdit {
	readonly start: number;
	readonly end: number;
	readonly text: string;
}

type TailKind =
	'empty' | 'decl' | 'expr' | 'block' | 'if' | 'try' | 'loop' | 'complex';

interface TopStatement {
	readonly kind: TailKind;
	readonly start: number;
	readonly end: number;
	readonly exprStart?: number;
	readonly exprEnd?: number;
	readonly hasSemi?: boolean;
	readonly hoisted?: boolean;
}

function canAttachCallBefore(prevTok: Token | null): boolean {
	return (
		prevTok !== null &&
		(prevTok.kind === TokKind.Number ||
			prevTok.kind === TokKind.String ||
			prevTok.kind === TokKind.Regex ||
			prevTok.kind === TokKind.TemplateNoSub ||
			prevTok.kind === TokKind.TemplateTail ||
			(prevTok.kind === TokKind.Ident &&
				!isRegexPrecederKeyword(prevTok.value)) ||
			(prevTok.kind === TokKind.Punct &&
				((prevTok.value === ')' && !prevTok.isStmtCondCloseParen) ||
					prevTok.value === ']' ||
					prevTok.value === '++' ||
					prevTok.value === '--' ||
					(prevTok.value === '}' && !prevTok.isStmtBlockCloseBrace))))
	);
}

export function lowerCompartmentScript(
	code: string,
	options?: CompartmentLowerOptions | null,
): CompartmentLowerResult {
	const allowSloppy = options?.allowSloppy === true;
	const cacheable = code.length <= LOWER_CACHE_MAX_BYTES;
	let cacheKey = '';
	let fullHash: string | undefined;
	if (cacheable) {
		const direct = lowerCacheBySource.get(code);
		if (direct !== undefined && direct.allowSloppy === allowSloppy) {
			if (lastLowerCacheKey !== direct.cacheKey) {
				const entry = lowerCache.get(direct.cacheKey);
				if (entry !== undefined) {
					lowerCache.delete(direct.cacheKey);
					lowerCache.set(direct.cacheKey, entry);
					lastLowerCacheKey = direct.cacheKey;
				}
			}
			return direct.result;
		}
		const isFull = code.length <= FAST_HASH_THRESHOLD;
		const keyHash = isFull
			? (fullHash = hashLowerSourceFull(code))
			: hashLowerSource(code);
		cacheKey = `${allowSloppy ? '1' : '0'}:${code.length}:${keyHash}`;
		const cached = lowerCache.get(cacheKey);
		if (
			cached !== undefined &&
			(cached.source !== null
				? cached.source === code
				: cached.fullHash !== undefined &&
					cached.fullHash ===
						(fullHash ?? (fullHash = hashLowerSourceFull(code))))
		) {
			if (lastLowerCacheKey !== cacheKey) {
				lowerCache.delete(cacheKey);
				lowerCache.set(cacheKey, cached);
				lastLowerCacheKey = cacheKey;
			}
			lowerCacheBySource.set(code, {
				allowSloppy,
				cacheKey,
				result: cached.result,
			});
			return cached.result;
		}
	}

	const finish = (result: CompartmentLowerResult): CompartmentLowerResult => {
		if (cacheable) {
			const entryBytes = code.length + result.code.length;
			const prev = lowerCache.get(cacheKey);
			if (prev) {
				lowerCacheBytes = Math.max(0, lowerCacheBytes - prev.bytes);
				lowerCache.delete(cacheKey);
				if (prev.source !== null) lowerCacheBySource.delete(prev.source);
				if (lastLowerCacheKey === cacheKey) lastLowerCacheKey = '';
			}
			if (
				lowerCache.size >= LOWER_CACHE_MAX_ENTRIES ||
				(lowerCache.size > 0 &&
					lowerCacheBytes + entryBytes > LOWER_CACHE_MAX_TOTAL_BYTES)
			) {
				let target =
					lowerCache.size >= LOWER_CACHE_MAX_ENTRIES
						? Math.max(1, LOWER_CACHE_MAX_ENTRIES >> 3)
						: 0;
				for (const [oldestKey, oldest] of lowerCache) {
					if (
						target <= 0 &&
						lowerCacheBytes + entryBytes <= LOWER_CACHE_MAX_TOTAL_BYTES
					) {
						break;
					}
					lowerCache.delete(oldestKey);
					if (lastLowerCacheKey === oldestKey) lastLowerCacheKey = '';
					lowerCacheBytes = Math.max(0, lowerCacheBytes - oldest.bytes);
					if (oldest.source !== null) lowerCacheBySource.delete(oldest.source);
					target--;
				}
			}
			if (entryBytes <= LOWER_CACHE_MAX_TOTAL_BYTES) {
				lowerCache.set(cacheKey, {
					source: code,
					result,
					bytes: entryBytes,
				});
				lowerCacheBySource.set(code, { allowSloppy, cacheKey, result });
				lowerCacheBytes += entryBytes;
			}
			if (result.prelowered) {
				// Reuse the fullHash already computed for <=512KB scripts instead of
				// hashing the source string a second time before persistence.
				persistLoweredEntry(
					cacheKey,
					fullHash ?? (fullHash = hashLowerSourceFull(code)),
					result.code,
				);
			}
		}
		return result;
	};

	const hostLower = (
		globalThis as unknown as {
			__rw_lower_compartment_wasm?: (
				modId: number,
				code: string,
				allowSloppy: number,
			) => unknown;
		}
	).__rw_lower_compartment_wasm;
	if (wasmModule !== null && typeof hostLower === 'function') {
		const modId = (wasmModule as unknown as { __wasm_mod_id?: unknown })
			.__wasm_mod_id;
		if (typeof modId === 'number') {
			const res = hostLower(modId, code, allowSloppy ? 1 : 0);
			if (typeof res === 'string') {
				if (
					res.length >= 2 &&
					res.charCodeAt(1) === 58 &&
					(res.charCodeAt(0) === 48 || res.charCodeAt(0) === 49)
				) {
					if (res.charCodeAt(0) === 48) {
						return finish({ code: res.slice(2), prelowered: true });
					}
					return finish({
						code,
						prelowered: false,
						reason: res.slice(2),
					});
				}
				return finish({ code: res, prelowered: true });
			}
			if (
				res !== null &&
				typeof res === 'object' &&
				(res as { bailed?: unknown }).bailed === true
			) {
				const reason = (res as { reason?: unknown }).reason;
				return finish({
					code,
					prelowered: false,
					reason: typeof reason === 'string' ? reason : '',
				});
			}
		}
	}

	const nativeLower = (
		globalThis as unknown as {
			__rw_compartment_lower?: (src: string, url?: string) => unknown;
		}
	).__rw_compartment_lower;
	if (!allowSloppy && typeof nativeLower === 'function') {
		try {
			const res = nativeLower(code, '');
			if (typeof res === 'string') {
				return finish({ code: res, prelowered: true });
			}
		} catch {
			// Fall back to WASM/TS lowerer.
		}
	}

	const wasm = getLowererWasmExports();
	if (wasm !== null) {
		const wasmRes = lowerWithWasm(wasm, code, allowSloppy);
		if (
			wasmRes !== null &&
			(!wasmRes.prelowered || !wasmRes.code.includes('__vdom_lex__.'))
		) {
			return finish(wasmRes);
		}
	}

	const hasTrailer = code.endsWith(CLASSIC_TRAILER);
	const body = hasTrailer ? code.slice(0, -CLASSIC_TRAILER.length) : code;

	const { tokens, parenMatches, error: tokError } = tokenize(body);
	if (tokError) {
		return finish({ code, prelowered: false, reason: tokError });
	}

	const scriptScope: Scope = {
		kind: 'script',
		parent: null,
		bindings: new Map(),
		isStrict: !allowSloppy,
		isThisStrict: !allowSloppy,
		hasArgumentsBinding: false,
	};

	const identOccurrences: IdentOccurrence[] = [];
	const thisOccurrences: ThisOccurrence[] = [];
	const hoistedFunctions: HoistedFunction[] = [];
	const topVarNames: string[] = [];
	const seenTopVarNames = new Set<string>();
	const structuralEdits: TextEdit[] = [];

	let pos = 0;
	let bailoutReason: string | null = null;
	let hasReservedInternalDecl = false;

	const cur = (): Token => tokens[pos];
	const peek = (offset = 1): Token =>
		tokens[Math.min(pos + offset, tokens.length - 1)];
	const atEOF = (): boolean => tokens[pos].kind === TokKind.EOF;

	const bail = (reason: string): void => {
		if (!bailoutReason) bailoutReason = reason;
	};

	const createScope = (
		kind: Scope['kind'],
		parent: Scope,
		isStrictOverride?: boolean,
	): Scope => {
		const isStrict =
			isStrictOverride !== undefined
				? parent.isStrict || isStrictOverride
				: kind === 'class'
					? true
					: parent.isStrict;
		const isThisStrict =
			kind === 'arrow' || kind === 'block' || kind === 'for' || kind === 'catch'
				? parent.isThisStrict
				: isStrict;
		return {
			kind,
			parent,
			bindings: new Map(),
			isStrict,
			isThisStrict,
			hasArgumentsBinding: kind === 'function' || kind === 'method',
		};
	};

	const nearestVarScope = (scope: Scope): Scope => {
		let s: Scope | null = scope;
		while (s) {
			if (
				s.kind === 'script' ||
				s.kind === 'function' ||
				s.kind === 'method' ||
				s.kind === 'arrow'
			) {
				return s;
			}
			s = s.parent;
		}
		return scriptScope;
	};

	const bindName = (
		scope: Scope,
		name: string,
		storage: BindingStorage,
	): void => {
		if (isReservedInternalName(name)) {
			hasReservedInternalDecl = true;
		}
		if (scope === scriptScope) {
			const prev = scope.bindings.get(name);
			if (prev !== undefined && (prev === 'lex' || storage === 'lex')) {
				bail('redeclaration');
				return;
			}
		}
		if (!scope.bindings.has(name)) {
			scope.bindings.set(name, storage);
		}
		if (storage === 'var' && !seenTopVarNames.has(name)) {
			seenTopVarNames.add(name);
			topVarNames.push(name);
		}
	};

	const recordIdent = (
		token: Token,
		scope: Scope,
		role: IdentRole,
		needsLeadingSemi = false,
	): void => {
		identOccurrences.push({ token, scope, role, needsLeadingSemi });
	};

	const findMatchingParen = (openIdx: number): number =>
		parenMatches.get(openIdx) ?? -1;

	const isArrowParenAt = (openIdx: number): boolean => {
		const closeIdx = findMatchingParen(openIdx);
		if (closeIdx === -1) return false;
		const after = tokens[closeIdx + 1];
		return (
			after.kind === TokKind.Punct &&
			after.value === '=>' &&
			!after.hasNewlineBefore
		);
	};

	const isPropertyNameToken = (t: Token): boolean =>
		t.kind === TokKind.Ident ||
		t.kind === TokKind.PrivateIdent ||
		t.kind === TokKind.String ||
		t.kind === TokKind.Number ||
		(t.kind === TokKind.Punct && t.value === '[');

	const checkDirectivePrologue = (
		startIdx: number,
	): { endIdx: number; hasUseStrict: boolean } => {
		let idx = startIdx;
		let hasUseStrict = false;
		while (idx < tokens.length - 1) {
			const t = tokens[idx];
			if (t.kind !== TokKind.String) break;
			const after = tokens[idx + 1];
			// A directive statement must end at `;`, `}`, EOF, or newline ASI.
			if (
				after.kind !== TokKind.EOF &&
				!(
					after.kind === TokKind.Punct &&
					(after.value === ';' || after.value === '}')
				) &&
				!after.hasNewlineBefore
			) {
				break;
			}
			const rawLit = body.slice(t.start, t.end);
			if (rawLit === "'use strict'" || rawLit === '"use strict"') {
				hasUseStrict = true;
			}
			idx++;
			if (tokens[idx].kind === TokKind.Punct && tokens[idx].value === ';') {
				idx++;
			}
		}
		return { endIdx: idx, hasUseStrict };
	};

	// Scan leading directive prologue at top level
	const topPrologue = checkDirectivePrologue(0);
	if (topPrologue.hasUseStrict) {
		scriptScope.isStrict = true;
		scriptScope.isThisStrict = true;
	}
	const directiveEndOffset =
		topPrologue.endIdx > 0 ? tokens[topPrologue.endIdx - 1].end : 0;
	const topLexDeclEnd = new Map<string, number>();
	let currentTopLexNames: string[] | null = null;

	const parseBindingPattern = (
		targetScope: Scope,
		storage: BindingStorage,
		exprScope: Scope,
		topTargetRole?: 'top-var' | 'top-lex',
	): void => {
		if (bailoutReason || atEOF()) return;
		const t = cur();
		if (t.kind === TokKind.Ident) {
			bindName(targetScope, t.value, storage);
			if (topTargetRole) {
				if (topTargetRole === 'top-lex' && currentTopLexNames) {
					currentTopLexNames.push(t.value);
				}
				recordIdent(
					t,
					targetScope,
					topTargetRole === 'top-var' ? 'top-var-target' : 'top-lex-target',
				);
			}
			pos++;
			return;
		}
		if (t.kind === TokKind.Punct && t.value === '[') {
			pos++;
			while (
				!atEOF() &&
				!(cur().kind === TokKind.Punct && cur().value === ']')
			) {
				if (cur().kind === TokKind.Punct && cur().value === ',') {
					pos++;
					continue;
				}
				if (cur().kind === TokKind.Punct && cur().value === '...') {
					pos++;
					parseBindingPattern(targetScope, storage, exprScope, topTargetRole);
					continue;
				}
				parseBindingPattern(targetScope, storage, exprScope, topTargetRole);
				if (cur().kind === TokKind.Punct && cur().value === '=') {
					pos++;
					parseAssignExpr(exprScope);
				}
			}
			if (cur().kind === TokKind.Punct && cur().value === ']') pos++;
			return;
		}
		if (t.kind === TokKind.Punct && t.value === '{') {
			pos++;
			while (
				!atEOF() &&
				!(cur().kind === TokKind.Punct && cur().value === '}')
			) {
				if (cur().kind === TokKind.Punct && cur().value === ',') {
					pos++;
					continue;
				}
				if (cur().kind === TokKind.Punct && cur().value === '...') {
					pos++;
					parseBindingPattern(targetScope, storage, exprScope, topTargetRole);
					continue;
				}
				const k = cur();
				if (k.kind === TokKind.Punct && k.value === '[') {
					pos++;
					parseExpr(exprScope);
					if (cur().kind === TokKind.Punct && cur().value === ']') pos++;
					if (cur().kind === TokKind.Punct && cur().value === ':') pos++;
					parseBindingPattern(targetScope, storage, exprScope, topTargetRole);
					if (cur().kind === TokKind.Punct && cur().value === '=') {
						pos++;
						parseAssignExpr(exprScope);
					}
					continue;
				}
				if (k.kind === TokKind.String || k.kind === TokKind.Number) {
					pos++;
					if (cur().kind === TokKind.Punct && cur().value === ':') pos++;
					parseBindingPattern(targetScope, storage, exprScope, topTargetRole);
					if (cur().kind === TokKind.Punct && cur().value === '=') {
						pos++;
						parseAssignExpr(exprScope);
					}
					continue;
				}
				if (k.kind === TokKind.Ident) {
					pos++;
					if (cur().kind === TokKind.Punct && cur().value === ':') {
						pos++;
						parseBindingPattern(targetScope, storage, exprScope, topTargetRole);
						if (cur().kind === TokKind.Punct && cur().value === '=') {
							pos++;
							parseAssignExpr(exprScope);
						}
					} else {
						bindName(targetScope, k.value, storage);
						if (topTargetRole) {
							if (topTargetRole === 'top-lex' && currentTopLexNames) {
								currentTopLexNames.push(k.value);
							}
							recordIdent(
								k,
								targetScope,
								topTargetRole === 'top-var'
									? 'top-var-shorthand'
									: 'top-lex-shorthand',
							);
						}
						if (cur().kind === TokKind.Punct && cur().value === '=') {
							pos++;
							parseAssignExpr(exprScope);
						}
					}
					continue;
				}
				// Unexpected token inside binding pattern
				bail('unsupported-pattern');
				return;
			}
			if (cur().kind === TokKind.Punct && cur().value === '}') pos++;
			return;
		}
		bail('unsupported-pattern');
	};

	const parseParamList = (fnScope: Scope): void => {
		if (cur().kind === TokKind.Punct && cur().value === '(') pos++;
		while (!atEOF() && !(cur().kind === TokKind.Punct && cur().value === ')')) {
			if (cur().kind === TokKind.Punct && cur().value === ',') {
				pos++;
				continue;
			}
			if (cur().kind === TokKind.Punct && cur().value === '...') {
				pos++;
				parseBindingPattern(fnScope, 'local', fnScope);
				continue;
			}
			parseBindingPattern(fnScope, 'local', fnScope);
			if (cur().kind === TokKind.Punct && cur().value === '=') {
				pos++;
				parseAssignExpr(fnScope);
			}
		}
		if (cur().kind === TokKind.Punct && cur().value === ')') pos++;
	};

	const parseFunctionBody = (fnScope: Scope): void => {
		if (cur().kind === TokKind.Punct && cur().value === '{') pos++;
		const prologue = checkDirectivePrologue(pos);
		if (prologue.hasUseStrict) {
			fnScope.isStrict = true;
			if (fnScope.kind !== 'arrow') {
				fnScope.isThisStrict = true;
			}
		}
		while (
			!bailoutReason &&
			!atEOF() &&
			!(cur().kind === TokKind.Punct && cur().value === '}')
		) {
			parseStatement(fnScope, false);
		}
		if (cur().kind === TokKind.Punct && cur().value === '}') pos++;
	};

	const parseMethodRest = (parentScope: Scope): void => {
		const paramScope = createScope('method', parentScope);
		parseParamList(paramScope);
		parseFunctionBody(createScope('method', paramScope));
	};

	const parseFunction = (
		scope: Scope,
		isDecl: boolean,
		isTopLevel: boolean,
	): void => {
		const declStart = cur().start;
		let isAsync = false;
		if (cur().kind === TokKind.Ident && cur().value === 'async') {
			isAsync = true;
			pos++;
		}
		if (cur().kind === TokKind.Ident && cur().value === 'function') {
			pos++;
		}
		if (cur().kind === TokKind.Punct && cur().value === '*') {
			pos++;
		}

		let fnNameTok: Token | null = null;
		if (cur().kind === TokKind.Ident) {
			fnNameTok = cur();
			pos++;
		}

		const fnScope = createScope('function', scope);
		if (isDecl && fnNameTok) {
			if (isTopLevel) {
				bindName(scriptScope, fnNameTok.value, 'var');
			} else {
				bindName(scope, fnNameTok.value, 'local');
			}
		} else if (!isDecl && fnNameTok) {
			bindName(fnScope, fnNameTok.value, 'local');
		}

		parseParamList(fnScope);
		const bodyStartTok = cur();
		// Per ECMA-262, keep body `var` bindings separate from parameter scope so
		// default initializers and computed destructuring keys resolve outer refs.
		parseFunctionBody(createScope('function', fnScope));
		const declEnd = tokens[Math.max(0, pos - 1)].end;

		if (
			isDecl &&
			isTopLevel &&
			fnNameTok &&
			bodyStartTok.kind === TokKind.Punct
		) {
			hoistedFunctions.push({
				name: fnNameTok.value,
				start: declStart,
				end: declEnd,
				isAsync,
			});
			structuralEdits.push({ start: declStart, end: declEnd, text: ';' });
		}
	};

	const parseClass = (
		scope: Scope,
		isDecl: boolean,
		isTopLevel: boolean,
	): void => {
		const classStartTok = cur();
		pos++; // 'class'
		let classNameTok: Token | null = null;
		if (cur().kind === TokKind.Ident && cur().value !== 'extends') {
			classNameTok = cur();
			pos++;
		}

		if (isDecl && classNameTok) {
			bindName(scope, classNameTok.value, isTopLevel ? 'lex' : 'local');
		}

		// `extends` heritage expression is evaluated in the outer scope
		if (cur().kind === TokKind.Ident && cur().value === 'extends') {
			pos++;
			// Parse heritage expression up to '{'
			parseHeritageExpr(scope);
		}

		const classScope = createScope('class', scope, true);
		if (!isDecl && classNameTok) {
			bindName(classScope, classNameTok.value, 'local');
		}

		if (cur().kind === TokKind.Punct && cur().value === '{') pos++;
		while (
			!bailoutReason &&
			!atEOF() &&
			!(cur().kind === TokKind.Punct && cur().value === '}')
		) {
			if (cur().kind === TokKind.Punct && cur().value === ';') {
				pos++;
				continue;
			}
			// `static { ... }`
			if (
				cur().kind === TokKind.Ident &&
				cur().value === 'static' &&
				peek().kind === TokKind.Punct &&
				peek().value === '{'
			) {
				pos++; // 'static'
				const staticBlockScope = createScope('block', classScope, true);
				parseBlock(staticBlockScope);
				continue;
			}
			// Optional `static`
			if (
				cur().kind === TokKind.Ident &&
				cur().value === 'static' &&
				!(
					peek().kind === TokKind.Punct &&
					(peek().value === '=' || peek().value === ';' || peek().value === '(')
				)
			) {
				pos++;
			}
			// Optional `async` / `get` / `set` / `*`
			if (
				cur().kind === TokKind.Ident &&
				(cur().value === 'async' ||
					cur().value === 'get' ||
					cur().value === 'set') &&
				((cur().value === 'async' &&
					peek().kind === TokKind.Punct &&
					peek().value === '*') ||
					isPropertyNameToken(peek()))
			) {
				pos++;
			}
			if (cur().kind === TokKind.Punct && cur().value === '*') {
				pos++;
			}
			// Member property key
			if (cur().kind === TokKind.Punct && cur().value === '[') {
				pos++;
				parseExpr(classScope);
				if (cur().kind === TokKind.Punct && cur().value === ']') pos++;
			} else if (
				cur().kind === TokKind.Ident ||
				cur().kind === TokKind.PrivateIdent ||
				cur().kind === TokKind.String ||
				cur().kind === TokKind.Number
			) {
				pos++;
			} else {
				bail('unsupported-class-element');
				return;
			}

			if (cur().kind === TokKind.Punct && cur().value === '(') {
				parseMethodRest(classScope);
			} else if (cur().kind === TokKind.Punct && cur().value === '=') {
				pos++;
				parseAssignExpr(classScope);
				if (cur().kind === TokKind.Punct && cur().value === ';') pos++;
			} else if (cur().kind === TokKind.Punct && cur().value === ';') {
				pos++;
			}
		}
		if (cur().kind === TokKind.Punct && cur().value === '}') pos++;
		const classEnd = tokens[Math.max(0, pos - 1)].end;

		if (isDecl && isTopLevel && classNameTok) {
			if (!topLexDeclEnd.has(classNameTok.value)) {
				topLexDeclEnd.set(classNameTok.value, classEnd);
			}
			structuralEdits.push({
				start: classStartTok.start,
				end: classStartTok.start,
				text: `__vdom_lex__.${classNameTok.value}=`,
			});
			const nextTok = cur();
			if (!(nextTok.kind === TokKind.Punct && nextTok.value === ';')) {
				structuralEdits.push({ start: classEnd, end: classEnd, text: ';' });
			}
		}
	};

	const parseHeritageExpr = (scope: Scope): void => {
		// Heritage expression is a LeftHandSideExpression (ends before '{')
		parsePrimary(scope, false, true);
		parsePostfix(scope, true);
	};

	const parseObjectLiteral = (scope: Scope): void => {
		pos++; // '{'
		while (
			!bailoutReason &&
			!atEOF() &&
			!(cur().kind === TokKind.Punct && cur().value === '}')
		) {
			if (cur().kind === TokKind.Punct && cur().value === ',') {
				pos++;
				continue;
			}
			if (cur().kind === TokKind.Punct && cur().value === '...') {
				pos++;
				parseAssignExpr(scope);
				continue;
			}
			// Generator method: `*name(...) {}`
			if (cur().kind === TokKind.Punct && cur().value === '*') {
				pos++;
				if (cur().kind === TokKind.Punct && cur().value === '[') {
					pos++;
					parseExpr(scope);
					if (cur().kind === TokKind.Punct && cur().value === ']') pos++;
				} else {
					pos++;
				}
				parseMethodRest(scope);
				continue;
			}
			// `async` method / `async *` method or `get`/`set` accessor
			if (
				cur().kind === TokKind.Ident &&
				((cur().value === 'async' &&
					!peek().hasNewlineBefore &&
					((peek().kind === TokKind.Punct && peek().value === '*') ||
						isPropertyNameToken(peek()))) ||
					((cur().value === 'get' || cur().value === 'set') &&
						isPropertyNameToken(peek())))
			) {
				pos++;
				if (cur().kind === TokKind.Punct && cur().value === '*') pos++;
				if (cur().kind === TokKind.Punct && cur().value === '[') {
					pos++;
					parseExpr(scope);
					if (cur().kind === TokKind.Punct && cur().value === ']') pos++;
				} else {
					pos++;
				}
				parseMethodRest(scope);
				continue;
			}

			// Normal property / shorthand / method
			const keyTok = cur();
			if (keyTok.kind === TokKind.Punct && keyTok.value === '[') {
				pos++;
				parseExpr(scope);
				if (cur().kind === TokKind.Punct && cur().value === ']') pos++;
				if (cur().kind === TokKind.Punct && cur().value === ':') {
					pos++;
					parseAssignExpr(scope);
				} else if (cur().kind === TokKind.Punct && cur().value === '(') {
					parseMethodRest(scope);
				}
			} else if (
				keyTok.kind === TokKind.String ||
				keyTok.kind === TokKind.Number
			) {
				pos++;
				if (cur().kind === TokKind.Punct && cur().value === ':') {
					pos++;
					parseAssignExpr(scope);
				} else if (cur().kind === TokKind.Punct && cur().value === '(') {
					parseMethodRest(scope);
				}
			} else if (keyTok.kind === TokKind.Ident) {
				pos++;
				if (cur().kind === TokKind.Punct && cur().value === ':') {
					pos++;
					parseAssignExpr(scope);
				} else if (cur().kind === TokKind.Punct && cur().value === '(') {
					parseMethodRest(scope);
				} else if (cur().kind === TokKind.Punct && cur().value === '=') {
					// Object destructuring assignment default: `({ a = 1 } = obj)`
					recordIdent(keyTok, scope, 'shorthand-prop');
					pos++;
					parseAssignExpr(scope);
				} else {
					// Shorthand property `{ foo }`
					recordIdent(keyTok, scope, 'shorthand-prop');
				}
			} else {
				bail('unsupported-object-prop');
				return;
			}
		}
		if (cur().kind === TokKind.Punct && cur().value === '}') pos++;
	};

	const parseCallArgs = (scope: Scope): void => {
		pos++; // '('
		while (
			!bailoutReason &&
			!atEOF() &&
			!(cur().kind === TokKind.Punct && cur().value === ')')
		) {
			if (cur().kind === TokKind.Punct && cur().value === ',') {
				pos++;
				continue;
			}
			if (cur().kind === TokKind.Punct && cur().value === '...') {
				pos++;
				parseAssignExpr(scope);
				continue;
			}
			parseAssignExpr(scope);
		}
		if (cur().kind === TokKind.Punct && cur().value === ')') pos++;
	};

	const parseTemplate = (scope: Scope): void => {
		const t = cur();
		if (t.kind === TokKind.TemplateNoSub) {
			pos++;
			return;
		}
		if (t.kind === TokKind.TemplateHead) {
			pos++;
			while (!bailoutReason && !atEOF()) {
				parseExpr(scope);
				if (cur().kind === TokKind.TemplateMid) {
					pos++;
					continue;
				}
				if (cur().kind === TokKind.TemplateTail) {
					pos++;
					break;
				}
				break;
			}
		}
	};

	const parsePostfix = (scope: Scope, stopOnOpenBrace = false): void => {
		while (!bailoutReason && !atEOF()) {
			const t = cur();
			if (t.kind === TokKind.Punct) {
				if (t.value === '.' || t.value === '?.') {
					pos++;
					const nxt = cur();
					if (nxt.kind === TokKind.Ident || nxt.kind === TokKind.PrivateIdent) {
						pos++;
					} else if (
						t.value === '?.' &&
						nxt.kind === TokKind.Punct &&
						nxt.value === '['
					) {
						pos++;
						parseExpr(scope);
						if (cur().kind === TokKind.Punct && cur().value === ']') pos++;
					} else if (
						t.value === '?.' &&
						nxt.kind === TokKind.Punct &&
						nxt.value === '('
					) {
						parseCallArgs(scope);
					}
					continue;
				}
				if (t.value === '[') {
					pos++;
					parseExpr(scope);
					if (cur().kind === TokKind.Punct && cur().value === ']') pos++;
					continue;
				}
				if (t.value === '(') {
					parseCallArgs(scope);
					continue;
				}
				if ((t.value === '++' || t.value === '--') && !t.hasNewlineBefore) {
					pos++;
					continue;
				}
			}
			if (
				!stopOnOpenBrace &&
				(t.kind === TokKind.TemplateNoSub || t.kind === TokKind.TemplateHead)
			) {
				parseTemplate(scope);
				continue;
			}
			break;
		}
	};

	const parsePrimary = (
		scope: Scope,
		afterNew = false,
		stopOnOpenBrace = false,
	): void => {
		if (bailoutReason || atEOF()) return;
		const t = cur();

		if (
			t.kind === TokKind.Number ||
			t.kind === TokKind.String ||
			t.kind === TokKind.Regex
		) {
			pos++;
			return;
		}
		if (t.kind === TokKind.TemplateNoSub || t.kind === TokKind.TemplateHead) {
			parseTemplate(scope);
			return;
		}
		if (t.kind === TokKind.PrivateIdent) {
			pos++;
			return;
		}
		if (t.kind === TokKind.Punct && t.value === '[') {
			pos++;
			while (
				!bailoutReason &&
				!atEOF() &&
				!(cur().kind === TokKind.Punct && cur().value === ']')
			) {
				if (cur().kind === TokKind.Punct && cur().value === ',') {
					pos++;
					continue;
				}
				if (cur().kind === TokKind.Punct && cur().value === '...') {
					pos++;
					parseAssignExpr(scope);
					continue;
				}
				parseAssignExpr(scope);
			}
			if (cur().kind === TokKind.Punct && cur().value === ']') pos++;
			return;
		}
		if (t.kind === TokKind.Punct && t.value === '{' && !stopOnOpenBrace) {
			parseObjectLiteral(scope);
			return;
		}
		if (t.kind === TokKind.Punct && t.value === '(') {
			if (!afterNew && isArrowParenAt(pos)) {
				const arrowScope = createScope('arrow', scope);
				parseParamList(arrowScope);
				pos++; // '=>'
				if (cur().kind === TokKind.Punct && cur().value === '{') {
					parseFunctionBody(createScope('arrow', arrowScope));
				} else {
					parseAssignExpr(arrowScope);
				}
				return;
			}
			const openIdx = pos;
			const closeIdx = findMatchingParen(openIdx);
			// Detect `(eval)(...)` direct eval
			if (
				closeIdx === openIdx + 2 &&
				tokens[openIdx + 1].kind === TokKind.Ident &&
				tokens[openIdx + 1].value === 'eval' &&
				tokens[closeIdx + 1]?.kind === TokKind.Punct &&
				tokens[closeIdx + 1]?.value === '('
			) {
				bail('direct-eval');
				return;
			}
			pos++;
			if (!(cur().kind === TokKind.Punct && cur().value === ')')) {
				parseExpr(scope);
			}
			if (cur().kind === TokKind.Punct && cur().value === ')') pos++;
			return;
		}

		if (t.kind === TokKind.Ident) {
			if (t.value === 'this') {
				const prevTok = pos > 0 ? tokens[pos - 1] : null;
				const needsLeadingSemi = Boolean(
					t.hasNewlineBefore && canAttachCallBefore(prevTok),
				);
				thisOccurrences.push({ token: t, scope, needsLeadingSemi });
				pos++;
				return;
			}
			if (
				t.value === 'super' ||
				t.value === 'null' ||
				t.value === 'true' ||
				t.value === 'false'
			) {
				pos++;
				return;
			}
			if (t.value === 'function') {
				parseFunction(scope, false, false);
				return;
			}
			if (t.value === 'class') {
				parseClass(scope, false, false);
				return;
			}
			if (t.value === 'import') {
				if (peek().kind === TokKind.Punct && peek().value === '(') {
					pos++;
					parseCallArgs(scope);
					return;
				}
				if (peek().kind === TokKind.Punct && peek().value === '.') {
					pos += 2;
					if (cur().kind === TokKind.Ident) pos++;
					return;
				}
				bail('esm-syntax');
				return;
			}
			if (t.value === 'new') {
				pos++;
				if (
					cur().kind === TokKind.Punct &&
					cur().value === '.' &&
					peek().kind === TokKind.Ident &&
					peek().value === 'target'
				) {
					pos += 2;
					return;
				}
				parsePrimary(scope, true, stopOnOpenBrace);
				parsePostfix(scope, stopOnOpenBrace);
				return;
			}
			if (t.value === 'async' && !peek().hasNewlineBefore) {
				const nxt = peek();
				if (nxt.kind === TokKind.Ident && nxt.value === 'function') {
					parseFunction(scope, false, false);
					return;
				}
				if (
					nxt.kind === TokKind.Punct &&
					nxt.value === '(' &&
					isArrowParenAt(pos + 1)
				) {
					pos++; // 'async'
					const arrowScope = createScope('arrow', scope);
					parseParamList(arrowScope);
					pos++; // '=>'
					if (cur().kind === TokKind.Punct && cur().value === '{') {
						parseFunctionBody(createScope('arrow', arrowScope));
					} else {
						parseAssignExpr(arrowScope);
					}
					return;
				}
				if (
					nxt.kind === TokKind.Ident &&
					peek(2).kind === TokKind.Punct &&
					peek(2).value === '=>' &&
					!peek(2).hasNewlineBefore
				) {
					pos++; // 'async'
					const paramTok = cur();
					pos++; // param
					pos++; // '=>'
					const arrowScope = createScope('arrow', scope);
					bindName(arrowScope, paramTok.value, 'local');
					if (cur().kind === TokKind.Punct && cur().value === '{') {
						parseFunctionBody(arrowScope);
					} else {
						parseAssignExpr(arrowScope);
					}
					return;
				}
			}
			// Single-param arrow: `x => ...`
			if (
				!afterNew &&
				peek().kind === TokKind.Punct &&
				peek().value === '=>' &&
				!peek().hasNewlineBefore
			) {
				const paramTok = t;
				pos += 2; // ident, '=>'
				const arrowScope = createScope('arrow', scope);
				bindName(arrowScope, paramTok.value, 'local');
				if (cur().kind === TokKind.Punct && cur().value === '{') {
					parseFunctionBody(arrowScope);
				} else {
					parseAssignExpr(arrowScope);
				}
				return;
			}
			// Direct `eval(...)` check
			if (
				t.value === 'eval' &&
				peek().kind === TokKind.Punct &&
				peek().value === '('
			) {
				bail('direct-eval');
				return;
			}

			// Normal identifier reference
			const nxt = peek();
			const isBareCall =
				!afterNew &&
				((nxt.kind === TokKind.Punct &&
					(nxt.value === '(' ||
						(nxt.value === '?.' &&
							peek(2).kind === TokKind.Punct &&
							peek(2).value === '('))) ||
					nxt.kind === TokKind.TemplateNoSub ||
					nxt.kind === TokKind.TemplateHead);
			const prevTok = pos > 0 ? tokens[pos - 1] : null;
			const needsLeadingSemi = Boolean(
				t.hasNewlineBefore && canAttachCallBefore(prevTok),
			);
			recordIdent(
				t,
				scope,
				isBareCall ? 'call-callee' : 'ref',
				needsLeadingSemi,
			);
			pos++;
			return;
		}

		// Unary prefix punctuators (if we land here due to malformed code)
		pos++;
	};

	const parseUnary = (scope: Scope): void => {
		if (bailoutReason || atEOF()) return;
		const t = cur();
		if (
			(t.kind === TokKind.Ident &&
				(t.value === 'typeof' ||
					t.value === 'void' ||
					t.value === 'delete' ||
					t.value === 'await')) ||
			(t.kind === TokKind.Punct &&
				(t.value === '!' ||
					t.value === '~' ||
					t.value === '+' ||
					t.value === '-' ||
					t.value === '++' ||
					t.value === '--'))
		) {
			const op = t.value;
			pos++;
			if (
				op === 'delete' &&
				cur().kind === TokKind.Ident &&
				!JS_KEYWORDS.has(cur().value) &&
				!(
					peek().kind === TokKind.Punct &&
					(peek().value === '.' ||
						peek().value === '?.' ||
						peek().value === '[' ||
						peek().value === '(')
				)
			) {
				recordIdent(cur(), scope, 'delete-target');
				pos++;
				return;
			}
			if (op === 'typeof') {
				const argStartIdx = pos;
				parseUnary(scope);
				const argEndIdx = pos - 1;
				const firstArg = tokens[argStartIdx];
				// Do not wrap unary expressions (e.g. `typeof !x.all`) or unwrappable
				// bases (`super.all`, `import.meta.all`).
				const skipBase =
					!firstArg ||
					(firstArg.kind === TokKind.Ident &&
						(firstArg.value === 'super' ||
							firstArg.value === 'import' ||
							isTypeofSkipBase(firstArg.value))) ||
					(firstArg.kind === TokKind.Punct &&
						(firstArg.value === '!' ||
							firstArg.value === '~' ||
							firstArg.value === '+' ||
							firstArg.value === '-' ||
							firstArg.value === '++' ||
							firstArg.value === '--'));
				if (!skipBase && argEndIdx >= argStartIdx + 2) {
					let memberDotIdx = -1;
					const lastTok = tokens[argEndIdx];
					const prev1 = tokens[argEndIdx - 1];
					const prev2 = tokens[argEndIdx - 2];
					if (
						lastTok.kind === TokKind.Ident &&
						lastTok.value === 'all' &&
						prev1.kind === TokKind.Punct &&
						(prev1.value === '.' || prev1.value === '?.')
					) {
						memberDotIdx = argEndIdx - 1;
					} else if (
						argEndIdx >= argStartIdx + 3 &&
						lastTok.kind === TokKind.Punct &&
						lastTok.value === ']' &&
						prev1.kind === TokKind.String &&
						(prev1.value === "'all'" || prev1.value === '"all"') &&
						prev2.kind === TokKind.Punct &&
						prev2.value === '['
					) {
						const maybeOpt = tokens[argEndIdx - 3];
						memberDotIdx =
							maybeOpt?.kind === TokKind.Punct && maybeOpt.value === '?.'
								? argEndIdx - 3
								: argEndIdx - 2;
					}
					if (memberDotIdx > argStartIdx) {
						let hasOptional = false;
						for (let k = argStartIdx; k <= memberDotIdx; k++) {
							if (
								tokens[k].kind === TokKind.Punct &&
								tokens[k].value === '?.'
							) {
								hasOptional = true;
								break;
							}
						}
						const objEnd = tokens[memberDotIdx - 1].end;
						const prefix = hasOptional
							? '((__a=>__a==null||__a===__vdom_env__.document?void 0:__a.all)('
							: '((__a=>__a===__vdom_env__.document?void 0:__a.all)(';
						structuralEdits.push({
							start: t.end,
							end: tokens[argStartIdx].start,
							text: prefix,
						});
						structuralEdits.push({
							start: objEnd,
							end: lastTok.end,
							text: '))',
						});
					}
				}
				return;
			}
			parseUnary(scope);
			return;
		}
		if (t.kind === TokKind.Ident && t.value === 'yield') {
			pos++;
			if (cur().kind === TokKind.Punct && cur().value === '*') pos++;
			if (
				!atEOF() &&
				!cur().hasNewlineBefore &&
				!(
					cur().kind === TokKind.Punct &&
					(cur().value === ';' ||
						cur().value === ',' ||
						cur().value === ')' ||
						cur().value === ']' ||
						cur().value === '}' ||
						cur().value === ':')
				)
			) {
				parseAssignExpr(scope);
			}
			return;
		}
		parsePrimary(scope, false, false);
		parsePostfix(scope, false);
	};

	const parseAssignExpr = (scope: Scope, stopOnIn = false): void => {
		parseUnary(scope);
		while (!bailoutReason && !atEOF()) {
			const t = cur();
			if (t.kind === TokKind.Punct && t.value === '?') {
				pos++;
				parseAssignExpr(scope, false);
				if (cur().kind === TokKind.Punct && cur().value === ':') {
					pos++;
					parseAssignExpr(scope, stopOnIn);
				}
				break;
			}
			const isBinOp =
				(t.kind === TokKind.Punct && BINARY_OPS.has(t.value)) ||
				(t.kind === TokKind.Ident &&
					(t.value === 'instanceof' || (t.value === 'in' && !stopOnIn)));
			if (!isBinOp) break;
			pos++;
			parseUnary(scope);
		}
	};

	const parseExpr = (scope: Scope, stopOnIn = false): void => {
		parseAssignExpr(scope, stopOnIn);
		while (
			!bailoutReason &&
			!atEOF() &&
			cur().kind === TokKind.Punct &&
			cur().value === ','
		) {
			pos++;
			parseAssignExpr(scope, stopOnIn);
		}
	};

	const parseVarDecl = (
		scope: Scope,
		declKind: 'var' | 'let' | 'const',
		isTopLevel: boolean,
		inForHeader: boolean,
	): { hasAnyInit: boolean; needsOuterParens: boolean } => {
		const kwTokIdx = pos;
		const kwTok = cur();
		pos++; // 'var' | 'let' | 'const'
		const targetScope = declKind === 'var' ? nearestVarScope(scope) : scope;
		const storage: BindingStorage =
			declKind === 'var'
				? targetScope.kind === 'script'
					? 'var'
					: 'local'
				: isTopLevel && targetScope.kind === 'script'
					? 'lex'
					: 'local';

		const topTargetRole: 'top-var' | 'top-lex' | undefined =
			storage === 'var' ? 'top-var' : storage === 'lex' ? 'top-lex' : undefined;

		let hasAnyInit = false;
		let needsOuterParens = false;
		let count = 0;

		interface TopDeclPiece {
			readonly start: number;
			readonly end: number;
			readonly isPattern: boolean;
			readonly hasInit: boolean;
			readonly startsWithBrace: boolean;
		}
		const pieces: TopDeclPiece[] = [];

		while (!bailoutReason && !atEOF()) {
			const patStartTok = cur();
			const startsWithBrace =
				patStartTok.kind === TokKind.Punct && patStartTok.value === '{';
			const isPattern =
				startsWithBrace ||
				(patStartTok.kind === TokKind.Punct && patStartTok.value === '[');
			const prevTopLexNames = currentTopLexNames;
			const isTopConst =
				declKind === 'const' && topTargetRole === 'top-lex' && !inForHeader;
			const identCountBefore = identOccurrences.length;
			if (topTargetRole === 'top-lex') {
				currentTopLexNames = [];
			}
			parseBindingPattern(targetScope, storage, scope, topTargetRole);
			const declLexNames =
				topTargetRole === 'top-lex' ? currentTopLexNames : null;
			currentTopLexNames = prevTopLexNames;
			const patEnd = tokens[Math.max(0, pos - 1)].end;

			let hasInit = false;
			let eqEnd = patEnd;
			if (cur().kind === TokKind.Punct && cur().value === '=') {
				hasInit = true;
				hasAnyInit = true;
				eqEnd = cur().end;
				pos++;
				parseAssignExpr(scope, inForHeader);
			}
			const pieceEnd = tokens[Math.max(0, pos - 1)].end;
			if (declLexNames) {
				for (let li = 0; li < declLexNames.length; li++) {
					const name = declLexNames[li];
					if (!topLexDeclEnd.has(name)) {
						topLexDeclEnd.set(name, pieceEnd);
					}
				}
			}
			if (isTopConst && hasInit) {
				if (isPattern || patStartTok.kind !== TokKind.Ident) {
					bail('top-const-pattern');
					return { hasAnyInit, needsOuterParens };
				}
				// Define top-level const bindings so C=2, C++, and C+=5 throw TypeError.
				// Sloppy mode silently ignores writes to non-writable data properties, so
				// use a getter/throwing-setter accessor under allowSloppy.
				identOccurrences.splice(identCountBefore, 1);
				if (allowSloppy) {
					structuralEdits.push({
						start: patStartTok.start,
						end: eqEnd,
						text: `Object.defineProperty(__vdom_lex__,'${patStartTok.value}',{get:(v=>()=>v)(`,
					});
					structuralEdits.push({
						start: pieceEnd,
						end: pieceEnd,
						text: '),set(){throw new TypeError("Assignment to constant variable.")},enumerable:true,configurable:false})',
					});
				} else {
					structuralEdits.push({
						start: patStartTok.start,
						end: eqEnd,
						text: `Object.defineProperty(__vdom_lex__,'${patStartTok.value}',{value:(`,
					});
					structuralEdits.push({
						start: pieceEnd,
						end: pieceEnd,
						text: '),enumerable:true,writable:false,configurable:false})',
					});
				}
			}
			pieces.push({
				start: patStartTok.start,
				end: pieceEnd,
				isPattern,
				hasInit,
				startsWithBrace,
			});
			count++;

			const isForInOrOfLhs =
				inForHeader &&
				count === 1 &&
				cur().kind === TokKind.Ident &&
				(cur().value === 'in' || cur().value === 'of');

			if (topTargetRole) {
				if (!hasInit && !isForInOrOfLhs) {
					if (topTargetRole === 'top-var') {
						// Uninitialized top-level `var x` is already hoisted at top; remove
						// from expression list or replace with `void 0`.
						structuralEdits.push({
							start: patStartTok.start,
							end: patEnd,
							text: 'void 0',
						});
					} else {
						// Uninitialized top-level `let x;`
						structuralEdits.push({
							start: patEnd,
							end: patEnd,
							text: '=void 0',
						});
					}
				} else if (hasInit && startsWithBrace && !inForHeader) {
					needsOuterParens = true;
				}
			}

			if (cur().kind === TokKind.Punct && cur().value === ',') {
				pos++;
				continue;
			}
			break;
		}

		if (topTargetRole) {
			if (!hasAnyInit && topTargetRole === 'top-var' && !inForHeader) {
				// Replace entire `var a, b` with nothing (`;` handled by caller)
				const stmtEnd = tokens[Math.max(0, pos - 1)].end;
				structuralEdits.push({ start: kwTok.start, end: stmtEnd, text: '' });
			} else {
				// Strip `var`/`let`/`const` keyword
				const afterKw = pieces[0]?.start ?? kwTok.end;
				const prevTokIdx = kwTokIdx - 1;
				const prevTok = prevTokIdx >= 0 ? tokens[prevTokIdx] : null;
				const needsAsiGuard =
					!inForHeader &&
					kwTok.hasNewlineBefore &&
					canAttachCallBefore(prevTok);
				if (!inForHeader && (count > 1 || needsOuterParens)) {
					structuralEdits.push({ start: kwTok.start, end: afterKw, text: '' });
					const firstStart = pieces[0].start;
					const lastEnd = pieces[pieces.length - 1].end;
					// Wrap multi-declarator or `{...}=...` in parens so `,` and `{` parse cleanly
					structuralEdits.push({
						start: firstStart,
						end: firstStart,
						text: needsAsiGuard ? ';(' : '(',
					});
					structuralEdits.push({ start: lastEnd, end: lastEnd, text: ')' });
				} else {
					const startsWithBracket =
						pieces[0]?.isPattern && !pieces[0].startsWithBrace;
					structuralEdits.push({
						start: kwTok.start,
						end: afterKw,
						text: needsAsiGuard && startsWithBracket ? ';' : '',
					});
				}
			}
		}

		return { hasAnyInit, needsOuterParens };
	};

	const parseBlock = (blockScope: Scope): void => {
		pos++; // '{'
		while (
			!bailoutReason &&
			!atEOF() &&
			!(cur().kind === TokKind.Punct && cur().value === '}')
		) {
			parseStatement(blockScope, false);
		}
		if (cur().kind === TokKind.Punct && cur().value === '}') pos++;
	};

	const parseStatement = (scope: Scope, isTopLevel: boolean): TopStatement => {
		const startTok = cur();
		if (bailoutReason || atEOF()) {
			return { kind: 'empty', start: startTok.start, end: startTok.end };
		}

		// Empty statement `;`
		if (startTok.kind === TokKind.Punct && startTok.value === ';') {
			pos++;
			return {
				kind: 'empty',
				start: startTok.start,
				end: startTok.end,
				hasSemi: true,
			};
		}

		// Block `{ ... }`
		if (startTok.kind === TokKind.Punct && startTok.value === '{') {
			const blockScope = createScope('block', scope);
			parseBlock(blockScope);
			const end = tokens[Math.max(0, pos - 1)].end;
			return { kind: 'block', start: startTok.start, end };
		}

		if (startTok.kind === TokKind.Ident) {
			const kw = startTok.value;

			// Bailout on ESM syntax
			if (kw === 'export') {
				bail('esm-syntax');
				return { kind: 'complex', start: startTok.start, end: startTok.end };
			}
			if (kw === 'import') {
				const nxt = peek();
				if (!(
					nxt.kind === TokKind.Punct &&
					(nxt.value === '(' || nxt.value === '.')
				)) {
					bail('esm-syntax');
					return { kind: 'complex', start: startTok.start, end: startTok.end };
				}
			}

			// Bailout on `with (...)`
			if (kw === 'with') {
				bail('with-statement');
				return { kind: 'complex', start: startTok.start, end: startTok.end };
			}

			// Labeled statement `label: stmt`
			if (
				!JS_KEYWORDS.has(kw) &&
				peek().kind === TokKind.Punct &&
				peek().value === ':'
			) {
				pos += 2;
				parseStatement(scope, false);
				return {
					kind: 'complex',
					start: startTok.start,
					end: tokens[Math.max(0, pos - 1)].end,
				};
			}

			// `function` / `async function` declaration
			if (
				kw === 'function' ||
				(kw === 'async' &&
					!peek().hasNewlineBefore &&
					peek().kind === TokKind.Ident &&
					peek().value === 'function')
			) {
				parseFunction(scope, true, isTopLevel);
				return {
					kind: 'decl',
					start: startTok.start,
					end: tokens[Math.max(0, pos - 1)].end,
					hoisted: isTopLevel,
				};
			}

			// `class` declaration
			if (kw === 'class') {
				parseClass(scope, true, isTopLevel);
				const hasSemi = cur().kind === TokKind.Punct && cur().value === ';';
				if (hasSemi) pos++;
				return {
					kind: 'decl',
					start: startTok.start,
					end: tokens[Math.max(0, pos - 1)].end,
					hasSemi,
				};
			}

			// `var` / `const` / `let` declaration
			const isLetDecl =
				kw === 'let' &&
				(peek().kind === TokKind.Ident ||
					(peek().kind === TokKind.Punct &&
						(peek().value === '{' || peek().value === '[')));
			if (kw === 'var' || kw === 'const' || isLetDecl) {
				const declKind = kw as 'var' | 'let' | 'const';
				const res = parseVarDecl(scope, declKind, isTopLevel, false);
				const hasSemi = cur().kind === TokKind.Punct && cur().value === ';';
				if (hasSemi) {
					pos++;
				} else if (isTopLevel) {
					const endPos = tokens[Math.max(0, pos - 1)].end;
					structuralEdits.push({ start: endPos, end: endPos, text: ';' });
				}
				return {
					kind: 'decl',
					start: startTok.start,
					end: tokens[Math.max(0, pos - 1)].end,
					hasSemi,
					hoisted: isTopLevel && declKind === 'var' && !res.hasAnyInit,
				};
			}

			// `if`
			if (kw === 'if') {
				pos++; // 'if'
				if (cur().kind === TokKind.Punct && cur().value === '(') pos++;
				parseExpr(scope);
				if (cur().kind === TokKind.Punct && cur().value === ')') pos++;
				parseStatement(scope, false);
				if (cur().kind === TokKind.Ident && cur().value === 'else') {
					pos++;
					parseStatement(scope, false);
				}
				return {
					kind: 'if',
					start: startTok.start,
					end: tokens[Math.max(0, pos - 1)].end,
				};
			}

			// `while`
			if (kw === 'while') {
				pos++;
				if (cur().kind === TokKind.Punct && cur().value === '(') pos++;
				parseExpr(scope);
				if (cur().kind === TokKind.Punct && cur().value === ')') pos++;
				parseStatement(scope, false);
				return {
					kind: 'loop',
					start: startTok.start,
					end: tokens[Math.max(0, pos - 1)].end,
				};
			}

			// `do ... while (...)`
			if (kw === 'do') {
				pos++;
				parseStatement(scope, false);
				if (cur().kind === TokKind.Ident && cur().value === 'while') pos++;
				if (cur().kind === TokKind.Punct && cur().value === '(') pos++;
				parseExpr(scope);
				if (cur().kind === TokKind.Punct && cur().value === ')') pos++;
				if (cur().kind === TokKind.Punct && cur().value === ';') pos++;
				return {
					kind: 'loop',
					start: startTok.start,
					end: tokens[Math.max(0, pos - 1)].end,
				};
			}

			// `for` / `for await`
			if (kw === 'for') {
				pos++;
				if (cur().kind === TokKind.Ident && cur().value === 'await') pos++;
				if (cur().kind === TokKind.Punct && cur().value === '(') pos++;
				const forScope = createScope('for', scope);

				if (cur().kind === TokKind.Punct && cur().value === ';') {
					pos++;
					if (!(cur().kind === TokKind.Punct && cur().value === ';')) {
						parseExpr(forScope);
					}
					if (cur().kind === TokKind.Punct && cur().value === ';') pos++;
					if (!(cur().kind === TokKind.Punct && cur().value === ')')) {
						parseExpr(forScope);
					}
				} else {
					const initTok = cur();
					const initIsLet =
						initTok.kind === TokKind.Ident &&
						initTok.value === 'let' &&
						(peek().kind === TokKind.Ident ||
							(peek().kind === TokKind.Punct &&
								(peek().value === '{' || peek().value === '[')));
					if (
						initTok.kind === TokKind.Ident &&
						(initTok.value === 'var' || initTok.value === 'const' || initIsLet)
					) {
						parseVarDecl(
							forScope,
							initTok.value as 'var' | 'let' | 'const',
							false,
							true,
						);
					} else {
						parseExpr(forScope, true);
					}

					if (
						cur().kind === TokKind.Ident &&
						(cur().value === 'in' || cur().value === 'of')
					) {
						pos++;
						parseExpr(forScope);
					} else {
						if (cur().kind === TokKind.Punct && cur().value === ';') pos++;
						if (!(cur().kind === TokKind.Punct && cur().value === ';')) {
							parseExpr(forScope);
						}
						if (cur().kind === TokKind.Punct && cur().value === ';') pos++;
						if (!(cur().kind === TokKind.Punct && cur().value === ')')) {
							parseExpr(forScope);
						}
					}
				}

				if (cur().kind === TokKind.Punct && cur().value === ')') pos++;
				parseStatement(forScope, false);
				return {
					kind: 'loop',
					start: startTok.start,
					end: tokens[Math.max(0, pos - 1)].end,
				};
			}

			// `switch`
			if (kw === 'switch') {
				pos++;
				if (cur().kind === TokKind.Punct && cur().value === '(') pos++;
				parseExpr(scope);
				if (cur().kind === TokKind.Punct && cur().value === ')') pos++;
				if (cur().kind === TokKind.Punct && cur().value === '{') pos++;
				const switchScope = createScope('block', scope);
				while (
					!bailoutReason &&
					!atEOF() &&
					!(cur().kind === TokKind.Punct && cur().value === '}')
				) {
					if (cur().kind === TokKind.Ident && cur().value === 'case') {
						pos++;
						parseExpr(switchScope);
						if (cur().kind === TokKind.Punct && cur().value === ':') pos++;
					} else if (
						cur().kind === TokKind.Ident &&
						cur().value === 'default'
					) {
						pos++;
						if (cur().kind === TokKind.Punct && cur().value === ':') pos++;
					} else {
						parseStatement(switchScope, false);
					}
				}
				if (cur().kind === TokKind.Punct && cur().value === '}') pos++;
				return {
					kind: 'complex',
					start: startTok.start,
					end: tokens[Math.max(0, pos - 1)].end,
				};
			}

			// `try`
			if (kw === 'try') {
				pos++;
				parseBlock(createScope('block', scope));
				if (cur().kind === TokKind.Ident && cur().value === 'catch') {
					pos++;
					const catchScope = createScope('catch', scope);
					if (cur().kind === TokKind.Punct && cur().value === '(') {
						pos++;
						parseBindingPattern(catchScope, 'local', catchScope);
						if (cur().kind === TokKind.Punct && cur().value === ')') pos++;
					}
					parseBlock(createScope('block', catchScope));
				}
				if (cur().kind === TokKind.Ident && cur().value === 'finally') {
					pos++;
					parseBlock(createScope('block', scope));
				}
				return {
					kind: 'try',
					start: startTok.start,
					end: tokens[Math.max(0, pos - 1)].end,
				};
			}

			// `return` / `throw`
			if (kw === 'return' || kw === 'throw') {
				pos++;
				if (
					!atEOF() &&
					!cur().hasNewlineBefore &&
					!(
						cur().kind === TokKind.Punct &&
						(cur().value === ';' || cur().value === '}')
					)
				) {
					parseExpr(scope);
				}
				if (cur().kind === TokKind.Punct && cur().value === ';') pos++;
				return {
					kind: 'complex',
					start: startTok.start,
					end: tokens[Math.max(0, pos - 1)].end,
				};
			}

			// `break` / `continue`
			if (kw === 'break' || kw === 'continue') {
				pos++;
				if (
					!atEOF() &&
					!cur().hasNewlineBefore &&
					cur().kind === TokKind.Ident
				) {
					pos++; // label name
				}
				if (cur().kind === TokKind.Punct && cur().value === ';') pos++;
				return {
					kind: 'complex',
					start: startTok.start,
					end: tokens[Math.max(0, pos - 1)].end,
				};
			}

			// `debugger`
			if (kw === 'debugger') {
				pos++;
				if (cur().kind === TokKind.Punct && cur().value === ';') pos++;
				return {
					kind: 'empty',
					start: startTok.start,
					end: tokens[Math.max(0, pos - 1)].end,
				};
			}
		}

		// ExpressionStatement
		const exprStart = startTok.start;
		parseExpr(scope);
		const exprEnd = tokens[Math.max(0, pos - 1)].end;
		const hasSemi = cur().kind === TokKind.Punct && cur().value === ';';
		if (hasSemi) pos++;
		const stmtEnd = tokens[Math.max(0, pos - 1)].end;
		return {
			kind: 'expr',
			start: exprStart,
			end: stmtEnd,
			exprStart,
			exprEnd,
			hasSemi,
		};
	};

	// Pass 1: parse top-level statements after prologue
	pos = topPrologue.endIdx;
	const topStatements: TopStatement[] = [];
	while (!bailoutReason && !atEOF()) {
		topStatements.push(parseStatement(scriptScope, true));
	}

	if (bailoutReason) {
		return finish({ code, prelowered: false, reason: bailoutReason });
	}
	if (hasReservedInternalDecl) {
		return finish({
			code,
			prelowered: false,
			reason: 'reserved-internal-name',
		});
	}

	// If there is no CLASSIC_TRAILER, determine whether we can cleanly return
	// the script's completion value.
	let returnTail: TopStatement | null = null;
	if (!hasTrailer) {
		// Find the last non-empty, non-decl statement.
		let lastExprIdx = -1;
		for (let idx = topStatements.length - 1; idx >= 0; idx--) {
			const st = topStatements[idx];
			if (st.kind === 'empty' || st.kind === 'decl') continue;
			if (st.kind === 'block') {
				// Empty `{}` has empty completion value in JS; skip if literally `{}`.
				const slice = body.slice(st.start, st.end).trim();
				if (slice === '{}') continue;
			}
			lastExprIdx = idx;
			break;
		}
		if (lastExprIdx !== -1) {
			const tail = topStatements[lastExprIdx];
			if (tail.kind === 'expr') {
				// Check if any declarations after `tail` execute side effects (`var x = 1`, `let y = 2`, `class C {}`).
				let hasPostDeclWork = false;
				for (let j = lastExprIdx + 1; j < topStatements.length; j++) {
					const later = topStatements[j];
					if (later.kind === 'decl' && !later.hoisted) {
						hasPostDeclWork = true;
						break;
					}
				}
				if (!hasPostDeclWork) {
					returnTail = tail;
				} else {
					// Rare pattern like `1; var x = 2;`: bail out to `with(Proxy)` or
					// use temp var.
					return finish({
						code,
						prelowered: false,
						reason: 'post-expr-declaration',
					});
				}
			} else {
				// Complex trailing control flow (`if`, `try`, `for`, `switch`, `{...}`)
				// without `;undefined;` trailer: bail out so exact ES completion value
				// rules are preserved by `eval(...)`.
				return finish({
					code,
					prelowered: false,
					reason: 'complex-completion-tail',
				});
			}
		}
	}

	// Pass 2: Resolve all identifier and `this` occurrences against scopes.
	const freeTargetCache = new Map<string, string>();
	const resolveNameTarget = (name: string, scope: Scope): string | null => {
		let s: Scope | null = scope;
		while (s) {
			if (name === 'arguments' && s.hasArgumentsBinding) {
				return null;
			}
			const binding = s.bindings.get(name);
			if (binding !== undefined) {
				if (binding === 'local') return null;
				if (binding === 'var') return `__vdom_env__.${name}`;
				return `__vdom_lex__.${name}`;
			}
			s = s.parent;
		}
		let cachedTarget = freeTargetCache.get(name);
		if (cachedTarget === undefined) {
			cachedTarget =
				name === 'globalThis' || name === 'self' || name === 'window'
					? `__vdom_env__.${name}`
					: `('${name}' in __vdom_lex__?__vdom_lex__:__vdom_env__).${name}`;
			freeTargetCache.set(name, cachedTarget);
		}
		return cachedTarget;
	};

	const allEdits = structuralEdits;

	for (let oi = 0; oi < identOccurrences.length; oi++) {
		const occ = identOccurrences[oi];
		const { token, scope, role, needsLeadingSemi } = occ;
		if (role === 'top-var-target') {
			allEdits.push({
				start: token.start,
				end: token.end,
				text: `__vdom_env__.${token.value}`,
			});
			continue;
		}
		if (role === 'top-var-shorthand') {
			allEdits.push({
				start: token.start,
				end: token.end,
				text: `${token.value}:__vdom_env__.${token.value}`,
			});
			continue;
		}
		if (role === 'top-lex-target') {
			allEdits.push({
				start: token.start,
				end: token.end,
				text: `__vdom_lex__.${token.value}`,
			});
			continue;
		}
		if (role === 'top-lex-shorthand') {
			allEdits.push({
				start: token.start,
				end: token.end,
				text: `${token.value}:__vdom_lex__.${token.value}`,
			});
			continue;
		}

		const target = resolveNameTarget(token.value, scope);
		if (target === null) continue;

		if (topLexDeclEnd.size > 0 && target === `__vdom_lex__.${token.value}`) {
			const declEnd = topLexDeclEnd.get(token.value);
			if (declEnd !== undefined && token.start < declEnd) {
				return finish({ code, prelowered: false, reason: 'top-lex-tdz' });
			}
		}

		if (role === 'delete-target' && (!allowSloppy || scope.isStrict)) {
			// When strict, bail so strict SyntaxError triggers.
			return finish({ code, prelowered: false, reason: 'delete-unqualified' });
		}

		if (role === 'shorthand-prop') {
			allEdits.push({
				start: token.start,
				end: token.end,
				text: `${token.value}:${target}`,
			});
		} else if (role === 'call-callee') {
			const emitLeadingSemi =
				needsLeadingSemi && token.start !== returnTail?.exprStart;
			const prefix = emitLeadingSemi ? ';(0,' : '(0,';
			allEdits.push({
				start: token.start,
				end: token.end,
				text: `${prefix}${target})`,
			});
		} else {
			const emitLeadingSemi =
				needsLeadingSemi &&
				target.startsWith('(') &&
				token.start !== returnTail?.exprStart;
			allEdits.push({
				start: token.start,
				end: token.end,
				text: emitLeadingSemi ? `;${target}` : target,
			});
		}
	}

	for (let ti = 0; ti < thisOccurrences.length; ti++) {
		const th = thisOccurrences[ti];
		if (th.scope.isThisStrict) continue;
		const emitLeadingSemi =
			th.needsLeadingSemi && th.token.start !== returnTail?.exprStart;
		allEdits.push({
			start: th.token.start,
			end: th.token.end,
			text: emitLeadingSemi
				? ';(__vdom_this__(this))'
				: '(__vdom_this__(this))',
		});
	}

	if (
		returnTail &&
		returnTail.exprStart !== undefined &&
		returnTail.exprEnd !== undefined
	) {
		allEdits.push({
			start: returnTail.exprStart,
			end: returnTail.exprStart,
			text: 'return (',
		});
		allEdits.push({
			start: returnTail.exprEnd,
			end: returnTail.exprEnd,
			text: ')',
		});
	}

	// Sort all edits once and slice per range via binary search (O(log E + K))
	// instead of O(E log E) filter+sort per hoisted function.
	if (allEdits.length > 1) {
		let sorted = true;
		let prevStart = allEdits[0].start;
		let prevEnd = allEdits[0].end;
		for (let i = 1; i < allEdits.length; i++) {
			const e = allEdits[i];
			if (e.start < prevStart || (e.start === prevStart && e.end < prevEnd)) {
				sorted = false;
				break;
			}
			prevStart = e.start;
			prevEnd = e.end;
		}
		if (!sorted) {
			allEdits.sort((a, b) => a.start - b.start || a.end - b.end);
		}
	}

	const lowerBoundEdits = (startOffset: number): number => {
		let lo = 0;
		let hi = allEdits.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (allEdits[mid].start < startOffset) {
				lo = mid + 1;
			} else {
				hi = mid;
			}
		}
		return lo;
	};

	const renderRange = (
		rangeStart: number,
		rangeEnd: number,
		skipOuterRemoval = false,
	): string => {
		const chunks: string[] = [];
		let cursor = rangeStart;
		const editCount = allEdits.length;
		for (let idx = lowerBoundEdits(rangeStart); idx < editCount; idx++) {
			const edit = allEdits[idx];
			if (edit.start > rangeEnd) break;
			if (edit.end > rangeEnd) continue;
			if (
				skipOuterRemoval &&
				edit.start === rangeStart &&
				edit.end === rangeEnd &&
				edit.text === ';'
			) {
				continue;
			}
			if (edit.start < cursor) continue;
			if (edit.start > cursor) {
				chunks.push(body.slice(cursor, edit.start));
			}
			if (edit.text.length > 0) {
				chunks.push(edit.text);
			}
			cursor = edit.end;
		}
		if (cursor < rangeEnd) {
			chunks.push(body.slice(cursor, rangeEnd));
		}
		if (chunks.length === 0) return '';
		if (chunks.length === 1) return chunks[0];
		return chunks.join('');
	};

	const hoistedPrefixParts: string[] = [];
	for (let fi = 0; fi < hoistedFunctions.length; fi++) {
		const fn = hoistedFunctions[fi];
		const renderedFn = renderRange(fn.start, fn.end, true);
		hoistedPrefixParts.push(`__vdom_env__.${fn.name}=${renderedFn};`);
	}
	for (let vi = 0; vi < topVarNames.length; vi++) {
		const varName = topVarNames[vi];
		hoistedPrefixParts.push(
			`(${JSON.stringify(varName)} in __vdom_env__||(__vdom_env__.${varName}=void 0));`,
		);
	}

	const directivePrefix = body.slice(0, directiveEndOffset);
	const strictInject =
		!allowSloppy && !topPrologue.hasUseStrict ? "'use strict';\n" : '';
	let hoistPrefix = '';
	if (hoistedPrefixParts.length > 0) {
		for (let hi = 0; hi < hoistedPrefixParts.length; hi++) {
			hoistPrefix += hoistedPrefixParts[hi];
		}
		hoistPrefix += '\n';
	}
	const renderedBody = renderRange(directiveEndOffset, body.length);

	const finalCode = `${strictInject}${directivePrefix}${hoistPrefix}${renderedBody}`;
	return finish({ code: finalCode, prelowered: true });
}

function isTypeofSkipBase(kw: string): boolean {
	switch (kw) {
		case 'typeof':
		case 'void':
		case 'delete':
		case 'new':
		case 'await':
		case 'yield':
		case 'throw':
		case 'return':
		case 'case':
		case 'in':
		case 'instanceof':
		case 'of':
		case 'else':
			return true;
		default:
			return false;
	}
}

function skipBalancedBrackets(tokens: Token[], openIdx: number): number {
	const limit = tokens.length - 1;
	let depth = 0;
	for (let j = openIdx; j < limit; j++) {
		const tok = tokens[j];
		if (tok.kind === TokKind.TemplateHead) {
			depth++;
		} else if (tok.kind === TokKind.TemplateTail) {
			if (depth > 0) depth--;
		} else if (tok.kind === TokKind.Punct) {
			const v = tok.value;
			if (v === '[' || v === '(' || v === '{') {
				depth++;
			} else if (v === ']' || v === ')' || v === '}') {
				depth--;
				if (depth === 0 && v === ']') {
					return j;
				}
				if (depth < 0) return -1;
			}
		}
	}
	return -1;
}

const TYPEOF_DOC_ALL_PRE_RE =
	/(?:\.(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*all\b|['"]all['"])/;

/**
 * Rewrites `typeof <expr>.all` / `typeof <expr>['all']` so fallback backends
 * (`node:vm`, hidden `iframe`, and `with(__scope__)`) still report `'undefined'`
 * when the guest `document` exposes `Number.NaN` for `document.all`.
 */
export function rewriteTypeofDocumentAll(code: string): string {
	if (
		!code.includes('typeof') ||
		!code.includes('all') ||
		!TYPEOF_DOC_ALL_PRE_RE.test(code)
	) {
		return code;
	}
	const { tokens, parenMatches, error } = tokenize(code);
	if (error || tokens.length === 0) {
		return code;
	}
	const edits: TextEdit[] = [];
	const limit = tokens.length - 1;

	for (let i = 0; i < limit; i++) {
		const t = tokens[i];
		if (t.kind !== TokKind.Ident || t.value !== 'typeof') continue;
		if (t.afterDot) continue;
		if (i > 0 && tokens[i - 1].kind === TokKind.Punct) {
			const pv = tokens[i - 1].value;
			if (pv === '.' || pv === '?.') continue;
		}
		const argStart = i + 1;
		if (argStart >= limit) break;
		const first = tokens[argStart];
		if (first.kind === TokKind.Punct && first.value === ':') continue;

		let pos: number;
		if (first.kind === TokKind.Ident) {
			if (isTypeofSkipBase(first.value)) continue;
			pos = argStart + 1;
		} else if (first.kind === TokKind.Punct && first.value === '(') {
			const close = parenMatches.get(argStart);
			if (close === undefined) continue;
			pos = close + 1;
		} else {
			continue;
		}

		while (pos < limit) {
			const p = tokens[pos];
			if (p.kind !== TokKind.Punct) break;
			if (p.value === '.' || p.value === '?.') {
				const next = tokens[pos + 1];
				if (!next) break;
				if (next.kind === TokKind.Ident || next.kind === TokKind.PrivateIdent) {
					pos += 2;
					continue;
				}
				if (
					p.value === '?.' &&
					next.kind === TokKind.Punct &&
					(next.value === '[' || next.value === '(')
				) {
					pos++;
					continue;
				}
				break;
			}
			if (p.value === '[') {
				const closeBracket = skipBalancedBrackets(tokens, pos);
				if (closeBracket < 0) break;
				pos = closeBracket + 1;
				continue;
			}
			if (p.value === '(') {
				const closeParen = parenMatches.get(pos);
				if (closeParen === undefined) break;
				pos = closeParen + 1;
				continue;
			}
			break;
		}

		const argEnd = pos - 1;
		if (argEnd < argStart + 2) continue;
		const after = tokens[pos];
		if (
			after &&
			(after.kind === TokKind.TemplateNoSub ||
				after.kind === TokKind.TemplateHead ||
				(after.kind === TokKind.Punct &&
					(after.value === '++' || after.value === '--')))
		) {
			continue;
		}

		let innerStart = argStart;
		let innerEnd = argEnd;
		while (
			innerStart + 2 <= innerEnd &&
			parenMatches.get(innerStart) === innerEnd
		) {
			innerStart++;
			innerEnd--;
		}
		if (innerEnd < innerStart + 2) continue;

		const lastTok = tokens[innerEnd];
		const prev1 = tokens[innerEnd - 1];
		const prev2 = tokens[innerEnd - 2];
		let memberDotIdx = -1;
		if (
			lastTok.kind === TokKind.Ident &&
			lastTok.value === 'all' &&
			prev1.kind === TokKind.Punct &&
			(prev1.value === '.' || prev1.value === '?.')
		) {
			memberDotIdx = innerEnd - 1;
		} else if (
			innerEnd >= innerStart + 3 &&
			lastTok.kind === TokKind.Punct &&
			lastTok.value === ']' &&
			prev1.kind === TokKind.String &&
			(prev1.value === "'all'" || prev1.value === '"all"') &&
			prev2.kind === TokKind.Punct &&
			prev2.value === '['
		) {
			const maybeOpt = tokens[innerEnd - 3];
			memberDotIdx =
				maybeOpt.kind === TokKind.Punct && maybeOpt.value === '?.'
					? innerEnd - 3
					: innerEnd - 2;
		}
		if (memberDotIdx <= innerStart) continue;

		// Verify `[innerStart..memberDotIdx)` is a single member/optional chain
		// and does not start with an unwrappable base (`super`, `import.meta`) or
		// contain lower-precedence operators such as `=`, `&&`, `||`, `?`, or `,`.
		const baseTok = tokens[innerStart];
		let walkPos = -1;
		if (baseTok.kind === TokKind.Ident) {
			if (
				baseTok.value === 'super' ||
				baseTok.value === 'import' ||
				isTypeofSkipBase(baseTok.value)
			) {
				continue;
			}
			walkPos = innerStart + 1;
		} else if (baseTok.kind === TokKind.Punct && baseTok.value === '(') {
			const close = parenMatches.get(innerStart);
			if (close !== undefined && close < memberDotIdx) {
				walkPos = close + 1;
			}
		} else if (baseTok.kind === TokKind.Punct && baseTok.value === '[') {
			const closeBracket = skipBalancedBrackets(tokens, innerStart);
			if (closeBracket >= 0 && closeBracket < memberDotIdx) {
				walkPos = closeBracket + 1;
			}
		}
		if (walkPos < 0) continue;
		while (walkPos < memberDotIdx) {
			const p = tokens[walkPos];
			if (p.kind !== TokKind.Punct) break;
			if (p.value === '.' || p.value === '?.') {
				const next = tokens[walkPos + 1];
				if (!next) break;
				if (next.kind === TokKind.Ident || next.kind === TokKind.PrivateIdent) {
					walkPos += 2;
					continue;
				}
				if (
					p.value === '?.' &&
					next.kind === TokKind.Punct &&
					(next.value === '[' || next.value === '(')
				) {
					walkPos++;
					continue;
				}
				break;
			}
			if (p.value === '[') {
				const closeBracket = skipBalancedBrackets(tokens, walkPos);
				if (closeBracket < 0) break;
				walkPos = closeBracket + 1;
				continue;
			}
			if (p.value === '(') {
				const closeParen = parenMatches.get(walkPos);
				if (closeParen === undefined) break;
				walkPos = closeParen + 1;
				continue;
			}
			break;
		}
		if (walkPos !== memberDotIdx) continue;

		let hasOptional = false;
		for (let k = innerStart; k <= memberDotIdx; k++) {
			if (tokens[k].kind === TokKind.Punct && tokens[k].value === '?.') {
				hasOptional = true;
				break;
			}
		}

		const prefix = hasOptional
			? '((__a=>__a==null||__a===globalThis.document?void 0:__a.all)('
			: '((__a=>__a===globalThis.document?void 0:__a.all)(';
		edits.push({
			start: t.end,
			end: tokens[innerStart].start,
			text: prefix,
		});
		edits.push({
			start: tokens[memberDotIdx - 1].end,
			end: tokens[argEnd].end,
			text: '))',
		});
	}

	const editLen = edits.length;
	if (editLen === 0) return code;
	if (editLen === 1) {
		const edit = edits[0];
		return (
			code.slice(0, edit.start) +
			edit.text +
			(edit.end < code.length ? code.slice(edit.end) : '')
		);
	}
	let sorted = true;
	let prevStart = edits[0].start;
	let prevEnd = edits[0].end;
	for (let i = 1; i < editLen; i++) {
		const e = edits[i];
		if (e.start < prevStart || (e.start === prevStart && e.end < prevEnd)) {
			sorted = false;
			break;
		}
		prevStart = e.start;
		prevEnd = e.end;
	}
	if (!sorted) edits.sort((a, b) => a.start - b.start || a.end - b.end);
	let out = '';
	let cursor = 0;
	for (let k = 0; k < editLen; k++) {
		const edit = edits[k];
		if (edit.start < cursor) continue;
		if (edit.start > cursor) out += code.slice(cursor, edit.start);
		out += edit.text;
		cursor = edit.end;
	}
	if (cursor < code.length) out += code.slice(cursor);
	return out;
}
