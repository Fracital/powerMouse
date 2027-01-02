// An HTTP cache in front of the transport, in a Cache API store keyed by the
// real URL and the request's network partition (partitionedKey). It keeps
// what Chrome's HTTP cache keeps and asks the origin when Chrome's does
// (docs/http-cache.md has the table, measured in Chrome 152 and 156): a
// response with a freshness lifetime (max-age, Expires, a tenth of its age
// by Last-Modified, a permanent redirect) is used without asking while it
// is fresh, and one that is stale, `no-cache`, or made for other request
// headers than its Vary names is used only once the origin has confirmed
// it with a 304 to the validators it gave. Anything else but `no-store` is
// kept too, for a request that takes an entry however stale
// (`force-cache`). A 206 is kept as a part of the resource (Part), and a
// later request is given the bytes it holds, confirmed, with the rest asked
// for by range, until the parts make the whole. One difference is kept on
// purpose: an
// entry made for a request with credentials (a Cookie or Authorization
// header) is confirmed with the origin before a request with other
// credentials is given it, where Chrome hands it over (a document's Back
// or Forward is given it as natively); the proxy's cache outlives what a
// site takes for a session. Entries keep the upstream
// (pre-rewrite) body and headers, so the rewriters run on hits as on fetches.

import { storeName } from '../profile';
import { isQuotaExceededError, registerQuotaReclaimer } from '../storeDB';
import { fastCanonicalOrigin } from '../urlShape';
import { fieldList } from './fieldList';

const STORE = 'stomp-http-cache';
const ENTRY_LIMIT = 24 * 1024 * 1024;
const BUDGET = 100 * 1024 * 1024;
/** the share of the budget an eviction leaves */
const EVICT_TO = 0.8;
const isCacheableStatus = (s: number): boolean =>
	s === 200 ||
	s === 203 ||
	s === 204 ||
	s === 300 ||
	s === 301 ||
	s === 404 ||
	s === 410;
const STORED_AT = 'x-stomp-stored-at';
const SIZE = 'x-stomp-size';
const VARY = 'x-stomp-vary';
const VARY_STAR_NONCE = Math.random().toString(36).slice(2);
let varyStarSeq = 0;
/**
 * a `Vary` that names `*`, while the entry is in the store: the Cache API
 * refuses a response that carries one
 */
const VARY_ALL = 'x-stomp-vary-all';
/** a digest of the credentials the entry's request carried (credentialsKey) */
const CREDENTIALS = 'x-stomp-credentials';
/** the bytes an entry kept from a 206 holds, `<from>-<to>/<size>` (Part) */
const PART = 'x-stomp-part';
/** the headers an entry carries for the cache alone */
const OWN = [STORED_AT, SIZE, VARY, VARY_ALL, CREDENTIALS, PART];
function isSkip304Header(name: string): boolean {
	switch (name) {
		case 'content-length':
		case 'content-type':
		case 'content-range':
		case 'transfer-encoding':
		case 'set-cookie':
		case 'content-security-policy':
		case 'content-security-policy-report-only':
		case STORED_AT:
		case SIZE:
		case VARY:
		case VARY_ALL:
		case CREDENTIALS:
		case PART:
			return true;
		default:
			return false;
	}
}
/** statuses that are never kept: no content, a part, a confirmation, a challenge */
const isNeverKept = (s: number): boolean =>
	s === 204 || s === 206 || s === 304 || s === 401 || s === 407;
/** statuses whose answer holds until the origin says otherwise (Chrome's heuristic) */
const isPermanent = (s: number): boolean =>
	s === 300 || s === 301 || s === 308 || s === 410;
/** statuses a freshness lifetime is made up for from Last-Modified */
const isHeuristic = (s: number): boolean => s === 200 || s === 203;

