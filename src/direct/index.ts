// No-Service-Worker direct frame loader for instant ad and embed rendering.
// Routes HTML, JS, CSS, image, media, XHR, fetch, sendBeacon, srcdoc, and
// nested SafeFrame traffic over any ProxyTransport with zero SW registration,
// zero SW IPC, in-flight request & rewrite coalescing, pooled off-main-thread
// WASM rewriting, and built-in DOM obfuscation.

import type {
	ProxyTransport,
	RawHeaders,
} from '@mercuryworkshop/proxy-transports';
import {
	obfuscateAttrName,
	obfuscateClassList,
	obfuscateCSS,
	obfuscateHTMLTags,
	obfuscateId,
} from '../domObfuscate';
import type { JsRewriter, ModuleSource } from '../rewriter/index';
import {
	HolyWispTransport,
	type HolyWispTransportOptions,
} from '../transport/holywisp';
import { fastCanonicalOrigin } from '../urlShape';
import {
	buildBrowserIdentityHeaders,
	decodeDomSnapshotPayload,
	EdgeBundleClient,
	PB_ENTRY_TYPE,
} from '../vdom/EdgeBundleClient';
import {
	createShadowFrame,
	type ShadowFrame,
	type ShadowFrameOptions,
} from '../vdom/ShadowFrame';
import type { VdomResourceRequestInit } from '../vdom/vdomWorker';
import type {
	HostDocumentLike,
	HostElementLike,
	HostInteractEvent,
} from '../vdom/ViewportHost';
import { compileModule, compileModuleSync } from '../wasm/module';
import type { DirectLocation } from './access';
import {
	ATTR_FRAME_SRC,
	ATTR_FRAME_SRCDOC,
	ATTR_IMG_SRC,
	ATTR_LINK_HREF,
	ATTR_MEDIA_SRC,
	ATTR_POSTER,
	ATTR_RAW_NAME,
	ATTR_SCRIPT_INLINE,
	ATTR_SCRIPT_MODULE,
	ATTR_SCRIPT_SRC,
	ATTR_SRCSET,
	ATTR_SVG_IMAGE,
	httpOriginOf,
	isJsMimeType,
	isListIdrefAttr,
	isObfuscatedNameTag,
	isSafeFramePayload,
	isSingleIdrefAttr,
	isSvgUrlAttr,
	resolveMaybe,
	shortSafeFrameToken,
	transformSvgUrlAttr,
} from './attrs';
import {
	DirectCache,
	parseCacheControl,
	type CachedResponse,
	type DirectCacheStats,
} from './cache';
import { DirectCookieJar } from './cookieJar';
import {
	createDirectRewriteWorker,
	createDirectSyncRewriter,
	type AsyncRewriter,
	type SyncRewriter,
} from './rewriteWorker';
import {
	installDirectShim,
	type DirectErrorEvent,
	type DirectFrameHandle,
	type DirectFrameInitContext,
	type DirectHostBridge,
} from './shim';

export type { DirectCacheStats } from './cache';
export type {
	DirectErrorEvent,
	DirectFrameHandle,
	DirectFrameInitContext,
} from './shim';

export interface DirectRequestInfo {
	url: string;
	method: string;
	status: number;
	cached: boolean;
	ms: number;
}

export interface DirectLoaderOptions {
	/** Active ProxyTransport (Epoxy / Libcurl / HolyWisp / RemoteTransport). Omit when passing `wisp`. */
	transport?: ProxyTransport;
	/** Built-in Wisp endpoint URL; creates a managed HolyWispTransport when `transport` is omitted. */
	wisp?: string;
	/** Additional options forwarded to HolyWispTransport when `wisp` is used. */
	wispOptions?: Omit<HolyWispTransportOptions, 'wisp'>;
	/** Optional core.wasm source (Module, BufferSource, URL, Response) for JS rewriting */
	wasm?: ModuleSource;
	/** Optional pre-created JsRewriter instance (overrides `wasm`) */
	rewriter?: JsRewriter;
	/** Run async script rewrites off the main thread in a Blob Web Worker pool when available (default: true) */
	workerRewriter?: boolean;
	/** Optional custom async JS rewriter (overrides built-in workerRewriter for async fetches) */
	asyncRewrite?: (
		code: string,
		url: string,
		isModule?: boolean,
	) => Promise<string>;
	/** Obfuscate DOM id/class/name/data-* and CSS selectors (default: true) */
	obfuscateDom?: boolean;
	/** Custom global helper property name inside direct frames (default: `$s$d`) */
	apiName?: string;
	/** Max in-memory response + rewritten-JS cache size in bytes (default: 32 MiB) */
	cacheMaxBytes?: number;
	/** Optional host bridge global name exposed inside mounted frames */
	frameBridge?: string;
	/** Callback invoked when a mounted frame calls `window[frameBridge](payload)` */
	onFrameMessage?: (data: unknown, frame: DirectFrame) => void;
	/** Callback invoked when a frame calls `window.open()` or clicks a `_blank`/`_top` link */
	onOpen?: (url: string, target?: string, features?: string) => void;
	/** Callback invoked before navigating a frame; return `false` to cancel */
	onNavigate?: (url: string, frame: DirectFrame) => boolean | void;
	/** Synchronous callback invoked on every top/child direct window before markup executes */
	onFrameInit?: (win: Window, ctx: DirectFrameInitContext) => void;
	/** Telemetry callback invoked on each upstream or cached request */
	onRequest?: (info: DirectRequestInfo) => void;
	/** Error callback invoked on fetch, rewrite, script, or mount errors */
	onError?: (err: DirectErrorEvent) => void;
	/** Custom headers merged onto every upstream request (e.g. `X-Real-IP`, `User-Agent`) */
	defaultHeaders?: Record<string, string>;
	/** Optional `/_pb` endpoint for 1-RTT pre-bundled HTML + creative image fetching */
	edgeBundleEndpoint?: string;
	/** Set `false` to disable `/_pb` 1-RTT pre-bundling on remote `mountShadow` URLs (default: true when same-origin HTTP(S) `/_pb` exists) */
	useEdgeBundle?: boolean;
}

export interface DirectLoaderSyncOptions extends Omit<
	DirectLoaderOptions,
	'wasm'
> {
	wasm?: BufferSource | WebAssembly.Module;
}

export interface DirectMountOptions {
	/** Optional initial HTML string (skips initial upstream HTML fetch if already available) */
	html?: string;
	/** Optional Referer header for the initial navigation */
	referrer?: string;
	/** Pre-fetch and inline external `<script src>` / `<link rel="stylesheet">` in parallel (default: true) */
	preload?: boolean;
	/** Override `/_pb` endpoint for this mount */
	edgeBundleEndpoint?: string;
	/** Set `false` to bypass `/_pb` 1-RTT bundling for this mount */
	useEdgeBundle?: boolean;
}

export interface DirectMountTiming {
	htmlFetchMs: number;
	preloadMs: number;
	rewriteMs: number;
	mountMs: number;
	totalMs: number;
}

export interface DirectFrame extends DirectFrameHandle {
	timing: DirectMountTiming;
	navigate(
		url: string,
		options?: DirectMountOptions,
	): Promise<DirectMountTiming>;
}

export interface DirectShadowMountOptions extends DirectMountOptions {
	/** Optional custom document implementation for headless/Node hosts. */
	hostDocument?: HostDocumentLike;
	/** Optional URL of the compiled `vdomWorker.js` bundle for real Web Workers. */
	workerUrl?: string;
	/** Force in-process VdomWorkerRuntime instead of spawning a Web Worker. */
	inProcess?: boolean;
	/** Worker isolation policy (default: `'ad'` for dedicated isolated ad worker). */
	isolation?: 'site' | 'ad';
	/** Optional host bridge global name exposed inside the shadow frame (defaults to DirectLoader's `frameBridge`). */
	frameBridge?: string;
	/** Callback invoked when the shadow frame calls `window[frameBridge](payload)` or `window.top.postMessage(payload, '*')` (defaults to DirectLoader's `onFrameMessage`). */
	onFrameMessage?: (data: unknown, frame: DirectShadowFrame) => void;
	/** Callback invoked when the shadow frame calls `window.open()` or clicks a `_blank` link (defaults to DirectLoader's `onOpen`). */
	onOpen?: (url: string, target?: string, features?: string) => void;
	/** Called when a clamped UI interaction hits the closed ShadowRoot boundary. */
	onHostInteract?: (event: HostInteractEvent) => void;
	/** Called before navigating the shadow frame (e.g. `<a href>` click or `<form>` submit); return `false` to cancel. */
	onNavigate?: (
		url: string,
		info?: { method?: string; tabId?: string },
	) => boolean | void;
	/** Optional URL resolver for relative CSS `url(...)` references (defaults to resolving against the current URL). */
	resolveUrl?: (rawUrl: string, baseUrl?: string) => string;
}

export interface DirectShadowFrame {
	readonly container: HostElementLike;
	readonly shadowFrame: ShadowFrame;
	readonly url: string;
	timing: DirectMountTiming;
	postMessage(data: unknown, targetOrigin?: string): void;
	navigate(
		url: string,
		options?: DirectShadowMountOptions,
	): Promise<DirectMountTiming>;
	destroy(): void;
}

export interface DirectLoader {
	/** Mount a remote URL directly into `iframe` with zero Service Worker */
	mount(
		iframe: HTMLIFrameElement,
		url: string,
		options?: DirectMountOptions,
	): Promise<DirectFrame>;
	/**
	 * Mount a remote URL directly into a closed ShadowRoot on `container`
	 * with zero Service Worker and zero `<iframe>` elements. Works seamlessly
	 * on host pages, inside `<stomp-viewport>` overlays, and inside proxied
	 * ad-replacement slots (`slot.ensureShadowHost()`).
	 */
	mountShadow(
		container: HostElementLike,
		url: string,
		options?: DirectShadowMountOptions,
	): Promise<DirectShadowFrame>;
	/** Warm the cache by pre-fetching (and rewriting if JS) one or more URLs */
	prefetch(urls: string[], kind?: 'script' | 'style' | 'raw'): Promise<void>;
	/** Clear the in-memory response/script/blob cache and cookie jar */
	clearCache(): void;
	/** Current cache and coalescing statistics */
	stats(): DirectCacheStats;
	/** Dispose the loader, revoke blob URLs, and release WASM/worker resources */
	dispose(): void;
}

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();
const MAX_REDIRECTS = 20;
const MAX_CSS_PREFETCH_URLS = 24;
const MAX_IMPORT_DEPTH = 4;
const isRedirectCode = (status: number): boolean =>
	status === 301 ||
	status === 302 ||
	status === 303 ||
	status === 307 ||
	status === 308;
const isOriginMethod = (method: string): boolean =>
	method === 'POST' ||
	method === 'PUT' ||
	method === 'PATCH' ||
	method === 'DELETE';
const isMediaTag = (tag: string): boolean =>
	tag === 'video' || tag === 'audio' || tag === 'source';

