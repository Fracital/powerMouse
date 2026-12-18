/**
 * Universal Service Worker mode 1-RTT Page Bundler (`src/server/edgeBundle.ts`).
 *
 * Intercepts top-level HTML document navigations in the Service Worker, issues
 * an encrypted 1-RTT `POST /_pb` request carrying the client's cached URL
 * hashes and RFC-matched `Cookie` header, applies returned `Set-Cookie` headers
 * strictly scoped to each entry's `finalUrl`, and pre-populates an in-memory
 * subresource cache so subsequent `<script>`, `<link>`, font, and icon requests
 * are answered in ~0ms locally with zero extra network RTTs.
 *
 * Falls back transparently to normal transport fetch with a 60s negative
 * backoff when `/_pb` is unavailable (e.g. 404/503/network error on dev hosts).
 */

import { BareResponse } from '@mercuryworkshop/proxy-transports';
import {
	applyCompressionFlags,
	buildBrowserIdentityHeaders,
	ClientCacheManifest,
	decodeDomSnapshotPayload,
	decodeStateHydratePayload,
	decodeWsHandoffPayload,
	encodePageBundleRequest,
	inflatePageBundleEntry,
	normalizeWsHandoffUrl,
	PageBundleStreamDecoder,
	PB_DEFAULT_ENDPOINT,
	PB_DEFAULT_FLAGS,
	PB_ENTRY_TYPE,
	PB_FLAG,
	type DomSnapshotPayload,
	type PageBundleEntry,
	type StateHydratePayload,
	type WsHandoffPayload,
} from '../edgeBundleWire';
import { registrableDomain } from '../partition';
import { decodeReadyStatePayload, verifyReadyBundle } from '../readyStateWire';
import { getPublicSuffix } from '../suffix';
import type Cookies from './Cookies';
import type { CookieRequestContext, PublicSuffix } from './Cookies';

const DEFAULT_BACKOFF_MS = 60_000;
const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_HTML_TTL_MS = 15_000;
const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_WAIT_TIMEOUT_MS = 2_500;

const FORWARDED_NAV_HEADERS = new Set([
	'accept',
	'accept-language',
	'user-agent',
	'referer',
	'sec-ch-ua',
	'sec-ch-ua-mobile',
	'sec-ch-ua-platform',
	'sec-ch-viewport-width',
	'sec-ch-viewport-height',
	'sec-ch-dpr',
	'sec-ch-prefers-color-scheme',
	'sec-fetch-site',
	'sec-fetch-mode',
	'sec-fetch-dest',
	'sec-fetch-user',
	'upgrade-insecure-requests',
]);

const STATUS_EMPTY = new Set([101, 204, 205, 304]);

export type CookieJarLike = Pick<Cookies, 'get' | 'set'>;

export interface SwPreloadedEntry {
	entryType: number;
	status: number;
	finalUrl: string;
	origin: string;
	contentType: string;
	headers: Array<[string, string]>;
	payload: Uint8Array;
	storedAt: number;
}

export interface SwViewportIdentity {
	width: number;
	height: number;
	dpr?: number;
	screenWidth?: number;
	screenHeight?: number;
	userAgent?: string;
	acceptLanguage?: string;
	secChUa?: string;
	secChUaMobile?: string;
	secChUaPlatform?: string;
	colorScheme?: 'dark' | 'light';
}

export interface SwEdgeBundleOptions {
	endpoint?: string;
	fetchImpl?: typeof fetch;
	backoffMs?: number;
	cacheTtlMs?: number;
	maxEntries?: number;
	waitTimeoutMs?: number;
	publicSuffix?: PublicSuffix;
	defaultFlags?: number;
	/** Ask the edge for Brotli-packed entries when decodable (default true). */
	brotli?: boolean;
	/** Ask the edge for Gzip-packed entries as fallback (default true). */
	gzip?: boolean;
	/** Ask the edge for verified ready-state snapshots (`PB_FLAG.SSR`, default true). */
	readyState?: boolean;
	viewport?: SwViewportIdentity;
}