const parseAge = (value: string | null): number => {
	const n = Number(value);
	return Number.isFinite(n) && n > 0 ? n : 0;
};
const isAsciiDigits = (value: string): boolean => {
	const len = value.length;
	if (len === 0) return false;
	for (let i = 0; i < len; i++) {
		const c = value.charCodeAt(i);
		if (c < 48 || c > 57) return false;
	}
	return true;
};
const PRAGMA_NO_CACHE_RE = /(?:^|,)\s*no-cache\s*(?:,|$)/i;
const COOKIE_WORD_RE = /\bcookie\b/i;
function isCacheWs(c: number): boolean {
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
function hasVaryStar(vary: string): boolean {
	if (vary === '*') return true;
	const len = vary.length;
	let pos = 0;
	while (pos < len) {
		const idx = vary.indexOf('*', pos);
		if (idx === -1) return false;
		let left = idx - 1;
		while (left >= 0 && isCacheWs(vary.charCodeAt(left))) left--;
		if (left < 0 || vary.charCodeAt(left) === 44) {
			let right = idx + 1;
			while (right < len && isCacheWs(vary.charCodeAt(right))) right++;
			if (right === len || vary.charCodeAt(right) === 44) return true;
		}
		pos = idx + 1;
	}
	return false;
}
const ASKED_RANGE_RE = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i;
const BACKGROUND_TASK = { priority: 'background' as const };
const ignore = () => {};

/**
 * The key an entry is kept under: the real URL, with the request's top-level
 * site and the site of the frame (or worker) that makes it, as Chrome keys
 * its HTTP cache (its network isolation key, measured in Chrome 152: a
 * resource another top-level site, or another frame site under the same top,
 * loaded is fetched again; B framed by A framed by B gets what B's top-level
 * page loaded). A Cache API key is a URL, so the three are put in one under
 * a host nothing resolves.
 */
const SITE_PART_CACHE = new Map<string, string>();
const SITE_PART_CACHE_MAX = 256;

function encodeSitePart(site: string): string {
	const cached = SITE_PART_CACHE.get(site);
	if (cached !== undefined) return cached;
	const encoded = encodeURIComponent(site);
	if (site.length <= 256) {
		if (SITE_PART_CACHE.size >= SITE_PART_CACHE_MAX) {
			let drop = Math.max(1, SITE_PART_CACHE_MAX >> 3);
			for (const oldest of SITE_PART_CACHE.keys()) {
				SITE_PART_CACHE.delete(oldest);
				if (--drop === 0) break;
			}
		}
		SITE_PART_CACHE.set(site, encoded);
	}
	return encoded;
}

export function partitionedKey(
	url: string,
	topSite: string,
	frameSite: string,
): string {
	const top = encodeSitePart(topSite);
	const frame = topSite === frameSite ? top : encodeSitePart(frameSite);
	return `https://partition.stomp.invalid/${top}/${frame}/${encodeURIComponent(url)}`;
}

const EMPTY_CACHE_CONTROL = new Map<string, string>();
const CACHE_CONTROL_CACHE = new Map<string, Map<string, string>>();
const CACHE_CONTROL_CACHE_MAX = 128;
const CACHE_CONTROL_CACHE_KEY_MAX = 256;

function splitCacheControl(value: string): string[] {
	if (value.indexOf('"') === -1) {
		const first = value.indexOf(',');
		if (first === -1) return [value];
		const out: string[] = [value.slice(0, first)];
		let start = first + 1;
		for (;;) {
			const next = value.indexOf(',', start);
			if (next === -1) {
				out.push(value.slice(start));
				return out;
			}
			out.push(value.slice(start, next));
			start = next + 1;
		}
	}
	const parts: string[] = [];
	let start = 0;
	let inQuotes = false;
	let escaped = false;
	for (let i = 0; i < value.length; i++) {
		const ch = value[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (ch === '\\' && inQuotes) {
			escaped = true;
			continue;
		}
		if (ch === '"') {
			inQuotes = !inQuotes;
			continue;
		}
		if (ch === ',' && !inQuotes) {
			parts.push(value.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(value.slice(start));
	return parts;
}

function isCacheControlWs(c: number): boolean {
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

export function parseCacheControl(value: string | null): Map<string, string> {
	if (!value) return EMPTY_CACHE_CONTROL;
	const cacheable = value.length <= CACHE_CONTROL_CACHE_KEY_MAX;
	if (cacheable) {
		const cached = CACHE_CONTROL_CACHE.get(value);
		if (cached !== undefined) return cached;
	}
	const directives = new Map<string, string>();
	for (const part of splitCacheControl(value)) {
		const eq = part.indexOf('=');
		let ns = 0;
		let ne = eq === -1 ? part.length : eq;
		while (ns < ne && isCacheControlWs(part.charCodeAt(ns))) ns++;
		while (ne > ns && isCacheControlWs(part.charCodeAt(ne - 1))) ne--;
		if (ns >= ne) continue;
		const name = part.slice(ns, ne);
		let val = '';
		if (eq !== -1) {
			let vs = eq + 1;
			let ve = part.length;
			while (vs < ve && isCacheControlWs(part.charCodeAt(vs))) vs++;
			while (ve > vs && isCacheControlWs(part.charCodeAt(ve - 1))) ve--;
			if (vs < ve) {
				if (part.charCodeAt(vs) === 34) vs++;
				if (ve > vs && part.charCodeAt(ve - 1) === 34) ve--;
				if (vs < ve) val = part.slice(vs, ve);
			}
		}
		let key: string;
		switch (name) {
			case 'max-age':
			case 'public':
			case 'private':
			case 'no-cache':
			case 'no-store':
			case 'must-revalidate':
			case 'immutable':
			case 's-maxage':
				key = name;
				break;
			default:
				key = name.toLowerCase();
				break;
		}
		directives.set(key, val);
	}
	if (cacheable) {
		if (CACHE_CONTROL_CACHE.size >= CACHE_CONTROL_CACHE_MAX) {
			let drop = Math.max(1, CACHE_CONTROL_CACHE_MAX >> 3);
			for (const oldest of CACHE_CONTROL_CACHE.keys()) {
				CACHE_CONTROL_CACHE.delete(oldest);
				if (--drop === 0) break;
			}
		}
		CACHE_CONTROL_CACHE.set(value, directives);
	}
	return directives;
}

/**
 * Whether the response is to be confirmed with the origin before every use:
 * `no-cache` without field names (`no-cache="set-cookie"` is about that
 * header only), or `Pragma: no-cache` (Chrome heeds it on a response beside
 * any Cache-Control)
 */
export function alwaysRevalidated(headers: Headers): boolean {
	const pragma = headers.get('pragma') || '';
	return (
		parseCacheControl(headers.get('cache-control')).get('no-cache') === '' ||
		(pragma.length >= 8 && PRAGMA_NO_CACHE_RE.test(pragma))
	);
}

/**
 * Whether the origin can confirm a kept response: Chrome sends a conditional
 * request for a 200 that came with an ETag or a Last-Modified, and for no
 * other status
 */
export function hasValidator(status: number, headers: Headers): boolean {
	return (
		status === 200 && (headers.has('etag') || headers.has('last-modified'))
	);
}

/**
 * Seconds the response may be served without revalidation, as Chrome
 * reckons them, or null when nothing says: max-age (a browser's cache is
 * not a shared one: s-maxage is not for it), Expires, then for a 200 or 203
 * a tenth of the time since its Last-Modified, and for a permanent redirect
 * (and 300, 410) no end. `at` is when the response was received, for one
 * without a Date.
 */
const HTTP_DATE_CACHE_MAX = 256;
const HTTP_DATE_CACHE = new Map<string, number>();

function isExplicitUtcDate(raw: string): boolean {
	const len = raw.length;
	if (len === 0 || len > 64) return false;
	const c1 = raw.charCodeAt(len - 1) | 32;
	if (c1 === 122) return true;
	if (len < 3) return false;
	const c2 = raw.charCodeAt(len - 2) | 32;
	const c3 = raw.charCodeAt(len - 3) | 32;
	return (
		(c3 === 103 && c2 === 109 && c1 === 116) ||
		(c3 === 117 && c2 === 116 && c1 === 99)
	);
}

export function parseHttpDateCached(raw: string): number {
	if (!isExplicitUtcDate(raw)) return Date.parse(raw);
	const hit = HTTP_DATE_CACHE.get(raw);
	if (hit !== undefined) return hit;
	const parsed = Date.parse(raw);
	if (HTTP_DATE_CACHE.size >= HTTP_DATE_CACHE_MAX) {
		const oldest = HTTP_DATE_CACHE.keys().next().value;
		if (oldest !== undefined) HTTP_DATE_CACHE.delete(oldest);
	}
	HTTP_DATE_CACHE.set(raw, parsed);
	return parsed;
}

export function freshnessLifetime(
	headers: Headers,
	status = 200,
	at = Date.now(),
): number | null {
	const control = parseCacheControl(headers.get('cache-control'));
	const value = control.get('max-age');
	if (value !== undefined && isAsciiDigits(value)) return Number(value);
	const expires = headers.get('expires');
	if (
		expires !== null &&
		(expires === '' || expires === '0' || expires === '-1')
	)
		return 0;
	const rawDate = headers.get('date');
	const parsedDate = rawDate ? parseHttpDateCached(rawDate) : Number.NaN;
	const date = Number.isNaN(parsedDate) ? at : parsedDate;
	if (expires !== null) {
		const until = parseHttpDateCached(expires);
		return Number.isNaN(until) ? 0 : Math.max(0, (until - date) / 1000);
	}
	if (isHeuristic(status)) {
		const rawModified = headers.get('last-modified');
		const modified = rawModified
			? parseHttpDateCached(rawModified)
			: Number.NaN;
		if (!Number.isNaN(modified) && modified <= date)
			return (date - modified) / 1000 / 10;
	}
	if (isPermanent(status)) return Infinity;
	return null;
}

/** a digest of the credentials a request carries, '' for none (not the credentials: an entry says only whether they were the same) */
export function credentialsKey(headers: Headers): string {
	const cookie = headers.get('cookie') || '';
	const auth = headers.get('authorization') || '';
	if (cookie === '' && auth === '') return '';
	// two FNV-1a passes with different offsets: 64 bits between them
	let a = 0x811c9dc5;
	let b = 0x01000193;
	for (let i = 0; i < cookie.length; i++) {
		const code = cookie.charCodeAt(i);
		a = Math.imul(a ^ code, 0x01000193);
		b = (Math.imul(b ^ code, 0x811c9dc5) + 0x9e3779b9) | 0;
	}
	a = Math.imul(a ^ 10, 0x01000193);
	b = (Math.imul(b ^ 10, 0x811c9dc5) + 0x9e3779b9) | 0;
	for (let i = 0; i < auth.length; i++) {
		const code = auth.charCodeAt(i);
		a = Math.imul(a ^ code, 0x01000193);
		b = (Math.imul(b ^ code, 0x811c9dc5) + 0x9e3779b9) | 0;
	}
	return `${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}`;
}

export interface Cacheability {
	method: string;
	requestHeaders: Headers;
	status: number;
	responseHeaders: Headers;
}

/**
 * Whether anything made from a response may be kept on disk at all: the
 * privacy rules of the HTTP cache (no credentials it was not told it may
 * keep, no `no-store` or `private` answer). The rewrite cache keeps its
 * output under the same rules.
 */
export function mayKeep(
	{ method, requestHeaders, status, responseHeaders }: Cacheability,
	allowCookies = false,
): boolean {
	if (method !== 'GET' && method !== 'HEAD') return false;
	if (requestHeaders.has('authorization')) return false;
	if (!isCacheableStatus(status)) return false;
	const control = parseCacheControl(responseHeaders.get('cache-control'));
	if (control.has('no-store') || control.has('private')) return false;
	const vary = responseHeaders.get('vary') || '';
	if (hasVaryStar(vary)) return false;
	// a page fetched with cookies is personalised unless the server says not.
	// External scripts (allowCookies) are keyed by SHA-256(body) in
	// RewriteCache, so cacheable versioned bundles that do not Vary on Cookie
	// are safe to keep even when same-origin cookies rode on the request.
	if ((requestHeaders.get('cookie') || '') !== '' && !control.has('public')) {
		if (!allowCookies) return false;
		if (vary.length >= 6 && COOKIE_WORD_RE.test(vary)) return false;
		if ((freshnessLifetime(responseHeaders, status) ?? 0) <= 0) return false;
	}
	return true;
}

/**
 * Whether the HTTP cache stores a response, as Chrome's does: any answer
 * to a GET but `no-store`, a part (isPartCacheable), a challenge or one
 * too large; one with neither time to live nor a validator is for a
 * request that takes a stale entry (`force-cache`). Not one with `Vary: *`
 * and no validator, which no request could be given. A request's
 * credentials do not keep its answer out (the cache is this browser's own,
 * and `private` is for it); match() says when they stand in the way of
 * using it. The rewrite cache has rules of its own (mayKeep).
 */
export function isCacheable({
	method,
	status,
	responseHeaders,
}: Cacheability): boolean {
	if (method !== 'GET') return false;
	if (status < 200 || isNeverKept(status)) return false;
	const control = parseCacheControl(responseHeaders.get('cache-control'));
	if (control.has('no-store')) return false;
	const length = Number(responseHeaders.get('content-length'));
	if (!Number.isFinite(length) || length < 0 || length > ENTRY_LIMIT)
		return false;
	if (hasValidator(status, responseHeaders)) return true;
	return !hasVaryStar(responseHeaders.get('vary') || '');
}

/** a run of a resource's bytes, `from` to `to` inclusive, of `size` in all */
export interface Part {
	from: number;
	to: number;
	size: number;
}

/** the bytes a 206's Content-Range says it holds, null when it says no size */
export function contentRange(value: string | null): Part | null {
	if (!value) return null;
	const len = value.length;
	if (len >= 11 && value.startsWith('bytes ')) {
		let p = 6;
		let from = 0;
		let d = 0;
		while (p < len) {
			const c = value.charCodeAt(p);
			if (c < 48 || c > 57) break;
			if (d >= 15) break;
			from = from * 10 + (c - 48);
			d++;
			p++;
		}
		if (d > 0 && d < 15 && p < len && value.charCodeAt(p) === 45) {
			p++;
			let to = 0;
			let d2 = 0;
			while (p < len) {
				const c = value.charCodeAt(p);
				if (c < 48 || c > 57) break;
				if (d2 >= 15) break;
				to = to * 10 + (c - 48);
				d2++;
				p++;
			}
			if (d2 > 0 && d2 < 15 && p < len && value.charCodeAt(p) === 47) {
				p++;
				let size = 0;
				let d3 = 0;
				while (p < len) {
					const c = value.charCodeAt(p);
					if (c < 48 || c > 57) break;
					if (d3 >= 15) break;
					size = size * 10 + (c - 48);
					d3++;
					p++;
				}
				if (d3 > 0 && d3 < 15 && p === len) {
					return from <= to && to < size ? { from, to, size } : null;
				}
			}
		}
	}
	let p = 0;
	while (p < len && isCacheWs(value.charCodeAt(p))) p++;
	if (
		p + 6 > len ||
		(value.charCodeAt(p) | 32) !== 98 ||
		(value.charCodeAt(p + 1) | 32) !== 121 ||
		(value.charCodeAt(p + 2) | 32) !== 116 ||
		(value.charCodeAt(p + 3) | 32) !== 101 ||
		(value.charCodeAt(p + 4) | 32) !== 115
	)
		return null;
	p += 5;
	const wsStart = p;
	while (p < len && isCacheWs(value.charCodeAt(p))) p++;
	if (p === wsStart) return null;
	const s1 = p;
	while (p < len) {
		const c = value.charCodeAt(p);
		if (c < 48 || c > 57) break;
		p++;
	}
	if (p === s1 || p >= len || value.charCodeAt(p) !== 45) return null;
	const e1 = p++;
	const s2 = p;
	while (p < len) {
		const c = value.charCodeAt(p);
		if (c < 48 || c > 57) break;
		p++;
	}
	if (p === s2 || p >= len || value.charCodeAt(p) !== 47) return null;
	const e2 = p++;
	const s3 = p;
	while (p < len) {
		const c = value.charCodeAt(p);
		if (c < 48 || c > 57) break;
		p++;
	}
	if (p === s3) return null;
	const e3 = p;
	while (p < len && isCacheWs(value.charCodeAt(p))) p++;
	if (p !== len) return null;
	const from = Number(value.slice(s1, e1));
	const to = Number(value.slice(s2, e2));
	const size = Number(value.slice(s3, e3));
	return Number.isSafeInteger(from) &&
		Number.isSafeInteger(to) &&
		Number.isSafeInteger(size) &&
		from >= 0 &&
		from <= to &&
		to < size
		? { from, to, size }
		: null;
}

/**
 * The one run of a `size`-byte resource a Range header asks for, as a
 * Part: null when it asks for none, undefined for one this does not take
 * (several, another unit, or past the end)
 */
export function askedRange(
	value: string | null,
	size: number,
): Part | null | undefined {
	if (value === null) return null;
	const len = value.length;
	if (len >= 8 && value.startsWith('bytes=')) {
		let p = 6;
		let a = 0;
		let d1 = 0;
		while (p < len) {
			const c = value.charCodeAt(p);
			if (c < 48 || c > 57) break;
			if (d1 >= 15) break;
			a = a * 10 + (c - 48);
			d1++;
			p++;
		}
		if (d1 < 15 && p < len && value.charCodeAt(p) === 45) {
			p++;
			let b = 0;
			let d2 = 0;
			while (p < len) {
				const c = value.charCodeAt(p);
				if (c < 48 || c > 57) break;
				if (d2 >= 15) break;
				b = b * 10 + (c - 48);
				d2++;
				p++;
			}
			if (d2 < 15 && p === len) {
				if (d1 === 0 && d2 === 0) return undefined;
				let from: number;
				let to: number;
				if (d1 === 0) {
					from = Math.max(0, size - b);
					to = size - 1;
				} else {
					from = a;
					to = d2 > 0 ? Math.min(b, size - 1) : size - 1;
				}
				return from <= to && from < size ? { from, to, size } : undefined;
			}
		}
	}
	const asked = ASKED_RANGE_RE.exec(value);
	if (!asked || (!asked[1] && !asked[2])) return undefined;
	let from: number;
	let to: number;
	if (!asked[1]) {
		// the last bytes
		from = Math.max(0, size - Number(asked[2]));
		to = size - 1;
	} else {
		from = Number(asked[1]);
		to = asked[2] ? Math.min(Number(asked[2]), size - 1) : size - 1;
	}
	return from <= to && from < size ? { from, to, size } : undefined;
}

/**
 * Whether a 206 is kept as a part of its resource, as Chrome keeps one: to
 * a GET, not `no-store`, with the size its Content-Range gives, and a
 * strong validator to have the rest confirmed against
 */
export function isPartCacheable({
	method,
	status,
	responseHeaders,
}: Cacheability): boolean {
	if (method !== 'GET' || status !== 206) return false;
	if (parseCacheControl(responseHeaders.get('cache-control')).has('no-store'))
		return false;
	const part = contentRange(responseHeaders.get('content-range'));
	if (!part || part.size > ENTRY_LIMIT) return false;
	if (hasVaryStar(responseHeaders.get('vary') || '')) return false;
	const etag = responseHeaders.get('etag');
	if (etag !== null) return !etag.startsWith('W/');
	return responseHeaders.has('last-modified');
}

/** whether two responses' validators say they are of one version */
export function sameVersion(a: Headers, b: Headers): boolean {
	const etag = a.get('etag');
	if (etag !== null) {
		if (etag.startsWith('W/')) return false;
		return etag === b.get('etag');
	}
	const modified = a.get('last-modified');
	return modified !== null && modified === b.get('last-modified');
}

export interface CacheHit {
	response: Response;
	fresh: boolean;
	/**
	 * the origin has to confirm it before this request is given it, fresh
	 * or not: it is `no-cache`, or was made for other request headers than
	 * its Vary names (Chrome asks with the entry's validators then, rather
	 * than fetch anew), or for other credentials
	 */
	revalidate: boolean;
	/**
	 * it was made for another request than this one (what its Vary names,
	 * or the credentials): not even a request that takes a stale entry
	 * (`force-cache`) is given it unconfirmed
	 */
	mismatch: boolean;
	/** never serve stale: `must-revalidate` / `proxy-revalidate` */
	mustRevalidate: boolean;
	etag: string | null;
	lastModified: string | null;
	/** seconds since the origin made the response: since it was stored, and its Age then */
	age: number;
	/** seconds past its freshness lifetime (0 while fresh) */
	staleFor: number;
	/** the window the origin allowed for serving stale while revalidating, in seconds */
	staleWhileRevalidate: number | null;
	/**
	 * the bytes it holds when it was kept from a 206 (its response's body is
	 * those bytes alone, its status 200); null for a whole response
	 */
	part: Part | null;
}

/** a body this long at most (by its Content-Length) is read whole for a store whatever the page does */
export const FINISHED_LENGTH = 64 * 1024;

/**
 * Responses whose body is all of a Blob the worker holds: a short image's
 * or font's, read whole as it came (src/server/rewrites.ts wholeResponse),
 * or an entry of the memory cache. Each store keeps that Blob and the page
 * is given it, where each used to read a branch of the body (a tee per
 * store, every chunk through this thread for each) and the memory cache
 * copied what it read into a Blob of its own.
 */
export const wholeBodies = new WeakMap<Response, Blob>();

/**
 * A response body for a store that keeps it (this cache, the memory cache)
 * and for the page, in that order. The page's copy leads: the origin's body
 * is read as the page reads it, and a page that gives its copy up (an
 * aborted fetch, a cancelled read, a document that went away) ends the
 * transfer, as the browser ends one nobody waits for; the store's copy
 * fails with it and nothing is kept. A tee would read on for the store and
 * keep the origin sending up to the entry limit (a stream that never ends,
 * for ever). A short body of a known length is teed: finishing it costs
 * less than the connection it leaves reusable, and a redirect's, which no
 * page reads, is kept.
 */
export function splitForStore(
	body: ReadableStream<Uint8Array>,
	headers: Headers,
): [ReadableStream<Uint8Array>, ReadableStream<Uint8Array>] {
	const [[forStore], forPage] = splitForStores(body, headers, 1);
	return [forStore, forPage];
}

/**
 * splitForStore with a copy for each of `count` stores, and the page's: the
 * HTTP cache and the memory cache that both keep a response read it from
 * one split. The memory cache split the page's copy again before, and that
 * copy was a Response of its own in between: a Response and a Headers more
 * for each response both keep. Each store's copy is what it was after one
 * split after another: a short body's is a tee of a tee, a long one's gets
 * each chunk as the page reads it, and the page's giving up fails them all.
 */
export function splitForStores(
	body: ReadableStream<Uint8Array>,
	headers: Headers,
	count: number,
): [ReadableStream<Uint8Array>[], ReadableStream<Uint8Array>] {
	if (shortBody(headers)) {
		const teed: ReadableStream<Uint8Array>[] = [];
		let rest = body;
		for (let i = 0; i < count; i++) {
			const [forStore, next] = rest.tee();
			teed.push(forStore);
			rest = next;
		}
		return [teed, rest];
	}
	const reader = body.getReader();
	let cancelled = false;
	const stores: (ReadableStreamDefaultController<Uint8Array> | null)[] = [];
	const forStores = Array.from(
		{ length: count },
		(_, i) =>
			new ReadableStream<Uint8Array>({
				start(controller) {
					stores[i] = controller;
				},
				// the store took all it keeps (an entry over its limit): the page reads on
				cancel() {
					stores[i] = null;
				},
			}),
	);
	const forPage = new ReadableStream<Uint8Array>({
		async pull(controller) {
			let chunk: ReadableStreamReadResult<Uint8Array>;
			try {
				chunk = await reader.read();
			} catch (error) {
				for (let i = 0; i < stores.length; i++) {
					stores[i]?.error(error);
					stores[i] = null;
				}
				if (!cancelled) {
					try {
						reader.releaseLock();
					} catch {
						/* released */
					}
				}
				try {
					controller.error(error);
				} catch {
					/* stream controller already closed or cancelled */
				}
				return;
			}
			if (chunk.done) {
				for (let i = 0; i < stores.length; i++) {
					try {
						stores[i]?.close();
					} catch {
						/* store branch already closed or errored */
					}
					stores[i] = null;
				}
				if (!cancelled) {
					try {
						reader.releaseLock();
					} catch {
						/* released */
					}
				}
				try {
					controller.close();
				} catch {
					/* stream controller already closed or cancelled */
				}
				return;
			}
			for (let i = 0; i < stores.length; i++) {
				const branch = stores[i];
				if (!branch) continue;
				try {
					branch.enqueue(chunk.value);
				} catch {
					stores[i] = null;
				}
			}
			try {
				controller.enqueue(chunk.value);
			} catch {
				/* stream controller already closed or cancelled */
			}
		},
		async cancel(reason) {
			cancelled = true;
			const abortError = new Error('the page gave the response up');
			for (let i = 0; i < stores.length; i++) {
				try {
					stores[i]?.error(abortError);
				} catch {
					/* store branch already closed or errored */
				}
				stores[i] = null;
			}
			try {
				await reader.cancel(reason).catch(ignore);
			} finally {
				try {
					reader.releaseLock();
				} catch {
					/* released */
				}
			}
		},
	});
	return [forStores, forPage];
}

/** a body read whole, null when it is over the entry limit (the rest is dropped) */
async function wholeBody(
	body: ReadableStream<Uint8Array>,
): Promise<ArrayBuffer | null> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	const reader = body.getReader();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > ENTRY_LIMIT) {
				await reader.cancel().catch(ignore);
				return null;
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	if (
		chunks.length === 1 &&
		chunks[0].byteOffset === 0 &&
		chunks[0].byteLength === chunks[0].buffer.byteLength &&
		chunks[0].buffer instanceof ArrayBuffer
	) {
		return chunks[0].buffer;
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes.buffer;
}

/** a directive's seconds, or null when absent or not a number */
function seconds(control: Map<string, string>, name: string): number | null {
	const value = control.get(name);
	if (value === undefined || !isAsciiDigits(value)) return null;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : null;
}

/** an entry of the store as its listing has it: when it was written, and its bytes */
interface Listed {
	at: number;
	size: number;
}

/**
 * What the store holds, by URL, the oldest write first, and its bytes in
 * all: one for the worker, whatever HttpCache asks (every controller's
 * shares the store). It is made by one walk of the store, the first time a
 * write needs the budget, and from then on every write and delete of the
 * worker keeps it. An eviction drops the oldest by it, where each one walked
 * the store and read every entry's headers again (a full store, some
 * thousands of entries, once per 10 MB written), and a request for a URL it
 * does not have is a miss without asking the store. An entry another worker
 * of the origin wrote (one still serving the tabs of an older version)
 * is not in it until the next worker walks: a request for it goes to the
 * network, as a miss does.
 */
const listing: {
	entries: Map<string, Listed> | null;
	bytes: number;
	/** the walk that makes `entries`, while it runs */
	walking: Promise<void> | null;
	/** what was written (an entry) or deleted (null) while the walk ran, which it may not have seen */
	during: Map<string, Listed | null>;
	/** an eviction is running */
	evicting: boolean;
} = {
	entries: null,
	bytes: 0,
	walking: null,
	during: new Map(),
	evicting: false,
};

/** note a write of `url` (an entry) or its delete (null) in the listing */
function listed(url: string, entry: Listed | null) {
	const entries = listing.entries;
	if (entries === null) {
		if (listing.walking) listing.during.set(url, entry);
		return;
	}
	const old = entries.get(url);
	if (old) {
		entries.delete(url);
		listing.bytes -= old.size;
	}
	if (entry) {
		entries.set(url, entry);
		listing.bytes += entry.size;
	}
}

/** how long a deferred write waits at most for the worker to be idle */
const DEFER_MS = 2000;
type PostTask = (
	task: () => void,
	options: { priority: 'background' },
) => Promise<unknown>;
const postTask = (globalThis as { scheduler?: { postTask?: PostTask } })
	.scheduler?.postTask;
/**
 * run `task` once the worker has nothing more urgent (a background task,
 * which the fetch events and messages of a load go before), or after
 * DEFER_MS whatever it is doing
 */
function afterUrgent(task: () => void) {
	if (typeof postTask !== 'function') {
		setTimeout(task, 0);
		return;
	}
	let ran = false;
	const run = () => {
		if (ran) return;
		ran = true;
		clearTimeout(timer);
		task();
	};
	const timer = setTimeout(run, DEFER_MS);
	postTask
		.call(
			(globalThis as { scheduler?: unknown }).scheduler,
			run,
			BACKGROUND_TASK,
		)
		.catch(ignore);
}
/** a body of a known length short enough to be buffered whole (FINISHED_LENGTH) */
function shortBody(headers: Headers): boolean {
	const length = headers.get('content-length');
	return (
		length !== null &&
		isAsciiDigits(length) &&
		Number(length) <= FINISHED_LENGTH
	);
}

/** whether `s` can be placed directly inside JSON quotes without escaping */
function isJsonPlain(s: string): boolean {
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c < 32 || c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdfff))
			return false;
	}
	return true;
}

export class HttpCache {
	private cache?: Promise<Cache | null>;
	constructor() {
		registerQuotaReclaimer(() => this.evictUnderPressure());
	}
	private open(): Promise<Cache | null> {
		if (typeof caches === 'undefined') return Promise.resolve(null);
		return (this.cache ??= caches.open(storeName(STORE)).catch(() => {
			this.cache = undefined;
			return null;
		}));
	}
	/** open the store before a request asks it (createServer warmStores) */
	warm(): Promise<unknown> {
		return this.open().catch(() => null);
	}
	/** the request headers an entry was stored for, the ones its Vary names (`*`: what no request has) */
	static varyKey(vary: string | null, headers: Headers): string {
		if (!vary) return '[]';
		if (!vary.includes(',')) {
			const single =
				vary === 'Accept-Encoding' || vary === 'accept-encoding'
					? 'accept-encoding'
					: vary === 'Origin' || vary === 'origin'
						? 'origin'
						: vary === 'User-Agent' || vary === 'user-agent'
							? 'user-agent'
							: vary === 'Cookie' || vary === 'cookie'
								? 'cookie'
								: vary === 'Accept-Language' || vary === 'accept-language'
									? 'accept-language'
									: vary === 'Accept' || vary === 'accept'
										? 'accept'
										: vary.trim().toLowerCase();
			if (!single) return '[]';
			if (single === '*')
				return `* ${VARY_STAR_NONCE} ${(++varyStarSeq).toString(36)}`;
			const value = headers.get(single);
			if (isJsonPlain(single)) {
				if (value === null) return `[["${single}",null]]`;
				if (isJsonPlain(value)) return `[["${single}","${value}"]]`;
			}
			return JSON.stringify([[single, value]]);
		}
		const names: string[] = [];
		let start = 0;
		const len = vary.length;
		while (start <= len) {
			const comma = vary.indexOf(',', start);
			const end = comma === -1 ? len : comma;
			let s = start;
			let e = end;
			while (s < e && isAsciiWs(vary.charCodeAt(s))) s++;
			while (e > s && isAsciiWs(vary.charCodeAt(e - 1))) e--;
			if (s < e) {
				const raw = s === 0 && e === len ? vary : vary.slice(s, e);
				const trimmed =
					raw.charCodeAt(0) > 127 || raw.charCodeAt(raw.length - 1) > 127
						? raw.trim()
						: raw;
				if (trimmed) {
					if (trimmed === '*')
						return `* ${VARY_STAR_NONCE} ${(++varyStarSeq).toString(36)}`;
					names.push(lowerVaryName(trimmed));
				}
			}
			if (comma === -1) break;
			start = comma + 1;
		}
		if (names.length === 0) return '[]';
		if (names.length > 1) {
			let sorted = true;
			for (let i = 1; i < names.length; i++) {
				if (names[i] < names[i - 1]) {
					sorted = false;
					break;
				}
			}
			if (!sorted) names.sort();
		}
		let out = '[';
		for (let i = 0; i < names.length; i++) {
			const name = names[i];
			const value = headers.get(name);
			if (i > 0) out += ',';
			out += isJsonPlain(name) ? `["${name}",` : `[${JSON.stringify(name)},`;
			if (value === null) {
				out += 'null]';
			} else if (isJsonPlain(value)) {
				out += `"${value}"]`;
			} else {
				out += `${JSON.stringify(value)}]`;
			}
		}
		return out + ']';
	}
	/** a `Vary: *` goes into the store under another name (VARY_ALL) */
	private static hideVaryAll(headers: Headers) {
		const vary = headers.get('vary');
		if (vary === null || !hasVaryStar(vary)) return;
		headers.set(VARY_ALL, vary);
		headers.delete('vary');
	}
	/** writes in flight, by URL: a request for the same URL waits for them */
	private pending = new Map<string, Promise<void>>();
	/**
	 * the entry for a request, or null. A history navigation (`history`:
	 * Back or Forward to a document) is given it whatever credentials it
	 * was made for, as Chrome gives it: it is the page that history entry
	 * showed.
	 */
	async match(
		url: string,
		requestHeaders: Headers,
		history = false,
	): Promise<CacheHit | null> {
		// the entry a previous request is still writing (its body streams in)
		// counts as stored: a follow-up request must not race it upstream
		await this.settled(url);
		if (listing.entries !== null && !listing.entries.has(url)) return null;
		const cache = await this.open();
		if (!cache) return null;
		const stored = await cache.match(url).catch(() => undefined);
		if (!stored) return null;
		// what a hit answers with, its fields edited in place: the store's
		// Response has immutable ones, and a copy of them first was one more
		// Headers for every hit
		const response = new Response(stored.body, {
			status: stored.status,
			statusText: stored.statusText,
			headers: fieldList(stored.headers),
		});
		const { headers } = response;
		const varyAll = headers.get(VARY_ALL);
		if (varyAll !== null) headers.set('vary', varyAll);
		const control = parseCacheControl(headers.get('cache-control'));
		const made = headers.get(CREDENTIALS) || '';
		const varyHeader = headers.get(VARY);
		const mismatch =
			// (`Vary: *` names what no request can match)
			(varyHeader !== null &&
				varyHeader !==
					HttpCache.varyKey(headers.get('vary'), requestHeaders)) ||
			// made for a request with credentials, and this one has others
			(!history &&
				made !== '' &&
				!control.has('public') &&
				made !== credentialsKey(requestHeaders));
		const revalidate = alwaysRevalidated(headers) || mismatch;
		// made for another request, and nothing to confirm it with: there is
		// no entry for this request (one that is `no-cache` and has none is
		// still for a request that takes a stale entry)
		const validator = hasValidator(stored.status, headers);
		if (mismatch && !validator) {
			void response.body?.cancel().catch(ignore);
			return null;
		}
		const partHeader = headers.get(PART);
		const part = contentRange(
			partHeader !== null ? `bytes ${partHeader}` : null,
		);
		const rawStoredAt = Number(headers.get(STORED_AT));
		const storedAt = Number.isFinite(rawStoredAt) ? rawStoredAt : Date.now();
		const lifetime = freshnessLifetime(headers, stored.status, storedAt) ?? 0;
		// (with the age it arrived with: what a cache on the way had kept;
		// RFC 9111 delta-seconds are non-negative and finite)
		const age = (Date.now() - storedAt) / 1000 + parseAge(headers.get('age'));
		for (const name of OWN) headers.delete(name);
		// what a cache says about an entry it serves
		headers.set(
			'age',
			String(Number.isFinite(age) ? Math.max(0, Math.round(age)) : 0),
		);
		return {
			response,
			fresh: age < lifetime,
			revalidate,
			mismatch,
			mustRevalidate:
				control.has('must-revalidate') || control.has('proxy-revalidate'),
			etag: validator ? headers.get('etag') : null,
			lastModified: validator ? headers.get('last-modified') : null,
			age,
			staleFor: Math.max(0, age - lifetime),
			staleWhileRevalidate: seconds(control, 'stale-while-revalidate'),
			part,
		};
	}
	/** background revalidations in flight, by URL: one per key however many stale hits arrive */
	private revalidating = new Map<string, Promise<void>>();
	/**
	 * Run `task` (a revalidation of `url`) unless one is already running for
	 * it; failures are swallowed, the stale entry simply stays.
	 */
	revalidateOnce(url: string, task: () => Promise<void>): Promise<void> {
		let pending = this.revalidating.get(url);
		if (!pending) {
			pending = task()
				.catch(() => {})
				.finally(() => {
					if (this.revalidating.get(url) === pending)
						this.revalidating.delete(url);
				});
			this.revalidating.set(url, pending);
		}
		return pending;
	}
	/**
	 * store the upstream response (its body stream is consumed, or its
	 * whole body as a Blob); one the store does not take is not kept, and
	 * that is all
	 */
	put(
		url: string,
		requestHeaders: Headers,
		response: Response,
		body: ReadableStream<Uint8Array> | Blob | null,
		part?: Part,
	): Promise<void> {
		// a whole body (a Blob, or a short one of a known length, which is
		// buffered whole either way) is written once this worker has nothing
		// more urgent to do: the store's write is this thread's time, which
		// the load's other requests wait for. A request for the URL, a clear
		// and every other step that awaits the write starts it at once
		// (settled, flushDeferred), and none waits past DEFER_MS.
		const whole =
			body === null || body instanceof Blob || shortBody(response.headers);
		// (a write for the URL not done yet lands first: this one is newer)
		const previous = this.settled(url);
		let start!: () => void;
		const started = (
			whole
				? new Promise<void>((resolve) => (start = resolve))
				: Promise.resolve()
		).then(() => previous);
		if (whole) {
			this.deferred.set(url, start);
			afterUrgent(start);
		}
		const write = started
			.then(() => {
				if (this.deferred.get(url) === start) this.deferred.delete(url);
				return this.write(url, requestHeaders, response, body, part);
			})
			.catch(() => {})
			.finally(() => {
				if (this.pending.get(url) === write) this.pending.delete(url);
			});
		this.pending.set(url, write);
		return write;
	}
	/** deferred writes not started yet, by URL: what starts each */
	private deferred = new Map<string, () => void>();
	/** the write in flight for `url`, started now if it was deferred */
	private settled(url: string): Promise<void> | undefined {
		this.deferred.get(url)?.();
		return this.pending.get(url);
	}
	/** start every deferred write and wait for them (before a clear) */
	private async flushDeferred(): Promise<void> {
		if (this.deferred.size === 0) return;
		const urls = [...this.deferred.keys()];
		for (const start of [...this.deferred.values()]) start();
		await Promise.all(urls.map((url) => this.pending.get(url)));
	}
	private async write(
		url: string,
		requestHeaders: Headers,
		response: Response,
		body: ReadableStream<Uint8Array> | Blob | null,
		part?: Part,
	): Promise<void> {
		const rawSize = Number(response.headers.get('content-length'));
		let size = Number.isFinite(rawSize) && rawSize > 0 ? rawSize : 0;
		let kept: ReadableStream<Uint8Array> | ArrayBuffer | Blob | null = body;
		if (body instanceof Blob) {
			if (body.size > ENTRY_LIMIT) return;
			size = body.size;
		}
		// a body that does not say its length is read first: the budget counts
		// what it is, and one over the entry limit is not kept
		else if (body && !response.headers.has('content-length')) {
			kept = await wholeBody(body);
			if (kept === null) return;
			size = kept.byteLength;
		}
		// The entry's fields are edited on the entry's own Response, which
		// copies the answer's as it is made: a copy of them first was one
		// more Headers for every write (some 2 ms of a page of 200 loads)
		const entry = new Response(kept, {
			status: response.status,
			statusText: response.statusText,
			headers: fieldList(response.headers),
		});
		const headers = entry.headers;
		headers.delete('set-cookie');
		// (the cache's own names are its own: an origin that sends one says nothing)
		for (const name of OWN) headers.delete(name);
		if (part) headers.set(PART, `${part.from}-${part.to}/${part.size}`);
		const at = Date.now();
		headers.set(STORED_AT, String(at));
		headers.set(SIZE, String(size));
		const varyRaw = headers.get('vary');
		if (varyRaw !== null)
			headers.set(VARY, HttpCache.varyKey(varyRaw, requestHeaders));
		const credentials = credentialsKey(requestHeaders);
		if (credentials) headers.set(CREDENTIALS, credentials);
		HttpCache.hideVaryAll(headers);
		const cache = await this.open();
		if (!cache) return;
		try {
			await cache.put(url, entry);
		} catch (error) {
			if (!isQuotaExceededError(error)) throw error;
			await this.evictUnderPressure();
			// Retry once when the body is reusable (not an already-consumed stream).
			if (
				kept === null ||
				kept instanceof Blob ||
				kept instanceof ArrayBuffer
			) {
				const retryEntry = new Response(kept, {
					status: response.status,
					statusText: response.statusText,
					headers: fieldList(headers),
				});
				await cache.put(url, retryEntry);
			} else {
				return;
			}
		}
		listed(url, { at, size });
		// (the write is done: the entry is not held back while the store is walked)
		if (listing.entries === null) void this.list();
		else if (listing.bytes > BUDGET) void this.evict();
	}
	/**
	 * Make the listing, by one walk of the store (one at a time: each walk
	 * holds a Request and a Response for every entry while it reads them one
	 * by one), and evict past the budget once it is made
	 */
	private list(): Promise<void> {
		return (listing.walking ??= (async () => {
			const cache = await this.open();
			if (!cache) return;
			const keys = await cache.keys();
			const walked: ([string, Listed] | undefined)[] = new Array(keys.length);
			let cursor = 0;
			const workers = Array.from(
				{ length: Math.min(32, keys.length) },
				async () => {
					while (cursor < keys.length) {
						const idx = cursor++;
						const request = keys[idx];
						const stored = await cache.match(request);
						if (!stored) continue;
						walked[idx] = [
							request.url,
							{
								at: Number(stored.headers.get(STORED_AT)) || 0,
								size: Number(stored.headers.get(SIZE)) || 0,
							},
						];
					}
				},
			);
			await Promise.all(workers);
			const found = walked.filter((item): item is [string, Listed] => !!item);
			found.sort((a, b) => a[1].at - b[1].at);
			listing.entries = new Map();
			listing.bytes = 0;
			for (const [url, entry] of found) listed(url, entry);
			// (what was written or deleted since the walk began is as it was left)
			for (const [url, entry] of listing.during) listed(url, entry);
		})()
			.catch(() => {})
			.finally(() => {
				listing.during.clear();
				listing.walking = null;
				if (listing.bytes > BUDGET) void this.evict();
			}));
	}
	/**
	 * a 304: keep the body, take the fresher headers, start the clock again.
	 * The entry is from here on the answer to the request that was confirmed
	 * (`requestHeaders`: what its Vary names, its credentials).
	 */
	/**
	 * keep `bytes`, the `part` of the resource a 206 (`response`, its
	 * headers) gave: with the part already kept when the two are of one
	 * version and meet, and as the whole response once they make it. A
	 * whole response kept of the same version stays as it is.
	 */
	async putPart(
		url: string,
		requestHeaders: Headers,
		response: Response,
		bytes: Uint8Array,
		part: Part,
	): Promise<void> {
		await this.settled(url);
		const cache = await this.open();
		const stored = cache
			? await cache.match(url).catch(() => undefined)
			: undefined;
		let { from, to } = part;
		let body = bytes;
		if (stored) {
			if (sameVersion(stored.headers, response.headers)) {
				const wasHeader = stored.headers.get(PART);
				const was = contentRange(
					wasHeader !== null ? `bytes ${wasHeader}` : null,
				);
				if (!was) {
					// the whole is kept already
					await stored.body?.cancel().catch(() => {});
					return;
				}
				if (
					was.size === part.size &&
					was.from <= to + 1 &&
					from <= was.to + 1 &&
					bytes.byteLength === to - from + 1
				) {
					const old = new Uint8Array(await stored.arrayBuffer());
					if (old.byteLength === was.to - was.from + 1) {
						const first = Math.min(from, was.from);
						const last = Math.max(to, was.to);
						body = new Uint8Array(last - first + 1);
						body.set(old, was.from - first);
						body.set(bytes, from - first);
						from = first;
						to = last;
					}
				} else {
					await stored.body?.cancel().catch(() => {});
				}
			} else {
				await stored.body?.cancel().catch(() => {});
			}
		}
		const headers = new Headers(fieldList(response.headers));
		headers.delete('content-range');
		headers.set('content-length', String(body.byteLength));
		const whole = from === 0 && to === part.size - 1;
		await this.put(
			url,
			requestHeaders,
			new Response(null, { status: 200, headers }),
			new Response(body as Uint8Array<ArrayBuffer>).body,
			whole ? undefined : { from, to, size: part.size },
		);
	}
	async refresh(
		url: string,
		hit: CacheHit,
		notModified: Headers,
		requestHeaders: Headers,
	): Promise<Response> {
		await this.settled(url);
		const cache = await this.open();
		if (!cache) return hit.response;
		const stored = await cache.match(url).catch(() => undefined);
		if (!stored) return hit.response;
		void hit.response.body?.cancel().catch(ignore);
		const headers = new Headers(fieldList(stored.headers));
		const varyAll = headers.get(VARY_ALL);
		if (varyAll !== null) headers.set('vary', varyAll);
		headers.delete(VARY_ALL);
		// (confirmed now: its age is the 304's, none when it says none)
		headers.delete('age');
		for (const [name, value] of notModified) {
			if (isSkip304Header(name)) continue;
			headers.set(name, value);
		}
		headers.delete('set-cookie');
		const at = Date.now();
		headers.set(STORED_AT, String(at));
		const updatedVary = headers.get('vary');
		if (updatedVary !== null)
			headers.set(VARY, HttpCache.varyKey(updatedVary, requestHeaders));
		else headers.delete(VARY);
		const credentials = credentialsKey(requestHeaders);
		if (credentials) headers.set(CREDENTIALS, credentials);
		else headers.delete(CREDENTIALS);
		HttpCache.hideVaryAll(headers);
		const nullBody =
			stored.status === 204 || stored.status === 205 || stored.status === 304;
		const body = nullBody ? null : await stored.arrayBuffer();
		await cache
			.put(
				url,
				new Response(body, {
					status: stored.status,
					statusText: stored.statusText,
					headers: fieldList(headers),
				}),
			)
			.catch(() => {});
		listed(url, { at, size: Number(headers.get(SIZE)) || 0 });
		for (const name of OWN) headers.delete(name);
		if (updatedVary !== null) headers.set('vary', updatedVary);
		return new Response(body, {
			status: stored.status,
			statusText: stored.statusText,
			headers: fieldList(headers),
		});
	}
	async clear(): Promise<void> {
		// (a deferred write would land in the new store after it)
		await this.flushDeferred();
		this.cache = undefined;
		if (typeof caches !== 'undefined') {
			await caches.delete(storeName(STORE)).catch(() => {});
		}
		// (the store is gone, and with it every entry)
		if (listing.entries !== null) {
			listing.entries.clear();
			listing.bytes = 0;
		}
	}
	/** drop the entry kept under `url` */
	async drop(url: string): Promise<void> {
		await this.settled(url);
		const cache = await this.open();
		if (!cache) return;
		if (await cache.delete(url).catch(() => false)) listed(url, null);
	}
	/** drop what is kept of `origin`'s responses, in every partition (Clear-Site-Data: "cache") */
	async clearOrigin(origin: string): Promise<void> {
		// (one not written yet is not among the keys, and would land after)
		await this.flushDeferred();
		const cache = await this.open();
		if (!cache) return;
		const encodedOrigin = encodeSitePart(origin);
		const encodedLen = encodedOrigin.length;
		for (const request of await cache.keys().catch(() => [])) {
			const reqUrl = request.url;
			const start = reqUrl.lastIndexOf('/') + 1;
			let matched = false;
			if (reqUrl.startsWith(encodedOrigin, start)) {
				const next = start + encodedLen;
				if (next === reqUrl.length) {
					matched = true;
				} else if (reqUrl.charCodeAt(next) === 37) {
					const c1 = reqUrl.charCodeAt(next + 1);
					const c2 = reqUrl.charCodeAt(next + 2) | 32;
					if (c1 === 50 && (c2 === 102 || c2 === 51)) matched = true;
					else if (c1 === 51 && c2 === 102) matched = true;
				}
			}
			if (!matched) {
				let kept: string;
				try {
					// (partitionedKey: the real URL is the last segment)
					const raw = reqUrl.slice(start);
					const decoded =
						raw.indexOf('%') === -1 ? raw : decodeURIComponent(raw);
					if (decoded.indexOf(':') === -1) continue;
					kept = fastCanonicalOrigin(decoded) ?? new URL(decoded).origin;
				} catch (error) {
					continue;
				}
				if (kept !== origin) continue;
			}
			await this.settled(reqUrl);
			if (await cache.delete(request).catch(() => false)) {
				listed(reqUrl, null);
			}
		}
	}
	/**
	 * drop the oldest entries until well under budget (so the next writes
	 * do not each evict), by the listing; one eviction at a time
	 */
	private async evict() {
		if (listing.evicting || listing.entries === null) return;
		listing.evicting = true;
		try {
			const cache = await this.open();
			if (!cache) return;
			while (listing.bytes > BUDGET * EVICT_TO && listing.entries.size > 0) {
				const url = listing.entries.keys().next().value;
				if (url === undefined) break;
				listed(url, null);
				await cache.delete(url).catch(() => false);
			}
		} finally {
			listing.evicting = false;
		}
	}
	/**
	 * Drop the oldest half of cached entries immediately when the browser's
	 * origin storage quota is exhausted (even if below BUDGET).
	 */
	private async evictUnderPressure(): Promise<void> {
		if (listing.entries === null) await this.list();
		if (listing.evicting || listing.entries === null) return;
		listing.evicting = true;
		try {
			const cache = await this.open();
			if (!cache) return;
			const toDrop = Math.max(1, Math.ceil(listing.entries.size / 2));
			let dropped = 0;
			while (dropped < toDrop && listing.entries.size > 0) {
				const url = listing.entries.keys().next().value;
				if (url === undefined) break;
				listed(url, null);
				await cache.delete(url).catch(() => false);
				dropped++;
			}
		} finally {
			listing.evicting = false;
		}
	}
}

/**
 * What a kept 200 makes of a request for one range of its bytes, as
 * Chrome's cache answers it: a 206 of those bytes. Null when the request
 * names no range, or one this does not take (several, or past the end):
 * the whole entry goes then, which a server may answer too.
 */
export async function byteRange(
	response: Response,
	range: string | null,
): Promise<Response | null> {
	if (
		range === null ||
		response.status !== 200 ||
		response.bodyUsed ||
		response.body?.locked
	)
		return null;
	const body = new Uint8Array(await response.clone().arrayBuffer());
	const size = body.byteLength;
	const asked = askedRange(range, size);
	if (!asked) return null;
	const { from, to } = asked;
	await response.body?.cancel().catch(() => {});
	const partLen = to - from + 1;
	const headers = new Headers(fieldList(response.headers));
	headers.set('content-range', `bytes ${from}-${to}/${size}`);
	headers.set('content-length', String(partLen));
	return new Response(
		partLen * 4 >= size
			? body.subarray(from, to + 1)
			: body.slice(from, to + 1),
		{
			status: 206,
			statusText: 'Partial Content',
			headers,
		},
	);
}

/**
 * Whether a Clear-Site-Data header tells the browser to drop what its
 * caches keep of the origin: the "cache" type, or "*"
 */
export function clearsCache(header: string | null): boolean {
	if (!header) return false;
	if (!header.includes('"cache"') && !header.includes('"*"')) return false;
	let start = 0;
	const len = header.length;
	while (start <= len) {
		const comma = header.indexOf(',', start);
		const end = comma === -1 ? len : comma;
		let a = start;
		let b = end;
		while (a < b && header.charCodeAt(a) <= 32) a++;
		while (b > a && header.charCodeAt(b - 1) <= 32) b--;
		if (
			(b - a === 7 && header.slice(a, b) === '"cache"') ||
			(b - a === 3 &&
				header.charCodeAt(a) === 34 &&
				header.charCodeAt(a + 1) === 42 &&
				header.charCodeAt(a + 2) === 34)
		)
			return true;
		if (comma === -1) break;
		start = comma + 1;
	}
	return false;
}

/**
 * The request destinations whose responses the browser keeps in a renderer's
 * memory cache and hands to another document of that renderer without asking
 * (images, scripts, stylesheets, fonts, text tracks)
 */
export const MEMORY_DESTINATIONS = new Set([
	'image',
	'script',
	'style',
	'font',
	'track',
]);

export function isMemoryDestination(destination: string): boolean {
	return (
		destination === 'image' ||
		destination === 'script' ||
		destination === 'style' ||
		destination === 'font' ||
		destination === 'track'
	);
}

const IS_FIREFOX =
	typeof navigator === 'object' && /\bFirefox\//i.test(navigator.userAgent);
/** what the memory cache keeps in all, and of one response */
const MEMORY_BUDGET = (IS_FIREFOX ? 24 : 96) * 1024 * 1024;
const MEMORY_ENTRY_LIMIT = (IS_FIREFOX ? 8 : 24) * 1024 * 1024;
/**
 * how long an entry stays that no document asked for. Chrome's renderer
 * keeps a resource in memory only while something holds it: an image taken
 * out of the DOM is gone at the next collection, and so is what a document
 * that navigated away loaded (Chrome 157: 100 images of 200 KB, 20 MB of
 * the renderer's image cache while shown, none once removed or after a
 * same-site navigation, the next document taking them from the HTTP
 * cache). The worker cannot see what a document holds, only what it asks
 * for, so an entry goes once no document asked for it in this long. Kept
 * until the budget pushed it out, a page open for long kept everything it
 * ever showed: a live Twitch channel kept the directory's thumbnails and
 * scripts and every chat emote, 20 to 28 MB of the browser's blob storage
 * for the whole session, where Chrome keeps none
 */
export const MEMORY_IDLE = 5 * 60 * 1000;

interface MemoryEntry {
	status: number;
	statusText: string;
	headers: [string, string][];
	/**
	 * a Blob, whose bytes the browser keeps: each match is a Response of it
	 * as it is. As an ArrayBuffer the entries (up to MEMORY_BUDGET) were the
	 * worker's memory, in the renderer the frames share in same-origin mode,
	 * and each match copied the entry into a Response of its own, which
	 * stayed there until the worker's next collection
	 */
	body: Blob;
	storedAt: number;
	/** when it was last kept or handed out (MEMORY_IDLE) */
	usedAt: number;
	/** seconds it stays fresh */
	lifetime: number;
	/** the request header pairs its Vary names, 'never' for Vary: *, or null without Vary */
	varyPairs: [string, string | null][] | 'never' | null;
}

const isAsciiWs = (c: number): boolean =>
	c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;

function lowerVaryName(trimmed: string): string {
	switch (trimmed) {
		case 'Accept-Encoding':
		case 'accept-encoding':
			return 'accept-encoding';
		case 'Origin':
		case 'origin':
			return 'origin';
		case 'User-Agent':
		case 'user-agent':
			return 'user-agent';
		case 'Cookie':
		case 'cookie':
			return 'cookie';
		case 'Accept-Language':
		case 'accept-language':
			return 'accept-language';
		case 'Accept':
		case 'accept':
			return 'accept';
		case 'Authorization':
		case 'authorization':
			return 'authorization';
		case 'Referer':
		case 'referer':
			return 'referer';
		default:
			return trimmed.toLowerCase();
	}
}

function buildVaryPairs(
	vary: string | null,
	requestHeaders: Headers,
): [string, string | null][] | 'never' {
	if (!vary) return [];
	const len = vary.length;
	const firstComma = vary.indexOf(',');
	if (firstComma === -1) {
		let s = 0;
		let e = len;
		while (s < e && isAsciiWs(vary.charCodeAt(s))) s++;
		while (e > s && isAsciiWs(vary.charCodeAt(e - 1))) e--;
		if (s === e) return [];
		const raw = s === 0 && e === len ? vary : vary.slice(s, e);
		const trimmed =
			raw.charCodeAt(0) > 127 || raw.charCodeAt(raw.length - 1) > 127
				? raw.trim()
				: raw;
		if (!trimmed) return [];
		if (trimmed === '*') return 'never';
		const single = lowerVaryName(trimmed);
		return [[single, requestHeaders.get(single)]];
	}
	const pairs: [string, string | null][] = [];
	for (let at = 0; at <= len;) {
		const comma = at === 0 ? firstComma : vary.indexOf(',', at);
		const end = comma === -1 ? len : comma;
		let s = at;
		let e = end;
		while (s < e && isAsciiWs(vary.charCodeAt(s))) s++;
		while (e > s && isAsciiWs(vary.charCodeAt(e - 1))) e--;
		if (s < e) {
			const raw = vary.slice(s, e);
			const trimmed =
				raw.charCodeAt(0) > 127 || raw.charCodeAt(raw.length - 1) > 127
					? raw.trim()
					: raw;
			if (trimmed) {
				if (trimmed === '*') return 'never';
				const name = lowerVaryName(trimmed);
				pairs.push([name, requestHeaders.get(name)]);
			}
		}
		if (comma === -1) break;
		at = comma + 1;
	}
	return pairs;
}

/**
 * The renderer's memory cache, as the worker keeps it for the proxied sites.
 * Natively each site's documents are in a renderer process of their own, and
 * its memory cache answers a fresh resource that site loaded before without
 * asking anyone; through the proxy every site's documents are in one
 * renderer, so the browser is handed these responses as `no-cache` (and
 * without validators) and comes back to the worker for each document, which
 * answers from here: per site of the document that asks, in memory, fresh
 * entries only, the least recently used going first past the budget, and
 * one no document asked for in MEMORY_IDLE going then. A miss goes on to
 * the HTTP cache (keyed by the network partition) and the network.
 */
export class MemoryCache {
	/** by last use, the least recent first */
	#entries = new Map<string, MemoryEntry>();
	#bytes = 0;
	#budget = MEMORY_BUDGET;
	#sweeper: ReturnType<typeof setTimeout> | undefined;
	#lastSweep = 0;
	/**
	 * Keep a `parts`th of the budget: a slot of the site pool, whose
	 * workers share one process with the others' (each worker has a cache
	 * of its own, and K of them at the whole budget would be K times it)
	 */
	share(parts: number) {
		this.#budget = Math.floor(
			MEMORY_BUDGET / Math.max(1, Math.min(64, Math.floor(parts) || 1)),
		);
		this.#fit();
	}
	/** the least recently used go until what is kept fits the budget */
	#fit() {
		for (const [oldest, entry] of this.#entries) {
			if (this.#bytes <= this.#budget) break;
			this.#drop(oldest, entry);
		}
	}
	/** what no document asked for in MEMORY_IDLE goes */
	#sweep(now = Date.now()) {
		for (const [oldest, entry] of this.#entries) {
			if (now - entry.usedAt < MEMORY_IDLE) break;
			this.#drop(oldest, entry);
		}
	}
	/** sweep while anything is kept, though no request comes */
	#arm() {
		if (this.#sweeper !== undefined || !this.#entries.size) return;
		this.#sweeper = setTimeout(() => {
			this.#sweeper = undefined;
			this.#sweep();
			this.#arm();
		}, MEMORY_IDLE);
	}
	/**
	 * the key of `url` for documents of `site`, loaded with credentials or
	 * not (the renderer does not hand one to a load of the other mode)
	 */
	static key(site: string, credentials: boolean, url: string): string {
		return `${site} ${credentials ? 'c' : 'a'} ${url}`;
	}
	/** a fresh entry for `key` that the request's headers match, as a response */
	match(key: string, requestHeaders: Headers): Response | null {
		if (!this.#entries.size) return null;
		const now = Date.now();
		if (now - this.#lastSweep >= 5000) {
			this.#lastSweep = now;
			this.#sweep(now);
		}
		const entry = this.#entries.get(key);
		if (!entry) return null;
		const age = (now - entry.storedAt) / 1000;
		if (age >= entry.lifetime || now - entry.usedAt >= MEMORY_IDLE) {
			this.#drop(key, entry);
			return null;
		}
		if (entry.varyPairs !== null) {
			if (entry.varyPairs === 'never') return null;
			for (let i = 0; i < entry.varyPairs.length; i++) {
				const pair = entry.varyPairs[i];
				if (requestHeaders.get(pair[0]) !== pair[1]) return null;
			}
		}
		// the most recently used last
		entry.usedAt = now;
		this.#entries.delete(key);
		this.#entries.set(key, entry);
		// made from the entry's fields at once, and given its age there: a
		// Headers of them first was one more for every hit
		const response = new Response(entry.body, {
			status: entry.status,
			statusText: entry.statusText,
			headers: entry.headers,
		});
		response.headers.set('age', String(Math.max(0, Math.round(age))));
		wholeBodies.set(response, entry.body);
		return response;
	}
	/** whether a response is one to keep: a fresh 200 of a size it takes */
	static keeps(status: number, headers: Headers): boolean {
		if (status !== 200) return false;
		const control = parseCacheControl(headers.get('cache-control'));
		if (control.has('no-store') || alwaysRevalidated(headers)) return false;
		const vary = headers.get('vary') || '';
		if (hasVaryStar(vary)) return false;
		const lifetime = freshnessLifetime(headers);
		if (lifetime === null || lifetime <= 0) return false;
		const rawLength = headers.get('content-length');
		if (rawLength !== null) {
			const length = Number(rawLength);
			if (!Number.isFinite(length) || length < 0 || length > MEMORY_ENTRY_LIMIT)
				return false;
		}
		return true;
	}
	/** keep `body` (a branch of the response's) under `key`, once it is read */
	async put(
		key: string,
		requestHeaders: Headers,
		response: Response,
		body: ReadableStream<Uint8Array>,
	): Promise<void> {
		const chunks: Uint8Array[] = [];
		let size = 0;
		const reader = body.getReader();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				size += value.byteLength;
				if (size > Math.min(MEMORY_ENTRY_LIMIT, this.#budget)) {
					await reader.cancel().catch(ignore);
					return;
				}
				chunks.push(value);
			}
		} finally {
			reader.releaseLock();
		}
		this.keep(
			key,
			requestHeaders,
			response,
			new Blob(chunks as Uint8Array<ArrayBuffer>[]),
		);
	}
	/** keep `bytes`, the whole body of `response`, under `key` */
	keep(key: string, requestHeaders: Headers, response: Response, bytes: Blob) {
		const size = bytes.size;
		if (size > Math.min(MEMORY_ENTRY_LIMIT, this.#budget)) return;
		// read from the answer's own fields, Set-Cookie left out of the
		// entry's list: a copy of them was one more Headers for every entry
		const { headers } = response;
		const old = this.#entries.get(key);
		if (old) this.#drop(key, old);
		const now = Date.now();
		this.#sweep(now);
		const keptHeaders: [string, string][] = [];
		for (const entry of headers) {
			if (entry[0] !== 'set-cookie') keptHeaders.push(entry);
		}
		const memVary = headers.get('vary');
		this.#entries.set(key, {
			status: response.status,
			statusText: response.statusText,
			headers: keptHeaders,
			body: bytes,
			storedAt: now,
			usedAt: now,
			// what is left of it: an HTTP cache hit has aged already
			lifetime:
				(freshnessLifetime(headers) ?? 0) - parseAge(headers.get('age')),
			varyPairs:
				memVary !== null ? buildVaryPairs(memVary, requestHeaders) : null,
		});
		this.#bytes += size;
		this.#fit();
		this.#arm();
	}
	#drop(key: string, entry: MemoryEntry) {
		this.#entries.delete(key);
		this.#bytes -= entry.body.size;
	}
	clear() {
		this.#entries.clear();
		this.#bytes = 0;
		clearTimeout(this.#sweeper);
		this.#sweeper = undefined;
	}
	/** the origin of the URL a key() is for, null when it is not one */
	static origin(key: string): string | null {
		// (the URL is what follows the site and the mode)
		const start = key.indexOf(' ', key.indexOf(' ') + 1) + 1;
		const len = key.length;
		let hostStart = 0;
		if (
			len > start + 8 &&
			key.charCodeAt(start) === 104 &&
			key.charCodeAt(start + 1) === 116 &&
			key.charCodeAt(start + 2) === 116 &&
			key.charCodeAt(start + 3) === 112
		) {
			if (
				key.charCodeAt(start + 4) === 115 &&
				key.charCodeAt(start + 5) === 58 &&
				key.charCodeAt(start + 6) === 47 &&
				key.charCodeAt(start + 7) === 47
			)
				hostStart = start + 8;
			else if (
				key.charCodeAt(start + 4) === 58 &&
				key.charCodeAt(start + 5) === 47 &&
				key.charCodeAt(start + 6) === 47
			)
				hostStart = start + 7;
		}
		if (hostStart) {
			let end = hostStart;
			let ok = true;
			let lastDot = hostStart - 1;
			while (end < len) {
				const c = key.charCodeAt(end);
				if (c === 47 || c === 63 || c === 35) break;
				if (c === 46) {
					lastDot = end;
				} else if (!(
					(c >= 97 && c <= 122) ||
					(c >= 48 && c <= 57) ||
					c === 45
				)) {
					ok = false;
					break;
				}
				end++;
			}
			// Require non-empty host whose last label starts with [a-z] so IPv4
			// and numeric/hex host edge cases stay on the URL parser fallback.
			if (ok && end > hostStart && lastDot + 1 < end) {
				const tld0 = key.charCodeAt(lastDot + 1);
				if (tld0 >= 97 && tld0 <= 122) return key.slice(start, end);
			}
		}
		const url = key.slice(start);
		if (!url || url.indexOf(':') === -1) return null;
		try {
			return new URL(url).origin;
		} catch (error) {
			return null;
		}
	}
	/** drop what is kept of `origin`'s responses, for every site (Clear-Site-Data: "cache") */
	clearOrigin(origin: string) {
		for (const [key, entry] of this.#entries)
			if (MemoryCache.origin(key) === origin) this.#drop(key, entry);
	}
}

/** the renderer's memory cache, one for every controller of this worker */
export const memoryCache = new MemoryCache();