// Single-pass HTML token alternation: skips HTML comments first, consumes
// <script>...</script> and <style>...</style> as atomic tokens (including
// whitespace before `>`), and skips `>` inside quoted attribute values (e.g.
// `<iframe srcdoc="<script>">`).
const RE_HTML_TOKEN =
	/<!--(?:>|->|[\s\S]*?(?:--!?>|$))|<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/script\s*>|<style\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/style\s*>|<link\b((?:[^>"']|"[^"]*"|'[^']*')*)>|<([a-z][a-z0-9:-]*)(\s(?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/gi;
const RE_PRELOAD_TOKEN =
	/<!--(?:>|->|[\s\S]*?(?:--!?>|$))|<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>[\s\S]*?<\/script\s*>|<link\b((?:[^>"']|"[^"]*"|'[^']*')*)>|<style\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/style\s*>|\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
const RE_ATTR =
	/\s+([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
const RE_CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)/gi;
const RE_CSS_IMPORT =
	/@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)|"([^"]*)"|'([^']*)')([^;]*);/gi;

const HAS_OWN = Object.prototype.hasOwnProperty;

function hasOwnKey(obj: Record<string, unknown>): boolean {
	for (const k in obj) {
		if (HAS_OWN.call(obj, k)) return true;
	}
	return false;
}

function normalizeScriptType(raw: string | null): string {
	if (!raw) return '';
	switch (raw) {
		case 'module':
		case 'text/javascript':
		case 'application/javascript':
		case 'application/json':
		case 'application/ld+json':
		case 'importmap':
		case 'text/plain':
		case 'text/template':
			return raw;
	}
	const semi = raw.indexOf(';');
	return (semi === -1 ? raw : raw.slice(0, semi)).trim().toLowerCase();
}

function hasAsciiTokenCI(haystack: string, needleLower: string): boolean {
	const nLen = needleLower.length;
	const limit = haystack.length - nLen;
	if (limit < 0) return false;
	const first = needleLower.charCodeAt(0);
	for (let i = 0; i <= limit; i++) {
		let c = haystack.charCodeAt(i);
		if (c >= 65 && c <= 90) c += 32;
		if (c !== first) continue;
		let j = 1;
		for (; j < nLen; j++) {
			let ch = haystack.charCodeAt(i + j);
			if (ch >= 65 && ch <= 90) ch += 32;
			if (ch !== needleLower.charCodeAt(j)) break;
		}
		if (j === nLen) return true;
	}
	return false;
}

function lowerHeaderKey(k: string): string {
	switch (k) {
		case 'Accept':
		case 'accept':
			return 'accept';
		case 'Accept-Encoding':
		case 'accept-encoding':
			return 'accept-encoding';
		case 'Accept-Language':
		case 'accept-language':
			return 'accept-language';
		case 'Access-Control-Allow-Origin':
		case 'access-control-allow-origin':
			return 'access-control-allow-origin';
		case 'Authorization':
		case 'authorization':
			return 'authorization';
		case 'Cache-Control':
		case 'cache-control':
			return 'cache-control';
		case 'Content-Encoding':
		case 'content-encoding':
			return 'content-encoding';
		case 'Content-Length':
		case 'content-length':
			return 'content-length';
		case 'Content-Security-Policy':
		case 'content-security-policy':
			return 'content-security-policy';
		case 'Content-Type':
		case 'content-type':
			return 'content-type';
		case 'Cookie':
		case 'cookie':
			return 'cookie';
		case 'Date':
		case 'date':
			return 'date';
		case 'ETag':
		case 'etag':
			return 'etag';
		case 'Expires':
		case 'expires':
			return 'expires';
		case 'Host':
		case 'host':
			return 'host';
		case 'Last-Modified':
		case 'last-modified':
			return 'last-modified';
		case 'Location':
		case 'location':
			return 'location';
		case 'Origin':
		case 'origin':
			return 'origin';
		case 'Referer':
		case 'referer':
			return 'referer';
		case 'Server':
		case 'server':
			return 'server';
		case 'Set-Cookie':
		case 'set-cookie':
			return 'set-cookie';
		case 'User-Agent':
		case 'user-agent':
			return 'user-agent';
		case 'Vary':
		case 'vary':
			return 'vary';
		case 'X-Requested-With':
		case 'x-requested-with':
			return 'x-requested-with';
		default:
			return k.toLowerCase();
	}
}

function isBlockedHttpEquiv(raw: string): boolean {
	const len = raw.length;
	if (len < 7) return false;
	if (
		raw === 'refresh' ||
		raw === 'content-security-policy' ||
		raw === 'content-security-policy-report-only'
	) {
		return true;
	}
	let start = 0;
	while (start < len) {
		const c = raw.charCodeAt(start);
		if (c === 32 || (c >= 9 && c <= 13)) start++;
		else if (c > 127) {
			const eq = raw.trim().toLowerCase();
			return (
				eq === 'refresh' ||
				eq === 'content-security-policy' ||
				eq === 'content-security-policy-report-only'
			);
		} else break;
	}
	let end = len;
	while (end > start) {
		const c = raw.charCodeAt(end - 1);
		if (c === 32 || (c >= 9 && c <= 13)) end--;
		else if (c > 127) {
			const eq = raw.trim().toLowerCase();
			return (
				eq === 'refresh' ||
				eq === 'content-security-policy' ||
				eq === 'content-security-policy-report-only'
			);
		} else break;
	}
	const tLen = end - start;
	if (tLen !== 7 && tLen !== 23 && tLen !== 35) return false;
	const eq = (
		start === 0 && end === len ? raw : raw.slice(start, end)
	).toLowerCase();
	return (
		eq === 'refresh' ||
		eq === 'content-security-policy' ||
		eq === 'content-security-policy-report-only'
	);
}

function extractTagAttr(attrs: string, targetLower: string): string | null {
	if (
		attrs.length < targetLower.length + 2 ||
		attrs.indexOf('=') === -1 ||
		!hasAsciiTokenCI(attrs, targetLower)
	) {
		return null;
	}
	RE_ATTR.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = RE_ATTR.exec(attrs)) !== null) {
		const name = m[1]!;
		if (
			name.length === targetLower.length &&
			(name === targetLower || name.toLowerCase() === targetLower)
		) {
			return unescapeAttrVal(m[2] ?? m[3] ?? m[4] ?? '');
		}
	}
	return null;
}

function stripTagAttr(attrs: string, targetLower: string): string {
	if (
		attrs.length < targetLower.length + 2 ||
		attrs.indexOf('=') === -1 ||
		!hasAsciiTokenCI(attrs, targetLower)
	) {
		return attrs;
	}
	RE_ATTR.lastIndex = 0;
	let out = '';
	let last = 0;
	let m: RegExpExecArray | null;
	const targetLen = targetLower.length;
	while ((m = RE_ATTR.exec(attrs)) !== null) {
		const name = m[1];
		if (
			name.length === targetLen &&
			(name === targetLower || name.toLowerCase() === targetLower)
		) {
			out += attrs.slice(last, m.index);
			last = m.index + m[0].length;
		}
	}
	return last === 0 ? attrs : out + attrs.slice(last);
}

const HEX_LUT: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX_LUT[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;

function mintDirectKey(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	let hex = '';
	for (let i = 0; i < 16; i++) hex += HEX_LUT[bytes[i]!];
	return hex;
}

function escapeAttrVal(v: string): string {
	if (!v.includes('&') && !v.includes('"') && !v.includes("'")) return v;
	let out = '';
	let last = 0;
	const len = v.length;
	for (let i = 0; i < len; i++) {
		const c = v.charCodeAt(i);
		let rep: string;
		if (c === 38) rep = '&amp;';
		else if (c === 34) rep = '&quot;';
		else if (c === 39) rep = '&#39;';
		else continue;
		out += v.slice(last, i) + rep;
		last = i + 1;
	}
	return last === 0 ? v : out + v.slice(last);
}

function isJavascriptScheme(s: string): boolean {
	return (
		s.length >= 11 &&
		s.charCodeAt(10) === 58 &&
		(s.charCodeAt(0) | 32) === 106 &&
		(s.charCodeAt(1) | 32) === 97 &&
		(s.charCodeAt(2) | 32) === 118 &&
		(s.charCodeAt(3) | 32) === 97 &&
		(s.charCodeAt(4) | 32) === 115 &&
		(s.charCodeAt(5) | 32) === 99 &&
		(s.charCodeAt(6) | 32) === 114 &&
		(s.charCodeAt(7) | 32) === 105 &&
		(s.charCodeAt(8) | 32) === 112 &&
		(s.charCodeAt(9) | 32) === 116
	);
}

function isAboutBlank(s: string): boolean {
	return (
		s.length === 11 &&
		s.charCodeAt(5) === 58 &&
		(s.charCodeAt(0) | 32) === 97 &&
		(s.charCodeAt(1) | 32) === 98 &&
		(s.charCodeAt(2) | 32) === 111 &&
		(s.charCodeAt(3) | 32) === 117 &&
		(s.charCodeAt(4) | 32) === 116 &&
		(s.charCodeAt(6) | 32) === 98 &&
		(s.charCodeAt(7) | 32) === 108 &&
		(s.charCodeAt(8) | 32) === 97 &&
		(s.charCodeAt(9) | 32) === 110 &&
		(s.charCodeAt(10) | 32) === 107
	);
}

function unescapeAttrVal(v: string): string {
	let amp = v.indexOf('&');
	if (amp === -1) return v;
	const len = v.length;
	let out = '';
	let last = 0;
	while (amp !== -1) {
		const semi = v.indexOf(';', amp + 1);
		if (semi === -1) break;
		const span = semi - amp;
		let rep = '';
		if (span === 3) {
			const c1 = v.charCodeAt(amp + 1);
			const c2 = v.charCodeAt(amp + 2);
			if (c1 === 108 && c2 === 116) rep = '<';
			else if (c1 === 103 && c2 === 116) rep = '>';
		} else if (span === 4) {
			const c1 = v.charCodeAt(amp + 1);
			if (
				c1 === 97 &&
				v.charCodeAt(amp + 2) === 109 &&
				v.charCodeAt(amp + 3) === 112
			) {
				rep = '&';
			} else if (
				c1 === 35 &&
				v.charCodeAt(amp + 2) === 51 &&
				v.charCodeAt(amp + 3) === 57
			) {
				rep = "'";
			}
		} else if (
			span === 5 &&
			v.charCodeAt(amp + 1) === 113 &&
			v.charCodeAt(amp + 2) === 117 &&
			v.charCodeAt(amp + 3) === 111 &&
			v.charCodeAt(amp + 4) === 116
		) {
			rep = '"';
		}
		if (rep) {
			out += v.slice(last, amp) + rep;
			last = semi + 1;
			amp = last < len ? v.indexOf('&', last) : -1;
		} else {
			amp = v.indexOf('&', amp + 1);
		}
	}
	return last === 0 ? v : out + v.slice(last);
}

const EMPTY_BYTES = new Uint8Array(0);

function encodeAsciiOrUtf8(text: string): Uint8Array {
	const len = text.length;
	if (len === 0) return EMPTY_BYTES;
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

async function readStreamToBytes(
	body:
		| ReadableStream<Uint8Array>
		| Uint8Array
		| ArrayBuffer
		| Blob
		| string
		| null
		| undefined,
): Promise<Uint8Array> {
	if (!body) return EMPTY_BYTES;
	if (body instanceof Uint8Array) return body;
	if (body instanceof ArrayBuffer) return new Uint8Array(body);
	if (typeof body === 'string') return encodeAsciiOrUtf8(body);
	if ('arrayBuffer' in body) {
		return new Uint8Array(await body.arrayBuffer());
	}
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value && value.byteLength) {
				chunks.push(value);
				total += value.byteLength;
			}
		}
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// already released or stream closed
		}
	}
	if (chunks.length === 1) return chunks[0]!;
	const out = new Uint8Array(total);
	let offset = 0;
	for (let i = 0; i < chunks.length; i++) {
		const c = chunks[i]!;
		out.set(c, offset);
		offset += c.byteLength;
	}
	return out;
}

function normalizeHeaders(
	raw: RawHeaders | Record<string, string | string[]>,
): { headers: Record<string, string>; setCookies: string[] } {
	const headers: Record<string, string> = Object.create(null);
	const setCookies: string[] = [];
	if (Array.isArray(raw)) {
		for (let i = 0; i < raw.length; i++) {
			const pair = raw[i]!;
			const lower = lowerHeaderKey(pair[0]);
			const val = pair[1];
			if (lower === 'set-cookie') {
				setCookies.push(val);
			} else if (headers[lower] !== undefined) {
				headers[lower] += `, ${val}`;
			} else {
				headers[lower] = val;
			}
		}
		return { headers, setCookies };
	}
	const rec = raw as Record<string, string | string[]>;
	for (const k in rec) {
		if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
		const val = rec[k];
		if (val === undefined) continue;
		const lower = lowerHeaderKey(k);
		if (lower === 'set-cookie') {
			if (Array.isArray(val)) {
				for (let i = 0; i < val.length; i++) setCookies.push(val[i]!);
			} else {
				setCookies.push(val);
			}
			continue;
		}
		let joined: string;
		if (Array.isArray(val)) {
			const vLen = val.length;
			if (vLen === 0) {
				joined = '';
			} else if (vLen === 1) {
				joined = val[0]!;
			} else {
				joined = val[0]!;
				for (let i = 1; i < vLen; i++) joined += `, ${val[i]!}`;
			}
		} else {
			joined = val;
		}
		headers[lower] = joined;
	}
	return { headers, setCookies };
}

function escapeScriptClose(js: string): string {
	let idx = js.indexOf('</');
	if (idx === -1) return js;
	const len = js.length;
	let out = '';
	let last = 0;
	while (idx !== -1 && idx + 8 <= len) {
		if (
			(js.charCodeAt(idx + 2) | 32) === 115 &&
			(js.charCodeAt(idx + 3) | 32) === 99 &&
			(js.charCodeAt(idx + 4) | 32) === 114 &&
			(js.charCodeAt(idx + 5) | 32) === 105 &&
			(js.charCodeAt(idx + 6) | 32) === 112 &&
			(js.charCodeAt(idx + 7) | 32) === 116
		) {
			out += js.slice(last, idx) + '<\\/';
			last = idx + 2;
			idx = js.indexOf('</', idx + 8);
		} else {
			idx = js.indexOf('</', idx + 2);
		}
	}
	return last === 0 ? js : out + js.slice(last);
}

function collectCssUrls(css: string, baseUrl: string): string[] {
	if (!css.includes('url(') && !css.includes('URL(')) return [];
	const urls: string[] = [];
	const seen = new Set<string>();
	RE_CSS_URL.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = RE_CSS_URL.exec(css)) !== null) {
		const raw = m[1] ?? m[2] ?? m[3] ?? '';
		const resolved = resolveMaybe(raw, baseUrl);
		if (resolved && !seen.has(resolved)) {
			seen.add(resolved);
			urls.push(resolved);
			if (urls.length >= MAX_CSS_PREFETCH_URLS) break;
		}
	}
	return urls;
}

function replaceCssUrlsSafe(
	css: string,
	baseUrl: string,
	resolvedBlobs?: Map<string, string>,
	cacheLookup?: (url: string) => string | undefined,
	missingOut?: string[],
): string {
	if (!css.includes('url(') && !css.includes('URL(')) return css;
	return css.replace(
		RE_CSS_URL,
		(
			full,
			dq: string | undefined,
			sq: string | undefined,
			uq: string | undefined,
		) => {
			const raw = dq ?? sq ?? uq ?? '';
			const resolved = resolveMaybe(raw, baseUrl);
			if (!resolved) return full;
			const blob = resolvedBlobs?.get(resolved) ?? cacheLookup?.(resolved);
			if (blob) return `url("${blob}")`;
			if (missingOut && !missingOut.includes(resolved)) {
				missingOut.push(resolved);
			}
			// Never leak raw external https:// URLs on cache miss: emit inert data:,
			// so the browser does not bypass Wisp while async blob fetch completes.
			return 'url("data:,")';
		},
	);
}

const STYLESHEET_WORD_RE = /\bstylesheet\b/;
const DROP_LINK_REL_RE =
	/\b(?:preload|prefetch|preconnect|dns-prefetch|modulepreload|compression-dictionary)\b/;

const WARM_ATTR_TYPE_RE =
	/(?:^|\s)type\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const WARM_ATTR_SRC_RE = /(?:^|\s)src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const WARM_ATTR_REL_RE = /(?:^|\s)rel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const STYLESHEET_RE = /stylesheet/i;