export interface SwNavigationBundleOptions {
	url: URL;
	method: string;
	requestHeaders: Headers;
	cookies: CookieJarLike;
	cookieContext: CookieRequestContext;
	allowCookies: boolean;
	partitionKey?: string;
	signal?: AbortSignal;
	waitUntil?: (promise: Promise<unknown>) => void;
	viewport?: SwViewportIdentity;
}

export interface SwNavigationBundleResult {
	response: BareResponse;
	finalUrl: string;
	redirected: boolean;
	background: Promise<void>;
}

function normalizeCacheUrl(
	raw: string,
): { key: string; origin: string; href: string } | null {
	try {
		const parsed = new URL(raw);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
			return null;
		parsed.hash = '';
		const href = parsed.href;
		return {
			key: `${parsed.origin}\0${href}`,
			origin: parsed.origin,
			href,
		};
	} catch {
		return null;
	}
}

function stripSetCookieHeaders(
	headers: ReadonlyArray<readonly [string, string]>,
): { setCookies: string[]; rest: Array<[string, string]> } {
	const setCookies: string[] = [];
	const rest: Array<[string, string]> = [];
	for (const [k, v] of headers) {
		if (k.toLowerCase() === 'set-cookie') {
			if (v) setCookies.push(v);
		} else {
			rest.push([k, v]);
		}
	}
	return { setCookies, rest };
}

/**
 * Apply `Set-Cookie` headers from a Page Bundle entry strictly scoped to that
 * entry's own `finalUrl`, enforcing RFC 6265bis (`__Host-`, `__Secure-`,
 * `Domain` suffix matching, `Path`, `HttpOnly`, `SameSite`) via STomp's
 * `CookieStore`.
 */
export async function applyBundledEntrySetCookies(
	entry: PageBundleEntry,
	topUrl: URL,
	cookies: CookieJarLike,
	publicSuffix: PublicSuffix,
	allowCookies: boolean,
	topPartitionKey?: string,
): Promise<Array<[string, string]>> {
	const { setCookies, rest } = stripSetCookieHeaders(entry.headers);
	if (!allowCookies || setCookies.length === 0) {
		return rest;
	}

	let entryUrl: URL;
	try {
		entryUrl = new URL(entry.finalUrl);
	} catch {
		return rest;
	}
	if (entryUrl.protocol !== 'http:' && entryUrl.protocol !== 'https:') {
		return rest;
	}

	const topSite = registrableDomain(topUrl.hostname, publicSuffix);
	const entrySite = registrableDomain(entryUrl.hostname, publicSuffix);
	const isCrossSite =
		entryUrl.protocol !== topUrl.protocol || entrySite !== topSite;
	const partitionKey = isCrossSite ? topSite : topPartitionKey;

	for (const header of setCookies) {
		await cookies
			.set(header, entryUrl, 'http', partitionKey, isCrossSite)
			.catch(() => {});
	}

	return rest;
}

export function buildBareResponseFromEntry(
	entry: SwPreloadedEntry,
	method = 'GET',
): BareResponse {
	const rawHeaders: Array<[string, string]> = entry.headers.map(([k, v]) => [
		k,
		v,
	]);
	const hasContentType = rawHeaders.some(
		([k]) => k.toLowerCase() === 'content-type',
	);
	if (entry.contentType && !hasContentType) {
		rawHeaders.push(['content-type', entry.contentType]);
	}

	const isEmpty =
		method.toUpperCase() === 'HEAD' || STATUS_EMPTY.has(entry.status);
	let body: Uint8Array<ArrayBuffer> | undefined;
	if (!isEmpty) {
		const copy = new Uint8Array(entry.payload.byteLength);
		copy.set(entry.payload);
		body = copy;
	}

	const response = new BareResponse(body, {
		status: entry.status,
		statusText: '',
		headers: rawHeaders,
	});
	response.url = entry.finalUrl;
	response.rawHeaders = rawHeaders;
	return response;
}

