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
	obfuscateId,
} from '../domObfuscate';
import type { JsRewriter, ModuleSource } from '../rewriter/index';
import { compileModule, compileModuleSync } from '../wasm/module';
import type { DirectLocation } from './access';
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
	ATTR_FRAME_SRC,
	ATTR_FRAME_SRCDOC,
	ATTR_IMG_SRC,
	ATTR_LINK_HREF,
	ATTR_MEDIA_SRC,
	ATTR_RAW_NAME,
	ATTR_SCRIPT_MODULE,
	ATTR_SCRIPT_SRC,
	installDirectShim,
	isSafeFramePayload,
	shortSafeFrameToken,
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
	/** Active ProxyTransport (Epoxy / Libcurl / RemoteTransport) */
	transport: ProxyTransport;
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

export interface DirectLoader {
	/** Mount a remote URL directly into `iframe` with zero Service Worker */
	mount(
		iframe: HTMLIFrameElement,
		url: string,
		options?: DirectMountOptions,
	): Promise<DirectFrame>;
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
const MAX_REDIRECTS = 8;
const MAX_CSS_PREFETCH_URLS = 16;
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
const ORIGIN_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const MEDIA_TAGS = new Set(['video', 'audio', 'source']);

// Single-pass HTML token alternation: consumes <script>...</script> and
// <style>...</style> as atomic tokens so inlined JS/CSS is never re-scanned!
const RE_HTML_TOKEN =
	/<script\b([^>]*)>([\s\S]*?)<\/script>|<style\b([^>]*)>([\s\S]*?)<\/style>|<link\b([^>]*)>|<([a-z][a-z0-9:-]*)(\s[^>]*?)(\/?)>/gi;
const RE_PRELOAD_TOKEN =
	/<script\b([^>]*)>|<link\b([^>]*)>|<style\b[^>]*>([\s\S]*?)<\/style>/gi;
const RE_ATTR =
	/\s+([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
const RE_SRC = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const RE_HREF = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const RE_TYPE = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const RE_TYPE_MODULE = /\btype\s*=\s*(?:"module"|'module'|module)/i;
const RE_REL_STYLESHEET =
	/\brel\s*=\s*(?:"[^"]*stylesheet[^"]*"|'[^']*stylesheet[^']*'|stylesheet)/i;
const RE_STRIP_SRC = /\s*\bsrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i;
const RE_STRIP_HREF = /\s*\bhref\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i;
const RE_CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)/gi;

function mintDirectKey(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	let hex = '';
	for (let i = 0; i < bytes.length; i++) {
		hex += bytes[i]!.toString(16).padStart(2, '0');
	}
	return hex;
}

function escapeAttrVal(v: string): string {
	return v.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

function unescapeAttrVal(v: string): string {
	if (!v.includes('&')) return v;
	return v
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&amp;/g, '&');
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
	if (!body) return new Uint8Array(0);
	if (body instanceof Uint8Array) return body;
	if (body instanceof ArrayBuffer) return new Uint8Array(body);
	if (typeof body === 'string') return textEncoder.encode(body);
	if ('arrayBuffer' in body) {
		return new Uint8Array(await body.arrayBuffer());
	}
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (value && value.byteLength) {
			chunks.push(value);
			total += value.byteLength;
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
	const headers: Record<string, string> = {};
	const setCookies: string[] = [];
	if (Array.isArray(raw)) {
		for (let i = 0; i < raw.length; i++) {
			const pair = raw[i]!;
			const lower = pair[0].toLowerCase();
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
	for (const k of Object.keys(rec)) {
		const lower = k.toLowerCase();
		const val = rec[k];
		if (val === undefined) continue;
		if (lower === 'set-cookie') {
			if (Array.isArray(val)) {
				for (let i = 0; i < val.length; i++) setCookies.push(val[i]!);
			} else {
				setCookies.push(val);
			}
			continue;
		}
		headers[lower] = Array.isArray(val) ? val.join(', ') : val;
	}
	return { headers, setCookies };
}

function escapeScriptClose(js: string): string {
	return js.includes('</') ? js.replace(/<\/(script)/gi, '<\\/$1') : js;
}

function resolveMaybe(raw: string, base: string): string | null {
	const trimmed = raw.trim();
	if (
		!trimmed ||
		trimmed.startsWith('data:') ||
		trimmed.startsWith('blob:') ||
		trimmed.startsWith('about:') ||
		trimmed.startsWith('javascript:') ||
		trimmed.startsWith('#')
	) {
		return null;
	}
	try {
		return new URL(trimmed, base).href;
	} catch {
		return null;
	}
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

function replaceCssUrls(
	css: string,
	baseUrl: string,
	resolvedBlobs?: Map<string, string>,
	cacheLookup?: (url: string) => string | undefined,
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
			return full;
		},
	);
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
	private windowOrigins = new WeakMap<Window, string>();
	private windowLocations = new WeakMap<Window, DirectLocation>();
	private rawIframeNames = new WeakMap<HTMLIFrameElement, string>();
	private frameGenerations = new WeakMap<HTMLIFrameElement, number>();
	private bridge: DirectHostBridge;

	constructor(
		options: DirectLoaderOptions,
		externalRewriter: JsRewriter | null,
		syncRewriter: SyncRewriter | null,
		asyncWorker: AsyncRewriter | null,
	) {
		this.transport = options.transport;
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
		this.defaultHeaders = options.defaultHeaders ?? {};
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
			rewriteHtmlFragment: (html, baseUrl) =>
				this.rewriteHtmlSync(html, baseUrl),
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
					const win = iframe.contentWindow as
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
		let method = (init?.method || 'GET').toUpperCase();
		let body = init?.body ?? null;

		try {
			for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
				// Case-insensitive header dedupe so HTTP/2 and HTTP/3 never see
				// duplicate headers with differing casing (e.g. User-Agent / user-agent).
				const headerMap = new Map<string, [string, string]>();
				for (const k of Object.keys(this.defaultHeaders)) {
					headerMap.set(k.toLowerCase(), [k, this.defaultHeaders[k]!]);
				}
				if (init?.headers) {
					for (const k of Object.keys(init.headers)) {
						headerMap.set(k.toLowerCase(), [k, init.headers[k]!]);
					}
				}
				if (init?.referrer && !headerMap.has('referer')) {
					headerMap.set('referer', ['Referer', init.referrer]);
				}
				if (ORIGIN_METHODS.has(method) && !headerMap.has('origin')) {
					let originVal = init?.origin;
					if (!originVal && init?.referrer) {
						try {
							originVal = new URL(init.referrer).origin;
						} catch {
							// ignore
						}
					}
					if (originVal) headerMap.set('origin', ['Origin', originVal]);
				}
				const cookie = this.cookies.getHeader(currentUrl, false);
				if (cookie && !headerMap.has('cookie')) {
					headerMap.set('cookie', ['Cookie', cookie]);
				}
				const reqHeaders: RawHeaders = Array.from(headerMap.values());

				const resp = await this.transport.request(
					currentUrl,
					method,
					body,
					reqHeaders,
					init?.signal,
				);
				const { headers, setCookies } = normalizeHeaders(resp.headers);
				for (let i = 0; i < setCookies.length; i++) {
					this.cookies.setFromHeader(currentUrl, setCookies[i]!, false);
				}

				if (REDIRECT_CODES.has(resp.status) && headers['location']) {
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
		const method = (init?.method || 'GET').toUpperCase();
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
				// If CSP broke all worker slots asynchronously, drop the pool so
				// subsequent scripts go straight to the sync rewriter.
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

	private async fetchScriptBlobUrl(
		url: string,
		isModule = false,
		signal?: AbortSignal,
	): Promise<string> {
		const code = await this.fetchScript(url, isModule, signal);
		const cached = this.cache.get(url);
		if (cached?.scriptBlobUrl) return cached.scriptBlobUrl;
		const blobUrl = URL.createObjectURL(
			new Blob([code], { type: 'text/javascript' }),
		);
		if (cached) cached.scriptBlobUrl = blobUrl;
		return blobUrl;
	}

	private rewriteCss(
		css: string,
		baseUrl: string,
		resolvedBlobs?: Map<string, string>,
	): string {
		if (!css) return css;
		const withUrls = replaceCssUrls(
			css,
			baseUrl,
			resolvedBlobs,
			(u) => this.cache.get(u)?.blobUrl,
		);
		return this.obfuscateKey
			? obfuscateCSS(withUrls, this.obfuscateKey, '')
			: withUrls;
	}

	private async fetchStylesheet(
		url: string,
		signal?: AbortSignal,
	): Promise<string> {
		const cached = this.cache.get(url);
		if (cached?.rewrittenCss !== undefined) return cached.rewrittenCss;
		const pending = this.inflightStyles.get(url);
		if (pending) return pending;

		const task = (async () => {
			const entry = await this.fetchRaw(url, { method: 'GET', signal });
			if (entry.rewrittenCss !== undefined) return entry.rewrittenCss;
			const raw = textDecoder.decode(entry.bytes);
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

	/**
	 * Single-pass synchronous HTML rewriter (used for initial markup,
	 * `document.write()`, and `innerHTML`/`insertAdjacentHTML`).
	 * Consumes `<script>...</script>`, `<style>...</style>`, `<link ...>`, and
	 * opening tags in one pass so inlined JS/CSS is never re-scanned.
	 */
	private rewriteHtmlSync(
		html: string,
		baseUrl: string,
		inlinedScripts?: Map<string, string>,
		inlinedStyles?: Map<string, string>,
		cssBlobs?: Map<string, string>,
	): string {
		if (!html || !html.includes('<')) return html;
		const key = this.obfuscateKey;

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
				// Branch 1: <script ...>...</script>
				if (scriptAttrs !== undefined) {
					const typeMatch = RE_TYPE.exec(scriptAttrs);
					const scriptType = (
						typeMatch?.[1] ??
						typeMatch?.[2] ??
						typeMatch?.[3] ??
						''
					).toLowerCase();
					if (
						scriptType &&
						scriptType !== 'text/javascript' &&
						scriptType !== 'application/javascript' &&
						scriptType !== 'module'
					) {
						return full; // JSON-LD / template / non-JS script
					}
					const isModule = scriptType === 'module';
					const srcMatch = RE_SRC.exec(scriptAttrs);
					if (srcMatch) {
						const rawSrc = unescapeAttrVal(
							srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? '',
						);
						const resolved = resolveMaybe(rawSrc, baseUrl);
						if (!resolved) return full;
						const cachedJs =
							inlinedScripts?.get(resolved) ??
							this.cache.get(resolved)?.rewrittenJs;
						if (cachedJs !== undefined) {
							const cleanAttrs = scriptAttrs.replace(RE_STRIP_SRC, '');
							return `<script${cleanAttrs}>${escapeScriptClose(cachedJs)}</script>`;
						}
						const cleanAttrs = scriptAttrs.replace(RE_STRIP_SRC, '');
						const modAttr = isModule ? ` ${ATTR_SCRIPT_MODULE}="1"` : '';
						return `<script${cleanAttrs} ${ATTR_SCRIPT_SRC}="${escapeAttrVal(resolved)}"${modAttr}></script>`;
					}
					const body = scriptBody ?? '';
					if (!body.trim()) return full;
					const rewritten = escapeScriptClose(
						this.rewriteScript(body, baseUrl, isModule),
					);
					return `<script${scriptAttrs}>${rewritten}</script>`;
				}

				// Branch 2: <style ...>...</style>
				if (styleAttrs !== undefined) {
					return `<style${styleAttrs}>${this.rewriteCss(styleBody ?? '', baseUrl, cssBlobs)}</style>`;
				}

				// Branch 3: <link ...>
				if (linkAttrs !== undefined) {
					if (!RE_REL_STYLESHEET.test(linkAttrs)) return full;
					const hrefMatch = RE_HREF.exec(linkAttrs);
					if (!hrefMatch) return full;
					const rawHref = unescapeAttrVal(
						hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? '',
					);
					const resolved = resolveMaybe(rawHref, baseUrl);
					if (!resolved) return full;
					const cachedCss =
						inlinedStyles?.get(resolved) ??
						this.cache.get(resolved)?.rewrittenCss;
					if (cachedCss !== undefined) {
						return `<style>${cachedCss}</style>`;
					}
					const cleanAttrs = linkAttrs.replace(RE_STRIP_HREF, '');
					return `<link${cleanAttrs} ${ATTR_LINK_HREF}="${escapeAttrVal(resolved)}">`;
				}

				// Branch 4: general opening tag <tag attrs>
				if (tag === undefined || tagAttrs === undefined) return full;
				const lowerTag = tag.toLowerCase();
				if (
					lowerTag === 'script' ||
					lowerTag === 'style' ||
					lowerTag === 'link'
				)
					return full;
				const isMedia = MEDIA_TAGS.has(lowerTag);
				if (!key && lowerTag !== 'img' && lowerTag !== 'iframe' && !isMedia) {
					return full;
				}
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
						const lower = name.toLowerCase();
						const rawVal = dq ?? sq ?? uq ?? '';
						const val = unescapeAttrVal(rawVal);
						const q = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';

						if (lower === 'src' && lowerTag === 'img') {
							const resolved = resolveMaybe(val, baseUrl);
							if (resolved) {
								const blob = this.cache.get(resolved)?.blobUrl;
								if (blob) return ` src="${blob}"`;
								return ` ${ATTR_IMG_SRC}="${escapeAttrVal(resolved)}"`;
							}
						}
						if (lower === 'src' && isMedia) {
							const resolved = resolveMaybe(val, baseUrl);
							if (resolved) {
								const blob = this.cache.get(resolved)?.blobUrl;
								if (blob) return ` src="${blob}"`;
								return ` ${ATTR_MEDIA_SRC}="${escapeAttrVal(resolved)}"`;
							}
						}
						if (lower === 'src' && lowerTag === 'iframe') {
							const resolved = resolveMaybe(val, baseUrl);
							if (resolved) {
								return ` ${ATTR_FRAME_SRC}="${escapeAttrVal(resolved)}"`;
							}
						}
						if (lower === 'srcdoc' && lowerTag === 'iframe') {
							return ` ${ATTR_FRAME_SRCDOC}=${q}${rawVal}${q}`;
						}
						if (lower === 'name' && lowerTag === 'iframe' && key) {
							extraAttrs += ` ${ATTR_RAW_NAME}="${escapeAttrVal(val)}"`;
							const encoded = isSafeFramePayload(val)
								? shortSafeFrameToken(val, key)
								: obfuscateId(val, key);
							return ` ${name}=${q}${encoded}${q}`;
						}
						if (key) {
							if (lower === 'id' || lower === 'name') {
								return ` ${name}=${q}${obfuscateId(val, key)}${q}`;
							}
							if (lower === 'class') {
								return ` ${name}=${q}${obfuscateClassList(val, key)}${q}`;
							}
							if (
								lower.charCodeAt(0) === 100 &&
								lower.startsWith('data-') &&
								!lower.startsWith('data-d-')
							) {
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
	 * `<link rel="stylesheet">`, and inline `<style>` `url(...)` references,
	 * fetching and rewriting all of them concurrently before mounting.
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

			if (scriptAttrs !== undefined) {
				const srcMatch = RE_SRC.exec(scriptAttrs);
				if (!srcMatch) continue;
				const resolved = resolveMaybe(
					unescapeAttrVal(srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? ''),
					baseUrl,
				);
				if (!resolved || seen.has(`s:${resolved}`)) continue;
				seen.add(`s:${resolved}`);
				const isModule = RE_TYPE_MODULE.test(scriptAttrs);
				tasks.push(
					this.fetchScript(resolved, isModule, signal)
						.then((code) => {
							scripts.set(resolved, code);
						})
						.catch(() => {}),
				);
			} else if (linkAttrs !== undefined) {
				if (!RE_REL_STYLESHEET.test(linkAttrs)) continue;
				const hrefMatch = RE_HREF.exec(linkAttrs);
				if (!hrefMatch) continue;
				const resolved = resolveMaybe(
					unescapeAttrVal(hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? ''),
					baseUrl,
				);
				if (!resolved || seen.has(`c:${resolved}`)) continue;
				seen.add(`c:${resolved}`);
				tasks.push(
					this.fetchStylesheet(resolved, signal)
						.then((css) => {
							styles.set(resolved, css);
						})
						.catch(() => {}),
				);
			} else if (styleBody !== undefined) {
				const urls = collectCssUrls(styleBody, baseUrl);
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

		const win = iframe.contentWindow as
			(Window & typeof globalThis & Record<string | symbol, unknown>) | null;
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
		// Use native writeInitial so already-rewritten markup is NEVER double-rewritten.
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
						this.windowOrigins.get(win) ?? new URL(currentUrl).origin;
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

	clearCache(): void {
		this.cache.clear();
		this.cookies.clear();
	}

	stats(): DirectCacheStats {
		return this.cache.stats();
	}

	dispose(): void {
		this.cache.clear();
		this.cookies.clear();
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