const WARM_ATTR_HREF_RE =
	/(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const WARM_ATTR_DATA_SRC_RE =
	/(?:^|\s)data-src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const WARM_ATTR_DATA_LAZY_SRC_RE =
	/(?:^|\s)data-lazy-src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;

function warmAttrVal(attrs: string, re: RegExp): string | null {
	const m = re.exec(attrs);
	return m ? (m[1] ?? m[2] ?? m[3] ?? '').trim() : null;
}

class DirectLoaderImpl implements DirectLoader {
	private transport: ProxyTransport;
	private externalRewriter: JsRewriter | null;
	private syncRewriter: SyncRewriter | null;
	private asyncWorker: AsyncRewriter | null;
	private customAsyncRewrite?: (
		code: string,
		url: string,
		isModule?: boolean,
	) => Promise<string>;
	private cache: DirectCache;
	private cookies = new DirectCookieJar();
	private inflightScripts = new Map<string, Promise<string>>();
	private inflightStyles = new Map<string, Promise<string>>();
	private moduleBlobUrls = new Map<string, string>();
	private inflightModuleBlobs = new Map<string, Promise<string>>();
	private apiName: string;
	private obfuscateKey: string | null;
	private frameBridge?: string;
	private onFrameMessage?: (data: unknown, frame: DirectFrame) => void;
	private onOpen?: (url: string, target?: string, features?: string) => void;
	private onNavigate?: (url: string, frame: DirectFrame) => boolean | void;
	private onFrameInit?: (win: Window, ctx: DirectFrameInitContext) => void;
	private onRequest?: (info: DirectRequestInfo) => void;
	private onError?: (err: DirectErrorEvent) => void;
	private defaultHeaders: Record<string, string>;
	private edgeBundleEndpoint?: string;
	private useEdgeBundle: boolean;
	private edgeBundleClient: EdgeBundleClient | null = null;
	private windowOrigins = new WeakMap<Window, string>();
	private windowLocations = new WeakMap<Window, DirectLocation>();
	private windowEvals = new WeakMap<Window, (code: unknown) => unknown>();
	private rawIframeNames = new WeakMap<HTMLIFrameElement, string>();
	private frameGenerations = new WeakMap<HTMLIFrameElement, number>();
	private ownedTransport: HolyWispTransport | null = null;
	private bridge: DirectHostBridge;

	constructor(
		options: DirectLoaderOptions,
		externalRewriter: JsRewriter | null,
		syncRewriter: SyncRewriter | null,
		asyncWorker: AsyncRewriter | null,
	) {
		if (options.transport) {
			this.transport = options.transport;
		} else if (options.wisp) {
			const managed = new HolyWispTransport({
				...(options.wispOptions ?? {}),
				wisp: options.wisp,
			});
			this.ownedTransport = managed;
			this.transport = managed;
		} else {
			throw new TypeError('DirectLoader requires either `transport` or `wisp`');
		}
		this.externalRewriter = externalRewriter;
		this.syncRewriter = syncRewriter;
		this.asyncWorker = asyncWorker;
		this.customAsyncRewrite = options.asyncRewrite;
		this.apiName = options.apiName || '$s$d';
		this.obfuscateKey = options.obfuscateDom === false ? null : mintDirectKey();
		this.frameBridge = options.frameBridge;
		this.onFrameMessage = options.onFrameMessage;
		this.onOpen = options.onOpen;
		this.onNavigate = options.onNavigate;
		this.onFrameInit = options.onFrameInit;
		this.onRequest = options.onRequest;
		this.onError = options.onError;
		const mergedDefaultHeaders: Record<string, string> = {};
		const seenDefaultKeys = new Set<string>();
		const defaults = options.defaultHeaders;
		if (defaults) {
			for (const k in defaults) {
				if (!Object.prototype.hasOwnProperty.call(defaults, k)) continue;
				mergedDefaultHeaders[k] = defaults[k];
				seenDefaultKeys.add(lowerHeaderKey(k));
			}
		}
		for (const [k, v] of buildBrowserIdentityHeaders({
			includeInternalViewport: false,
		})) {
			const lk = lowerHeaderKey(k);
			if (!seenDefaultKeys.has(lk)) {
				mergedDefaultHeaders[k] = v;
				seenDefaultKeys.add(lk);
			}
		}
		this.defaultHeaders = mergedDefaultHeaders;
		this.edgeBundleEndpoint = options.edgeBundleEndpoint;
		this.useEdgeBundle = options.useEdgeBundle !== false;
		this.cache = new DirectCache(options.cacheMaxBytes);

		this.bridge = {
			apiName: this.apiName,
			obfuscateKey: this.obfuscateKey,
			frameBridge: this.frameBridge,
			onFrameMessage: this.onFrameMessage
				? (data, handle) => this.onFrameMessage?.(data, handle as DirectFrame)
				: undefined,
			onOpen: this.onOpen,
			onNavigate: this.onNavigate
				? (url, handle) => this.onNavigate?.(url, handle as DirectFrame)
				: undefined,
			onFrameInit: this.onFrameInit,
			onError: this.onError,
			windowOrigins: this.windowOrigins,
			windowLocations: this.windowLocations,
			windowEvals: this.windowEvals,
			rawIframeNames: this.rawIframeNames,
			fetchRaw: (url, init) => this.fetchRaw(url, init),
			fetchScript: (url, isModule, signal) =>
				this.fetchScript(url, isModule, signal),
			fetchScriptBlobUrl: (url, isModule, signal) =>
				this.fetchScriptBlobUrl(url, isModule, signal),
			fetchStylesheet: (url, signal) => this.fetchStylesheet(url, signal),
			fetchBlobUrl: (url, signal) => this.fetchBlobUrl(url, signal),
			rewriteScript: (code, url, isModule) =>
				this.rewriteScript(code, url, isModule),
			rewriteCss: (css, baseUrl) => this.rewriteCss(css, baseUrl),
			rewriteCssWithPending: (css, baseUrl) =>
				this.rewriteCssWithPending(css, baseUrl),
			rewriteInlineStyle: (val, baseUrl) =>
				this.rewriteInlineStyle(val, baseUrl),
			rewriteHtmlFragment: (
				html,
				baseUrl,
				deferTrailingInline,
				deferAllInline,
			) =>
				this.rewriteHtmlSync(
					html,
					baseUrl,
					undefined,
					undefined,
					undefined,
					deferTrailingInline,
					deferAllInline,
				),
			getCookie: (url) => this.cookies.getHeader(url, true),
			setCookie: (url, value) => this.cookies.setFromHeader(url, value, true),
			mountChild: async (iframe, url, topWin, parentFrame, signal) => {
				if (signal.aborted) return;
				await this.mountInternal(iframe, url, parentFrame, signal, topWin);
			},
			mountSrcdocChild: async (
				iframe,
				html,
				baseUrl,
				topWin,
				parentFrame,
				signal,
			) => {
				if (signal.aborted) return;
				await this.mountInternal(
					iframe,
					baseUrl.href,
					parentFrame,
					signal,
					topWin,
					{ html, referrer: baseUrl.href },
				);
			},
			installBlankChild: (iframe, parentUrl, topWin, parentFrame, signal) => {
				if (signal.aborted) return;
				try {
					// Use the host realm's unhooked contentWindow getter so reading
					// iframe.contentWindow never re-enters the parent frame's shim hook.
					const cwGet = Reflect.getOwnPropertyDescriptor(
						HTMLIFrameElement.prototype,
						'contentWindow',
					)?.get;
					const win = (
						cwGet ? Reflect.apply(cwGet, iframe, []) : iframe.contentWindow
					) as
						| (Window & typeof globalThis & Record<string | symbol, unknown>)
						| null;
					if (win) {
						installDirectShim(
							win,
							new URL(parentUrl.href),
							topWin,
							this.bridge,
							parentFrame,
							signal,
							parentUrl.href,
						);
					}
				} catch {
					// cross-origin or detached
				}
			},
		};
	}

	private async fetchNetwork(
		rawUrl: string,
		init?: {
			method?: string;
			headers?: Record<string, string>;
			body?: BodyInit | null;
			referrer?: string;
			origin?: string;
			signal?: AbortSignal;
		},
	): Promise<{ entry: CachedResponse; cacheable: boolean; maxAgeMs?: number }> {
		const t0 = performance.now();
		if (!this.transport.ready) {
			await this.transport.init();
		}
		let currentUrl = new URL(rawUrl);
		const rawMethod = init?.method;
		let method =
			!rawMethod || rawMethod === 'GET'
				? 'GET'
				: rawMethod === 'POST' || rawMethod === 'HEAD'
					? rawMethod
					: rawMethod.toUpperCase();
		let body = init?.body ?? null;

		try {
			for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
				const headerMap = new Map<string, [string, string]>();
				for (const k in this.defaultHeaders) {
					if (!Object.prototype.hasOwnProperty.call(this.defaultHeaders, k))
						continue;
					headerMap.set(lowerHeaderKey(k), [k, this.defaultHeaders[k]!]);
				}
				if (init?.headers) {
					const ih = init.headers;
					for (const k in ih) {
						if (!Object.prototype.hasOwnProperty.call(ih, k)) continue;
						headerMap.set(lowerHeaderKey(k), [k, ih[k]!]);
					}
				}
				if (init?.referrer && !headerMap.has('referer')) {
					headerMap.set('referer', ['Referer', init.referrer]);
				}
				if (isOriginMethod(method) && !headerMap.has('origin')) {
					let originVal = init?.origin;
					if (!originVal && init?.referrer) {
						originVal = fastCanonicalOrigin(init.referrer) ?? undefined;
						if (!originVal && init.referrer.indexOf(':') !== -1) {
							try {
								originVal = new URL(init.referrer).origin;
							} catch {
								// ignore
							}
						}
					}
					if (originVal) headerMap.set('origin', ['Origin', originVal]);
				}
				const cookie = this.cookies.getHeader(currentUrl, false);
				if (cookie && !headerMap.has('cookie')) {
					headerMap.set('cookie', ['Cookie', cookie]);
				}
				const reqHeaders: RawHeaders = new Array(headerMap.size);
				let hIdx = 0;
				for (const entry of headerMap.values()) reqHeaders[hIdx++] = entry;

				const resp = await this.transport.request(
					currentUrl,
					method,
					body,
					reqHeaders,
					init?.signal,
				);
				const { headers, setCookies } = normalizeHeaders(resp.headers);
				delete headers['use-as-dictionary'];
				delete headers['available-dictionary'];
				for (let i = 0; i < setCookies.length; i++) {
					this.cookies.setFromHeader(currentUrl, setCookies[i]!, false);
				}

				if (isRedirectCode(resp.status) && headers['location']) {
					if (
						resp.body &&
						typeof (resp.body as ReadableStream).cancel === 'function'
					) {
						void (resp.body as ReadableStream).cancel().catch(() => {});
					}
					currentUrl = new URL(headers['location'], currentUrl.href);
					if (
						resp.status === 303 ||
						((resp.status === 301 || resp.status === 302) && method === 'POST')
					) {
						method = 'GET';
						body = null;
					}
					continue;
				}

				const bytes = await readStreamToBytes(resp.body);
				const contentType =
					headers['content-type'] || 'application/octet-stream';
				const cc =
					method === 'GET' && resp.status >= 200 && resp.status < 300
						? parseCacheControl(headers['cache-control'])
						: { cacheable: false };

				this.onRequest?.({
					url: currentUrl.href,
					method,
					status: resp.status,
					cached: false,
					ms: performance.now() - t0,
				});

				return {
					entry: {
						url: currentUrl.href,
						status: resp.status,
						statusText: resp.statusText || 'OK',
						contentType,
						headers,
						bytes,
						size: bytes.byteLength,
						expiresAt: 0,
					},
					cacheable: cc.cacheable,
					maxAgeMs: cc.maxAgeMs,
				};
			}
			throw new Error(`direct: too many redirects for ${rawUrl}`);
		} catch (error) {
			if (!init?.signal?.aborted) {
				this.onError?.({ url: rawUrl, stage: 'fetch', error });
			}
			throw error;
		}
	}

	private async fetchRaw(
		url: string,
		init?: {
			method?: string;
			headers?: Record<string, string>;
			body?: BodyInit | null;
			referrer?: string;
			origin?: string;
			signal?: AbortSignal;
		},
	): Promise<CachedResponse> {
		const rawMethod = init?.method;
		const method =
			!rawMethod || rawMethod === 'GET'
				? 'GET'
				: rawMethod === 'POST' || rawMethod === 'HEAD'
					? rawMethod
					: rawMethod.toUpperCase();
		const hasCustomAuth = Boolean(
			init?.headers &&
			(init.headers['authorization'] || init.headers['Authorization']),
		);
		if (method === 'GET' && !init?.body && !hasCustomAuth) {
			const hit = this.cache.get(url);
			if (hit) {
				this.onRequest?.({
					url: hit.url,
					method,
					status: hit.status,
					cached: true,
					ms: 0,
				});
				return hit;
			}
			return this.cache.getOrFetch(url, () => this.fetchNetwork(url, init));
		}
		const { entry } = await this.fetchNetwork(url, init);
		return entry;
	}

	private rewriteScript(code: string, url: string, isModule = false): string {
		if (!code.trim()) return code;
		try {
			if (this.externalRewriter) {
				return this.externalRewriter.rewrite(code, { url, module: isModule })
					.code;
			}
			if (this.syncRewriter) {
				return this.syncRewriter.rewrite(code, isModule);
			}
			return code;
		} catch (error) {
			this.onError?.({ url, stage: 'rewrite', error });
			return code;
		}
	}

	private async rewriteScriptAsync(
		bytes: Uint8Array,
		url: string,
		isModule = false,
	): Promise<string> {
		if (!bytes.byteLength) return '';
		if (this.customAsyncRewrite) {
			const raw = textDecoder.decode(bytes);
			try {
				return await this.customAsyncRewrite(raw, url, isModule);
			} catch (error) {
				this.onError?.({ url, stage: 'rewrite', error });
				return this.rewriteScript(raw, url, isModule);
			}
		}
		if (this.asyncWorker) {
			try {
				return await this.asyncWorker.rewriteBytes(bytes, isModule);
			} catch (err) {
				if (err instanceof Error && err.message === 'worker unavailable') {
					this.asyncWorker.dispose();
					this.asyncWorker = null;
				}
			}
		}
		return this.rewriteScript(textDecoder.decode(bytes), url, isModule);
	}

	private async fetchScript(
		url: string,
		isModule = false,
		signal?: AbortSignal,
	): Promise<string> {
		const cached = this.cache.get(url);
		if (cached?.rewrittenJs !== undefined) {
			this.cache.recordJsRewrite(true);
			return cached.rewrittenJs;
		}
		const key = `${url}\0${isModule ? 1 : 0}`;
		const pending = this.inflightScripts.get(key);
		if (pending) return pending;

		const task = (async () => {
			const entry = await this.fetchRaw(url, { method: 'GET', signal });
			if (entry.rewrittenJs !== undefined) {
				this.cache.recordJsRewrite(true);
				return entry.rewrittenJs;
			}
			this.cache.recordJsRewrite(false);
			const rewritten = await this.rewriteScriptAsync(
				entry.bytes,
				entry.url,
				isModule,
			);
			entry.rewrittenJs = rewritten;
			this.cache.addBytes(url, rewritten.length * 2);
			return rewritten;
		})().finally(() => {
			this.inflightScripts.delete(key);
		});
		this.inflightScripts.set(key, task);
		return task;
	}

	private async resolveModuleGraphBlobUrl(
		url: string,
		signal?: AbortSignal,
		stack?: Set<string>,
	): Promise<string> {
		const cachedBlob = this.moduleBlobUrls.get(url);
		if (cachedBlob) return cachedBlob;
		const inflight = !stack ? this.inflightModuleBlobs.get(url) : undefined;
		if (inflight) return inflight;

		const run = async (): Promise<string> => {
			const entry = await this.fetchRaw(url, { method: 'GET', signal });
			const baseUrl = entry.url || url;
			const rawCode = textDecoder.decode(entry.bytes);
			const rewriter = this.syncRewriter;
			const specs = rewriter ? rewriter.discoverImports(rawCode) : [];
			if (!rewriter || specs.length === 0) {
				const code =
					entry.rewrittenJs !== undefined
						? entry.rewrittenJs
						: await this.rewriteScriptAsync(entry.bytes, baseUrl, true);
				if (entry.rewrittenJs === undefined) {
					entry.rewrittenJs = code;
					this.cache.addBytes(url, code.length * 2);
				}
				const blobUrl = URL.createObjectURL(
					new Blob([code], { type: 'text/javascript' }),
				);
				this.moduleBlobUrls.set(url, blobUrl);
				if (entry.url && entry.url !== url) {
					this.moduleBlobUrls.set(entry.url, blobUrl);
				}
				return blobUrl;
			}

			const nextStack = stack ? new Set(stack) : new Set<string>();
			nextStack.add(url);
			nextStack.add(baseUrl);

			const depBlobs = new Map<string, string>();
			await Promise.all(
				specs.map(async (spec) => {
					const resolved = resolveMaybe(spec, baseUrl);
					if (!resolved || nextStack.has(resolved)) return;
					try {
						const depBlob = await this.resolveModuleGraphBlobUrl(
							resolved,
							signal,
							nextStack,
						);
						depBlobs.set(resolved, depBlob);
					} catch {
						// Leave unresolved specifier alone if fetch fails.
					}
				}),
			);

			const rewritten = rewriter.rewriteModuleWithImports(rawCode, (spec) => {
				const resolved = resolveMaybe(spec, baseUrl);
				if (!resolved) return null;
				return depBlobs.get(resolved) ?? null;
			});
			const blobUrl = URL.createObjectURL(
				new Blob([rewritten], { type: 'text/javascript' }),
			);
			this.moduleBlobUrls.set(url, blobUrl);
			if (entry.url && entry.url !== url) {
				this.moduleBlobUrls.set(entry.url, blobUrl);
			}
			return blobUrl;
		};

		if (stack) return run();
		const task = run().finally(() => {
			this.inflightModuleBlobs.delete(url);
		});
		this.inflightModuleBlobs.set(url, task);
		return task;
	}

	private async fetchScriptBlobUrl(
		url: string,
		isModule = false,
		signal?: AbortSignal,
	): Promise<string> {
		if (isModule && this.syncRewriter) {
			return this.resolveModuleGraphBlobUrl(url, signal);
		}
		const code = await this.fetchScript(url, isModule, signal);
		const cached = this.cache.get(url);
		if (cached?.scriptBlobUrl) return cached.scriptBlobUrl;
		const blobUrl = URL.createObjectURL(
			new Blob([code], { type: 'text/javascript' }),
		);
		if (cached) cached.scriptBlobUrl = blobUrl;
		return blobUrl;
	}

	private rewriteCssWithPending(
		css: string,
		baseUrl: string,
		resolvedBlobs?: Map<string, string>,
	): { css: string; missing: string[] } {
		if (!css) return { css, missing: [] };
		const missing: string[] = [];
		// Strip external @import rules from synchronous CSS so they don't bypass Wisp
		let cleaned = css;
		if (cleaned.includes('@import') || cleaned.includes('@IMPORT')) {
			cleaned = cleaned.replace(
				RE_CSS_IMPORT,
				(full, u1, u2, u3, s1, s2, _media) => {
					const raw = u1 ?? u2 ?? u3 ?? s1 ?? s2 ?? '';
					const resolved = resolveMaybe(raw, baseUrl);
					if (!resolved) return full;
					const cachedCss = this.cache.get(resolved)?.rewrittenCss;
					return cachedCss !== undefined ? cachedCss : '';
				},
			);
		}
		const withUrls = replaceCssUrlsSafe(
			cleaned,
			baseUrl,
			resolvedBlobs,
			(u) => this.cache.get(u)?.blobUrl,
			missing,
		);
		const out = this.obfuscateKey
			? obfuscateCSS(withUrls, this.obfuscateKey, '')
			: withUrls;
		return { css: out, missing };
	}

	private rewriteCss(
		css: string,
		baseUrl: string,
		resolvedBlobs?: Map<string, string>,
	): string {
		return this.rewriteCssWithPending(css, baseUrl, resolvedBlobs).css;
	}

	private rewriteInlineStyle(
		val: string,
		baseUrl: string,
		resolvedBlobs?: Map<string, string>,
	): { value: string; missing: string[] } {
		if (!val) return { value: val, missing: [] };
		const missing: string[] = [];
		let out = replaceCssUrlsSafe(
			val,
			baseUrl,
			resolvedBlobs,
			(u) => this.cache.get(u)?.blobUrl,
			missing,
		);
		if (this.obfuscateKey && out.includes('#')) {
			out = transformSvgUrlAttr(out, this.obfuscateKey, true);
		}
		return { value: out, missing };
	}

	private async fetchStylesheet(
		url: string,
		signal?: AbortSignal,
		depth = 0,
		visited = new Set<string>(),
	): Promise<string> {
		const cached = this.cache.get(url);
		if (cached?.rewrittenCss !== undefined) return cached.rewrittenCss;
		if (visited.has(url) || depth > MAX_IMPORT_DEPTH) return '';
		visited.add(url);

		const pending = this.inflightStyles.get(url);
		if (pending) return pending;

		const task = (async () => {
			const entry = await this.fetchRaw(url, { method: 'GET', signal });
			if (entry.rewrittenCss !== undefined) return entry.rewrittenCss;
			let raw = textDecoder.decode(entry.bytes);

			// Resolve nested @import rules recursively over Wisp
			if (raw.includes('@import') || raw.includes('@IMPORT')) {
				const imports: { match: string; resolved: string; media: string }[] =
					[];
				RE_CSS_IMPORT.lastIndex = 0;
				let m: RegExpExecArray | null;
				while ((m = RE_CSS_IMPORT.exec(raw)) !== null) {
					const u = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? '';
					const resolved = resolveMaybe(u, entry.url);
					if (resolved) {
						imports.push({
							match: m[0],
							resolved,
							media: (m[6] ?? '').trim(),
						});
					}
				}
				if (imports.length) {
					const imported = await Promise.all(
						imports.map((imp) =>
							this.fetchStylesheet(imp.resolved, signal, depth + 1, visited)
								.then((css) => ({ ...imp, css }))
								.catch(() => ({ ...imp, css: '' })),
						),
					);
					for (const imp of imported) {
						const wrapped =
							imp.css && imp.media
								? `@media ${imp.media} {${imp.css}}`
								: imp.css;
						raw = raw.replace(imp.match, wrapped);
					}
				}
			}

			const cssUrls = collectCssUrls(raw, entry.url);
			const resolvedBlobs = new Map<string, string>();
			if (cssUrls.length) {
				await Promise.all(
					cssUrls.map((u) =>
						this.fetchBlobUrl(u, signal)
							.then((b) => {
								resolvedBlobs.set(u, b);
							})
							.catch(() => {}),
					),
				);
			}
			const rewritten = this.rewriteCss(raw, entry.url, resolvedBlobs);
			entry.rewrittenCss = rewritten;
			this.cache.addBytes(url, rewritten.length * 2);
			return rewritten;
		})().finally(() => {
			this.inflightStyles.delete(url);
		});
		this.inflightStyles.set(url, task);
		return task;
	}

	private async fetchBlobUrl(
		url: string,
		signal?: AbortSignal,
	): Promise<string> {
		const entry = await this.fetchRaw(url, { method: 'GET', signal });
		if (entry.blobUrl) return entry.blobUrl;
		const blob = new Blob([entry.bytes as BlobPart], {
			type: entry.contentType,
		});
		entry.blobUrl = URL.createObjectURL(blob);
		return entry.blobUrl;
	}

	private obfuscateSimpleTagAttrs(attrs: string, baseUrl: string): string {
		const key = this.obfuscateKey;
		if (!attrs) return attrs;
		return attrs.replace(
			RE_ATTR,
			(
				attrFull: string,
				name: string,
				dq: string | undefined,
				sq: string | undefined,
				uq: string | undefined,
			) => {
				const nameLen = name.length;
				if (
					nameLen > 2 &&
					(name.charCodeAt(0) | 32) === 111 &&
					(name.charCodeAt(1) | 32) === 110
				) {
					const val = unescapeAttrVal(dq ?? sq ?? uq ?? '');
					const q = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
					return ` ${name}=${q}${escapeAttrVal(this.rewriteScript(val, baseUrl, false))}${q}`;
				}
				if (!key) return attrFull;
				if (nameLen < 2) return attrFull;
				if (nameLen === 2 && name === 'id') {
					const val = unescapeAttrVal(dq ?? sq ?? uq ?? '');
					const q = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
					return ` ${name}=${q}${obfuscateId(val, key)}${q}`;
				}
				if (nameLen === 5 && name === 'class') {
					const val = unescapeAttrVal(dq ?? sq ?? uq ?? '');
					const q = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
					return ` ${name}=${q}${obfuscateClassList(val, key)}${q}`;
				}
				const c0 = name.charCodeAt(0) | 32;
				if (
					c0 !== 105 &&
					c0 !== 99 &&
					c0 !== 100 &&
					c0 !== 97 &&
					c0 !== 102 &&
					c0 !== 108 &&
					c0 !== 112 &&
					c0 !== 104
				) {
					return attrFull;
				}
				const lower = name.toLowerCase();
				if (lower === 'id' || isSingleIdrefAttr(lower)) {
					const val = unescapeAttrVal(dq ?? sq ?? uq ?? '');
					const q = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
					return ` ${name}=${q}${obfuscateId(val, key)}${q}`;
				}
				if (lower === 'class' || isListIdrefAttr(lower)) {
					const val = unescapeAttrVal(dq ?? sq ?? uq ?? '');
					const q = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
					return ` ${name}=${q}${obfuscateClassList(val, key)}${q}`;
				}
				if (
					nameLen >= 5 &&
					lower.charCodeAt(0) === 100 &&
					lower.charCodeAt(1) === 97 &&
					lower.charCodeAt(2) === 116 &&
					lower.charCodeAt(3) === 97 &&
					lower.charCodeAt(4) === 45 &&
					!(
						nameLen >= 7 &&
						lower.charCodeAt(5) === 100 &&
						lower.charCodeAt(6) === 45
					)
				) {
					const rawVal = dq ?? sq ?? uq ?? '';
					const q = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
					return ` ${obfuscateAttrName(lower, key, '')}=${q}${rawVal}${q}`;
				}
				return attrFull;
			},
		);
	}

	/**
	 * Single-pass synchronous HTML rewriter (used for initial markup,
	 * `document.write()`, `innerHTML`/`insertAdjacentHTML`, `DOMParser`, and
	 * `Range.createContextualFragment`).
	 */
	private rewriteHtmlSync(
		html: string,
		baseUrl: string,
		inlinedScripts?: Map<string, string>,
		inlinedStyles?: Map<string, string>,
		cssBlobs?: Map<string, string>,
		deferTrailingInline = false,
		deferAllInline = false,
	): string {
		if (!html || !html.includes('<')) return html;
		const key = this.obfuscateKey;
		if (key) html = obfuscateHTMLTags(html, key);
		let sawUncachedScript = deferAllInline;

		return html.replace(
			RE_HTML_TOKEN,
			(
				full,
				scriptAttrs: string | undefined,
				scriptBody: string | undefined,
				styleAttrs: string | undefined,
				styleBody: string | undefined,
				linkAttrs: string | undefined,
				tag: string | undefined,
				tagAttrs: string | undefined,
				tagClose: string | undefined,
			) => {
				// Branch 0: HTML comment <!-- ... -->
				if (
					scriptAttrs === undefined &&
					styleAttrs === undefined &&
					linkAttrs === undefined &&
					tag === undefined
				) {
					return full;
				}
				// Branch 1: <script ...>...</script>
				if (scriptAttrs !== undefined) {
					const rawType = normalizeScriptType(
						extractTagAttr(scriptAttrs, 'type'),
					);
					if (!isJsMimeType(rawType)) {
						return `<script${this.obfuscateSimpleTagAttrs(scriptAttrs, baseUrl)}>${scriptBody ?? ''}</script>`;
					}
					const isModule = rawType === 'module';
					const rawSrc = extractTagAttr(scriptAttrs, 'src');
					if (rawSrc !== null) {
						const resolved = resolveMaybe(rawSrc, baseUrl);
						if (!resolved) {
							return `<script${this.obfuscateSimpleTagAttrs(scriptAttrs, baseUrl)}>${scriptBody ?? ''}</script>`;
						}
						const cachedJs =
							inlinedScripts?.get(resolved) ??
							this.cache.get(resolved)?.rewrittenJs;
						const cleanAttrs = this.obfuscateSimpleTagAttrs(
							stripTagAttr(scriptAttrs, 'src'),
							baseUrl,
						);
						if (cachedJs !== undefined) {
							const hasStaticImports =
								isModule &&
								this.syncRewriter !== null &&
								this.syncRewriter.discoverImports(cachedJs).length > 0;
							if (!hasStaticImports) {
								return `<script${cleanAttrs} data-d-cs="${escapeAttrVal(resolved)}">${escapeScriptClose(cachedJs)}</script>`;
							}
							// Fall through to ATTR_SCRIPT_SRC + ATTR_SCRIPT_MODULE so the
							// shim calls fetchScriptBlobUrl -> resolveModuleGraphBlobUrl()
							// and executes the module graph with blob: import specifiers
							// instead of throwing in about:blank during document.write().
						}
						sawUncachedScript = true;
						const modAttr = isModule ? ` ${ATTR_SCRIPT_MODULE}="1"` : '';
						return `<script${cleanAttrs} ${ATTR_SCRIPT_SRC}="${escapeAttrVal(resolved)}"${modAttr}></script>`;
					}
					const body = scriptBody ?? '';
					const obfAttrs = this.obfuscateSimpleTagAttrs(scriptAttrs, baseUrl);
					if (!body.trim()) return `<script${obfAttrs}></script>`;
					if (
						isModule &&
						this.syncRewriter !== null &&
						this.syncRewriter.discoverImports(body).length > 0
					) {
						return `<script${obfAttrs} data-d-mod-skipped="1"></script>`;
					}
					const rewritten = escapeScriptClose(
						this.rewriteScript(body, baseUrl, isModule),
					);
					if (deferTrailingInline && sawUncachedScript && !isModule) {
						const clean = stripTagAttr(obfAttrs, 'type');
						return `<script${clean} ${ATTR_SCRIPT_INLINE}="1" type="application/x-d-in">${rewritten}</script>`;
					}
					return `<script${obfAttrs}>${rewritten}</script>`;
				}

				// Branch 2: <style ...>...</style>
				if (styleAttrs !== undefined) {
					const obfAttrs = this.obfuscateSimpleTagAttrs(styleAttrs, baseUrl);
					return `<style${obfAttrs}>${this.rewriteCss(styleBody ?? '', baseUrl, cssBlobs)}</style>`;
				}

				// Branch 3: <link ...>
				if (linkAttrs !== undefined) {
					const rawHref = extractTagAttr(linkAttrs, 'href');
					const rawRelAttr = extractTagAttr(linkAttrs, 'rel') ?? '';
					let isStylesheet = false;
					let dropHint = false;
					switch (rawRelAttr) {
						case 'stylesheet':
							isStylesheet = true;
							break;
						case 'preload':
						case 'prefetch':
						case 'preconnect':
						case 'dns-prefetch':
						case 'modulepreload':
						case 'compression-dictionary':
							dropHint = true;
							break;
						case '':
						case 'icon':
						case 'shortcut icon':
						case 'apple-touch-icon':
						case 'canonical':
						case 'alternate':
						case 'manifest':
						case 'mask-icon':
							break;
						default: {
							const rawRel = rawRelAttr.toLowerCase();
							isStylesheet =
								rawRel === 'stylesheet' ||
								(rawRel.length >= 10 &&
									rawRel.includes('stylesheet') &&
									STYLESHEET_WORD_RE.test(rawRel));
							if (!isStylesheet) {
								dropHint = DROP_LINK_REL_RE.test(rawRel);
							}
							break;
						}
					}
					if (!isStylesheet) {
						// Drop preload/prefetch/preconnect/dns-prefetch/modulepreload/compression-dictionary
						// hints completely so the browser neither issues direct unproxied requests
						// nor logs "<link rel=preload> has an invalid href value".
						if (dropHint) {
							return '';
						}
						let cleaned = linkAttrs;
						if (rawHref !== null && resolveMaybe(rawHref, baseUrl)) {
							cleaned = stripTagAttr(cleaned, 'href');
						}
						cleaned = stripTagAttr(cleaned, 'imagesrcset');
						return `<link${this.obfuscateSimpleTagAttrs(cleaned, baseUrl)}>`;
					}
					if (rawHref === null) {
						return `<link${this.obfuscateSimpleTagAttrs(linkAttrs, baseUrl)}>`;
					}
					const resolved = resolveMaybe(rawHref, baseUrl);
					if (!resolved) {
						return `<link${this.obfuscateSimpleTagAttrs(linkAttrs, baseUrl)}>`;
					}
					const cachedCss =
						inlinedStyles?.get(resolved) ??
						this.cache.get(resolved)?.rewrittenCss;
					if (cachedCss !== undefined) {
						const mediaVal = extractTagAttr(linkAttrs, 'media');
						const mediaAttr = mediaVal
							? ` media="${escapeAttrVal(mediaVal)}"`
							: '';
						return `<style${mediaAttr}>${cachedCss}</style>`;
					}
					const cleanAttrs = this.obfuscateSimpleTagAttrs(
						stripTagAttr(linkAttrs, 'href'),
						baseUrl,
					);
					return `<link${cleanAttrs} ${ATTR_LINK_HREF}="${escapeAttrVal(resolved)}">`;
				}

				// Branch 4: general opening tag <tag attrs>
				if (tag === undefined || tagAttrs === undefined) return full;
				let lowerTag: string;
				switch (tag) {
					case 'script':
					case 'style':
					case 'link':
					case 'base':
					case 'meta':
					case 'iframe':
						lowerTag = tag;
						break;
					default:
						lowerTag = tag.toLowerCase();
				}
				if (lowerTag === 'script') {
					// Unclosed or self-closing <script src="..."> that missed Branch 1:
					// never emit a raw external src attribute to the browser.
					const rawType = normalizeScriptType(extractTagAttr(tagAttrs, 'type'));
					if (!isJsMimeType(rawType)) return full;
					const rawSrc = extractTagAttr(tagAttrs, 'src');
					if (rawSrc !== null) {
						const resolved = resolveMaybe(rawSrc, baseUrl);
						if (resolved) {
							const cleanAttrs = this.obfuscateSimpleTagAttrs(
								stripTagAttr(tagAttrs, 'src'),
								baseUrl,
							);
							const modAttr =
								rawType === 'module' ? ` ${ATTR_SCRIPT_MODULE}="1"` : '';
							return `<script${cleanAttrs} ${ATTR_SCRIPT_SRC}="${escapeAttrVal(resolved)}"${modAttr}${tagClose ?? ''}>`;
						}
					}
					return full;
				}
				if (lowerTag === 'style' || lowerTag === 'link') return full;
				if (lowerTag === 'base') return '';
				if (lowerTag === 'meta') {
					const rawEquiv = extractTagAttr(tagAttrs, 'http-equiv') ?? '';
					if (isBlockedHttpEquiv(rawEquiv)) {
						return '';
					}
				}
				const isMedia = isMediaTag(lowerTag);
				let extraAttrs = '';
				const rewrittenAttrs = tagAttrs.replace(
					RE_ATTR,
					(
						attrFull: string,
						name: string,
						dq: string | undefined,
						sq: string | undefined,
						uq: string | undefined,
					) => {
						const nameLen = name.length;
						if (!key) {
							if (nameLen < 3) return attrFull;
							const c0 = name.charCodeAt(0) | 32;
							if (c0 === 111 && (name.charCodeAt(1) | 32) === 110) {
								const val = unescapeAttrVal(dq ?? sq ?? uq ?? '');
								const q = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
								const rewritten = this.rewriteScript(val, baseUrl, false);
								return ` ${name}=${q}${escapeAttrVal(rewritten)}${q}`;
							}
							switch (nameLen) {
								case 3:
									if (c0 !== 115) return attrFull;
									break;
								case 4:
									if (c0 !== 104) return attrFull;
									break;
								case 5:
									if (c0 !== 115) return attrFull;
									break;
								case 6:
									if (c0 !== 115 && c0 !== 112) return attrFull;
									break;
								case 10:
									if (c0 !== 120) return attrFull;
									break;
								default:
									return attrFull;
							}
						}
						const lower =
							nameLen === 2
								? name === 'id'
									? 'id'
									: name.toLowerCase()
								: nameLen === 3
									? name === 'src' || name === 'for'
										? name
										: name.toLowerCase()
									: nameLen === 4
										? name === 'href' ||
											name === 'name' ||
											name === 'slot' ||
											name === 'part'
											? name
											: name.toLowerCase()
										: nameLen === 5
											? name === 'class' || name === 'style'
												? name
												: name.toLowerCase()
											: nameLen === 6
												? name === 'srcset' ||
													name === 'poster' ||
													name === 'srcdoc'
													? name
													: name.toLowerCase()
												: name === 'xlink:href'
													? name
													: name.toLowerCase();

						if (nameLen === 3 && lower === 'src' && lowerTag === 'img') {
							const val = unescapeAttrVal(dq ?? sq ?? uq ?? '');
							const resolved = resolveMaybe(val, baseUrl);
							if (resolved) {
								const blob = this.cache.get(resolved)?.blobUrl;
								if (blob) return ` src="${blob}"`;
								return ` ${ATTR_IMG_SRC}="${escapeAttrVal(resolved)}"`;
							}
						}
						if (
							nameLen === 6 &&
							lower === 'srcset' &&
							(lowerTag === 'img' || lowerTag === 'source')
						) {
							const val = unescapeAttrVal(dq ?? sq ?? uq ?? '');
							if (val.trim()) {
								return ` ${ATTR_SRCSET}="${escapeAttrVal(val)}"`;
							}
						}
						if (nameLen === 6 && lower === 'poster' && lowerTag === 'video') {
							const val = unescapeAttrVal(dq ?? sq ?? uq ?? '');
							const resolved = resolveMaybe(val, baseUrl);
							if (resolved) {
								const blob = this.cache.get(resolved)?.blobUrl;
								if (blob) return ` poster="${blob}"`;
								return ` ${ATTR_POSTER}="${escapeAttrVal(resolved)}"`;
							}
						}
						if (nameLen === 3 && lower === 'src' && isMedia) {
							const val = unescapeAttrVal(dq ?? sq ?? uq ?? '');
							const resolved = resolveMaybe(val, baseUrl);
							if (resolved) {
								const blob = this.cache.get(resolved)?.blobUrl;
								if (blob) return ` src="${blob}"`;
								return ` ${ATTR_MEDIA_SRC}="${escapeAttrVal(resolved)}"`;
							}
						}
						if (
							((nameLen === 4 && lower === 'href') ||
								(nameLen === 10 && lower === 'xlink:href')) &&
							(lowerTag === 'image' || lowerTag === 'feimage')
						) {
							const val = unescapeAttrVal(dq ?? sq ?? uq ?? '');
							const resolved = resolveMaybe(val, baseUrl);
							if (resolved) {
								const blob = this.cache.get(resolved)?.blobUrl;
								if (blob) return ` ${name}="${blob}"`;
								return ` ${ATTR_SVG_IMAGE}="${escapeAttrVal(resolved)}"`;
							}
						}
						if (nameLen === 3 && lower === 'src' && lowerTag === 'iframe') {
							const val = unescapeAttrVal(dq ?? sq ?? uq ?? '');
							const trimmed = val.trim();
							if (!trimmed) {
								// Strip blank src so Firefox does not queue an async about:blank
								// navigation that wipes the child frame's shimmed realm.
								return '';
							}
							if (isAboutBlank(trimmed)) {
								return '';
							}
							if (isJavascriptScheme(trimmed)) {
								return ` ${ATTR_FRAME_SRC}="${escapeAttrVal(trimmed)}"`;
							}
							const resolved = resolveMaybe(val, baseUrl);
							if (resolved) {
								return ` ${ATTR_FRAME_SRC}="${escapeAttrVal(resolved)}"`;
							}
						}
						if (nameLen === 6 && lower === 'srcdoc' && lowerTag === 'iframe') {
							const rawVal = dq ?? sq ?? uq ?? '';
							const q = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
							return ` ${ATTR_FRAME_SRCDOC}=${q}${rawVal}${q}`;
						}
						if (nameLen === 5 && lower === 'style') {
							const val = unescapeAttrVal(dq ?? sq ?? uq ?? '');
							const { value } = this.rewriteInlineStyle(val, baseUrl, cssBlobs);
							if (value !== val) {
								const q = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
								return ` ${name}=${q}${escapeAttrVal(value)}${q}`;
							}
							return attrFull;
						}
						if (
							nameLen > 2 &&
							lower.charCodeAt(0) === 111 &&
							lower.charCodeAt(1) === 110
						) {
							const val = unescapeAttrVal(dq ?? sq ?? uq ?? '');
							const q = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
							const rewritten = this.rewriteScript(val, baseUrl, false);
							return ` ${name}=${q}${escapeAttrVal(rewritten)}${q}`;
						}
						if (
							nameLen === 4 &&
							lower === 'name' &&
							isObfuscatedNameTag(lowerTag) &&
							key
						) {
							const val = unescapeAttrVal(dq ?? sq ?? uq ?? '');
							const q = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
							extraAttrs += ` ${ATTR_RAW_NAME}="${escapeAttrVal(val)}"`;
							const encoded = isSafeFramePayload(val)
								? shortSafeFrameToken(val, key)
								: obfuscateId(val, key);
							return ` ${name}=${q}${encoded}${q}`;
						}
						if (key) {
							if (nameLen === 3 && lower === 'for' && lowerTag === 'output') {
								const val = unescapeAttrVal(dq ?? sq ?? uq ?? '');
								const q = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
								return ` ${name}=${q}${obfuscateClassList(val, key)}${q}`;
							}
							if (
								(nameLen === 2 && lower === 'id') ||
								(nameLen === 4 && lower === 'slot') ||
								isSingleIdrefAttr(lower)
							) {
								const val = unescapeAttrVal(dq ?? sq ?? uq ?? '');
								const q = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
								return ` ${name}=${q}${obfuscateId(val, key)}${q}`;
							}
							if (
								(nameLen === 5 && lower === 'class') ||
								(nameLen === 4 && lower === 'part') ||
								isListIdrefAttr(lower)
							) {
								const val = unescapeAttrVal(dq ?? sq ?? uq ?? '');
								const q = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
								return ` ${name}=${q}${obfuscateClassList(val, key)}${q}`;
							}
							if (
								((nameLen === 4 && lower === 'href') ||
									(nameLen === 10 && lower === 'xlink:href')) &&
								lowerTag !== 'a' &&
								lowerTag !== 'area'
							) {
								const val = unescapeAttrVal(dq ?? sq ?? uq ?? '');
								if (val.length > 1 && val[0] === '#') {
									const q =
										dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
									return ` ${name}=${q}#${obfuscateId(val.slice(1), key)}${q}`;
								}
							}
							if (isSvgUrlAttr(lower)) {
								const val = unescapeAttrVal(dq ?? sq ?? uq ?? '');
								if (val.includes('#')) {
									const q =
										dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
									return ` ${name}=${q}${transformSvgUrlAttr(val, key, true)}${q}`;
								}
							}
							if (
								nameLen >= 5 &&
								lower.charCodeAt(0) === 100 &&
								lower.charCodeAt(1) === 97 &&
								lower.charCodeAt(2) === 116 &&
								lower.charCodeAt(3) === 97 &&
								lower.charCodeAt(4) === 45 &&
								!(
									nameLen >= 7 &&
									lower.charCodeAt(5) === 100 &&
									lower.charCodeAt(6) === 45
								)
							) {
								const rawVal = dq ?? sq ?? uq ?? '';
								const q = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
								return ` ${obfuscateAttrName(lower, key, '')}=${q}${rawVal}${q}`;
							}
						}
						return attrFull;
					},
				);
				return `<${tag}${rewrittenAttrs}${extraAttrs}${tagClose ?? ''}>`;
			},
		);
	}

	/**
	 * Single-pass scan of initial HTML for external `<script src>`,
	 * `<link rel="stylesheet">`, inline `<style>` `url(...)`, and `style="..."`
	 * `url(...)` references, fetching and rewriting all concurrently.
	 */
	private async preloadHtmlResources(
		html: string,
		baseUrl: string,
		signal?: AbortSignal,
	): Promise<{
		scripts: Map<string, string>;
		styles: Map<string, string>;
		cssBlobs: Map<string, string>;
	}> {
		const scripts = new Map<string, string>();
		const styles = new Map<string, string>();
		const cssBlobs = new Map<string, string>();
		if (!html.includes('<')) return { scripts, styles, cssBlobs };

		const tasks: Promise<void>[] = [];
		const seen = new Set<string>();

		RE_PRELOAD_TOKEN.lastIndex = 0;
		let m: RegExpExecArray | null;
		while ((m = RE_PRELOAD_TOKEN.exec(html)) !== null) {
			const scriptAttrs = m[1];
			const linkAttrs = m[2];
			const styleBody = m[3];
			const inlineStyle = m[4] ?? m[5];

			if (scriptAttrs !== undefined) {
				const rawType = normalizeScriptType(
					extractTagAttr(scriptAttrs, 'type'),
				);
				if (!isJsMimeType(rawType)) continue;
				const rawSrc = extractTagAttr(scriptAttrs, 'src');
				if (rawSrc === null) continue;
				const resolved = resolveMaybe(rawSrc, baseUrl);
				if (!resolved || seen.has(`s:${resolved}`)) continue;
				seen.add(`s:${resolved}`);
				const isModule = rawType === 'module';
				tasks.push(
					this.fetchScript(resolved, isModule, signal)
						.then((code) => {
							scripts.set(resolved, code);
						})
						.catch(() => {}),
				);
			} else if (linkAttrs !== undefined) {
				const rawRelAttr = extractTagAttr(linkAttrs, 'rel') ?? '';
				let isStylesheet = false;
				switch (rawRelAttr) {
					case 'stylesheet':
						isStylesheet = true;
						break;
					case '':
					case 'preload':
					case 'prefetch':
					case 'preconnect':
					case 'dns-prefetch':
					case 'modulepreload':
					case 'compression-dictionary':
					case 'icon':
					case 'shortcut icon':
					case 'apple-touch-icon':
					case 'canonical':
					case 'alternate':
					case 'manifest':
					case 'mask-icon':
						break;
					default: {
						const rawRel = rawRelAttr.toLowerCase();
						isStylesheet =
							rawRel === 'stylesheet' ||
							(rawRel.length >= 10 &&
								rawRel.includes('stylesheet') &&
								STYLESHEET_WORD_RE.test(rawRel));
						break;
					}
				}
				if (!isStylesheet) continue;
				const rawHref = extractTagAttr(linkAttrs, 'href');
				if (rawHref === null) continue;
				const resolved = resolveMaybe(rawHref, baseUrl);
				if (!resolved || seen.has(`c:${resolved}`)) continue;
				seen.add(`c:${resolved}`);
				tasks.push(
					this.fetchStylesheet(resolved, signal)
						.then((css) => {
							styles.set(resolved, css);
						})
						.catch(() => {}),
				);
			} else if (styleBody !== undefined || inlineStyle !== undefined) {
				const cssText = styleBody ?? unescapeAttrVal(inlineStyle!);
				const urls = collectCssUrls(cssText, baseUrl);
				for (let i = 0; i < urls.length; i++) {
					const u = urls[i]!;
					if (seen.has(`b:${u}`)) continue;
					seen.add(`b:${u}`);
					tasks.push(
						this.fetchBlobUrl(u, signal)
							.then((b) => {
								cssBlobs.set(u, b);
							})
							.catch(() => {}),
					);
				}
			}
		}

		if (tasks.length) await Promise.all(tasks);
		return { scripts, styles, cssBlobs };
	}

	private async mountInternal(
		iframe: HTMLIFrameElement,
		url: string,
		frameHandle: DirectFrameHandle,
		signal: AbortSignal,
		topWinOverride?: Window,
		options: DirectMountOptions = {},
	): Promise<DirectMountTiming> {
		const gen = (this.frameGenerations.get(iframe) ?? 0) + 1;
		this.frameGenerations.set(iframe, gen);
		const isStale = () =>
			signal.aborted || this.frameGenerations.get(iframe) !== gen;

		const t0 = performance.now();
		let finalUrl = url;
		let html: string;

		if (options.html !== undefined) {
			html = options.html;
		} else {
			const resp = await this.fetchRaw(url, {
				method: 'GET',
				referrer: options.referrer,
				signal,
			});
			finalUrl = resp.url;
			html = textDecoder.decode(resp.bytes);
		}
		if (isStale()) {
			const now = performance.now();
			return {
				htmlFetchMs: now - t0,
				preloadMs: 0,
				rewriteMs: 0,
				mountMs: 0,
				totalMs: now - t0,
			};
		}
		const tHtml = performance.now();

		let inlinedScripts: Map<string, string> | undefined;
		let inlinedStyles: Map<string, string> | undefined;
		let cssBlobs: Map<string, string> | undefined;
		if (options.preload !== false) {
			const pre = await this.preloadHtmlResources(html, finalUrl, signal);
			inlinedScripts = pre.scripts;
			inlinedStyles = pre.styles;
			cssBlobs = pre.cssBlobs;
		}
		if (isStale()) {
			const now = performance.now();
			return {
				htmlFetchMs: tHtml - t0,
				preloadMs: now - tHtml,
				rewriteMs: 0,
				mountMs: 0,
				totalMs: now - t0,
			};
		}
		const tPreload = performance.now();

		const rewritten = this.rewriteHtmlSync(
			html,
			finalUrl,
			inlinedScripts,
			inlinedStyles,
			cssBlobs,
		);
		const tRewrite = performance.now();

		const cwGet = Reflect.getOwnPropertyDescriptor(
			HTMLIFrameElement.prototype,
			'contentWindow',
		)?.get;
		const win = (
			cwGet ? Reflect.apply(cwGet, iframe, []) : iframe.contentWindow
		) as (Window & typeof globalThis & Record<string | symbol, unknown>) | null;
		if (!win) {
			const err = new Error(
				'direct: iframe must be attached to a document or shadow root before mount()',
			);
			this.onError?.({ url: finalUrl, stage: 'mount', error: err });
			throw err;
		}
		const doc = win.document;
		const virtualUrl = new URL(finalUrl);
		const topWin = topWinOverride ?? win;

		doc.open();
		const ctrl = installDirectShim(
			win,
			virtualUrl,
			topWin,
			this.bridge,
			frameHandle,
			signal,
			options.referrer ?? '',
		);
		ctrl.writeInitial(rewritten);
		doc.close();
		ctrl.hydrateInitial();

		const tMount = performance.now();
		return {
			htmlFetchMs: tHtml - t0,
			preloadMs: tPreload - tHtml,
			rewriteMs: tRewrite - tPreload,
			mountMs: tMount - tRewrite,
			totalMs: tMount - t0,
		};
	}

	async mount(
		iframe: HTMLIFrameElement,
		url: string,
		options?: DirectMountOptions,
	): Promise<DirectFrame> {
		let currentUrl = url;
		let ac = new AbortController();

		const frame: DirectFrame = {
			iframe,
			get url() {
				return currentUrl;
			},
			timing: {
				htmlFetchMs: 0,
				preloadMs: 0,
				rewriteMs: 0,
				mountMs: 0,
				totalMs: 0,
			},
			postMessage: (data: unknown) => {
				try {
					const win = iframe.contentWindow as
						(Window & typeof globalThis) | null;
					if (!win) return;
					const origin =
						this.windowOrigins.get(win) ?? httpOriginOf(currentUrl);
					win.dispatchEvent(
						new win.MessageEvent('message', {
							data,
							origin,
							source: win.parent,
						}),
					);
				} catch {
					// detached or cross-origin
				}
			},
			navigate: async (nextUrl: string, navOptions?: DirectMountOptions) => {
				ac.abort();
				ac = new AbortController();
				currentUrl = nextUrl;
				const nextTiming = await this.mountInternal(
					iframe,
					nextUrl,
					frame,
					ac.signal,
					undefined,
					navOptions,
				);
				frame.timing = nextTiming;
				return nextTiming;
			},
			destroy: () => {
				ac.abort();
				this.frameGenerations.set(
					iframe,
					(this.frameGenerations.get(iframe) ?? 0) + 1,
				);
				try {
					iframe.src = 'about:blank';
				} catch {
					// ignore
				}
			},
		};

		frame.timing = await this.mountInternal(
			iframe,
			url,
			frame,
			ac.signal,
			undefined,
			options,
		);
		return frame;
	}

	private collectShadowHostEnv(): ShadowFrameOptions['hostEnv'] {
		const g = globalThis as unknown as {
			navigator?: {
				userAgent?: string;
				language?: string;
				languages?: readonly string[];
				platform?: string;
				hardwareConcurrency?: number;
				deviceMemory?: number;
				maxTouchPoints?: number;
			};
			screen?: {
				width?: number;
				height?: number;
				availWidth?: number;
				availHeight?: number;
				colorDepth?: number;
				pixelDepth?: number;
			};
			devicePixelRatio?: number;
		};
		const nav = g.navigator;
		const scr = g.screen;
		const isBrowserUa =
			typeof nav?.userAgent === 'string' &&
			nav.userAgent.length > 0 &&
			!nav.userAgent.startsWith('Node.js');
		const out: Record<string, unknown> = {};
		if (isBrowserUa) out.userAgent = nav?.userAgent;
		if (typeof nav?.language === 'string' && nav.language)
			out.language = nav.language;
		if (Array.isArray(nav?.languages) && nav.languages.length > 0) {
			const langs = nav.languages;
			const lLen = langs.length;
			const outLangs = new Array<string>(lLen);
			for (let i = 0; i < lLen; i++) outLangs[i] = langs[i];
			out.languages = outLangs;
		}
		if (typeof nav?.platform === 'string' && nav.platform)
			out.platform = nav.platform;
		if (typeof nav?.hardwareConcurrency === 'number')
			out.hardwareConcurrency = nav.hardwareConcurrency;
		if (typeof nav?.deviceMemory === 'number')
			out.deviceMemory = nav.deviceMemory;
		if (typeof nav?.maxTouchPoints === 'number')
			out.maxTouchPoints = nav.maxTouchPoints;
		if (typeof g.devicePixelRatio === 'number' && g.devicePixelRatio > 0)
			out.devicePixelRatio = g.devicePixelRatio;
		if (
			scr &&
			typeof scr.width === 'number' &&
			typeof scr.height === 'number'
		) {
			out.screen = {
				width: scr.width,
				height: scr.height,
				availWidth: scr.availWidth ?? scr.width,
				availHeight: scr.availHeight ?? scr.height,
				colorDepth: scr.colorDepth ?? 24,
				pixelDepth: scr.pixelDepth ?? 24,
			};
		}
		return out;
	}

	private warmHtmlAssets(
		html: string,
		baseUrl: string,
		signal: AbortSignal,
	): void {
		if (!html) return;
		const seen = new Set<string>();
		let count = 0;
		const pushUrl = (
			kind: 'script' | 'style' | 'raw',
			raw: string | null,
			isMod = false,
		): void => {
			if (!raw || count >= 24) return;
			const r0 = raw.charCodeAt(0) | 32;
			if (r0 === 106 && isJavascriptScheme(raw)) {
				return;
			}
			if (
				(r0 === 100 || r0 === 98) &&
				raw.length >= 5 &&
				raw.charCodeAt(4) === 58
			) {
				if (
					(r0 === 100 &&
						(raw.charCodeAt(1) | 32) === 97 &&
						(raw.charCodeAt(2) | 32) === 116 &&
						(raw.charCodeAt(3) | 32) === 97) ||
					(r0 === 98 &&
						(raw.charCodeAt(1) | 32) === 108 &&
						(raw.charCodeAt(2) | 32) === 111 &&
						(raw.charCodeAt(3) | 32) === 98)
				) {
					return;
				}
			}
			const resolved = resolveMaybe(raw, baseUrl);
			if (!resolved || seen.has(resolved)) return;
			seen.add(resolved);
			count++;
			if (kind === 'script') {
				void this.fetchScript(resolved, isMod, signal).catch(() => {});
			} else if (kind === 'style') {
				void this.fetchStylesheet(resolved, signal).catch(() => {});
			} else {
				void this.fetchRaw(resolved, { method: 'GET', signal }).catch(() => {});
			}
		};
		const tagRe = /<(script|link|img)\b([^>]*)>/gi;
		let m: RegExpExecArray | null;
		while ((m = tagRe.exec(html)) !== null && count < 24) {
			const rawTag = m[1]!;
			const tag =
				rawTag === 'script' || rawTag === 'link' || rawTag === 'img'
					? rawTag
					: rawTag.length === 3
						? 'img'
						: rawTag.length === 4
							? 'link'
							: rawTag.length === 6
								? 'script'
								: rawTag.toLowerCase();
			const attrs = m[2] || '';
			if (tag === 'script') {
				const rawType = warmAttrVal(attrs, WARM_ATTR_TYPE_RE);
				const isMod =
					rawType !== null &&
					rawType.length === 6 &&
					(rawType === 'module' ||
						((rawType.charCodeAt(0) | 32) === 109 &&
							(rawType.charCodeAt(1) | 32) === 111 &&
							(rawType.charCodeAt(2) | 32) === 100 &&
							(rawType.charCodeAt(3) | 32) === 117 &&
							(rawType.charCodeAt(4) | 32) === 108 &&
							(rawType.charCodeAt(5) | 32) === 101));
				pushUrl('script', warmAttrVal(attrs, WARM_ATTR_SRC_RE), isMod);
			} else if (tag === 'link') {
				const rawRel = warmAttrVal(attrs, WARM_ATTR_REL_RE);
				if (rawRel !== null && rawRel.length >= 10) {
					let isSheet = false;
					switch (rawRel) {
						case 'stylesheet':
							isSheet = true;
							break;
						case 'preconnect':
						case 'dns-prefetch':
						case 'modulepreload':
						case 'apple-touch-icon':
						case 'shortcut icon':
							break;
						default:
							isSheet = rawRel.length >= 10 && STYLESHEET_RE.test(rawRel);
							break;
					}
					if (isSheet) {
						pushUrl('style', warmAttrVal(attrs, WARM_ATTR_HREF_RE));
					}
				}
			} else if (tag === 'img') {
				pushUrl(
					'raw',
					warmAttrVal(attrs, WARM_ATTR_DATA_SRC_RE) ||
						warmAttrVal(attrs, WARM_ATTR_DATA_LAZY_SRC_RE) ||
						warmAttrVal(attrs, WARM_ATTR_SRC_RE),
				);
			}
		}
	}

	private getEdgeBundleClient(endpoint?: string): EdgeBundleClient | null {
		const ep = endpoint ?? this.edgeBundleEndpoint;
		const gLoc = (globalThis as unknown as { location?: { protocol?: string } })
			.location;
		const defaultAvailable =
			gLoc?.protocol === 'http:' || gLoc?.protocol === 'https:';
		const resolvedEp = ep ?? (defaultAvailable ? '/_pb' : undefined);
		if (!resolvedEp) return null;
		if (
			!this.edgeBundleClient ||
			this.edgeBundleClient.endpoint !== resolvedEp
		) {
			this.edgeBundleClient = new EdgeBundleClient({ endpoint: resolvedEp });
		}
		return this.edgeBundleClient;
	}

	async mountShadow(
		container: HostElementLike,
		url: string,
		options?: DirectShadowMountOptions,
	): Promise<DirectShadowFrame> {
		const initialUrl = url;
		let currentUrl = url;
		let ac = new AbortController();

		const getCookiesForUrl = (targetUrl: string): string => {
			if (!targetUrl || targetUrl.indexOf(':') === -1) return '';
			try {
				return this.cookies.getHeader(new URL(targetUrl), true);
			} catch {
				return '';
			}
		};

		const ingestCookiesForUrl = (
			targetUrl: string,
			cookie: string,
			rawCookie?: string,
		): void => {
			if (!targetUrl || targetUrl.indexOf(':') === -1) return;
			try {
				const parsed = new URL(targetUrl);
				if (typeof rawCookie === 'string' && rawCookie.trim()) {
					this.cookies.setFromHeader(parsed, rawCookie, true);
					return;
				}
				if (cookie) {
					const len = cookie.length;
					let start = 0;
					while (start < len) {
						let end = cookie.indexOf(';', start);
						if (end === -1) end = len;
						let lo = start;
						let hi = end;
						while (lo < hi && cookie.charCodeAt(lo) <= 32) lo++;
						while (hi > lo && cookie.charCodeAt(hi - 1) <= 32) hi--;
						if (lo < hi) {
							const eq = cookie.indexOf('=', lo);
							if (eq !== -1 && eq < hi) {
								this.cookies.setFromHeader(parsed, cookie.slice(lo, hi), true);
							}
						}
						start = end + 1;
					}
				}
			} catch {
				// ignore invalid URL
			}
		};

		const fetchHtmlText = async (
			targetUrl: string,
			signal: AbortSignal,
			preloadedHtml?: string,
			loadOptions?: DirectShadowMountOptions,
		): Promise<{ html: string; finalUrl: string }> => {
			const resolvedUrl = resolveMaybe(targetUrl, currentUrl) ?? targetUrl;
			if (typeof preloadedHtml === 'string') {
				return { html: preloadedHtml, finalUrl: resolvedUrl };
			}
			const wantBundle =
				loadOptions?.useEdgeBundle !== false && this.useEdgeBundle;
			const pbClient = wantBundle
				? this.getEdgeBundleClient(
						loadOptions?.edgeBundleEndpoint ?? options?.edgeBundleEndpoint,
					)
				: null;
			if (pbClient && !pbClient.isBackedOff()) {
				try {
					let bundleHtml: string | null = null;
					let bundleUrl = resolvedUrl;
					const headers: Record<string, string> = {
						...this.defaultHeaders,
						accept: 'text/html,application/xhtml+xml,*/*;q=0.9',
					};
					const ck = getCookiesForUrl(resolvedUrl);
					if (ck) headers['Cookie'] = ck;
					await pbClient.fetchBundle(
						{ url: resolvedUrl, method: 'GET', headers, signal },
						async (entry) => {
							const entryUrl = entry.finalUrl || bundleUrl;
							let entryParsedUrl: URL | null | undefined;
							for (const [hk, hv] of entry.headers) {
								if (
									hv &&
									hk.length === 10 &&
									(hk === 'set-cookie' ||
										hk === 'Set-Cookie' ||
										((hk.charCodeAt(0) | 32) === 115 &&
											(hk.charCodeAt(1) | 32) === 101 &&
											(hk.charCodeAt(2) | 32) === 116 &&
											hk.charCodeAt(3) === 45 &&
											(hk.charCodeAt(4) | 32) === 99 &&
											(hk.charCodeAt(5) | 32) === 111 &&
											(hk.charCodeAt(6) | 32) === 111 &&
											(hk.charCodeAt(7) | 32) === 107 &&
											(hk.charCodeAt(8) | 32) === 105 &&
											(hk.charCodeAt(9) | 32) === 101))
								) {
									if (entryParsedUrl === undefined) {
										if (!entryUrl || entryUrl.indexOf(':') === -1) {
											entryParsedUrl = null;
										} else {
											try {
												entryParsedUrl = new URL(entryUrl);
											} catch {
												entryParsedUrl = null;
											}
										}
									}
									if (entryParsedUrl) {
										this.cookies.setFromHeader(entryParsedUrl, hv, false);
									}
								}
							}
							if (entry.entryType === PB_ENTRY_TYPE.DOM_SNAPSHOT) {
								try {
									const snap = decodeDomSnapshotPayload(entry.payload);
									if (snap.html) {
										bundleHtml = snap.html;
										bundleUrl = snap.finalUrl || entryUrl;
									}
								} catch {
									// Fallback to ENTRY_HTML when snapshot fails to decode.
								}
							} else if (
								entry.entryType === PB_ENTRY_TYPE.HTML &&
								bundleHtml === null
							) {
								bundleHtml = textDecoder.decode(entry.payload);
								bundleUrl = entryUrl;
							} else if (
								entry.entryType === PB_ENTRY_TYPE.CSS ||
								entry.entryType === PB_ENTRY_TYPE.JS ||
								entry.entryType === PB_ENTRY_TYPE.FONT ||
								entry.entryType === PB_ENTRY_TYPE.ICON
							) {
								if (
									entry.status >= 200 &&
									entry.status < 400 &&
									entry.finalUrl
								) {
									const hObj: Record<string, string> = {};
									for (const [hk, hv] of entry.headers) {
										hObj[lowerHeaderKey(hk)] = hv;
									}
									this.cache.set(entry.finalUrl, {
										url: entry.finalUrl,
										status: entry.status,
										statusText: 'OK',
										contentType:
											entry.contentType || 'application/octet-stream',
										headers: hObj,
										bytes: entry.payload,
										size: entry.payload.byteLength,
										expiresAt: 0,
									});
								}
							}
						},
					);
					if (bundleHtml !== null) {
						return { html: bundleHtml, finalUrl: bundleUrl };
					}
				} catch {
					// Fall back transparently to direct transport fetch.
				}
			}
			const { entry } = await this.fetchNetwork(resolvedUrl, {
				method: 'GET',
				headers: {
					accept: 'text/html,application/xhtml+xml,*/*;q=0.9',
				},
				referrer: currentUrl,
				signal,
			});
			return {
				html: textDecoder.decode(entry.bytes),
				finalUrl: entry.url || resolvedUrl,
			};
		};

		const resolveShadowUrl = (rawUrl: string, baseUrl?: string): string => {
			const effectiveBase =
				baseUrl && baseUrl !== initialUrl ? baseUrl : currentUrl;
			if (options?.resolveUrl) {
				return options.resolveUrl(rawUrl, effectiveBase);
			}
			const trimmed = rawUrl.trim();
			if (!trimmed) return trimmed;
			const tc0 = trimmed.charCodeAt(0);
			if (tc0 === 35) return trimmed;
			const lc0 = tc0 | 32;
			if (lc0 === 106 || lc0 === 118 || lc0 === 100 || lc0 === 98) {
				const lower = trimmed.toLowerCase();
				if (
					(lc0 === 106 && lower.startsWith('javascript:')) ||
					(lc0 === 118 && lower.startsWith('vbscript:'))
				) {
					return '';
				}
				if (
					(lc0 === 100 && lower.startsWith('data:')) ||
					(lc0 === 98 && lower.startsWith('blob:'))
				) {
					return trimmed;
				}
			}
			return resolveMaybe(trimmed, effectiveBase) ?? trimmed;
		};

		const t0 = performance.now();
		const initialLoaded = await fetchHtmlText(
			url,
			ac.signal,
			options?.html,
			options,
		);
		const tHtml = performance.now();
		currentUrl = initialLoaded.finalUrl;
		if (options?.preload !== false) {
			this.warmHtmlAssets(initialLoaded.html, currentUrl, ac.signal);
		}

		const onOpenHandler = options?.onOpen ?? this.onOpen;
		const frameBridgeName = options?.frameBridge ?? this.frameBridge;
		const frameMessageHandler = options?.onFrameMessage
			? (data: unknown) => options.onFrameMessage!(data, handle)
			: this.onFrameMessage
				? (data: unknown) =>
						this.onFrameMessage!(data, handle as unknown as DirectFrame)
				: undefined;

		const shadowOpts: ShadowFrameOptions = {
			url: currentUrl,
			isolation: options?.isolation ?? 'ad',
			workerUrl: options?.workerUrl,
			inProcess: options?.inProcess,
			hostDocument: options?.hostDocument,
			hostEnv: this.collectShadowHostEnv(),
			initialCookies: getCookiesForUrl(currentUrl),
			onCookieChange: (cookie: string, rawCookie?: string) => {
				ingestCookiesForUrl(currentUrl, cookie, rawCookie);
			},
			frameBridge: frameBridgeName,
			onFrameMessage: frameMessageHandler,
			onOpen: onOpenHandler
				? (req) => {
						const resolvedUrl = resolveMaybe(req.url, currentUrl) ?? req.url;
						onOpenHandler(resolvedUrl, req.target, req.features);
					}
				: undefined,
			onHostInteract: options?.onHostInteract,
			resolveUrl: resolveShadowUrl,
			fetchHtml: async (targetUrl: string) => {
				const loaded = await fetchHtmlText(targetUrl, ac.signal);
				return {
					html: loaded.html,
					url: loaded.finalUrl,
					cookies: getCookiesForUrl(loaded.finalUrl),
				};
			},
			fetchResource: async (
				targetUrl: string,
				init?: VdomResourceRequestInit,
			) => {
				const resolvedUrl = resolveMaybe(targetUrl, currentUrl) ?? targetUrl;
				const method = init?.method || 'GET';
				const headers: Record<string, string> = init?.headers
					? { ...init.headers }
					: {};
				if (!headers.accept && !headers.Accept) {
					if (init?.kind === 'script') {
						headers.accept = '*/*';
					} else if (init?.kind === 'stylesheet') {
						headers.accept = 'text/css,*/*;q=0.1';
					}
				}
				const entry = await this.fetchRaw(resolvedUrl, {
					method,
					headers: hasOwnKey(headers) ? headers : undefined,
					body: init?.body,
					referrer: currentUrl,
					signal: ac.signal,
				});
				return textDecoder.decode(entry.bytes);
			},
			fetchBinaryResource: async (
				targetUrl: string,
				init?: {
					method?: string;
					headers?: Record<string, string>;
					body?: string | Uint8Array;
				},
			) => {
				const resolvedUrl = resolveMaybe(targetUrl, currentUrl) ?? targetUrl;
				const method = init?.method || 'GET';
				const headers: Record<string, string> = init?.headers
					? { ...init.headers }
					: {};
				const entry = await this.fetchRaw(resolvedUrl, {
					method,
					headers: hasOwnKey(headers) ? headers : undefined,
					body: init?.body as BodyInit | undefined,
					referrer: currentUrl,
					signal: ac.signal,
				});
				const respHeaders: Record<string, string> = { ...entry.headers };
				if (!respHeaders['content-type'] && entry.contentType) {
					respHeaders['content-type'] = entry.contentType;
				}
				return {
					status: entry.status,
					statusText: entry.statusText,
					url: entry.url || resolvedUrl,
					headers: respHeaders,
					body: entry.bytes.slice(),
				};
			},
			onNavigate: (
				navUrl: string,
				info?: { method?: string; tabId?: string },
			) => {
				const resolvedUrl = resolveMaybe(navUrl, currentUrl) ?? navUrl;
				if (options?.onNavigate) {
					if (options.onNavigate(resolvedUrl, info) === false) return;
				} else if (this.onNavigate) {
					if (
						this.onNavigate(resolvedUrl, handle as unknown as DirectFrame) ===
						false
					) {
						return;
					}
				} else if (onOpenHandler) {
					onOpenHandler(resolvedUrl);
					return;
				}
				void handle.navigate(resolvedUrl).catch((error) => {
					this.onError?.({ url: resolvedUrl, stage: 'mount', error });
				});
			},
			onError: this.onError
				? (error: Error) => {
						this.onError?.({ url: currentUrl, stage: 'script', error });
					}
				: undefined,
		};

		const shadowFrame = createShadowFrame(container, shadowOpts);

		const runLoad = async (
			targetUrl: string,
			loadOptions?: DirectShadowMountOptions,
		): Promise<DirectMountTiming> => {
			const loadT0 = performance.now();
			const loaded = await fetchHtmlText(
				targetUrl,
				ac.signal,
				loadOptions?.html,
				loadOptions,
			);
			const loadTHtml = performance.now();
			currentUrl = loaded.finalUrl;
			if (loadOptions?.preload !== false && options?.preload !== false) {
				this.warmHtmlAssets(loaded.html, currentUrl, ac.signal);
			}
			shadowFrame.loadHTML(loaded.html, currentUrl);
			const loadTMount = performance.now();
			return {
				htmlFetchMs: loadTHtml - loadT0,
				preloadMs: 0,
				rewriteMs: 0,
				mountMs: loadTMount - loadTHtml,
				totalMs: loadTMount - loadT0,
			};
		};

		const handle: DirectShadowFrame = {
			container,
			shadowFrame,
			get url() {
				return currentUrl;
			},
			timing: {
				htmlFetchMs: 0,
				preloadMs: 0,
				rewriteMs: 0,
				mountMs: 0,
				totalMs: 0,
			},
			postMessage: (data: unknown, targetOrigin = '*') => {
				shadowFrame.postMessage(data, targetOrigin);
			},
			navigate: async (
				nextUrl: string,
				navOptions?: DirectShadowMountOptions,
			) => {
				ac.abort();
				ac = new AbortController();
				currentUrl = nextUrl;
				handle.timing = await runLoad(nextUrl, navOptions);
				return handle.timing;
			},
			destroy: () => {
				ac.abort();
				shadowFrame.dispose();
			},
		};

		shadowFrame.loadHTML(initialLoaded.html, currentUrl);
		const tMount = performance.now();
		handle.timing = {
			htmlFetchMs: tHtml - t0,
			preloadMs: 0,
			rewriteMs: 0,
			mountMs: tMount - tHtml,
			totalMs: tMount - t0,
		};
		return handle;
	}

	async prefetch(
		urls: string[],
		kind: 'script' | 'style' | 'raw' = 'script',
	): Promise<void> {
		await Promise.all(
			urls.map((u) => {
				if (kind === 'script') return this.fetchScript(u).catch(() => {});
				if (kind === 'style') return this.fetchStylesheet(u).catch(() => {});
				return this.fetchRaw(u).catch(() => {});
			}),
		);
	}

	private revokeModuleBlobs(): void {
		if (this.moduleBlobUrls.size > 0) {
			for (const blobUrl of this.moduleBlobUrls.values()) {
				try {
					URL.revokeObjectURL(blobUrl);
				} catch {
					// Ignore invalid or already revoked blob URLs.
				}
			}
			this.moduleBlobUrls.clear();
		}
		this.inflightModuleBlobs.clear();
	}

	clearCache(): void {
		this.cache.clear();
		this.cookies.clear();
		this.revokeModuleBlobs();
	}

	stats(): DirectCacheStats {
		return this.cache.stats();
	}

	dispose(): void {
		this.cache.clear();
		this.cookies.clear();
		this.revokeModuleBlobs();
		if (this.ownedTransport) {
			this.ownedTransport.close();
			this.ownedTransport = null;
		}
		if (this.asyncWorker) {
			this.asyncWorker.dispose();
			this.asyncWorker = null;
		}
		if (this.syncRewriter) {
			this.syncRewriter.dispose();
			this.syncRewriter = null;
		}
	}
}