const swTextEncoder = new TextEncoder();

function escapeInlineScriptJson(value: unknown): string {
	return JSON.stringify(value)
		.replace(/</g, '\\u003c')
		.replace(/>/g, '\\u003e')
		.replace(/&/g, '\\u0026')
		.replace(/\u2028/g, '\\u2028')
		.replace(/\u2029/g, '\\u2029');
}

/**
 * Inject a compact inline hydration bootstrap into a server-rendered DOM
 * snapshot HTML for Service Worker mode so `window` globals, `localStorage`,
 * `sessionStorage`, and `document.cookie` are hydrated before client scripts run.
 */
export function injectSwSsrHydrationBootstrap(
	html: string,
	state: StateHydratePayload | null,
): string {
	if (!state) return html;
	const hasGlobals = state.globals && Object.keys(state.globals).length > 0;
	const hasLocal =
		state.storage?.localStorage &&
		Object.keys(state.storage.localStorage).length > 0;
	const hasSession =
		state.storage?.sessionStorage &&
		Object.keys(state.storage.sessionStorage).length > 0;
	const hasCookies = Array.isArray(state.cookies) && state.cookies.length > 0;
	if (!hasGlobals && !hasLocal && !hasSession && !hasCookies) {
		return html;
	}
	const payload = escapeInlineScriptJson({
		g: hasGlobals ? state.globals : undefined,
		l: hasLocal ? state.storage.localStorage : undefined,
		s: hasSession ? state.storage.sessionStorage : undefined,
		c: hasCookies ? state.cookies : undefined,
	});
	const bootstrap =
		`<script data-stomp-ssr-bootstrap="1">(function(d){` +
		`if(d.g){for(var k in d.g){try{window[k]=d.g[k];}catch(e){}}}` +
		`var ls=window['local'+'Storage'];if(d.l&&ls){for(var k in d.l){try{ls.setItem(k,d.l[k]);}catch(e){}}}` +
		`var ss=window['session'+'Storage'];if(d.s&&ss){for(var k in d.s){try{ss.setItem(k,d.s[k]);}catch(e){}}}` +
		`if(d.c){for(var i=0;i<d.c.length;i++){try{document.cookie=d.c[i];}catch(e){}}}` +
		`})(${payload});</script>`;

	const headMatch = /<head\b[^>]*>/i.exec(html);
	if (headMatch) {
		const idx = headMatch.index + headMatch[0].length;
		return html.slice(0, idx) + bootstrap + html.slice(idx);
	}
	const htmlMatch = /<html\b[^>]*>/i.exec(html);
	if (htmlMatch) {
		const idx = htmlMatch.index + htmlMatch[0].length;
		return html.slice(0, idx) + bootstrap + html.slice(idx);
	}
	return bootstrap + html;
}

export class SwEdgeBundleManager {
	readonly endpoint: string;
	readonly cacheManifest: ClientCacheManifest;
	private readonly fetchImpl: typeof fetch;
	private readonly backoffMs: number;
	private readonly cacheTtlMs: number;
	private readonly maxEntries: number;
	private readonly waitTimeoutMs: number;
	private readonly publicSuffix: PublicSuffix;
	private readonly defaultFlags: number;
	private readonly brotli: boolean;
	private readonly gzip: boolean;
	private readonly readyState: boolean;
	private readonly defaultViewport?: SwViewportIdentity;

	private backoffUntil = 0;
	private activeStreams = 0;
	private readonly subresources = new Map<string, SwPreloadedEntry>();
	private readonly redirectHtml = new Map<string, SwPreloadedEntry>();
	private readonly wsHandoffs = new Map<
		string,
		{ payload: WsHandoffPayload; expiresAt: number }
	>();
	private readonly waiters = new Map<
		string,
		Array<(entry: SwPreloadedEntry | null) => void>
	>();

