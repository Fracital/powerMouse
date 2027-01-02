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
	decodeManifestPayload,
	decodeStateHydratePayload,
	decodeWsHandoffPayload,
	encodePageBundleRequest,
	fnv1a64UrlHash,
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
import { fastCanonicalOrigin } from '../urlShape';
import type Cookies from './Cookies';
import type { CookieRequestContext, PublicSuffix } from './Cookies';

const DEFAULT_BACKOFF_MS = 60_000;
const TRANSIENT_BACKOFF_STEPS_MS = [2_000, 5_000, 15_000, 60_000];
const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_HTML_TTL_MS = 15_000;
const MAX_REDIRECT_HTML_ENTRIES = 16;
const SWEEP_INTERVAL_MS = 5_000;
const EMPTY_BYTES = new Uint8Array(0);
const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_MAX_CACHE_BYTES = 32 * 1024 * 1024;
const DEFAULT_WAIT_TIMEOUT_MS = 600;
const MAX_WAIT_TIMEOUT_MS = 600;
const MANIFEST_WAIT_CAP_MS = 150;

function isForwardedNavHeader(name: string): boolean {
	switch (name) {
		case 'accept':
		case 'accept-language':
		case 'user-agent':
		case 'referer':
		case 'sec-ch-ua':
		case 'sec-ch-ua-mobile':
		case 'sec-ch-ua-platform':
		case 'sec-ch-viewport-width':
		case 'sec-ch-viewport-height':
		case 'sec-ch-dpr':
		case 'sec-ch-prefers-color-scheme':
		case 'sec-fetch-site':
		case 'sec-fetch-mode':
		case 'sec-fetch-dest':
		case 'sec-fetch-user':
		case 'upgrade-insecure-requests':
			return true;
		default:
			return false;
	}
}

function isEmptyStatus(status: number): boolean {
	return status === 101 || status === 204 || status === 205 || status === 304;
}
const ignore = () => {};
const RESOLVED_VOID = Promise.resolve();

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
	cacheUrl?: string;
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
	maxCacheBytes?: number;
	waitTimeoutMs?: number;
	publicSuffix?: PublicSuffix;
	defaultFlags?: number;
	/** Ask the edge for Brotli-packed entries when decodable (default true). */
	brotli?: boolean;
	/** Ask the edge for Gzip-packed entries as fallback (default true). */
	gzip?: boolean;
	/** Ask the edge for verified ready-state snapshots (`PB_FLAG.SSR`, default false). */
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
	bypassCacheManifest?: boolean;
	waitUntil?: (promise: Promise<unknown>) => void;
	viewport?: SwViewportIdentity;
}

export interface SwNavigationBundleResult {
	response: BareResponse;
	finalUrl: string;
	redirected: boolean;
	background: Promise<void>;
}

export interface SwMatchSubresourceOptions {
	corsChecked?: boolean;
	corsOrigin?: string | null;
	credentialsIncluded?: boolean;
	crossOrigin?: boolean;
	policyMode?: string;
	policyOrigin?: string | null;
	sameSite?: boolean;
	embedderPolicy?: 'unsafe-none' | 'credentialless' | 'require-corp' | null;
	partitionKey?: string;
	withCookies?: boolean;
}

interface NavStreamState {
	manifestReceived: boolean;
	manifestUrls: Set<string>;
	manifestWaiters: Array<() => void>;
}

function isSafeCacheTail(raw: string, start: number, end: number): boolean {
	if (end <= start || raw.charCodeAt(start) !== 47) return false;
	let prevSlash = true;
	for (let i = start + 1; i < end; i++) {
		const c = raw.charCodeAt(i);
		if (
			c <= 32 ||
			c >= 127 ||
			c === 34 || // "
			c === 37 || // %
			c === 39 || // '
			c === 60 || // <
			c === 62 || // >
			c === 92 || // \
			c === 94 || // ^
			c === 96 || // `
			c === 123 || // {
			c === 124 || // |
			c === 125 // }
		)
			return false;
		if (c === 46 && prevSlash) return false;
		prevSlash = c === 47;
	}
	return true;
}

export function normalizeCacheUrl(
	raw: string,
): { key: string; origin: string; href: string } | null {
	const len = raw.length;
	// fastCanonicalOrigin also accepts ws/wss, which normalizeCacheUrl rejects.
	const origin =
		len > 0 && raw.charCodeAt(0) === 104 ? fastCanonicalOrigin(raw) : null;
	if (origin !== null) {
		const restStart = origin.length;
		const nextCh = restStart < len ? raw.charCodeAt(restStart) : -1;
		if (nextCh === 58) {
			// When fastCanonicalOrigin strips default :443 / :80 ports, advance past
			// the explicit default port suffix to stay on the fast path.
			const isHttps = origin.charCodeAt(4) === 115;
			const portEnd = restStart + (isHttps ? 4 : 3);
			const isDefaultPort = isHttps
				? raw.charCodeAt(restStart + 1) === 52 &&
					raw.charCodeAt(restStart + 2) === 52 &&
					raw.charCodeAt(restStart + 3) === 51
				: raw.charCodeAt(restStart + 1) === 56 &&
					raw.charCodeAt(restStart + 2) === 48;
			if (isDefaultPort) {
				const hash = raw.indexOf('#', portEnd);
				const end = hash === -1 ? len : hash;
				if (portEnd === end) {
					const href = `${origin}/`;
					return { key: `${origin}\0${href}`, origin, href };
				}
				if (
					raw.charCodeAt(portEnd) === 47 &&
					isSafeCacheTail(raw, portEnd, end)
				) {
					const href = `${origin}${raw.slice(portEnd, end)}`;
					return { key: `${origin}\0${href}`, origin, href };
				}
			}
		} else {
			const hash = raw.indexOf('#', restStart);
			const end = hash === -1 ? len : hash;
			if (isSafeCacheTail(raw, restStart, end)) {
				const href = hash === -1 ? raw : raw.slice(0, hash);
				return {
					key: `${origin}\0${href}`,
					origin,
					href,
				};
			}
		}
	} else if (
		len > 10 &&
		raw.charCodeAt(0) === 104 &&
		raw.charCodeAt(1) === 116 &&
		raw.charCodeAt(2) === 116 &&
		raw.charCodeAt(3) === 112
	) {
		// Handle explicit default :443 / :80 ports when fastCanonicalOrigin rejects them.
		const isHttps =
			raw.charCodeAt(4) === 115 &&
			raw.charCodeAt(5) === 58 &&
			raw.charCodeAt(6) === 47 &&
			raw.charCodeAt(7) === 47;
		const isHttp =
			!isHttps &&
			raw.charCodeAt(4) === 58 &&
			raw.charCodeAt(5) === 47 &&
			raw.charCodeAt(6) === 47;
		if (isHttps || isHttp) {
			const hostStart = isHttps ? 8 : 7;
			let colon = hostStart;
			let lastDot = -1;
			let prevDot = true;
			let prevDash = false;
			let okHost = true;
			while (colon < len) {
				const c = raw.charCodeAt(colon);
				if (c === 58) break;
				if (c === 46) {
					if (prevDot || prevDash) {
						okHost = false;
						break;
					}
					lastDot = colon;
					prevDot = true;
					prevDash = false;
				} else if (c === 45) {
					if (prevDot) {
						okHost = false;
						break;
					}
					prevDot = false;
					prevDash = true;
				} else if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57)) {
					prevDot = false;
					prevDash = false;
				} else {
					okHost = false;
					break;
				}
				colon++;
			}
			if (
				okHost &&
				colon > hostStart &&
				colon < len &&
				raw.charCodeAt(colon) === 58 &&
				lastDot !== -1 &&
				lastDot + 1 < colon &&
				!prevDash
			) {
				const tld0 = raw.charCodeAt(lastDot + 1);
				if (tld0 >= 97 && tld0 <= 122) {
					const portEnd = colon + (isHttps ? 4 : 3);
					const isDefaultPort = isHttps
						? raw.charCodeAt(colon + 1) === 52 &&
							raw.charCodeAt(colon + 2) === 52 &&
							raw.charCodeAt(colon + 3) === 51
						: raw.charCodeAt(colon + 1) === 56 &&
							raw.charCodeAt(colon + 2) === 48;
					if (isDefaultPort) {
						const normOrigin = raw.slice(0, colon);
						const hash = raw.indexOf('#', portEnd);
						const end = hash === -1 ? len : hash;
						if (portEnd === end) {
							const href = `${normOrigin}/`;
							return {
								key: `${normOrigin}\0${href}`,
								origin: normOrigin,
								href,
							};
						}
						if (
							raw.charCodeAt(portEnd) === 47 &&
							isSafeCacheTail(raw, portEnd, end)
						) {
							const href = `${normOrigin}${raw.slice(portEnd, end)}`;
							return {
								key: `${normOrigin}\0${href}`,
								origin: normOrigin,
								href,
							};
						}
					}
				}
			}
		}
	}
	if (!raw || raw.indexOf(':') === -1) return null;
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