/**
 * Creates a No-SW DirectLoader asynchronously (compiling `core.wasm` if
 * `wasm` is provided, and spawning an off-main-thread rewrite worker pool when
 * `workerRewriter !== false`).
 */
export async function createDirectLoader(
	options: DirectLoaderOptions,
): Promise<DirectLoader> {
	const apiName = options.apiName || '$s$d';
	const externalRewriter = options.rewriter ?? null;
	let syncRewriter: SyncRewriter | null = null;
	let asyncWorker: AsyncRewriter | null = null;
	if (options.wasm) {
		const base = typeof location !== 'undefined' ? location.href : undefined;
		const mod = await compileModule(options.wasm, base);
		if (!externalRewriter) {
			syncRewriter = createDirectSyncRewriter(mod, apiName);
		}
		if (options.workerRewriter !== false && !options.asyncRewrite) {
			asyncWorker = createDirectRewriteWorker(mod, apiName);
		}
	}
	return new DirectLoaderImpl(
		options,
		externalRewriter,
		syncRewriter,
		asyncWorker,
	);
}

/**
 * Creates a No-SW DirectLoader synchronously from precompiled WASM bytes
 * or a `WebAssembly.Module`.
 */
export function createDirectLoaderSync(
	options: DirectLoaderSyncOptions,
): DirectLoader {
	const apiName = options.apiName || '$s$d';
	const externalRewriter = options.rewriter ?? null;
	let syncRewriter: SyncRewriter | null = null;
	let asyncWorker: AsyncRewriter | null = null;
	if (options.wasm) {
		const mod =
			options.wasm instanceof WebAssembly.Module
				? options.wasm
				: compileModuleSync(options.wasm);
		if (!externalRewriter) {
			syncRewriter = createDirectSyncRewriter(mod, apiName);
		}
		if (options.workerRewriter !== false && !options.asyncRewrite) {
			asyncWorker = createDirectRewriteWorker(mod, apiName);
		}
	}
	return new DirectLoaderImpl(
		options,
		externalRewriter,
		syncRewriter,
		asyncWorker,
	);
}