	constructor(options: SwEdgeBundleOptions = {}) {
		this.endpoint = options.endpoint ?? PB_DEFAULT_ENDPOINT;
		this.cacheManifest = new ClientCacheManifest(2048);
		this.fetchImpl =
			options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
		this.backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
		this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
		this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
		this.waitTimeoutMs = options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
		this.publicSuffix = options.publicSuffix ?? getPublicSuffix;
		this.defaultFlags = options.defaultFlags ?? PB_DEFAULT_FLAGS;
		this.brotli = options.brotli !== false;
		this.gzip = options.gzip !== false;
		this.readyState = options.readyState !== false;
		this.defaultViewport = options.viewport;
	}

	isBackedOff(now = Date.now()): boolean {
		return this.backoffMs > 0 && now < this.backoffUntil;
	}

	resetBackoff(): void {
		this.backoffUntil = 0;
	}

	get subresourceCacheSize(): number {
		return this.subresources.size;
	}

	/** Record a URL already cached by the SW HTTP/memory cache so edge skips it. */
	recordCachedUrl(url: string): void {
		const norm = normalizeCacheUrl(url);
		if (norm) {
			this.cacheManifest.add(norm.href);
		}
	}

	clear(): void {
		this.subresources.clear();
		this.redirectHtml.clear();
		this.wsHandoffs.clear();
		this.flushAllWaiters();
	}

	/** Peek an unexpired server-handshaken WebSocket handoff for `url` without consuming it. */
	peekWsHandoff(url: string, now = Date.now()): WsHandoffPayload | null {
		const norm = normalizeWsHandoffUrl(url);
		if (!norm) return null;
		const rec = this.wsHandoffs.get(norm);
		if (!rec) return null;
		if (now >= rec.expiresAt) {
			this.wsHandoffs.delete(norm);
			return null;
		}
		return rec.payload;
	}

	/** Atomically consume an unexpired server-handshaken WebSocket handoff for `url`. */
	consumeWsHandoff(url: string, now = Date.now()): WsHandoffPayload | null {
		const norm = normalizeWsHandoffUrl(url);
		if (!norm) return null;
		const rec = this.wsHandoffs.get(norm);
		if (!rec) return null;
		this.wsHandoffs.delete(norm);
		if (now >= rec.expiresAt) {
			return null;
		}
		return rec.payload;
	}

	/**
	 * Consume a pre-populated HTML entry stored when a previous `/_pb` navigation
	 * followed a redirect and returned a synthetic 302 to `finalUrl`.
	 */
	takeRedirectHtml(url: string, method = 'GET'): BareResponse | null {
		const norm = normalizeCacheUrl(url);
		if (!norm) return null;
		const entry = this.redirectHtml.get(norm.key);
		if (!entry) return null;
		this.redirectHtml.delete(norm.key);
		if (Date.now() - entry.storedAt > DEFAULT_HTML_TTL_MS) {
			return null;
		}
		return buildBareResponseFromEntry(entry, method);
	}

	/**
	 * Look up a pre-populated subresource from the SW edge bundle cache.
	 * If a `/_pb` stream is still in flight, waits briefly for the entry to arrive.
	 */
	async matchSubresource(
		url: string,
		method = 'GET',
	): Promise<BareResponse | null> {
		const norm = normalizeCacheUrl(url);
		if (!norm) return null;

		const immediate = this.getFreshSubresource(norm.key);
		if (immediate) {
			return buildBareResponseFromEntry(immediate, method);
		}

		if (this.activeStreams <= 0 || this.waitTimeoutMs <= 0) {
			return null;
		}

		const awaited = await new Promise<SwPreloadedEntry | null>((resolve) => {
			let settled = false;
			const finish = (entry: SwPreloadedEntry | null) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(entry);
			};
			const timer = setTimeout(() => {
				const list = this.waiters.get(norm.key);
				if (list) {
					const idx = list.indexOf(finish);
					if (idx !== -1) list.splice(idx, 1);
					if (list.length === 0) this.waiters.delete(norm.key);
				}
				finish(null);
			}, this.waitTimeoutMs);

			let list = this.waiters.get(norm.key);
			if (!list) {
				list = [];
				this.waiters.set(norm.key, list);
			}
			list.push(finish);
		});