function subresourceCacheKey(
	normKey: string,
	partitionKey = '',
	withCookies = false,
): string {
	return `${partitionKey}\0${withCookies ? '1' : '0'}\0${normKey}`;
}

function isSetCookieHeader(k: string): boolean {
	return (
		k.length === 10 &&
		(k === 'set-cookie' ||
			k === 'Set-Cookie' ||
			((k.charCodeAt(0) | 32) === 115 &&
				(k.charCodeAt(1) | 32) === 101 &&
				(k.charCodeAt(2) | 32) === 116 &&
				k.charCodeAt(3) === 45 &&
				(k.charCodeAt(4) | 32) === 99 &&
				(k.charCodeAt(5) | 32) === 111 &&
				(k.charCodeAt(6) | 32) === 111 &&
				(k.charCodeAt(7) | 32) === 107 &&
				(k.charCodeAt(8) | 32) === 105 &&
				(k.charCodeAt(9) | 32) === 101))
	);
}

function stripSetCookieHeaders(
	headers: ReadonlyArray<readonly [string, string]>,
): { setCookies: string[]; rest: Array<[string, string]> } {
	let setCookies: string[] | null = null;
	let rest: Array<[string, string]> | null = null;
	for (let i = 0; i < headers.length; i++) {
		const pair = headers[i];
		if (isSetCookieHeader(pair[0])) {
			if (rest === null) {
				rest = new Array(i);
				for (let j = 0; j < i; j++) {
					const prev = headers[j];
					rest[j] = [prev[0], prev[1]];
				}
				setCookies = [];
			}
			if (pair[1]) setCookies!.push(pair[1]);
		} else if (rest !== null) {
			rest.push([pair[0], pair[1]]);
		}
	}
	if (rest === null) {
		return {
			setCookies: [],
			rest: headers as unknown as Array<[string, string]>,
		};
	}
	return { setCookies: setCookies!, rest };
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

	const finalUrl = entry.finalUrl;
	if (!finalUrl || finalUrl.indexOf(':') === -1) {
		return rest;
	}
	let entryUrl: URL;
	try {
		entryUrl = new URL(finalUrl);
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
			.catch(ignore);
	}

	return rest;
}

export function buildBareResponseFromEntry(
	entry: SwPreloadedEntry,
	method = 'GET',
): BareResponse {
	const safeStatus =
		entry.status >= 200 && entry.status <= 599 ? entry.status : 200;
	const headers = entry.headers;
	const rawHeaders: Array<[string, string]> = new Array(headers.length);
	let hasContentType = false;
	for (let i = 0; i < headers.length; i++) {
		const pair = headers[i];
		const k = pair[0];
		if (
			!hasContentType &&
			k.length === 12 &&
			(k === 'content-type' ||
				k === 'Content-Type' ||
				((k.charCodeAt(0) | 32) === 99 &&
					(k.charCodeAt(1) | 32) === 111 &&
					(k.charCodeAt(2) | 32) === 110 &&
					(k.charCodeAt(3) | 32) === 116 &&
					(k.charCodeAt(4) | 32) === 101 &&
					(k.charCodeAt(5) | 32) === 110 &&
					(k.charCodeAt(6) | 32) === 116 &&
					k.charCodeAt(7) === 45 &&
					(k.charCodeAt(8) | 32) === 116 &&
					(k.charCodeAt(9) | 32) === 121 &&
					(k.charCodeAt(10) | 32) === 112 &&
					(k.charCodeAt(11) | 32) === 101))
		) {
			hasContentType = true;
		}
		rawHeaders[i] = [k, pair[1]];
	}
	if (entry.contentType && !hasContentType) {
		rawHeaders.push(['content-type', entry.contentType]);
	}

	const isEmpty =
		method === 'HEAD' ||
		method === 'head' ||
		(method.length === 4 &&
			(method.charCodeAt(0) | 32) === 104 &&
			(method.charCodeAt(1) | 32) === 101 &&
			(method.charCodeAt(2) | 32) === 97 &&
			(method.charCodeAt(3) | 32) === 100) ||
		isEmptyStatus(safeStatus);
	let body: Uint8Array<ArrayBuffer> | undefined;
	if (!isEmpty) {
		body =
			entry.payload.buffer instanceof ArrayBuffer
				? (entry.payload as Uint8Array<ArrayBuffer>)
				: entry.payload.slice();
	}

	const response = new BareResponse(body, {
		status: safeStatus,
		statusText: '',
		headers: rawHeaders,
	});
	response.url = entry.finalUrl;
	response.rawHeaders = rawHeaders;
	return response;
}

function getEntryHeader(
	headers: ReadonlyArray<readonly [string, string]>,
	lowerName: string,
): string | null {
	let found: string | null = null;
	const targetLen = lowerName.length;
	const c0 = lowerName.charCodeAt(0);
	for (let i = 0; i < headers.length; i++) {
		const pair = headers[i];
		const k = pair[0];
		if (
			k.length === targetLen &&
			(k.charCodeAt(0) | 32) === c0 &&
			(k === lowerName || k.toLowerCase() === lowerName)
		) {
			const v = pair[1];
			found = found === null ? v : `${found}, ${v}`;
		}
	}
	return found;
}

function isEntryCompatibleWithPolicy(
	entry: SwPreloadedEntry,
	opts?: SwMatchSubresourceOptions,
): boolean {
	if (entry.status < 200 || entry.status > 599) {
		return false;
	}
	if (!opts) return true;

	if (opts.corsChecked && opts.corsOrigin) {
		const allowOrigin = getEntryHeader(
			entry.headers,
			'access-control-allow-origin',
		);
		if (allowOrigin === null) return false;
		if (allowOrigin === '*' && !opts.credentialsIncluded) {
			// wildcard without credentials passes
		} else if (allowOrigin === opts.corsOrigin) {
			if (opts.credentialsIncluded) {
				const raw = getEntryHeader(
					entry.headers,
					'access-control-allow-credentials',
				);
				if (!raw) return false;
				let a = 0;
				let b = raw.length;
				while (a < b && raw.charCodeAt(a) <= 32) a++;
				while (b > a && raw.charCodeAt(b - 1) <= 32) b--;
				if (
					b - a !== 4 ||
					(raw.charCodeAt(a) | 32) !== 116 ||
					(raw.charCodeAt(a + 1) | 32) !== 114 ||
					(raw.charCodeAt(a + 2) | 32) !== 117 ||
					(raw.charCodeAt(a + 3) | 32) !== 101
				) {
					return false;
				}
			}
			// exact origin + credentials match passes
		} else {
			return false;
		}
	}

	if (opts.crossOrigin && opts.policyMode === 'no-cors') {
		const corp =
			getEntryHeader(entry.headers, 'cross-origin-resource-policy')
				?.trim()
				.toLowerCase() ?? null;
		const policyOrigin = opts.policyOrigin ?? null;
		if (policyOrigin !== null) {
			if (corp === 'same-origin' && policyOrigin !== entry.origin) {
				return false;
			}
			if (
				corp === 'same-site' &&
				(policyOrigin === 'null' ||
					!opts.sameSite ||
					(entry.finalUrl.startsWith('https:') &&
						!policyOrigin.startsWith('https:')))
			) {
				return false;
			}
		}
		if (opts.embedderPolicy === 'require-corp') {
			if (!(
				corp === 'cross-origin' ||
				(corp === 'same-site' && !!opts.sameSite)
			)) {
				return false;
			}
		}
	}

	return true;
}

const swTextEncoder = new TextEncoder();

const HTML_SCRIPT_SCAN_RE =
	/<!--(?:>|->|[\s\S]*?(?:--!?>|$))|<textarea\b[^>]*>[\s\S]*?<\/textarea>|<title\b[^>]*>[\s\S]*?<\/title>|<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