export interface WorkerGtagOptions {
	/** GA4 measurement id (`G-XXXXXXX`). */
	measurementId: string;
	/** Collection endpoint (default: `https://www.google-analytics.com/g/collect`). */
	endpoint?: string;
	/** Window to install `dataLayer` and `gtag` on (default: `globalThis`). */
	target?: Record<string, unknown>;
	/** Global name of the data layer array (default: `dataLayer`). */
	dataLayerName?: string;
	/** Optional DirectLoader: events ride its transport (cookies + `X-Real-IP`) instead of `sendBeacon`/`fetch`. */
	loader?: DirectLoader;
	/** Optional pre-built Worker (for tests and custom bundling); a Blob Worker is spawned when omitted. */
	worker?: WorkerGtagWorkerLike;
	/** Send `page_view` right away (default: true). */
	pageView?: boolean;
	/** Page location reported to GA (default: `target.location.href`). */
	docLocation?: string;
	/** Page title reported to GA. */
	pageTitle?: string;
}

export interface WorkerGtagWorkerLike {
	postMessage(message: unknown): void;
	terminate?(): void;
}

export interface WorkerGtag {
	/** The installed `gtag(...args)` function. */
	readonly gtag: (...args: unknown[]) => void;
	/** Number of events handed to the worker. */
	readonly sent: number;
	/** Remove the globals and terminate the worker. */
	dispose(): void;
}