		return awaited ? buildBareResponseFromEntry(awaited, method) : null;
	}

	/**
	 * Attempt a 1-RTT `POST /_pb` Page Bundle fetch for a top-level HTML
	 * navigation. Returns `null` on 404/503/network error/backoff so the caller
	 * falls back transparently to the normal transport fetch.
	 */
	async fetchNavigation(
		opts: SwNavigationBundleOptions,
	): Promise<SwNavigationBundleResult | null> {
		const methodUpper = opts.method.toUpperCase();
		if (methodUpper !== 'GET' && methodUpper !== 'HEAD') {
			return null;
		}
		if (opts.url.protocol !== 'http:' && opts.url.protocol !== 'https:') {
			return null;
		}

		// Fast path: synthetic 302 redirect target from an immediately preceding bundle.
		const cachedRedirect = this.takeRedirectHtml(opts.url.href, methodUpper);
		if (cachedRedirect) {
			return {
				response: cachedRedirect,
				finalUrl: opts.url.href,
				redirected: false,
				background: Promise.resolve(),
			};
		}

		if (this.isBackedOff()) {
			return null;
		}

		const wireHeaders: Array<[string, string]> = [];
		const seenHeaders = new Set<string>();
		opts.requestHeaders.forEach((value, name) => {
			const lower = name.toLowerCase();
			if (FORWARDED_NAV_HEADERS.has(lower) && value) {
				wireHeaders.push([name, value]);
				seenHeaders.add(lower);
			}
		});
		const vp = opts.viewport ?? this.defaultViewport;
		for (const [hk, hv] of buildBrowserIdentityHeaders({
			userAgent: vp?.userAgent,
			acceptLanguage: vp?.acceptLanguage,
			secChUa: vp?.secChUa,
			secChUaMobile: vp?.secChUaMobile,
			secChUaPlatform: vp?.secChUaPlatform,
			colorScheme: vp?.colorScheme,
			viewportWidth: vp?.width,
			viewportHeight: vp?.height,
			dpr: vp?.dpr,
			screenWidth: vp?.screenWidth,
			screenHeight: vp?.screenHeight,
		})) {
			if (!seenHeaders.has(hk.toLowerCase())) {
				wireHeaders.push([hk, hv]);
				seenHeaders.add(hk.toLowerCase());
			}
		}

		// Read matching cookies from STomp's CookieStore using the exact same rules
		// as normal SW fetches (domain, path, Secure, SameSite, partitionKey).
		if (opts.allowCookies) {
			const cookieHeader = (
				await opts.cookies.get(opts.url, opts.cookieContext)
			).header();
			if (cookieHeader) {
				wireHeaders.push(['Cookie', cookieHeader]);
			}
		}

		const baseFlags = this.readyState
			? this.defaultFlags | PB_FLAG.SSR
			: this.defaultFlags;
		const encoded = encodePageBundleRequest({
			url: opts.url.href,
			method: methodUpper,
			flags: applyCompressionFlags(baseFlags, this.brotli, this.gzip),
			headers: wireHeaders,
			cacheHashes: this.cacheManifest.getHashes(),
		});

		let response: Response;
		try {
			response = await this.fetchImpl(this.endpoint, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/octet-stream',
				},
				body: encoded.bytes as unknown as BodyInit,
				signal: opts.signal,
			});
		} catch {
			if (this.backoffMs > 0 && !opts.signal?.aborted) {
				this.backoffUntil = Date.now() + this.backoffMs;
			}
			return null;
		}

		if (!response.ok) {
			if (
				this.backoffMs > 0 &&
				(response.status === 404 ||
					response.status === 405 ||
					response.status === 501 ||
					response.status === 503)
			) {
				this.backoffUntil = Date.now() + this.backoffMs;
			}
			await response.body?.cancel().catch(() => {});
			return null;
		}

		this.backoffUntil = 0;

		const decoder = new PageBundleStreamDecoder(encoded.responseKey);
		let htmlResolved = false;
		let topFinalUrl = opts.url;
		let pendingSsrSnapshot: {
			entry: PageBundleEntry;
			payload: DomSnapshotPayload | null;
		} | null = null;
		let pendingSsrState: StateHydratePayload | null = null;
		let pendingSsrStateBytes: Uint8Array | null = null;
		let pendingReadyMarker: Uint8Array | null = null;

		let resolveHtml!: (value: SwNavigationBundleResult | null) => void;
		const htmlPromise = new Promise<SwNavigationBundleResult | null>(
			(resolve) => {
				resolveHtml = resolve;
			},
		);

		this.activeStreams += 1;

		const emitResolvedHtmlEntry = async (
			entry: PageBundleEntry,
			payloadBytes: Uint8Array,
			finalUrlStr: string,
			extraCookies?: readonly string[],
		): Promise<void> => {
			if (htmlResolved) return;
			htmlResolved = true;
			let parsedFinal: URL;
			try {
				parsedFinal = new URL(finalUrlStr || opts.url.href, opts.url);
			} catch {
				parsedFinal = opts.url;
			}
			topFinalUrl = parsedFinal;

			const cleanHeaders = await applyBundledEntrySetCookies(
				entry,
				parsedFinal,
				opts.cookies,
				this.publicSuffix,
				opts.allowCookies,
				opts.partitionKey,
			);
			if (opts.allowCookies && extraCookies && extraCookies.length > 0) {
				for (const rawCookie of extraCookies) {
					await opts.cookies
						.set(rawCookie, parsedFinal, 'script', opts.partitionKey, false)
						.catch(() => {});
				}
			}

			const htmlPreloaded: SwPreloadedEntry = {
				entryType: PB_ENTRY_TYPE.HTML,
				status: entry.status || 200,
				finalUrl: parsedFinal.href,
				origin: parsedFinal.origin,
				contentType: 'text/html; charset=utf-8',
				headers: cleanHeaders,
				payload: payloadBytes,
				storedAt: Date.now(),
			};

			const redirected = parsedFinal.href !== opts.url.href;
			if (redirected) {
				const normFinal = normalizeCacheUrl(parsedFinal.href);
				if (normFinal) {
					this.redirectHtml.set(normFinal.key, htmlPreloaded);
				}
				const redirectHeaders: Array<[string, string]> = [
					['location', parsedFinal.href],
				];
				const synth = new BareResponse(undefined, {
					status: 302,
					statusText: 'Found',
					headers: redirectHeaders,
				});
				synth.url = opts.url.href;
				synth.rawHeaders = redirectHeaders;
				resolveHtml({
					response: synth,
					finalUrl: parsedFinal.href,
					redirected: true,
					background,
				});
			} else {
				resolveHtml({
					response: buildBareResponseFromEntry(htmlPreloaded, methodUpper),
					finalUrl: parsedFinal.href,
					redirected: false,
					background,
				});
			}
		};

		const flushPendingSsrSnapshot = async (): Promise<void> => {
			if (htmlResolved || !pendingSsrSnapshot) return;
			const snap = pendingSsrSnapshot;
			let state = pendingSsrState;
			pendingSsrSnapshot = null;
			if (pendingReadyMarker) {
				const marker = pendingReadyMarker;
				pendingReadyMarker = null;
				const verdict = await verifyReadyBundle(
					marker,
					snap.entry.payload,
					pendingSsrStateBytes ?? new Uint8Array(0),
				);
				if (!verdict.ok) {
					pendingSsrState = null;
					pendingSsrStateBytes = null;
					return;
				}
				if (pendingSsrStateBytes && !state) {
					try {
						state = decodeStateHydratePayload(pendingSsrStateBytes);
					} catch {
						pendingSsrState = null;
						pendingSsrStateBytes = null;
						return;
					}
				}
			}
			let snapPayload = snap.payload;
			if (!snapPayload) {
				try {
					snapPayload = decodeDomSnapshotPayload(snap.entry.payload);
				} catch {
					pendingSsrState = null;
					pendingSsrStateBytes = null;
					return;
				}
			}
			const hydratedHtml = injectSwSsrHydrationBootstrap(
				snapPayload.html,
				state,
			);
			await emitResolvedHtmlEntry(
				snap.entry,
				swTextEncoder.encode(hydratedHtml),
				snapPayload.finalUrl || snap.entry.finalUrl || opts.url.href,
				state?.cookies,
			);
		};

		const handleEntry = async (rawEntry: PageBundleEntry): Promise<void> => {
			const entry = await inflatePageBundleEntry(rawEntry);
			if (entry.entryType === PB_ENTRY_TYPE.CACHE_HIT_ACK) {
				this.cacheManifest.touch(entry.urlHash);
				return;
			}

			if (entry.entryType === PB_ENTRY_TYPE.READY_STATE) {
				try {
					decodeReadyStatePayload(entry.payload);
					pendingReadyMarker = entry.payload;
				} catch {
					// Invalid marker leaves snapshot unverified so fallback HTML loads.
				}
				return;
			}

			if (entry.entryType === PB_ENTRY_TYPE.STATE_HYDRATE) {
				pendingSsrStateBytes = entry.payload;
				if (!pendingReadyMarker) {
					try {
						pendingSsrState = decodeStateHydratePayload(entry.payload);
					} catch {
						// Ignore malformed state payload.
					}
				}
				if (pendingSsrSnapshot && !htmlResolved) {
					await flushPendingSsrSnapshot();
				}
				return;
			}

			if (entry.entryType === PB_ENTRY_TYPE.DOM_SNAPSHOT && !htmlResolved) {
				if (pendingReadyMarker) {
					pendingSsrSnapshot = {
						entry,
						payload: null,
					};
					if (pendingSsrStateBytes !== null) {
						await flushPendingSsrSnapshot();
					}
					return;
				}
				try {
					pendingSsrSnapshot = {
						entry,
						payload: decodeDomSnapshotPayload(entry.payload),
					};
				} catch {
					return;
				}
				if (pendingSsrState) {
					await flushPendingSsrSnapshot();
				}
				return;
			}

			if (entry.entryType === PB_ENTRY_TYPE.WS_HANDOFF) {
				try {
					const handoff = decodeWsHandoffPayload(entry.payload);
					const norm = normalizeWsHandoffUrl(handoff.url);
					if (norm) {
						if (this.wsHandoffs.size >= 64) {
							const oldest = this.wsHandoffs.keys().next().value;
							if (oldest !== undefined) this.wsHandoffs.delete(oldest);
						}
						this.wsHandoffs.set(norm, {
							payload: handoff,
							expiresAt: Date.now() + handoff.ttlMs,
						});
					}
				} catch {
					// Ignore malformed WS handoff payload.
				}
				return;
			}

			if (entry.entryType === PB_ENTRY_TYPE.TRAILER) {
				if (pendingSsrSnapshot && !htmlResolved) {
					await flushPendingSsrSnapshot();
				}
				return;
			}

			if (entry.entryType === PB_ENTRY_TYPE.HTML && !htmlResolved) {
				if (pendingSsrSnapshot) {
					await flushPendingSsrSnapshot();
					if (htmlResolved as boolean) return;
				}
				await emitResolvedHtmlEntry(
					entry,
					entry.payload,
					entry.finalUrl || opts.url.href,
				);
				return;
			}

			if (
				entry.entryType === PB_ENTRY_TYPE.CSS ||
				entry.entryType === PB_ENTRY_TYPE.JS ||
				entry.entryType === PB_ENTRY_TYPE.FONT ||
				entry.entryType === PB_ENTRY_TYPE.ICON
			) {
				if (entry.status < 200 || entry.status >= 400 || !entry.finalUrl) {
					return;
				}
				const norm = normalizeCacheUrl(entry.finalUrl);
				if (!norm) return;

				const cleanHeaders = await applyBundledEntrySetCookies(
					entry,
					topFinalUrl,
					opts.cookies,
					this.publicSuffix,
					opts.allowCookies,
					opts.partitionKey,
				);

				this.cacheManifest.addHash(entry.urlHash, {
					url: norm.href,
					entryType: entry.entryType,
					contentType: entry.contentType,
				});

				const record: SwPreloadedEntry = {
					entryType: entry.entryType,
					status: entry.status,
					finalUrl: norm.href,
					origin: norm.origin,
					contentType: entry.contentType,
					headers: cleanHeaders,
					payload: entry.payload,
					storedAt: Date.now(),
				};
				this.storeSubresource(norm.key, record);
			}
		};

		const background = (async (): Promise<void> => {
			try {
				if (response.body) {
					const reader = response.body.getReader();
					try {
						for (;;) {
							const { done, value } = await reader.read();
							if (done) break;
							if (value && value.byteLength > 0) {
								const frames = decoder.push(value);
								for (const frame of frames) {
									await handleEntry(frame);
								}
							}
						}
					} finally {
						reader.releaseLock();
					}
				} else {
					const buf = new Uint8Array(await response.arrayBuffer());
					if (buf.byteLength > 0) {
						const frames = decoder.push(buf);
						for (const frame of frames) {
							await handleEntry(frame);
						}
					}
				}
			} catch {
				// Stream aborted or malformed: fall back cleanly if HTML not yet emitted.
			} finally {
				if (pendingSsrSnapshot && !htmlResolved) {
					await flushPendingSsrSnapshot().catch(() => {});
				}
				this.activeStreams = Math.max(0, this.activeStreams - 1);
				if (this.activeStreams === 0) {
					this.flushAllWaiters();
				}
				if (!htmlResolved) {
					htmlResolved = true;
					resolveHtml(null);
				}
			}
		})();

		opts.waitUntil?.(background);
		return htmlPromise;
	}

	private getFreshSubresource(key: string): SwPreloadedEntry | null {
		const entry = this.subresources.get(key);
		if (!entry) return null;
		if (Date.now() - entry.storedAt > this.cacheTtlMs) {
			this.subresources.delete(key);
			return null;
		}
		// Refresh LRU position.
		this.subresources.delete(key);
		this.subresources.set(key, entry);
		return entry;
	}

	private storeSubresource(key: string, entry: SwPreloadedEntry): void {
		if (this.subresources.has(key)) {
			this.subresources.delete(key);
		} else if (this.subresources.size >= this.maxEntries) {
			const oldest = this.subresources.keys().next().value;
			if (oldest !== undefined) {
				this.subresources.delete(oldest);
			}
		}
		this.subresources.set(key, entry);

		const list = this.waiters.get(key);
		if (list) {
			this.waiters.delete(key);
			for (const resolve of list) {
				resolve(entry);
			}
		}
	}

	private flushAllWaiters(): void {
		if (this.waiters.size === 0) return;
		const all = Array.from(this.waiters.values());
		this.waiters.clear();
		for (const list of all) {
			for (const resolve of list) {
				resolve(null);
			}
		}
	}
}

/** Shared Service Worker singleton for 1-RTT Page Bundling. */
export const swEdgeBundle = new SwEdgeBundleManager();