const GLOBAL_ENV_ASSIGN_RE = /\bGLOBAL_ENV\s*=/;
function isInlineWs(c: number): boolean {
	return (
		c === 32 ||
		(c >= 9 && c <= 13) ||
		c === 160 ||
		c === 0xfeff ||
		(c >= 0x2000 && c <= 0x200a) ||
		c === 0x1680 ||
		c === 0x2028 ||
		c === 0x2029 ||
		c === 0x202f ||
		c === 0x205f ||
		c === 0x3000
	);
}

function fnv1a64NormalizedInlineHash(inlineCode: string): bigint {
	const len = inlineCode.length;
	let start = 0;
	while (start < len && isInlineWs(inlineCode.charCodeAt(start))) start++;
	let end = len;
	while (end > start && isInlineWs(inlineCode.charCodeAt(end - 1))) end--;
	if (start === 0 && end === len && inlineCode.indexOf('\r\n') === -1) {
		return fnv1a64UrlHash(inlineCode);
	}
	let h0 = 0x2325;
	let h1 = 0x8422;
	let h2 = 0x9ce4;
	let h3 = 0xcbf2;
	for (let i = start; i < end; i++) {
		let code = inlineCode.charCodeAt(i);
		if (code === 13 && i + 1 < end && inlineCode.charCodeAt(i + 1) === 10) {
			continue;
		}
		if (code < 0x80) {
			h0 ^= code;
			const t0 = h0 * 0x01b3;
			const t1 = h1 * 0x01b3 + (t0 >>> 16);
			const t2 = h2 * 0x01b3 + (t1 >>> 16) + ((h0 & 0xff) << 8);
			const t3 = h3 * 0x01b3 + (t2 >>> 16) + (h0 >>> 8) + ((h1 & 0xff) << 8);
			h0 = t0 & 0xffff;
			h1 = t1 & 0xffff;
			h2 = t2 & 0xffff;
			h3 = t3 & 0xffff;
			continue;
		}
		let bLen: number;
		let b0: number;
		let b1: number;
		let b2 = 0;
		let b3 = 0;
		if (code < 0x800) {
			bLen = 2;
			b0 = 0xc0 | (code >> 6);
			b1 = 0x80 | (code & 0x3f);
		} else if (code >= 0xd800 && code <= 0xdbff && i + 1 < end) {
			const next = inlineCode.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
				i += 1;
				bLen = 4;
				b0 = 0xf0 | (code >> 18);
				b1 = 0x80 | ((code >> 12) & 0x3f);
				b2 = 0x80 | ((code >> 6) & 0x3f);
				b3 = 0x80 | (code & 0x3f);
			} else {
				bLen = 3;
				b0 = 0xef;
				b1 = 0xbf;
				b2 = 0xbd;
			}
		} else if (code >= 0xd800 && code <= 0xdfff) {
			bLen = 3;
			b0 = 0xef;
			b1 = 0xbf;
			b2 = 0xbd;
		} else {
			bLen = 3;
			b0 = 0xe0 | (code >> 12);
			b1 = 0x80 | ((code >> 6) & 0x3f);
			b2 = 0x80 | (code & 0x3f);
		}
		for (let k = 0; k < bLen; k++) {
			h0 ^= k === 0 ? b0 : k === 1 ? b1 : k === 2 ? b2 : b3;
			const t0 = h0 * 0x01b3;
			const t1 = h1 * 0x01b3 + (t0 >>> 16);
			const t2 = h2 * 0x01b3 + (t1 >>> 16) + ((h0 & 0xff) << 8);
			const t3 = h3 * 0x01b3 + (t2 >>> 16) + (h0 >>> 8) + ((h1 & 0xff) << 8);
			h0 = t0 & 0xffff;
			h1 = t1 & 0xffff;
			h2 = t2 & 0xffff;
			h3 = t3 & 0xffff;
		}
	}
	const lo = ((h1 << 16) | h0) >>> 0;
	const hi = ((h3 << 16) | h2) >>> 0;
	return (BigInt(hi) << 32n) | BigInt(lo);
}
const SCRIPT_TYPE_ATTR_RE = /(^|\s)type\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+)/i;
const NONCE_BAD_RE = /[&"<>]/g;
const CSP_NONCE_RE = /'nonce-([^']+)'/i;
const HEAD_OPEN_TAG_RE = /<head\b[^>]*>/i;
const HTML_OPEN_TAG_RE = /<html\b[^>]*>/i;

function escapeInlineScriptJson(value: unknown): string {
	const s = JSON.stringify(value);
	if (s === undefined) return 'undefined';
	const len = s.length;
	let out = '';
	let last = 0;
	for (let i = 0; i < len; i++) {
		let rep: string;
		switch (s.charCodeAt(i)) {
			case 60:
				rep = '\\u003c';
				break;
			case 62:
				rep = '\\u003e';
				break;
			case 38:
				rep = '\\u0026';
				break;
			case 0x2028:
				rep = '\\u2028';
				break;
			case 0x2029:
				rep = '\\u2029';
				break;
			default:
				continue;
		}
		out += s.slice(last, i) + rep;
		last = i + 1;
	}
	return last === 0 ? s : out + s.slice(last);
}

function decodeBasicHtmlAttr(raw: string): string {
	let amp = raw.indexOf('&');
	if (amp === -1) return raw;
	let out = '';
	let last = 0;
	while (amp !== -1) {
		const semi = raw.indexOf(';', amp + 1);
		if (semi === -1) break;
		const rStart = amp + 1;
		const rLen = semi - rStart;
		let rep: string | null = null;
		if (rLen === 2) {
			const l0 = raw.charCodeAt(rStart) | 32;
			const l1 = raw.charCodeAt(rStart + 1) | 32;
			if (l0 === 108 && l1 === 116) rep = '<';
			else if (l0 === 103 && l1 === 116) rep = '>';
		} else if (rLen === 3) {
			const c0 = raw.charCodeAt(rStart);
			if (c0 === 35) {
				if (
					raw.charCodeAt(rStart + 1) === 51 &&
					raw.charCodeAt(rStart + 2) === 57
				)
					rep = "'";
			} else if (
				(c0 | 32) === 97 &&
				(raw.charCodeAt(rStart + 1) | 32) === 109 &&
				(raw.charCodeAt(rStart + 2) | 32) === 112
			) {
				rep = '&';
			}
		} else if (rLen === 4) {
			const l0 = raw.charCodeAt(rStart) | 32;
			const l1 = raw.charCodeAt(rStart + 1) | 32;
			const l2 = raw.charCodeAt(rStart + 2) | 32;
			const l3 = raw.charCodeAt(rStart + 3) | 32;
			if (l0 === 113 && l1 === 117 && l2 === 111 && l3 === 116) rep = '"';
			else if (l0 === 97 && l1 === 112 && l2 === 111 && l3 === 115) rep = "'";
		}
		if (rep !== null) {
			out += raw.slice(last, amp) + rep;
			last = semi + 1;
			amp = raw.indexOf('&', last);
		} else {
			amp = raw.indexOf('&', amp + 1);
		}
	}
	return last === 0 ? raw : out + raw.slice(last);
}

const SCRIPT_ATTR_RE = new Map<string, RegExp>();

function readScriptAttr(attrs: string, attrName: string): string | null {
	if (!attrs.includes('=')) return null;
	let re = SCRIPT_ATTR_RE.get(attrName);
	if (!re) {
		const key = attrName.toLowerCase();
		re = SCRIPT_ATTR_RE.get(key);
		if (!re) {
			re = new RegExp(
				`(?:^|\\s)${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`,
				'i',
			);
			if (SCRIPT_ATTR_RE.size >= 64) {
				let drop = 8;
				for (const oldest of SCRIPT_ATTR_RE.keys()) {
					SCRIPT_ATTR_RE.delete(oldest);
					if (--drop === 0) break;
				}
			}
			SCRIPT_ATTR_RE.set(key, re);
		}
		if (attrName !== key) SCRIPT_ATTR_RE.set(attrName, re);
	}
	const m = re.exec(attrs);
	return m ? decodeBasicHtmlAttr(m[1] ?? m[2] ?? m[3] ?? '') : null;
}

function hasOwnKey(obj: object): boolean {
	for (const k in obj) {
		if (Object.prototype.hasOwnProperty.call(obj, k)) return true;
	}
	return false;
}

/**
 * Return false when `state.heap` holds closures, DOM event listeners, timers,
 * or non-JSON globals that SW iframe mode cannot resurrect directly.
 */