const WORKER_GTAG_SOURCE = `
let cid = null;
let queue = [];
let timer = null;
function clientId() {
	if (!cid) cid = Math.floor(Math.random() * 2147483647) + '.' + Math.floor(Date.now() / 1000);
	return cid;
}
async function flush(cfg) {
	timer = null;
	const batch = queue;
	queue = [];
	for (const ev of batch) {
		const q = new URLSearchParams({
			v: '2', tid: cfg.measurementId, cid: clientId(), en: ev.name,
			dl: cfg.docLocation || '', dt: cfg.pageTitle || '',
		});
		const params = ev.params;
		if (params) {
			for (const k in params) {
				if (Object.prototype.hasOwnProperty.call(params, k)) {
					q.set('ep.' + k, String(params[k]));
				}
			}
		}
		const url = cfg.endpoint + '?' + q.toString();
		try {
			await fetch(url, { method: 'POST', mode: 'no-cors', keepalive: true });
		} catch (_) {}
	}
}
self.onmessage = (e) => {
	const m = e.data;
	if (m && m.type === 'event') {
		queue.push(m.event);
		if (!timer) timer = setTimeout(() => flush(m.cfg), 50);
	}
};
`;

function gtagArgsToEvent(
	args: unknown[],
): { name: string; params: Record<string, unknown> } | null {
	if (args[0] === 'event' && typeof args[1] === 'string') {
		const params =
			args[2] && typeof args[2] === 'object'
				? (args[2] as Record<string, unknown>)
				: {};
		return { name: args[1], params };
	}
	return null;
}