export function swCanHydrateSsrState(
	state: StateHydratePayload | null,
): boolean {
	if (!state) return true;
	if (Array.isArray(state.pendingTimers) && state.pendingTimers.length > 0) {
		return false;
	}
	if (!state.heap || typeof state.heap !== 'object') {
		return true;
	}
	const heap = state.heap as Record<string, unknown>;
	if (Array.isArray(heap.domListeners) && heap.domListeners.length > 0) {
		return false;
	}
	if (Array.isArray(heap.timers) && heap.timers.length > 0) {
		return false;
	}
	if (
		heap.fnSources &&
		typeof heap.fnSources === 'object' &&
		hasOwnKey(heap.fnSources)
	) {
		return false;
	}
	if (Array.isArray(heap.objects)) {
		for (const item of heap.objects) {
			if (!item || typeof item !== 'object') continue;
			const k = (item as Record<string, unknown>).k;
			if (k === 'closure' || k === 'scope' || k === 'bc') {
				return false;
			}
		}
	}
	if (heap.globals && typeof heap.globals === 'object') {
		const plainGlobals = state.globals;
		const hasOwn = Object.prototype.hasOwnProperty;
		const heapGlobals = heap.globals as Record<string, unknown>;
		for (const key in heapGlobals) {
			if (!hasOwn.call(heapGlobals, key)) continue;
			if (!plainGlobals || !hasOwn.call(plainGlobals, key)) {
				return false;
			}
		}
	}
	return true;
}

function fastRootRelativeScriptUrl(raw: string, base: string): string | null {
	const len = raw.length;
	if (len === 0 || raw.charCodeAt(0) !== 47) return null;
	if (len > 1 && raw.charCodeAt(1) === 47) return null;
	let prevSlash = true;
	for (let i = 1; i < len; i++) {
		const c = raw.charCodeAt(i);
		if (
			c <= 32 ||
			c >= 127 ||
			c === 34 ||
			c === 35 ||
			c === 37 ||
			c === 39 ||
			c === 60 ||
			c === 62 ||
			c === 92 ||
			c === 94 ||
			c === 96 ||
			c === 123 ||
			c === 124 ||
			c === 125
		)
			return null;
		if (c === 46 && prevSlash) return null;
		prevSlash = c === 47;
	}
	const origin = fastCanonicalOrigin(base);
	return origin === null ? null : origin + raw;
}

function neutralizeExecutedScripts(
	html: string,
	executedScripts: ReadonlyArray<string>,
	baseUrl?: string,
): string {
	if (!executedScripts || executedScripts.length === 0) return html;
	const single = executedScripts.length === 1 ? executedScripts[0] : null;
	const executedSet = single === null ? new Set(executedScripts) : null;
	const hasExecuted = (key: string): boolean =>
		single !== null ? single === key : executedSet!.has(key);
	return html.replace(
		HTML_SCRIPT_SCAN_RE,
		(full, attrs: string | undefined, body: string | undefined) => {
			if (attrs === undefined || body === undefined) return full;
			const rawType = readScriptAttr(attrs, 'type');
			const typeAttr = !rawType
				? ''
				: rawType === 'text/javascript' ||
					  rawType === 'module' ||
					  rawType === 'application/javascript' ||
					  rawType === 'application/json' ||
					  rawType === 'application/ld+json' ||
					  rawType === 'importmap' ||
					  rawType === 'x-stomp-executed'
					? rawType
					: rawType.trim().toLowerCase();
			if (
				typeAttr === 'x-stomp-executed' ||
				typeAttr === 'application/json' ||
				typeAttr === 'application/ld+json' ||
				typeAttr === 'importmap'
			) {
				return full;
			}
			const srcAttr = readScriptAttr(attrs, 'src')?.trim() ?? '';
			let matched = false;
			if (srcAttr) {
				if (hasExecuted(`url:${srcAttr}`)) {
					matched = true;
				} else if (baseUrl) {
					const fastAbs = fastRootRelativeScriptUrl(srcAttr, baseUrl);
					if (fastAbs !== null) {
						if (hasExecuted(`url:${fastAbs}`)) matched = true;
					} else {
						try {
							const abs = new URL(srcAttr, baseUrl).href;
							if (hasExecuted(`url:${abs}`)) matched = true;
						} catch {
							// ignore invalid URL
						}
					}
				}
			} else {
				if (body.includes('GLOBAL_ENV') && GLOBAL_ENV_ASSIGN_RE.test(body)) {
					return full;
				}
				const inlineKey = `inline:${fnv1a64NormalizedInlineHash(body).toString(16)}`;
				if (hasExecuted(inlineKey)) {
					matched = true;
				}
			}
			if (!matched) return full;

			const typeMatch = SCRIPT_TYPE_ATTR_RE.exec(attrs);
			const nextAttrs = typeMatch
				? attrs.slice(0, typeMatch.index) +
					typeMatch[1] +
					'type="x-stomp-executed"' +
					attrs.slice(typeMatch.index + typeMatch[0].length)
				: ` type="x-stomp-executed"${attrs}`;
			return `<script${nextAttrs}>${body}</script>`;
		},
	);
}

/**
 * Inject a compact inline hydration bootstrap into a server-rendered DOM
 * snapshot HTML for Service Worker mode so `window` globals, `localStorage`,
 * `sessionStorage`, and `document.cookie` are hydrated before client scripts run,
 * while neutralizing scripts already executed during SSR.
 */
function extractCspScriptNonce(
	headers: ReadonlyArray<readonly [string, string]> | undefined,
): string | null {
	if (!headers?.length) return null;
	for (const [k, v] of headers) {
		if (
			k.length !== 23 ||
			!v ||
			(k !== 'content-security-policy' &&
				k !== 'Content-Security-Policy' &&
				((k.charCodeAt(0) | 32) !== 99 ||
					k.toLowerCase() !== 'content-security-policy'))
		)
			continue;
		if (!v.includes("'") || !CSP_NONCE_RE.test(v)) continue;
		const vLen = v.length;
		let pStart = 0;
		while (pStart <= vLen) {
			let pEnd = v.indexOf(',', pStart);
			if (pEnd === -1) pEnd = vLen;
			let scriptDir: string | null = null;
			let defaultDir: string | null = null;
			let dStart = pStart;
			pStart = pEnd + 1;
			while (dStart <= pEnd) {
				let dEnd = v.indexOf(';', dStart);
				if (dEnd === -1 || dEnd > pEnd) dEnd = pEnd;
				let ds = dStart;
				let de = dEnd;
				dStart = dEnd + 1;
				while (ds < de && v.charCodeAt(ds) <= 32) ds++;
				while (de > ds && v.charCodeAt(de - 1) <= 32) de--;
				if (ds >= de) continue;
				const c0 = v.charCodeAt(ds) | 32;
				if (c0 !== 115 && c0 !== 100) continue;
				const q = v.indexOf("'", ds);
				if (q === -1 || q >= de) continue;
				const dir = v.slice(ds, de);
				const dLen = dir.length;
				if (dLen > 16 && dir.charCodeAt(15) === 32) {
					if (
						(dir.charCodeAt(0) | 32) === 115 &&
						(dir.charCodeAt(1) | 32) === 99 &&
						(dir.charCodeAt(2) | 32) === 114 &&
						(dir.charCodeAt(3) | 32) === 105 &&
						(dir.charCodeAt(4) | 32) === 112 &&
						(dir.charCodeAt(5) | 32) === 116 &&
						dir.charCodeAt(6) === 45 &&
						(dir.charCodeAt(7) | 32) === 115 &&
						(dir.charCodeAt(8) | 32) === 114 &&
						(dir.charCodeAt(9) | 32) === 99 &&
						dir.charCodeAt(10) === 45 &&
						(dir.charCodeAt(11) | 32) === 101 &&
						(dir.charCodeAt(12) | 32) === 108 &&
						(dir.charCodeAt(13) | 32) === 101 &&
						(dir.charCodeAt(14) | 32) === 109
					) {
						const match = CSP_NONCE_RE.exec(dir);
						if (match?.[1]) return match[1].trim();
					}
				} else if (dLen > 11 && dir.charCodeAt(10) === 32) {
					if (
						scriptDir === null &&
						(dir.charCodeAt(0) | 32) === 115 &&
						(dir.charCodeAt(1) | 32) === 99 &&
						(dir.charCodeAt(2) | 32) === 114 &&
						(dir.charCodeAt(3) | 32) === 105 &&
						(dir.charCodeAt(4) | 32) === 112 &&
						(dir.charCodeAt(5) | 32) === 116 &&
						dir.charCodeAt(6) === 45 &&
						(dir.charCodeAt(7) | 32) === 115 &&
						(dir.charCodeAt(8) | 32) === 114 &&
						(dir.charCodeAt(9) | 32) === 99
					) {
						scriptDir = dir;
					}
				} else if (dLen > 12 && dir.charCodeAt(11) === 32) {
					if (
						defaultDir === null &&
						(dir.charCodeAt(0) | 32) === 100 &&
						(dir.charCodeAt(1) | 32) === 101 &&
						(dir.charCodeAt(2) | 32) === 102 &&
						(dir.charCodeAt(3) | 32) === 97 &&
						(dir.charCodeAt(4) | 32) === 117 &&
						(dir.charCodeAt(5) | 32) === 108 &&
						(dir.charCodeAt(6) | 32) === 116 &&
						dir.charCodeAt(7) === 45 &&
						(dir.charCodeAt(8) | 32) === 115 &&
						(dir.charCodeAt(9) | 32) === 114 &&
						(dir.charCodeAt(10) | 32) === 99
					) {
						defaultDir = dir;
					}
				}
			}
			if (scriptDir !== null) {
				const match = CSP_NONCE_RE.exec(scriptDir);
				if (match?.[1]) return match[1].trim();
			}
			if (defaultDir !== null) {
				const match = CSP_NONCE_RE.exec(defaultDir);
				if (match?.[1]) return match[1].trim();
			}
		}
	}
	return null;
}

export function injectSwSsrHydrationBootstrap(
	html: string,
	state: StateHydratePayload | null,
	baseUrl?: string,
	cspNonce?: string | null,
): string {
	if (!state) return html;
	if (!swCanHydrateSsrState(state)) return html;

	const neutralizedHtml = neutralizeExecutedScripts(
		html,
		state.executedScripts ?? [],
		baseUrl,
	);

	const hasGlobals = state.globals && hasOwnKey(state.globals);
	const hasLocal =
		state.storage?.localStorage && hasOwnKey(state.storage.localStorage);
	const hasSession =
		state.storage?.sessionStorage && hasOwnKey(state.storage.sessionStorage);
	const hasCookies = Array.isArray(state.cookies) && state.cookies.length > 0;
	if (!hasGlobals && !hasLocal && !hasSession && !hasCookies) {
		return neutralizedHtml;
	}
	const payload = escapeInlineScriptJson({
		g: hasGlobals ? state.globals : undefined,
		l: hasLocal ? state.storage.localStorage : undefined,
		s: hasSession ? state.storage.sessionStorage : undefined,
		c: hasCookies ? state.cookies : undefined,
	});
	const safeNonce =
		cspNonce &&
		(cspNonce.includes('&') ||
			cspNonce.includes('"') ||
			cspNonce.includes('<') ||
			cspNonce.includes('>'))
			? cspNonce.replace(NONCE_BAD_RE, '')
			: cspNonce || '';
	const nonceAttr = safeNonce ? ` nonce="${safeNonce}"` : '';
	const bootstrap =
		`<script data-stomp-ssr-bootstrap="1"${nonceAttr}>(function(d){var h=Object.prototype.hasOwnProperty;` +
		`if(d.g){for(var k in d.g){if(!h.call(d.g,k)||k==='__proto__'||k==='constructor'||k==='prototype')continue;try{window[k]=d.g[k];}catch(e){}}}` +
		`var ls=window['local'+'Storage'];if(d.l&&ls){for(var k in d.l){if(!h.call(d.l,k))continue;try{ls.setItem(k,d.l[k]);}catch(e){}}}` +
		`var ss=window['session'+'Storage'];if(d.s&&ss){for(var k in d.s){if(!h.call(d.s,k))continue;try{ss.setItem(k,d.s[k]);}catch(e){}}}` +
		`if(d.c){for(var i=0;i<d.c.length;i++){try{document.cookie=d.c[i];}catch(e){}}}` +
		`})(${payload});</script>`;

	const headMatch = HEAD_OPEN_TAG_RE.exec(neutralizedHtml);
	if (headMatch) {
		const idx = headMatch.index + headMatch[0].length;
		return (
			neutralizedHtml.slice(0, idx) + bootstrap + neutralizedHtml.slice(idx)
		);
	}
	const htmlMatch = HTML_OPEN_TAG_RE.exec(neutralizedHtml);
	if (htmlMatch) {
		const idx = htmlMatch.index + htmlMatch[0].length;
		return (
			neutralizedHtml.slice(0, idx) + bootstrap + neutralizedHtml.slice(idx)
		);
	}
	return bootstrap + neutralizedHtml;
}

export class SwEdgeBundleManager {
	readonly endpoint: string;
	readonly cacheManifest: ClientCacheManifest;
	private readonly fetchImpl: typeof fetch;
	private readonly backoffMs: number;
	private readonly cacheTtlMs: number;
	private readonly maxEntries: number;
	private readonly maxCacheBytes: number;
	private readonly waitTimeoutMs: number;
	private readonly publicSuffix: PublicSuffix;
	private readonly defaultFlags: number;
	private readonly brotli: boolean;
	private readonly gzip: boolean;
	private readyState: boolean;
	private enabled = true;
	private readonly defaultViewport?: SwViewportIdentity;

	private backoffUntil = 0;
	private consecutiveFailures = 0;
	private activeStreams = 0;
	private subresourceBytes = 0;
	private lastSweepAt = 0;
	private readonly payloadRefs = new Map<Uint8Array, number>();
	private readonly activeNavigations = new Set<NavStreamState>();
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

	constructor(options: SwEdgeBundleOptions | null = {}) {
		const opts = options ?? {};
		this.endpoint = opts.endpoint ?? PB_DEFAULT_ENDPOINT;
		this.cacheManifest = new ClientCacheManifest(2048);
		this.fetchImpl =
			opts.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
		const clampNonNeg = (
			value: number | undefined,
			fallback: number,
			max?: number,
		): number => {
			if (typeof value !== 'number' || Number.isNaN(value)) return fallback;
			const nonNeg = Math.max(0, value);
			if (max !== undefined) return Math.min(nonNeg, max);
			return Number.isFinite(nonNeg) ? nonNeg : fallback;
		};
		this.backoffMs = clampNonNeg(opts.backoffMs, DEFAULT_BACKOFF_MS);
		this.cacheTtlMs = clampNonNeg(opts.cacheTtlMs, DEFAULT_CACHE_TTL_MS);
		this.maxEntries = clampNonNeg(opts.maxEntries, DEFAULT_MAX_ENTRIES);
		this.maxCacheBytes = clampNonNeg(
			opts.maxCacheBytes,
			DEFAULT_MAX_CACHE_BYTES,
		);
		this.waitTimeoutMs = clampNonNeg(
			opts.waitTimeoutMs,
			DEFAULT_WAIT_TIMEOUT_MS,
			MAX_WAIT_TIMEOUT_MS,
		);
		this.publicSuffix = opts.publicSuffix ?? getPublicSuffix;
		this.defaultFlags = opts.defaultFlags ?? PB_DEFAULT_FLAGS;
		this.brotli = opts.brotli !== false;
		this.gzip = opts.gzip !== false;
		this.readyState = opts.readyState === true;
		this.defaultViewport = opts.viewport;
	}

	/** Enable or disable HTTP `/_pb` page bundling. */
	setEnabled(enabled: boolean): void {
		this.enabled = Boolean(enabled);
	}

	/** Enable or disable experimental ready-state resuming (`PB_FLAG.SSR`). */
	setReadyState(enabled: boolean): void {
		this.readyState = Boolean(enabled);
	}

	/** Whether experimental ready-state resuming (`PB_FLAG.SSR`) is enabled. */
	isReadyStateEnabled(): boolean {
		return this.readyState;
	}

	isBackedOff(now = Date.now()): boolean {
		return this.backoffMs > 0 && now < this.backoffUntil;
	}

	resetBackoff(): void {
		this.backoffUntil = 0;
		this.consecutiveFailures = 0;
	}

	private recordTransientBackoff(): void {
		if (this.backoffMs <= 0) return;
		const step =
			TRANSIENT_BACKOFF_STEPS_MS[
				Math.min(
					this.consecutiveFailures,
					TRANSIENT_BACKOFF_STEPS_MS.length - 1,
				)
			];
		this.consecutiveFailures += 1;
		this.backoffUntil = Date.now() + Math.min(step, this.backoffMs);
	}

	get subresourceCacheSize(): number {
		return this.subresources.size;
	}