/**
 * Installs `window.dataLayer` + `window.gtag(...)` as a thin queue on the main
 * thread; events are forwarded to a dedicated Web Worker that sends the GA4
 * hits, so analytics never block the main thread.
 */
export function createWorkerGtag(options: WorkerGtagOptions): WorkerGtag {
	const target = (options.target ?? globalThis) as Record<string, unknown>;
	const dlName = options.dataLayerName ?? 'dataLayer';
	const endpoint =
		options.endpoint ?? 'https://www.google-analytics.com/g/collect';
	const loc = (target.location as { href?: string } | undefined)?.href;
	const cfg = {
		measurementId: options.measurementId,
		endpoint,
		docLocation: options.docLocation ?? loc ?? '',
		pageTitle: options.pageTitle ?? '',
	};
	let worker: WorkerGtagWorkerLike | null = options.worker ?? null;
	let blobUrl: string | null = null;
	if (!worker && typeof Worker === 'function' && typeof Blob === 'function') {
		try {
			blobUrl = URL.createObjectURL(
				new Blob([WORKER_GTAG_SOURCE], { type: 'text/javascript' }),
			);
			worker = new Worker(blobUrl);
		} catch {
			worker = null;
		}
	}

	const dataLayer: unknown[] = Array.isArray(target[dlName])
		? (target[dlName] as unknown[])
		: [];
	target[dlName] = dataLayer;
	let sent = 0;

	const dispatch = (name: string, params: Record<string, unknown>): void => {
		sent += 1;
		if (worker) {
			worker.postMessage({ type: 'event', cfg, event: { name, params } });
			return;
		}
		// No Worker available: fall back to a non-blocking beacon/fetch.
		const q = new URLSearchParams({
			v: '2',
			tid: cfg.measurementId,
			cid: `${Math.floor(Math.random() * 2147483647)}.${Math.floor(Date.now() / 1000)}`,
			en: name,
			dl: cfg.docLocation,
		});
		for (const k in params) {
			if (Object.prototype.hasOwnProperty.call(params, k)) {
				q.set(`ep.${k}`, String(params[k]));
			}
		}
		const url = `${endpoint}?${q.toString()}`;
		if (options.loader) {
			void options.loader.prefetch([url], 'raw').catch(() => {});
		} else if (
			typeof navigator !== 'undefined' &&
			typeof navigator.sendBeacon === 'function'
		) {
			navigator.sendBeacon(url);
		} else if (typeof fetch === 'function') {
			void fetch(url, {
				method: 'POST',
				mode: 'no-cors',
				keepalive: true,
			}).catch(() => {});
		}
	};

	const gtag = (...args: unknown[]): void => {
		dataLayer.push(args);
		const ev = gtagArgsToEvent(args);
		if (ev) dispatch(ev.name, ev.params);
	};
	target.gtag = gtag;

	if (options.pageView !== false) {
		gtag('event', 'page_view', {
			page_location: cfg.docLocation,
			page_title: cfg.pageTitle,
		});
	}

	return {
		gtag,
		get sent() {
			return sent;
		},
		dispose() {
			if (target.gtag === gtag) delete target.gtag;
			if (worker) {
				try {
					worker.terminate?.();
				} catch {
					// ignore
				}
				worker = null;
			}
			if (blobUrl) URL.revokeObjectURL(blobUrl);
			blobUrl = null;
		},
	};
}