	get subresourceCacheBytes(): number {
		return this.subresourceBytes;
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
		this.payloadRefs.clear();
		this.subresourceBytes = 0;
		this.lastSweepAt = 0;
		this.redirectHtml.clear();
		this.wsHandoffs.clear();
		for (const nav of this.activeNavigations) {
			nav.manifestReceived = true;
			this.wakeManifestWaiters(nav);
		}
		this.activeNavigations.clear();
		this.flushAllWaiters();
	}

	/** Peek an unexpired server-handshaken WebSocket handoff for `url` without consuming it. */
	peekWsHandoff(url: string, now?: number): WsHandoffPayload | null {
		if (this.wsHandoffs.size === 0) return null;
		const norm = normalizeWsHandoffUrl(url);
		if (!norm) return null;
		const rec = this.wsHandoffs.get(norm);
		if (!rec) return null;
		const ts = now ?? Date.now();
		if (ts >= rec.expiresAt) {
			this.wsHandoffs.delete(norm);
			return null;
		}
		return rec.payload;
	}

	/** Atomically consume an unexpired server-handshaken WebSocket handoff for `url`. */
	consumeWsHandoff(url: string, now?: number): WsHandoffPayload | null {
		if (this.wsHandoffs.size === 0) return null;
		const norm = normalizeWsHandoffUrl(url);
		if (!norm) return null;
		const rec = this.wsHandoffs.get(norm);
		if (!rec) return null;
		this.wsHandoffs.delete(norm);
		const ts = now ?? Date.now();
		if (ts >= rec.expiresAt) {
			return null;
		}
		return rec.payload;
	}

	/**
	 * Consume a pre-populated HTML entry stored when a previous `/_pb` navigation
	 * followed a redirect and returned a synthetic 302 to `finalUrl`.
	 */
	takeRedirectHtml(url: string, method = 'GET'): BareResponse | null {
		if (this.redirectHtml.size === 0) return null;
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
	 * Only waits when `url` is declared in an active navigation's `ENTRY_MANIFEST`
	 * (or up to 150ms while waiting for the manifest), capped at 600ms total.
	 */
	async matchSubresource(
		url: string,
		method = 'GET',
		opts?: SwMatchSubresourceOptions,
	): Promise<BareResponse | null> {
		if (!this.enabled) {
			return null;
		}
		if (
			this.subresources.size === 0 &&
			(this.activeNavigations.size === 0 || this.waitTimeoutMs <= 0)
		) {
			return null;
		}
		const norm = normalizeCacheUrl(url);
		if (!norm) return null;
		const key = subresourceCacheKey(
			norm.key,
			opts?.partitionKey ?? '',
			opts?.withCookies === true,
		);

		const immediate = this.getFreshSubresource(key);
		if (immediate) {
			return isEntryCompatibleWithPolicy(immediate, opts)
				? buildBareResponseFromEntry(immediate, method)
				: null;
		}

		const waitCap = Number.isFinite(this.waitTimeoutMs)
			? Math.min(this.waitTimeoutMs, MAX_WAIT_TIMEOUT_MS)
			: MAX_WAIT_TIMEOUT_MS;
		if (
			(this.activeStreams <= 0 && this.activeNavigations.size === 0) ||
			waitCap <= 0
		) {
			return null;
		}

		const startedAt = performance.now();
		const hasInManifest = (): boolean => {
			for (const nav of this.activeNavigations) {
				if (nav.manifestUrls.has(key)) return true;
			}
			return false;
		};
		const hasPendingManifest = (): boolean => {
			for (const nav of this.activeNavigations) {
				if (!nav.manifestReceived) return true;
			}
			return false;
		};

		if (!hasInManifest()) {
			if (!hasPendingManifest()) {
				return null;
			}
			const manifestBudget = Math.min(MANIFEST_WAIT_CAP_MS, waitCap);
			await new Promise<void>((resolve) => {
				let settled = false;
				let timer: ReturnType<typeof setTimeout> | undefined;
				const listeners: Array<{ nav: NavStreamState; fn: () => void }> = [];
				const finish = () => {
					if (settled) return;
					settled = true;
					if (timer !== undefined) {
						clearTimeout(timer);
						timer = undefined;
					}
					for (const { nav, fn } of listeners) {
						const idx = nav.manifestWaiters.indexOf(fn);
						if (idx !== -1) nav.manifestWaiters.splice(idx, 1);
					}
					resolve();
				};
				timer = setTimeout(finish, manifestBudget);
				for (const nav of this.activeNavigations) {
					if (nav.manifestReceived) continue;
					const fn = () => {
						if (hasInManifest() || !hasPendingManifest()) {
							finish();
						}
					};
					nav.manifestWaiters.push(fn);
					listeners.push({ nav, fn });
				}
			});

			const afterManifest = this.getFreshSubresource(key);
			if (afterManifest) {
				return isEntryCompatibleWithPolicy(afterManifest, opts)
					? buildBareResponseFromEntry(afterManifest, method)
					: null;
			}
			if (!hasInManifest()) {
				return null;
			}
		}

		const remainingMs = Math.max(0, waitCap - (performance.now() - startedAt));
		if (remainingMs <= 0) {
			const hit = this.getFreshSubresource(key);
			return hit && isEntryCompatibleWithPolicy(hit, opts)
				? buildBareResponseFromEntry(hit, method)
				: null;
		}

		const awaited = await new Promise<SwPreloadedEntry | null>((resolve) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const finish = (entry: SwPreloadedEntry | null) => {
				if (settled) return;
				settled = true;
				if (timer !== undefined) {
					clearTimeout(timer);
					timer = undefined;
				}
				resolve(entry);
			};
			timer = setTimeout(() => {
				const list = this.waiters.get(key);
				if (list) {
					const idx = list.indexOf(finish);
					if (idx !== -1) list.splice(idx, 1);
					if (list.length === 0) this.waiters.delete(key);
				}
				finish(null);
			}, remainingMs);

			let list = this.waiters.get(key);
			if (!list) {
				list = [];
				this.waiters.set(key, list);
			}
			list.push(finish);
		});

		return awaited && isEntryCompatibleWithPolicy(awaited, opts)
			? buildBareResponseFromEntry(awaited, method)
			: null;
	}

	/**
	 * Attempt a 1-RTT `POST /_pb` Page Bundle fetch for a top-level HTML
	 * navigation. Returns `null` on 404/503/network error/backoff so the caller
	 * falls back transparently to the normal transport fetch.
	 */
	async fetchNavigation(
		opts: SwNavigationBundleOptions,
	): Promise<SwNavigationBundleResult | null> {
		if (!this.enabled) {
			return null;
		}
		const m = opts.method;
		if (
			m !== 'GET' &&
			!(
				m.length === 3 &&
				(m.charCodeAt(0) | 32) === 103 &&
				(m.charCodeAt(1) | 32) === 101 &&
				(m.charCodeAt(2) | 32) === 116
			)
		) {
			return null;
		}
		const methodUpper = 'GET';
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
				background: RESOLVED_VOID,
			};
		}

		if (this.isBackedOff()) {
			return null;
		}

		const wireHeaders: Array<[string, string]> = [];
		const seenHeaders = new Set<string>();
		opts.requestHeaders.forEach((value, name) => {
			if (!value) return;
			if (isForwardedNavHeader(name)) {
				wireHeaders.push([name, value]);
				seenHeaders.add(name);
				return;
			}
			const lower = name.toLowerCase();
			if (isForwardedNavHeader(lower)) {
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
			let hkLower: string;
			switch (hk) {
				case 'User-Agent':
				case 'user-agent':
					hkLower = 'user-agent';
					break;
				case 'Accept-Language':
				case 'accept-language':
					hkLower = 'accept-language';
					break;
				case 'Sec-CH-UA':
				case 'sec-ch-ua':
					hkLower = 'sec-ch-ua';
					break;
				case 'Sec-CH-UA-Mobile':
				case 'sec-ch-ua-mobile':
					hkLower = 'sec-ch-ua-mobile';
					break;
				case 'Sec-CH-UA-Platform':
				case 'sec-ch-ua-platform':
					hkLower = 'sec-ch-ua-platform';
					break;
				case 'Sec-CH-Prefers-Color-Scheme':
				case 'sec-ch-prefers-color-scheme':
					hkLower = 'sec-ch-prefers-color-scheme';
					break;
				case 'Sec-CH-Viewport-Width':
				case 'sec-ch-viewport-width':
					hkLower = 'sec-ch-viewport-width';
					break;
				case 'Sec-CH-Viewport-Height':
				case 'sec-ch-viewport-height':
					hkLower = 'sec-ch-viewport-height';
					break;
				case 'Sec-CH-DPR':
				case 'sec-ch-dpr':
					hkLower = 'sec-ch-dpr';
					break;
				case 'Viewport-Width':
				case 'viewport-width':
					hkLower = 'viewport-width';
					break;
				case 'DPR':
				case 'dpr':
					hkLower = 'dpr';
					break;
				default:
					hkLower = hk.toLowerCase();
					break;
			}
			if (!seenHeaders.has(hkLower)) {
				wireHeaders.push([hk, hv]);
				seenHeaders.add(hkLower);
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
			cacheHashes: opts.bypassCacheManifest
				? []
				: this.cacheManifest.getHashes(),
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
				this.recordTransientBackoff();
			}
			return null;
		}

		if (!response.ok) {
			if (this.backoffMs > 0) {
				if (
					response.status === 404 ||
					response.status === 405 ||
					response.status === 501
				) {
					this.backoffUntil = Date.now() + this.backoffMs;
				} else if (response.status === 503) {
					this.recordTransientBackoff();
				}
			}
			await response.body?.cancel().catch(ignore);
			return null;
		}

		this.backoffUntil = 0;
		this.consecutiveFailures = 0;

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
		const navState: NavStreamState = {
			manifestReceived: false,
			manifestUrls: new Set<string>(),
			manifestWaiters: [],
		};
		this.activeNavigations.add(navState);

		const navPartitionKey = opts.partitionKey ?? '';
		const preHtmlManifestNorms: Array<{ key: string; origin: string }> = [];
		const preHtmlSubresources: Array<{
			key: string;
			origin: string;
			oldCacheKey: string;
			oldWithCookies: boolean;
			record: SwPreloadedEntry;
		}> = [];
		const emitResolvedHtmlEntry = async (
			entry: PageBundleEntry,
			payloadBytes: Uint8Array,
			finalUrlStr: string,
			forceHtmlContentType: boolean,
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
			const originChanged = parsedFinal.origin !== topFinalUrl.origin;
			topFinalUrl = parsedFinal;
			if (originChanged) {
				if (preHtmlManifestNorms.length > 0) {
					navState.manifestUrls.clear();
					for (const item of preHtmlManifestNorms) {
						const withCookies =
							opts.allowCookies && item.origin === parsedFinal.origin;
						navState.manifestUrls.add(
							subresourceCacheKey(item.key, navPartitionKey, withCookies),
						);
					}
				}
				for (const item of preHtmlSubresources) {
					const newWithCookies =
						opts.allowCookies && item.origin === parsedFinal.origin;
					if (newWithCookies !== item.oldWithCookies) {
						const newCacheKey = subresourceCacheKey(
							item.key,
							navPartitionKey,
							newWithCookies,
						);
						this.deleteSubresource(item.oldCacheKey, false);
						this.storeSubresource(newCacheKey, item.record);
					}
				}
			}
			preHtmlManifestNorms.length = 0;
			preHtmlSubresources.length = 0;

			const appliedHeaders = await applyBundledEntrySetCookies(
				entry,
				parsedFinal,
				opts.cookies,
				this.publicSuffix,
				opts.allowCookies,
				opts.partitionKey,
			);
			let cleanHeaders: Array<[string, string]>;
			let resolvedContentType: string;
			if (forceHtmlContentType) {
				cleanHeaders = [];
				for (let i = 0; i < appliedHeaders.length; i++) {
					const pair = appliedHeaders[i];
					const k = pair[0];
					if (
						k.length === 12 &&
						(k === 'content-type' ||
							k === 'Content-Type' ||
							((k.charCodeAt(0) | 32) === 99 &&
								(k.charCodeAt(1) | 32) === 111 &&
								(k.charCodeAt(2) | 32) === 110 &&
								(k.charCodeAt(3) | 32) === 116 &&
								(k.charCodeAt(4) | 32) === 101 &&
								(k.charCodeAt(5) | 32) === 110 &&
								(k.charCodeAt(6) | 32) === 116 &&
								k.charCodeAt(7) === 45 &&
								(k.charCodeAt(8) | 32) === 116 &&
								(k.charCodeAt(9) | 32) === 121 &&
								(k.charCodeAt(10) | 32) === 112 &&
								(k.charCodeAt(11) | 32) === 101))
					) {
						continue;
					}
					cleanHeaders.push(pair);
				}
				resolvedContentType = 'text/html; charset=utf-8';
				cleanHeaders.push(['content-type', resolvedContentType]);
			} else {
				cleanHeaders = appliedHeaders;
				const headerCt = getEntryHeader(cleanHeaders, 'content-type');
				resolvedContentType = headerCt || entry.contentType || '';
				if (!headerCt && resolvedContentType) {
					cleanHeaders.push(['content-type', resolvedContentType]);
				}
			}
			if (opts.allowCookies && extraCookies && extraCookies.length > 0) {
				for (const rawCookie of extraCookies) {
					await opts.cookies
						.set(rawCookie, parsedFinal, 'script', opts.partitionKey, false)
						.catch(ignore);
				}
			}

			const safeStatus =
				entry.status >= 200 && entry.status <= 599 ? entry.status : 200;
			const htmlPreloaded: SwPreloadedEntry = {
				entryType: PB_ENTRY_TYPE.HTML,
				status: safeStatus,
				finalUrl: parsedFinal.href,
				origin: parsedFinal.origin,
				contentType: resolvedContentType,
				headers: cleanHeaders,
				payload: payloadBytes,
				storedAt: Date.now(),
			};

			const redirected = parsedFinal.href !== opts.url.href;
			if (redirected) {
				// Only cache redirectHtml for same-origin redirects so destination cookies match.
				if (parsedFinal.origin === opts.url.origin) {
					const normFinal = normalizeCacheUrl(parsedFinal.href);
					if (normFinal) {
						this.storeRedirectHtml(normFinal.key, htmlPreloaded);
					}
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
					pendingSsrStateBytes ?? EMPTY_BYTES,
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
			if (!swCanHydrateSsrState(state)) {
				pendingSsrState = null;
				pendingSsrStateBytes = null;
				return;
			}
			const finalTargetUrl =
				snapPayload.finalUrl || snap.entry.finalUrl || opts.url.href;
			const cspNonce = extractCspScriptNonce(snap.entry.headers);
			const hydratedHtml = injectSwSsrHydrationBootstrap(
				snapPayload.html,
				state,
				finalTargetUrl,
				cspNonce,
			);
			await emitResolvedHtmlEntry(
				snap.entry,
				swTextEncoder.encode(hydratedHtml),
				finalTargetUrl,
				true,
				state?.cookies,
			);
		};

		const handleEntry = async (rawEntry: PageBundleEntry): Promise<void> => {
			const entry = await inflatePageBundleEntry(rawEntry);
			if (entry.entryType === PB_ENTRY_TYPE.CACHE_HIT_ACK) {
				this.cacheManifest.touch(entry.urlHash);
				return;
			}

			if (entry.entryType === PB_ENTRY_TYPE.MANIFEST) {
				try {
					const urls = decodeManifestPayload(entry.payload);
					for (const u of urls) {
						const norm = normalizeCacheUrl(u);
						if (norm) {
							if (!htmlResolved) {
								preHtmlManifestNorms.push({
									key: norm.key,
									origin: norm.origin,
								});
							}
							const withCookies =
								opts.allowCookies && norm.origin === topFinalUrl.origin;
							navState.manifestUrls.add(
								subresourceCacheKey(norm.key, navPartitionKey, withCookies),
							);
						}
					}
				} catch {
					// Ignore malformed manifest payload.
				}
				navState.manifestReceived = true;
				this.wakeManifestWaiters(navState);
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
						this.wsHandoffs.delete(norm);
						if (this.wsHandoffs.size >= 64) {
							let drop = 8;
							for (const oldest of this.wsHandoffs.keys()) {
								this.wsHandoffs.delete(oldest);
								if (--drop === 0) break;
							}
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
				navState.manifestReceived = true;
				this.wakeManifestWaiters(navState);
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
					false,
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
					// Wake SW waiters immediately on miss/error status entries instead of stalling 600ms.
					if (entry.finalUrl) {
						const missNorm = normalizeCacheUrl(entry.finalUrl);
						if (missNorm) {
							const missCookies =
								opts.allowCookies && missNorm.origin === topFinalUrl.origin;
							this.wakeWaiters(
								subresourceCacheKey(missNorm.key, navPartitionKey, missCookies),
								null,
							);
						}
					}
					const reqUrl = getEntryHeader(entry.headers, 'x-stomp-request-url');
					if (reqUrl) {
						const reqNorm = normalizeCacheUrl(reqUrl);
						if (reqNorm) {
							const reqCookies =
								opts.allowCookies && reqNorm.origin === topFinalUrl.origin;
							this.wakeWaiters(
								subresourceCacheKey(reqNorm.key, navPartitionKey, reqCookies),
								null,
							);
						}
					}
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
				let requestUrlHeader: string | null = null;
				const storedHeaders: Array<[string, string]> = [];
				for (const [k, v] of cleanHeaders) {
					if (
						k.length === 19 &&
						(k === 'x-stomp-request-url' ||
							k.toLowerCase() === 'x-stomp-request-url')
					) {
						if (v && !requestUrlHeader) requestUrlHeader = v;
					} else {
						storedHeaders.push([k, v]);
					}
				}

				this.cacheManifest.addHash(entry.urlHash, {
					url: norm.href,
					entryType: entry.entryType,
					contentType: entry.contentType,
				});

				const storedAt = Date.now();
				const record: SwPreloadedEntry = {
					entryType: entry.entryType,
					status: entry.status,
					finalUrl: norm.href,
					origin: norm.origin,
					contentType: entry.contentType,
					headers: storedHeaders,
					payload: entry.payload,
					storedAt,
					cacheUrl: norm.href,
				};
				const entryWithCookies =
					opts.allowCookies && norm.origin === topFinalUrl.origin;
				const primaryKey = subresourceCacheKey(
					norm.key,
					navPartitionKey,
					entryWithCookies,
				);
				this.storeSubresource(primaryKey, record);
				if (!htmlResolved) {
					preHtmlSubresources.push({
						key: norm.key,
						origin: norm.origin,
						oldCacheKey: primaryKey,
						oldWithCookies: entryWithCookies,
						record,
					});
				}
				if (requestUrlHeader) {
					const reqNorm = normalizeCacheUrl(requestUrlHeader);
					if (reqNorm && reqNorm.key !== norm.key) {
						this.cacheManifest.addHash(fnv1a64UrlHash(reqNorm.href), {
							url: reqNorm.href,
							entryType: entry.entryType,
							contentType: entry.contentType,
						});
						const reqWithCookies =
							opts.allowCookies && reqNorm.origin === topFinalUrl.origin;
						const aliasKey = subresourceCacheKey(
							reqNorm.key,
							navPartitionKey,
							reqWithCookies,
						);
						const aliasRecord: SwPreloadedEntry = {
							...record,
							cacheUrl: reqNorm.href,
						};
						this.storeSubresource(aliasKey, aliasRecord);
						if (!htmlResolved) {
							preHtmlSubresources.push({
								key: reqNorm.key,
								origin: reqNorm.origin,
								oldCacheKey: aliasKey,
								oldWithCookies: reqWithCookies,
								record: aliasRecord,
							});
						}
					}
				}
			}
		};

		const background = (async (): Promise<void> => {
			try {
				if (response.body) {
					const reader = response.body.getReader();
					let streamDone = false;
					try {
						for (;;) {
							const { done, value } = await reader.read();
							if (done) {
								streamDone = true;
								break;
							}
							if (value && value.byteLength > 0) {
								const frames = decoder.push(value);
								for (const frame of frames) {
									await handleEntry(frame);
								}
							}
						}
					} finally {
						if (!streamDone) {
							await reader.cancel().catch(ignore);
						}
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
					await flushPendingSsrSnapshot().catch(ignore);
				}
				preHtmlManifestNorms.length = 0;
				preHtmlSubresources.length = 0;
				navState.manifestReceived = true;
				this.wakeManifestWaiters(navState);
				this.activeNavigations.delete(navState);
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

	private storeRedirectHtml(key: string, entry: SwPreloadedEntry): void {
		const now = Date.now();
		for (const [k, existing] of this.redirectHtml) {
			if (now - existing.storedAt > DEFAULT_HTML_TTL_MS) {
				this.redirectHtml.delete(k);
			} else {
				break;
			}
		}
		if (this.redirectHtml.has(key)) {
			this.redirectHtml.delete(key);
		}
		if (this.redirectHtml.size >= MAX_REDIRECT_HTML_ENTRIES) {
			let drop = Math.max(1, MAX_REDIRECT_HTML_ENTRIES >> 3);
			for (const oldest of this.redirectHtml.keys()) {
				this.redirectHtml.delete(oldest);
				if (--drop === 0) break;
			}
		}
		this.redirectHtml.set(key, entry);
	}

	private deleteSubresource(key: string, syncManifest = true): void {
		const prev = this.subresources.get(key);
		if (!prev) return;
		this.subresources.delete(key);
		const refs = (this.payloadRefs.get(prev.payload) ?? 1) - 1;
		if (refs <= 0) {
			this.payloadRefs.delete(prev.payload);
			this.subresourceBytes = Math.max(
				0,
				this.subresourceBytes - prev.payload.byteLength,
			);
		} else {
			this.payloadRefs.set(prev.payload, refs);
		}
		if (syncManifest) {
			const manifestUrl = prev.cacheUrl || prev.finalUrl;
			if (manifestUrl) {
				this.cacheManifest.delete(manifestUrl);
			}
		}
	}

	private sweepExpiredSubresources(now = Date.now()): void {
		this.lastSweepAt = now;
		for (const [key, entry] of this.subresources) {
			if (now - entry.storedAt > this.cacheTtlMs) {
				this.deleteSubresource(key, true);
			}
		}
	}

	private wakeWaiters(key: string, value: SwPreloadedEntry | null): void {
		const list = this.waiters.get(key);
		if (list) {
			this.waiters.delete(key);
			for (const resolve of list) {
				resolve(value);
			}
		}
	}

	private getFreshSubresource(key: string): SwPreloadedEntry | null {
		const entry = this.subresources.get(key);
		if (!entry) return null;
		if (Date.now() - entry.storedAt > this.cacheTtlMs) {
			this.deleteSubresource(key, true);
			return null;
		}
		// Refresh LRU position without altering byte count or manifest.
		this.subresources.delete(key);
		this.subresources.set(key, entry);
		return entry;
	}

	private storeSubresource(key: string, entry: SwPreloadedEntry): void {
		const incomingBytes = entry.payload.byteLength;
		const existingRefs = this.payloadRefs.get(entry.payload) ?? 0;
		const addedBytes = existingRefs === 0 ? incomingBytes : 0;
		if (this.subresources.has(key)) {
			this.deleteSubresource(key, false);
		} else {
			const now = Date.now();
			const overCapacity =
				this.subresources.size >= this.maxEntries ||
				this.subresourceBytes + addedBytes > this.maxCacheBytes;
			if (overCapacity || now - this.lastSweepAt >= SWEEP_INTERVAL_MS) {
				this.sweepExpiredSubresources(now);
			}
			if (
				this.subresources.size >= this.maxEntries ||
				this.subresourceBytes + addedBytes > this.maxCacheBytes
			) {
				const targetDrop =
					this.subresources.size >= this.maxEntries
						? Math.max(1, this.maxEntries >> 3)
						: 1;
				let dropped = 0;
				for (const oldest of this.subresources.keys()) {
					if (
						dropped >= targetDrop &&
						this.subresources.size < this.maxEntries &&
						this.subresourceBytes + addedBytes <= this.maxCacheBytes
					) {
						break;
					}
					this.deleteSubresource(oldest, true);
					dropped += 1;
				}
			}
		}
		if (incomingBytes <= this.maxCacheBytes) {
			this.subresources.set(key, entry);
			const nextRefs = this.payloadRefs.get(entry.payload) ?? 0;
			if (nextRefs === 0) {
				this.subresourceBytes += incomingBytes;
			}
			this.payloadRefs.set(entry.payload, nextRefs + 1);
		}

		this.wakeWaiters(key, entry);
	}

	private wakeManifestWaiters(nav: NavStreamState): void {
		if (nav.manifestWaiters.length === 0) return;
		const list = nav.manifestWaiters.splice(0);
		for (const fn of list) fn();
	}

	private flushAllWaiters(): void {
		if (this.waiters.size === 0) return;
		const all = new Array<
			typeof this.waiters extends Map<string, infer V> ? V : never
		>(this.waiters.size);
		let ai = 0;
		for (const list of this.waiters.values()) all[ai++] = list;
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
