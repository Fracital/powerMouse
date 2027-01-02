// The service worker's cookie jar. Storage and matching follow RFC 6265bis
// the way a browser does: a cookie set without Domain is host-only, Domain
// matches by label and never a public suffix, paths match on a boundary,
// Secure cookies go to secure URLs only and an insecure origin cannot touch
// them, the __Host-, __Secure-, __Http- and __Host-Http- prefixes are
// enforced, oversize cookies and lines with a control character are
// refused, SameSite is evaluated against the request's site when the
// caller says what it is, and the Cookie header lists longer paths first,
// then earlier creations (a re-set with a new value is a new creation, as
// in Chrome). The matching functions are exported on their own so they can
// be checked in node (cookie-rules suite).
import type { IDBPDatabase } from 'idb';
import { pastASCII, utf8Bytes, utf8Text } from '../byteString';
import { JAR_TURN_COOKIE } from '../encodeCookie';
import { ephemeralKey, registrableDomain } from '../partition';
import { storeName } from '../profile';
import { openStoreDB } from '../storeDB';
import {
	CookieRecord,
	COOKIES_CHANGED,
	CookiesChange,
	JAR_WRITES,
} from '../transport/messages';
import { fastCanonicalHost } from '../urlShape';
import { JAR_DATABASE, JAR_STORE, type JarDB, type RemoteJar } from './jarDB';
import Router, { json, jsonAPI } from './Router';
import { windowURL } from './windowURLs';

export type SameSite = 'lax' | 'strict' | 'none';

/** how an emulated service worker's writes name their sender (src/inject/worker/modules/ServiceWorkerGlobal.ts) */
const WORKER_SENDER = 'sw-';

const JAR_TURN_NONCE = Math.random().toString(36).slice(2, 6);
let jarTurnSeq = 0;

/** a new value of JAR_TURN_COOKIE, in the real jar of the proxy origin */
async function turnJar(): Promise<void> {
	if (typeof cookieStore === 'undefined') return;
	try {
		// as the bridge's answers are set: a frame of the proxy origin in
		// isolation mode is a cross-site embed, which sees no other
		await cookieStore.set({
			name: JAR_TURN_COOKIE,
			value: `${JAR_TURN_NONCE}${(++jarTurnSeq).toString(36)}`,
			expires: Date.now() + 10 * 60e3,
			path: '/',
			sameSite: 'none',
		});
	} catch (error) {
		// no real jar to tell: documents hear of it by message, as before
	}
}

const ISO_SECOND_CACHE_MAX = 256;
const isoSecondCache = new Map<number, string>();
function cachedIsoString(ms: number): string {
	if (ms % 1000 !== 0) return new Date(ms).toISOString();
	let iso = isoSecondCache.get(ms);
	if (iso !== undefined) return iso;
	iso = new Date(ms).toISOString();
	if (isoSecondCache.size >= ISO_SECOND_CACHE_MAX) {
		const oldest = isoSecondCache.keys().next().value;
		if (oldest !== undefined) isoSecondCache.delete(oldest);
	}
	isoSecondCache.set(ms, iso);
	return iso;
}

export function fastHostnameOf(origin: string): string {
	return fastCanonicalHost(origin) ?? new URL(origin).hostname;
}

/** a cookie as the jar stores it (and hands to the page through /cookies/get) */
export interface JarCookie {
	/** domain, path and name, so a re-set replaces */
	id: string;
	name: string;
	value: string;
	/** lowercase, no leading dot; the request host for a host-only cookie */
	domain: string;
	/** set without a Domain attribute: sent to exactly that host */
	hostOnly: boolean;
	path: string;
	secure: boolean;
	httpOnly: boolean;
	sameSite: SameSite;
	/**
	 * set without a SameSite attribute (`sameSite` is then lax): the Cookie
	 * Store API reports no sameSite for it once it is deleted
	 */
	sameSiteDefault?: boolean;
	/**
	 * set with Partitioned (CHIPS): kept apart from the unpartitioned cookie
	 * of the same name, and per top-level site (see partitionKey)
	 */
	partitioned?: boolean;
	/**
	 * A Partitioned cookie's top-level site when it was set in a context
	 * whose top-level site is not the cookie URL's own (a site framed by
	 * another, or a top-level page's request to another site); none when it
	 * is that site (src/partition.ts). The jar of every STomp before this
	 * one has none on any cookie, which reads as set first-party, as it was.
	 */
	partitionKey?: string;
	/** ms since the epoch; a session cookie has none */
	expires?: number;
	/** ms since the epoch; kept across re-sets (RFC 6265 5.3 step 11) */
	created: number;
	/**
	 * Set by a Set-Cookie whose bytes are not UTF-8: `name` and `value` are
	 * those bytes, a character each, where any other cookie's are text (a
	 * script's, or a response's bytes decoded as UTF-8, as Chrome reads
	 * them). Chrome shows no document.cookie at all while one is among the
	 * cookies it would show, and an empty name or value for the part the
	 * Cookie Store API cannot read as text
	 */
	bytes?: boolean;
}

/**
 * A Cookie Store API write (`cookieStore.set`, or `delete` with an expiry
 * in the past) the inject validated with the browser's messages: always
 * Secure, a null domain for a host-only cookie
 */
export interface CookieStoreWrite {
	name: string;
	value: string;
	domain: string | null;
	path: string;
	sameSite: SameSite;
	partitioned: boolean;
	/** ms since the epoch, or null for a session cookie */
	expires: number | null;
}

/** the name the inject bundle imports the stored shape under */
export type FloatingCookie = JarCookie;

/** who is setting the cookie: a script cannot set or replace HttpOnly ones */
export type CookieSource = 'http' | 'script';

/**
 * The public suffix of a host (tldts `getPublicSuffix` with the private list,
 * so github.io counts), or null for an IP. Passed in rather than imported:
 * the inject bundles share this module for `BrowserCookieArray`, and a
 * static import of src/suffix.ts would carry tldts and its 100 KB list into
 * every worker.
 */
export type PublicSuffix = (host: string) => string | null;

export interface ParseOptions {
	source?: CookieSource;
	now?: number;
	/** the context's partition key (CookieRequestContext.partitionKey) */
	partitionKey?: string;
	/**
	 * The response is to a request whose site for cookies is another site
	 * and that is not a top-level navigation (a subresource or a frame's
	 * document under another site's page): Chrome keeps no SameSite=Lax or
	 * Strict cookie it sets
	 */
	crossSite?: boolean;
}

/** what the jar needs to know about a request to apply SameSite */
export interface CookieRequestContext {
	/**
	 * the request's sec-fetch-site. `none` (no initiator: the user typed the
	 * URL) counts as same-site, like a browser does. Default: same-site, so
	 * a caller that does not know gets every cookie, as before.
	 */
	site?: 'same-origin' | 'same-site' | 'cross-site' | 'none';
	/** a top-level navigation: a cross-site one with a safe method gets Lax cookies too */
	navigation?: boolean;
	method?: string;
	/**
	 * The request's top-level site when it is not the site of the URL
	 * (src/partition.ts siteOf): the partition whose Partitioned cookies the
	 * request carries. None (a first-party context, or a caller that does
	 * not know) carries those set first-party.
	 */
	partitionKey?: string;
}

/** RFC 6265bis 5.6 step 3: name plus value */
const MAX_COOKIE_BYTES = 4096;
/** RFC 6265bis 5.6: a longer attribute value is ignored, not the cookie */
const MAX_ATTRIBUTE_BYTES = 1024;
/** RFC 6265bis 5.5: cookies live at most 400 days */
const MAX_AGE_MS = 400 * 24 * 60 * 60 * 1000;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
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

function stripLeadingDotLower(value: string): string {
	return (value.charCodeAt(0) === 46 ? value.slice(1) : value).toLowerCase();
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x08\x0a-\x1f\x7f]/;
// eslint-disable-next-line no-control-regex
const NON_CLEAN_COOKIE_RE = /[\x00-\x08\x0a-\x1f\x7f-\uffff]/;

/** a CTL character other than HTAB (RFC 6265bis 5.6 step 1) */
function hasControlCharacter(text: string): boolean {
	return CONTROL_CHAR_RE.test(text);
}

/**
 * a part of a Cookie Store API cookie Chrome refuses as malformed: one with a
 * CTL character (a tab included) or a `;`
 */
export function malformedPart(text: string): boolean {
	return hasControlCharacter(text) || text.includes('\t') || text.includes(';');
}

export function isIP(host: string): boolean {
	const c = host.charCodeAt(0);
	return c === 91 || (c >= 48 && c <= 57 && IPV4.test(host));
}

/**
 * Whether cookies treat the URL as secure: https and wss, plus loopback over
 * http (localhost, *.localhost, 127.0.0.0/8, ::1), which Chrome calls
 * potentially trustworthy and lets set and receive Secure cookies.
 */
export function isSecureURL(url: URL): boolean {
	if (url.protocol === 'https:' || url.protocol === 'wss:') return true;
	if (url.protocol !== 'http:' && url.protocol !== 'ws:') return false;
	const host = url.hostname;
	return (
		host === 'localhost' ||
		host.endsWith('.localhost') ||
		(host.startsWith('127.') && IPV4.test(host)) ||
		host === '[::1]'
	);
}

/** RFC 6265 5.1.3: `host` is `domain` or a subdomain of it by label */
export function domainMatches(host: string, domain: string): boolean {
	if (host === domain) return true;
	const hLen = host.length;
	const dLen = domain.length;
	return (
		hLen > dLen &&
		host.charCodeAt(hLen - dLen - 1) === 46 &&
		host.endsWith(domain) &&
		!isIP(host)
	);
}

/** RFC 6265 5.1.4: the directory of the request path */
export function defaultPath(pathname: string): string {
	if (!pathname.startsWith('/')) return '/';
	const slash = pathname.lastIndexOf('/');
	return slash === 0 ? '/' : pathname.slice(0, slash);
}

/** RFC 6265 5.1.4: `/foo` covers `/foo` and `/foo/bar`, not `/foobar` */
export function pathMatches(requestPath: string, cookiePath: string): boolean {
	if (requestPath === cookiePath) return true;
	if (!requestPath.startsWith(cookiePath)) return false;
	return cookiePath.endsWith('/') || requestPath[cookiePath.length] === '/';
}

function quoteCookiePart(part: string): string {
	for (let i = 0; i < part.length; i++) {
		const c = part.charCodeAt(i);
		// Characters that JSON.stringify escapes (controls, ", \, surrogates)
		if (c < 32 || c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdfff)) {
			return JSON.stringify(part);
		}
	}
	return `"${part}"`;
}

function cookieID(
	domain: string,
	path: string,
	name: string,
	partitioned = false,
	partitionKey?: string,
): string {
	const id = `${quoteCookiePart(domain)}@@${quoteCookiePart(path)}@@${quoteCookiePart(name)}`;
	if (!partitioned) return id;
	// a first-party partition keeps the id every earlier jar gave it
	return partitionKey === undefined
		? `${id}@@partitioned`
		: `${id}@@partitioned@@${quoteCookiePart(partitionKey)}`;
}

/**
 * A Partitioned cookie is sent in its own partition only, and so is every
 * cookie of a credentialless frame's partition (partition.ts ephemeralKey),
 * which is sent no other cookie
 */
function partitionAllows(
	cookie: JarCookie,
	context: CookieRequestContext,
): boolean {
	return cookie.partitioned ||
		ephemeralKey(cookie.partitionKey) ||
		ephemeralKey(context.partitionKey)
		? cookie.partitionKey === context.partitionKey
		: true;
}

/** the stored cookie's domain covers `host` (RFC 6265bis 5.8.3 step 1) */
function coversHost(cookie: JarCookie, host: string): boolean {
	return cookie.hostOnly
		? cookie.domain === host
		: domainMatches(host, cookie.domain);
}

function sameSiteAllows(
	cookie: JarCookie,
	context: CookieRequestContext,
): boolean {
	if ((context.site ?? 'same-site') !== 'cross-site') return true;
	switch (cookie.sameSite) {
		case 'none':
			return true;
		case 'strict':
			return false;
		case 'lax': {
			if (!context.navigation) return false;
			const rawMethod = context.method;
			const method =
				!rawMethod || rawMethod === 'GET'
					? 'GET'
					: rawMethod === 'POST' || rawMethod === 'HEAD'
						? rawMethod
						: rawMethod.toUpperCase();
			if (
				method === 'GET' ||
				method === 'HEAD' ||
				method === 'OPTIONS' ||
				method === 'TRACE'
			)
				return true;
			// Lax+POST 2-minute grace (Chromium/Firefox): cookies defaulted to
			// Lax (no explicit SameSite attribute) still accompany top-level
			// cross-site POST navigations (Apple Sign In, Microsoft form_post)
			return (
				method === 'POST' &&
				cookie.sameSiteDefault === true &&
				Date.now() - cookie.created < 120_000
			);
		}
	}
}

const EMPTY_COOKIE_CONTEXT: CookieRequestContext = {};

/** RFC 6265bis 5.8.3: whether a stored cookie goes with a request to `url` */
export function cookieMatches(
	cookie: JarCookie,
	url: URL,
	context: CookieRequestContext | null = EMPTY_COOKIE_CONTEXT,
): boolean {
	const ctx = context ?? EMPTY_COOKIE_CONTEXT;
	return (
		coversHost(cookie, url.hostname) &&
		pathMatches(url.pathname, cookie.path) &&
		(!cookie.secure || isSecureURL(url)) &&
		sameSiteAllows(cookie, ctx) &&
		partitionAllows(cookie, ctx)
	);
}

/** RFC 6265 5.4 step 2: longer paths first, then earlier creation */
export function compareCookies(a: JarCookie, b: JarCookie): number {
	return b.path.length - a.path.length || a.created - b.created;
}

function expired(cookie: JarCookie, now: number): boolean {
	return cookie.expires !== undefined && cookie.expires <= now;
}

/** one Set-Cookie value's parts, as parseSetCookie reads them */
interface ParsedCookie {
	name: string;
	value: string;
	expires?: Date;
	maxAge?: number;
	domain?: string;
	path?: string;
	secure?: true;
	httpOnly?: true;
	sameSite?: string;
	partitioned?: true;
}

/** a string without the spaces and tabs at its ends (RFC 6265 WSP) */
function trimWsp(text: string): string {
	let start = 0;
	let end = text.length;
	while (start < end && (text[start] === ' ' || text[start] === '\t')) start++;
	while (end > start && (text[end - 1] === ' ' || text[end - 1] === '\t'))
		end--;
	return text.slice(start, end);
}

/**
 * One Set-Cookie value's name, value and the attributes the jar reads, as
 * set-cookie-parser 3 read them with `decodeValues: false` (which the jar
 * used until this): the pair is what comes before the first `;` (none when
 * it is empty or white space), split at its first `=` (a pair without one is
 * a value with no name) and trimmed of spaces and tabs; an attribute's name
 * is what comes before its first `=`, trimmed and in lower case, its value
 * the rest, trimmed; the last of a name counts, but an Expires that is no
 * date and a Max-Age that is not an integer are skipped. Unlike that
 * parser, a cookie named as one of Object.prototype's members (constructor,
 * toString, __proto__) is kept, as Chrome keeps it.
 */
function isSignedInt(value: string): boolean {
	const len = value.length;
	let i = 0;
	if (len > 0 && value.charCodeAt(0) === 45) i = 1;
	if (i >= len) return false;
	for (; i < len; i++) {
		const c = value.charCodeAt(i);
		if (c < 48 || c > 57) return false;
	}
	return true;
}

function parseSetCookie(header: string, bytes: boolean): ParsedCookie | null {
	let semi = header.indexOf(';');
	const pair = semi < 0 ? header : header.slice(0, semi);
	if (!pair.trim()) return null;
	const eq = pair.indexOf('=');
	const cookie: ParsedCookie = {
		name: eq < 0 ? '' : trimWsp(pair.slice(0, eq)),
		value: trimWsp(eq < 0 ? pair : pair.slice(eq + 1)),
	};
	const len = header.length;
	const attrScale = bytes ? 1 : 3;
	while (semi >= 0) {
		const start = semi + 1;
		semi = header.indexOf(';', start);
		const end = semi < 0 ? len : semi;
		const eqAt = header.indexOf('=', start);
		const hasEq = eqAt >= start && eqAt < end;
		let value = '';
		if (hasEq) {
			let vs = eqAt + 1;
			let ve = end;
			while (vs < ve && header.charCodeAt(vs) <= 32) vs++;
			while (ve > vs && header.charCodeAt(ve - 1) <= 32) ve--;
			if (vs < ve) value = header.slice(vs, ve);
			if (
				value.length * attrScale > MAX_ATTRIBUTE_BYTES &&
				(bytes ? value.length : utf8ByteLength(value)) > MAX_ATTRIBUTE_BYTES
			) {
				continue;
			}
		}
		let ks = start;
		let ke = hasEq ? eqAt : end;
		while (ks < ke && header.charCodeAt(ks) <= 32) ks++;
		while (ke > ks && header.charCodeAt(ke - 1) <= 32) ke--;
		const klen = ke - ks;
		if (klen > 0) {
			const c0 = header.charCodeAt(ks) | 32;
			if (klen === 4) {
				if (
					c0 === 112 &&
					(header.charCodeAt(ks + 1) | 32) === 97 &&
					(header.charCodeAt(ks + 2) | 32) === 116 &&
					(header.charCodeAt(ks + 3) | 32) === 104
				) {
					cookie.path = value;
				}
			} else if (klen === 6) {
				if (
					c0 === 115 &&
					(header.charCodeAt(ks + 1) | 32) === 101 &&
					(header.charCodeAt(ks + 2) | 32) === 99 &&
					(header.charCodeAt(ks + 3) | 32) === 117 &&
					(header.charCodeAt(ks + 4) | 32) === 114 &&
					(header.charCodeAt(ks + 5) | 32) === 101
				) {
					cookie.secure = true;
				} else if (
					c0 === 100 &&
					(header.charCodeAt(ks + 1) | 32) === 111 &&
					(header.charCodeAt(ks + 2) | 32) === 109 &&
					(header.charCodeAt(ks + 3) | 32) === 97 &&
					(header.charCodeAt(ks + 4) | 32) === 105 &&
					(header.charCodeAt(ks + 5) | 32) === 110
				) {
					cookie.domain = value;
				}
			} else if (klen === 7) {
				if (
					c0 === 101 &&
					(header.charCodeAt(ks + 1) | 32) === 120 &&
					(header.charCodeAt(ks + 2) | 32) === 112 &&
					(header.charCodeAt(ks + 3) | 32) === 105 &&
					(header.charCodeAt(ks + 4) | 32) === 114 &&
					(header.charCodeAt(ks + 5) | 32) === 101 &&
					(header.charCodeAt(ks + 6) | 32) === 115
				) {
					const expires = new Date(value);
					if (!Number.isNaN(expires.getTime())) cookie.expires = expires;
				} else if (
					c0 === 109 &&
					(header.charCodeAt(ks + 1) | 32) === 97 &&
					(header.charCodeAt(ks + 2) | 32) === 120 &&
					header.charCodeAt(ks + 3) === 45 &&
					(header.charCodeAt(ks + 4) | 32) === 97 &&
					(header.charCodeAt(ks + 5) | 32) === 103 &&
					(header.charCodeAt(ks + 6) | 32) === 101
				) {
					if (isSignedInt(value)) cookie.maxAge = parseInt(value, 10);
				}
			} else if (klen === 8) {
				if (
					c0 === 104 &&
					(header.charCodeAt(ks + 1) | 32) === 116 &&
					(header.charCodeAt(ks + 2) | 32) === 116 &&
					(header.charCodeAt(ks + 3) | 32) === 112 &&
					(header.charCodeAt(ks + 4) | 32) === 111 &&
					(header.charCodeAt(ks + 5) | 32) === 110 &&
					(header.charCodeAt(ks + 6) | 32) === 108 &&
					(header.charCodeAt(ks + 7) | 32) === 121
				) {
					cookie.httpOnly = true;
				} else if (
					c0 === 115 &&
					(header.charCodeAt(ks + 1) | 32) === 97 &&
					(header.charCodeAt(ks + 2) | 32) === 109 &&
					(header.charCodeAt(ks + 3) | 32) === 101 &&
					(header.charCodeAt(ks + 4) | 32) === 115 &&
					(header.charCodeAt(ks + 5) | 32) === 105 &&
					(header.charCodeAt(ks + 6) | 32) === 116 &&
					(header.charCodeAt(ks + 7) | 32) === 101
				) {
					cookie.sameSite = value;
				}
			} else if (
				klen === 11 &&
				c0 === 112 &&
				(header.charCodeAt(ks + 1) | 32) === 97 &&
				(header.charCodeAt(ks + 2) | 32) === 114 &&
				(header.charCodeAt(ks + 3) | 32) === 116 &&
				(header.charCodeAt(ks + 4) | 32) === 105 &&
				(header.charCodeAt(ks + 5) | 32) === 116 &&
				(header.charCodeAt(ks + 6) | 32) === 105 &&
				(header.charCodeAt(ks + 7) | 32) === 111 &&
				(header.charCodeAt(ks + 8) | 32) === 110 &&
				(header.charCodeAt(ks + 9) | 32) === 101 &&
				(header.charCodeAt(ks + 10) | 32) === 100
			) {
				cookie.partitioned = true;
			}
		}
	}
	return cookie;
}

/**
 * RFC 6265bis 5.6, the part that needs no store: parse one Set-Cookie value
 * for a response from `url` and return the cookie to store, or null when a
 * browser would ignore it. `expires` at or before `now` means delete.
 */
export function parseCookie(
	header: string,
	url: URL,
	publicSuffix: PublicSuffix,
	options?: ParseOptions | null,
): JarCookie | null {
	const source = options?.source ?? 'http';
	const now = options?.now ?? Date.now();
	const crossSite = options?.crossSite ?? false;
	let partitionKey = options?.partitionKey;
	// Chrome's HTTP parser ends a header at a bare CR or LF and reads a NUL
	// as a space (a transport hands the raw value over); anywhere else in the
	// line, a control character (in the name, the value or any attribute)
	// drops the whole cookie, not just the attribute
	// and a cookie is its bytes there, which a script reads as UTF-8 text:
	// the transport hands them over a byte a character
	let bytes = false;
	if (NON_CLEAN_COOKIE_RE.test(header)) {
		if (source === 'http') {
			if (header.includes('\r') || header.includes('\n')) {
				const cr = header.indexOf('\r');
				const lf = header.indexOf('\n');
				header =
					cr === -1
						? header.slice(0, lf)
						: lf === -1
							? header.slice(0, cr)
							: header.slice(0, cr < lf ? cr : lf);
			}
			let nul = header.indexOf('\0');
			if (nul !== -1) {
				let buf = '';
				let last = 0;
				while (nul !== -1) {
					buf += header.slice(last, nul) + ' ';
					last = nul + 1;
					nul = header.indexOf('\0', last);
				}
				header = buf + header.slice(last);
			}
			if (/[\x80-\xff]/.test(header)) {
				const text = utf8Text(header);
				if (text === null) bytes = true;
				else header = text;
			}
		}
		if (hasControlCharacter(header)) return null;
	}
	// the limits count bytes
	const size = (text: string) => (bytes ? text.length : utf8ByteLength(text));
	// one Set-Cookie value (or one document.cookie write) is one cookie: a
	// comma belongs to the value, it does not start another cookie; oversize
	// attributes are skipped inside parseSetCookie as if absent so an earlier
	// Path or Domain of the same name still counts
	const parsed = parseSetCookie(header, bytes);
	if (!parsed) return null;
	const { name, value } = parsed;
	if (name === '' && value === '') return null;
	if (size(name) + size(value) > MAX_COOKIE_BYTES) return null;

	const secure = !!parsed.secure;
	const httpOnly = !!parsed.httpOnly;
	if (secure && !isSecureURL(url)) return null;
	if (httpOnly && source === 'script') return null;

	const host = url.hostname;
	let domain = host;
	let hostOnly = true;
	const attribute = parsed.domain ? stripLeadingDotLower(parsed.domain) : '';
	if (attribute !== '') {
		// a domain that is neither the host nor a name above it is refused
		// whatever the list says of it, so the list is asked only about the
		// host's own names (which a document's shell answers:
		// src/inject/sites.ts)
		if (!domainMatches(host, attribute)) return null;
		// a cookie for a whole public suffix (com, co.uk, github.io) would be
		// a supercookie; one for the host itself is just host-only
		const suffix = isIP(attribute) ? null : publicSuffix(attribute);
		if (suffix === attribute) {
			if (attribute !== host) return null;
		} else {
			domain = attribute;
			hostOnly = false;
		}
	}

	const path =
		parsed.path && parsed.path.startsWith('/')
			? parsed.path
			: defaultPath(url.pathname);

	// a nameless cookie travels as its bare value, so one whose value starts
	// like a prefixed name would pass for that cookie (RFC 6265bis 5.7)
	if (name === '' && hasReservedCookiePrefix(value)) return null;
	if (
		name.length >= 7 &&
		name.charCodeAt(0) === 95 &&
		name.charCodeAt(1) === 95
	) {
		const c2 = name.charCodeAt(2) | 32;
		if (c2 === 115 || c2 === 104) {
			const lowerName = name.toLowerCase();
			if (c2 === 115) {
				if (lowerName.startsWith('__secure-') && !secure) return null;
			} else {
				// (a Domain that names the IP address the cookie is for is no domain:
				// Chrome keeps a __Host- cookie with one, measured)
				if (lowerName.startsWith('__host-')) {
					if (!secure || path !== '/') return null;
					if (
						(!hostOnly || attribute !== '') &&
						!(attribute === host && isIP(host))
					)
						return null;
				}
				// __Http- and __Host-Http-: only a response's HttpOnly cookie (Chrome
				// 157, measured: a script's write and one without HttpOnly are dropped)
				if (
					(lowerName.startsWith('__http-') ||
						lowerName.startsWith('__host-http-')) &&
					(!secure || !httpOnly)
				)
					return null;
			}
		}
	}

	const rawSameSite = parsed.sameSite;
	let sameSite: SameSite = 'lax';
	let sameSiteDefault = true;
	if (rawSameSite !== undefined) {
		switch (rawSameSite) {
			case 'Lax':
			case 'lax':
				sameSite = 'lax';
				sameSiteDefault = false;
				break;
			case 'Strict':
			case 'strict':
				sameSite = 'strict';
				sameSiteDefault = false;
				break;
			case 'None':
			case 'none':
				sameSite = 'none';
				sameSiteDefault = false;
				break;
			default: {
				const sameSiteAttribute = rawSameSite.toLowerCase();
				if (
					sameSiteAttribute === 'lax' ||
					sameSiteAttribute === 'strict' ||
					sameSiteAttribute === 'none'
				) {
					sameSite = sameSiteAttribute;
					sameSiteDefault = false;
				}
				break;
			}
		}
	}
	if (sameSite === 'none' && !secure) return null;
	// a document in a partition is under another site's page or frame, and
	// Chrome keeps no SameSite=Lax or Strict cookie its script writes there,
	// nor one a response sets in a cross-site context
	if (
		sameSite !== 'none' &&
		(crossSite || (source === 'script' && partitionKey !== undefined))
	)
		return null;
	// Chrome refuses a Partitioned cookie that is not Secure
	const partitioned = !!parsed.partitioned;
	if (partitioned && !secure) return null;
	if (!partitioned && !ephemeralKey(partitionKey)) partitionKey = undefined;

	let expires: number | undefined;
	if (typeof parsed.maxAge === 'number' && !Number.isNaN(parsed.maxAge)) {
		// seconds; zero or negative is a deletion
		expires = parsed.maxAge <= 0 ? 0 : now + parsed.maxAge * 1000;
	} else if (
		parsed.expires instanceof Date &&
		!Number.isNaN(parsed.expires.getTime())
	) {
		expires = Math.max(0, parsed.expires.getTime());
	}
	if (expires !== undefined && expires > now + MAX_AGE_MS)
		expires = now + MAX_AGE_MS;

	const cookie = {
		id: cookieID(
			domain,
			path,
			name,
			partitioned || partitionKey !== undefined,
			partitionKey,
		),
		name,
		value,
		domain,
		hostOnly,
		path,
		secure,
		httpOnly,
		sameSite,
	} as JarCookie;
	if (sameSiteDefault) cookie.sameSiteDefault = sameSiteDefault;
	if (partitioned) cookie.partitioned = partitioned;
	if (partitionKey !== undefined) cookie.partitionKey = partitionKey;
	cookie.expires = expires;
	cookie.created = now;
	if (bytes) cookie.bytes = bytes;
	return cookie;
}

function hasReservedCookiePrefix(value: string): boolean {
	if (
		value.length < 7 ||
		value.charCodeAt(0) !== 95 ||
		value.charCodeAt(1) !== 95
	)
		return false;
	const c2 = value.charCodeAt(2) | 32;
	if (c2 === 104) {
		const c3 = value.charCodeAt(3) | 32;
		if (c3 === 111) {
			return (
				(value.charCodeAt(4) | 32) === 115 &&
				(value.charCodeAt(5) | 32) === 116 &&
				value.charCodeAt(6) === 45
			);
		}
		return (
			c3 === 116 &&
			(value.charCodeAt(4) | 32) === 116 &&
			(value.charCodeAt(5) | 32) === 112 &&
			value.charCodeAt(6) === 45
		);
	}
	return (
		value.length >= 9 &&
		c2 === 115 &&
		(value.charCodeAt(3) | 32) === 101 &&
		(value.charCodeAt(4) | 32) === 99 &&
		(value.charCodeAt(5) | 32) === 117 &&
		(value.charCodeAt(6) | 32) === 114 &&
		(value.charCodeAt(7) | 32) === 101 &&
		value.charCodeAt(8) === 45
	);
}
/**
 * The cookie a Cookie Store API write stores for a document at `url`, or
 * null when a browser would refuse it. The inject refuses everything below
 * first, with the browser's errors; this is the jar's own guard.
 */
export function storeCookie(
	write: CookieStoreWrite,
	url: URL,
	publicSuffix: PublicSuffix,
	now = Date.now(),
	partitionKey?: string,
): JarCookie | null {
	if (typeof write !== 'object' || write === null || !isSecureURL(url))
		return null;
	const { name, value, path, sameSite } = write;
	let expires: number | undefined;
	if (write.expires !== null) {
		expires = Number(write.expires);
		if (!Number.isFinite(expires)) return null;
		expires = Math.min(Math.max(0, expires), now + MAX_AGE_MS);
	}
	if (
		typeof name !== 'string' ||
		typeof value !== 'string' ||
		typeof path !== 'string' ||
		(sameSite !== 'lax' && sameSite !== 'strict' && sameSite !== 'none') ||
		// a deletion names the cookie only
		(name === '' &&
			value === '' &&
			!(expires !== undefined && expires <= now)) ||
		name.includes('=') ||
		malformedPart(name + value + path) ||
		!path.startsWith('/') ||
		(name === '' && hasReservedCookiePrefix(value)) ||
		utf8ByteLength(name) + utf8ByteLength(value) > MAX_COOKIE_BYTES ||
		utf8ByteLength(path) > MAX_ATTRIBUTE_BYTES
	)
		return null;
	const host = url.hostname;
	let domain = host;
	let hostOnly = true;
	if (write.domain !== null) {
		const attribute = String(write.domain).toLowerCase();
		if (
			attribute.startsWith('.') ||
			!domainMatches(host, attribute) ||
			(!isIP(attribute) && publicSuffix(attribute) === attribute)
		)
			return null;
		domain = attribute;
		hostOnly = false;
	}
	if (
		name.length >= 7 &&
		name.charCodeAt(0) === 95 &&
		name.charCodeAt(1) === 95
	) {
		const isHostPrefix =
			(name.charCodeAt(2) | 32) === 104 &&
			(name.charCodeAt(3) | 32) === 111 &&
			(name.charCodeAt(4) | 32) === 115 &&
			(name.charCodeAt(5) | 32) === 116 &&
			name.charCodeAt(6) === 45;
		if (isHostPrefix && (!hostOnly || path !== '/')) return null;
		// a script's cookie is never HttpOnly, which these need
		const hAt = isHostPrefix ? 7 : 2;
		if (
			name.length >= hAt + 5 &&
			(name.charCodeAt(hAt) | 32) === 104 &&
			(name.charCodeAt(hAt + 1) | 32) === 116 &&
			(name.charCodeAt(hAt + 2) | 32) === 116 &&
			(name.charCodeAt(hAt + 3) | 32) === 112 &&
			name.charCodeAt(hAt + 4) === 45
		)
			return null;
	}
	// in a partition, as for a script's Set-Cookie string (parseCookie)
	if (partitionKey !== undefined && sameSite !== 'none') return null;
	const partitioned = !!write.partitioned;
	const key =
		partitioned || ephemeralKey(partitionKey) ? partitionKey : undefined;
	const cookie = {
		id: cookieID(domain, path, name, key !== undefined || partitioned, key),
		name,
		value,
		domain,
		hostOnly,
		path,
		secure: true,
		httpOnly: false,
		sameSite,
	} as JarCookie;
	if (partitioned) cookie.partitioned = partitioned;
	if (key !== undefined) cookie.partitionKey = key;
	cookie.expires = expires;
	cookie.created = now;
	return cookie;
}

/** the domains a cookie for `host` can be stored under (the index keys to read) */
function candidateDomains(host: string): string[] {
	if (isIP(host)) return [host];
	const lastDot = host.lastIndexOf('.');
	if (lastDot === -1) return [host];
	// skip the bare TLD (e.g. 'com') which RFC 6265 never stores cookies under
	const firstDot = host.indexOf('.');
	if (firstDot === lastDot) return [host];
	const out: string[] = [host];
	let pos = firstDot + 1;
	while (pos <= lastDot) {
		out.push(host.slice(pos));
		pos = host.indexOf('.', pos) + 1;
	}
	return out;
}

const MAX_COOKIES_PER_DOMAIN = 180;
const MAX_COOKIE_HEADER_BYTES = 32 * 1024;

function serializeCookieBytes(cookie: JarCookie): string {
	const text =
		cookie.name === '' ? cookie.value : `${cookie.name}=${cookie.value}`;
	return cookie.bytes || !pastASCII(text) ? text : utf8Bytes(text);
}

/**
 * Cap a sorted cookie list to `maxBytes` when serialized as `a=1; b=2`.
 * When over budget, keep the most-specific path, most-specific domain, and
 * newest cookies first, then emit the kept subset in RFC 6265 order.
 */
function capCookieList(
	cookies: JarCookie[],
	maxBytes = MAX_COOKIE_HEADER_BYTES,
): JarCookie[] {
	const count = cookies.length;
	if (count === 0) return cookies;
	let upper = (count - 1) * 2;
	for (let i = 0; i < count; i++) {
		const c = cookies[i];
		upper += (c.name.length + c.value.length + (c.name === '' ? 0 : 1)) * 3;
	}
	if (upper <= maxBytes) return cookies;
	const lens = new Int32Array(count);
	let total = (count - 1) * 2;
	for (let i = 0; i < count; i++) {
		const c = cookies[i];
		const partLen =
			c.bytes || (!pastASCII(c.name) && !pastASCII(c.value))
				? c.name.length + c.value.length + (c.name === '' ? 0 : 1)
				: utf8ByteLength(c.name) +
					utf8ByteLength(c.value) +
					(c.name === '' ? 0 : 1);
		lens[i] = partLen;
		total += partLen;
	}
	if (total <= maxBytes) return cookies;

	const order = new Array<number>(count);
	for (let i = 0; i < count; i++) order[i] = i;
	order.sort((ai, bi) => {
		const a = cookies[ai];
		const b = cookies[bi];
		return (
			b.path.length - a.path.length ||
			b.domain.length - a.domain.length ||
			b.created - a.created
		);
	});
	const keep = new Uint8Array(count);
	let keepCount = 0;
	let used = 0;
	for (let i = 0; i < count; i++) {
		const idx = order[i];
		const extra = (keepCount > 0 ? 2 : 0) + lens[idx];
		if (used + extra > maxBytes) continue;
		keep[idx] = 1;
		keepCount++;
		used += extra;
	}
	const kept: JarCookie[] = new Array(keepCount);
	let w = 0;
	for (let i = 0; i < count; i++) {
		if (keep[i]) kept[w++] = cookies[i];
	}
	return kept;
}

export function formatCookies(cookies: readonly JarCookie[]): string {
	const len = cookies.length;
	if (len === 0) return '';
	let out = '';
	for (let i = 0; i < len; i++) {
		const cookie = cookies[i]!;
		// Chrome reads the whole line as UTF-8, and has none when one
		// cookie's bytes are not
		if (cookie.bytes) return '';
		// a nameless cookie travels as its bare value, like in a browser
		const part =
			cookie.name === '' ? cookie.value : `${cookie.name}=${cookie.value}`;
		out = i === 0 ? part : `${out}; ${part}`;
	}
	return out;
}

export class BrowserCookieArray extends Array<JarCookie> {
	toString() {
		return formatCookies(this);
	}

	/**
	 * The Cookie header's value, as its bytes, a character each: a cookie's
	 * text goes as its UTF-8, as the browser sends it, and one that is bytes
	 * already as it is. (Headers holds no character past U+00FF: as text,
	 * one a script wrote failed every request of its site.) The transport
	 * worker hands the bytes to the transport as it takes them
	 * (src/transport/serveTransport.ts fitHeaders)
	 */
	header() {
		const n = this.length;
		if (n === 0) return '';
		// Strict UTF-8 upper bound: every UTF-16 code unit encodes to at most 3
		// UTF-8 bytes (a surrogate pair is 2 units -> 4 bytes <= 6).
		let maxTotal = (n - 1) * 2;
		for (let i = 0; i < n; i++) {
			const c = this[i];
			maxTotal +=
				(c.name.length + c.value.length + (c.name === '' ? 0 : 1)) * 3;
		}
		if (maxTotal <= MAX_COOKIE_HEADER_BYTES) {
			let out = serializeCookieBytes(this[0]);
			for (let i = 1; i < n; i++) {
				out += `; ${serializeCookieBytes(this[i])}`;
			}
			return out;
		}
		const encoded = new Array<string>(n);
		let total = (n - 1) * 2;
		for (let i = 0; i < n; i++) {
			const part = serializeCookieBytes(this[i]);
			encoded[i] = part;
			total += part.length;
		}
		if (total <= MAX_COOKIE_HEADER_BYTES) {
			let out = encoded[0];
			for (let i = 1; i < n; i++) out += '; ' + encoded[i];
			return out;
		}
		const order = new Array<number>(n);
		for (let i = 0; i < n; i++) order[i] = i;
		order.sort((a, b) => {
			const ca = this[a];
			const cb = this[b];
			return (
				cb.path.length - ca.path.length ||
				cb.domain.length - ca.domain.length ||
				ca.created - cb.created
			);
		});
		const keep = new Uint8Array(n);
		let kept = 0;
		let used = 0;
		for (let i = 0; i < n; i++) {
			const idx = order[i];
			const extra = (kept > 0 ? 2 : 0) + encoded[idx].length;
			if (used + extra > MAX_COOKIE_HEADER_BYTES) continue;
			keep[idx] = 1;
			kept++;
			used += extra;
		}
		let out = '';
		for (let i = 0; i < n; i++) {
			if (keep[i] === 0) continue;
			out = out ? `${out}; ${encoded[i]}` : encoded[i];
		}
		return out;
	}
}

const STORE = JAR_STORE;

/**
 * How long a document's script write sent asynchronously waits for the one
 * it made before (whose request may have failed), and how long a read of the
 * jar waits for the asynchronous writes the worker heard of. A cookie write
 * is small, so either is long only when a request was lost.
 */
const ORDER_WAIT_MS = 3e3;
const SETTLE_WAIT_MS = 3e3;
/** how long a document's place in its asynchronous writes is kept when idle */
const TURNS_KEPT_MS = 5 * 60e3;

interface Turns {
	next: number;
	waiting: Map<number, () => void>;
	active: number;
	idle: number | null;
}

/** a partition key a page sent: a site string, or none */
function partitionKeyOf(key: unknown): string | undefined {
	return typeof key === 'string' && key !== '' ? key : undefined;
}

export default class Cookies {
	private db: JarDB;
	#publicSuffix: PublicSuffix;
	/** called after the jar changed for a domain ('' for every host) */
	onChange?: (domain: string, receipt?: string) => void;
	/** the last creation time handed out, so two sets in one ms keep their order */
	#lastCreated = 0;
	/** each document's next asynchronous script write */
	#turns = new Map<string, Turns>();
	/** the asynchronous script writes the worker heard of and has not done */
	#heard = new Set<Promise<void>>();
	/** domain-keyed in-memory read cache (invalidated on every local/remote write) */
	#domainCache = new Map<string, JarCookie[]>();
	#domainCachePending = new Map<string, Promise<JarCookie[]>>();
	/** monotonic generation per domain to discard stale in-flight cache fills */
	#domainCacheGen = new Map<string, number>();
	#globalCacheGen = 0;
	static readonly #MAX_CACHED_DOMAINS = 512;
	static readonly #DOMAIN_CACHE_EVICT_BATCH = Math.max(
		1,
		Cookies.#MAX_CACHED_DOMAINS >> 3,
	);
	constructor(db: JarDB, publicSuffix: PublicSuffix) {
		this.db = db;
		this.#publicSuffix = publicSuffix;
	}
	/** invalidate cached domain reads after a local or cross-slot jar change */
	invalidateCache(domain: string): void {
		if (!domain) {
			this.#globalCacheGen++;
			this.#domainCache.clear();
			this.#domainCachePending.clear();
			this.#domainCacheGen.clear();
			return;
		}
		const drop = (d: string) => {
			this.#domainCache.delete(d);
			this.#domainCachePending.delete(d);
			this.#domainCacheGen.set(d, (this.#domainCacheGen.get(d) ?? 0) + 1);
		};
		drop(domain);
		// A clear/clearSite on `domain` can also affect subdomains or parent
		// domain cookies covering `domain`, so drop any overlapping cached keys.
		const dLen = domain.length;
		const overlaps = (other: string): boolean => {
			if (other === domain) return false;
			const oLen = other.length;
			if (oLen > dLen) {
				return (
					other.charCodeAt(oLen - dLen - 1) === 46 && other.endsWith(domain)
				);
			}
			if (dLen > oLen) {
				return (
					domain.charCodeAt(dLen - oLen - 1) === 46 && domain.endsWith(other)
				);
			}
			return false;
		};
		for (const cached of this.#domainCache.keys()) {
			if (overlaps(cached)) drop(cached);
		}
		for (const pending of this.#domainCachePending.keys()) {
			if (overlaps(pending)) drop(pending);
		}
	}
	#getDomainCookies(domain: string): Promise<JarCookie[]> {
		const cached = this.#domainCache.get(domain);
		if (cached !== undefined) return Promise.resolve(cached);
		const inflight = this.#domainCachePending.get(domain);
		if (inflight !== undefined) return inflight;
		const gGen = this.#globalCacheGen;
		const dGen = this.#domainCacheGen.get(domain) ?? 0;
		const req = (
			this.db.getAllFromIndex(STORE, 'domain', domain) as Promise<JarCookie[]>
		).then(
			(list) => {
				if (this.#domainCachePending.get(domain) === req) {
					this.#domainCachePending.delete(domain);
				}
				if (
					gGen === this.#globalCacheGen &&
					dGen === (this.#domainCacheGen.get(domain) ?? 0)
				) {
					if (this.#domainCache.size >= Cookies.#MAX_CACHED_DOMAINS) {
						let removed = 0;
						for (const oldest of this.#domainCache.keys()) {
							this.#domainCache.delete(oldest);
							if (++removed >= Cookies.#DOMAIN_CACHE_EVICT_BATCH) break;
						}
					}
					this.#domainCache.set(domain, list);
				}
				return list;
			},
			(err) => {
				if (this.#domainCachePending.get(domain) === req) {
					this.#domainCachePending.delete(domain);
				}
				throw err;
			},
		);
		this.#domainCachePending.set(domain, req);
		return req;
	}
	/**
	 * A document.cookie write the synchronous bridge could not carry (its
	 * beacon was refused: the page's own beacons held the quota), sent with
	 * fetch instead. Its sender, number and the oldest the sender has in
	 * flight (`base`) ride in the URL and its arguments in the body: every
	 * read of the jar waits for it from the moment its request arrives, so a
	 * request the page makes after the write carries it, and a document's
	 * writes are applied in the order it made them.
	 */
	async ordered(request: Request): Promise<Response> {
		const url = request.url;
		const q = url.indexOf('?');
		let sender: string | null = null;
		let seqRaw: string | null = null;
		let baseRaw: string | null = null;
		if (q !== -1) {
			const hash = url.indexOf('#', q + 1);
			const raw = hash === -1 ? url.slice(q + 1) : url.slice(q + 1, hash);
			if (raw.includes('%') || raw.includes('+')) {
				const params = new URLSearchParams(raw);
				sender = params.get('sender');
				seqRaw = params.get('seq');
				baseRaw = params.get('base');
			} else {
				let pos = 0;
				while (pos <= raw.length) {
					const amp = raw.indexOf('&', pos);
					const end = amp === -1 ? raw.length : amp;
					if (end > pos) {
						const eq = raw.indexOf('=', pos);
						const keyEnd = eq === -1 || eq >= end ? end : eq;
						const key = raw.slice(pos, keyEnd);
						const val = keyEnd === end ? '' : raw.slice(keyEnd + 1, end);
						if (key === 'sender' && sender === null) sender = val;
						else if (key === 'seq' && seqRaw === null) seqRaw = val;
						else if (key === 'base' && baseRaw === null) baseRaw = val;
					}
					if (amp === -1) break;
					pos = amp + 1;
				}
			}
		}
		const seq = Number(seqRaw);
		const base = Number(baseRaw);
		if (sender === null || !Number.isInteger(seq) || !Number.isInteger(base))
			return json(400, 'not an ordered cookie write');
		const body = request.json() as Promise<
			[string | CookieStoreWrite, string, string | undefined]
		>;
		body.catch(() => {});
		const finished = this.#inTurn(sender, seq, base, async () => {
			const [value, url, partitionKey] = await body;
			// a Cookie Store API write, or a document.cookie string
			if (typeof value === 'object' && value !== null)
				await this.store(value, String(url), partitionKey);
			else await this.set(String(value), String(url), 'script', partitionKey);
		});
		this.#heard.add(finished);
		const forget = () => this.#heard.delete(finished);
		finished.then(forget, forget);
		try {
			await finished;
			// an emulated service worker's write: every document reads the jar
			// again at its next document.cookie, even one spinning on the
			// bridge (JAR_TURN_COOKIE)
			if (sender.startsWith(WORKER_SENDER)) await turnJar();
			return json(200, null);
		} catch (error) {
			return json(500, String(error));
		}
	}
	async #inTurn(
		sender: string,
		seq: number,
		base: number,
		apply: () => Promise<void>,
	): Promise<void> {
		const now = Date.now();
		for (const [other, turns] of this.#turns)
			if (turns.idle !== null && now - turns.idle > TURNS_KEPT_MS)
				this.#turns.delete(other);
		let turns = this.#turns.get(sender);
		if (!turns) {
			turns = { next: base, waiting: new Map(), active: 0, idle: null };
			this.#turns.set(sender, turns);
		}
		const own = turns;
		own.next = Math.max(own.next, base);
		for (const [waitingSeq, wake] of own.waiting) {
			if (waitingSeq <= own.next) {
				own.waiting.delete(waitingSeq);
				wake();
			}
		}
		own.active++;
		own.idle = null;
		try {
			if (seq > own.next)
				await new Promise<void>((resolve) => {
					const timer = setTimeout(() => {
						own.waiting.delete(seq);
						resolve();
					}, ORDER_WAIT_MS);
					own.waiting.set(seq, () => {
						clearTimeout(timer);
						resolve();
					});
				});
			await apply();
		} finally {
			own.next = Math.max(own.next, seq + 1);
			for (const [waitingSeq, wake] of own.waiting) {
				if (waitingSeq <= own.next) {
					own.waiting.delete(waitingSeq);
					wake();
				}
			}
			if (!--own.active) own.idle = Date.now();
		}
	}
	/** the asynchronous script writes the worker heard of are done, or late */
	async #settled(): Promise<void> {
		if (!this.#heard.size) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			Promise.allSettled([...this.#heard]),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, SETTLE_WAIT_MS);
			}),
		]).finally(() => {
			if (timer !== undefined) clearTimeout(timer);
		});
	}
	/** the cookies a request to `url` carries, in Cookie header order */
	async get(
		url: string | URL,
		context: CookieRequestContext | null = EMPTY_COOKIE_CONTEXT,
	): Promise<BrowserCookieArray> {
		const ctx = context ?? EMPTY_COOKIE_CONTEXT;
		if (typeof url === 'string') url = new URL(url);
		if (this.#heard.size > 0) await this.#settled();
		const host = url.hostname;
		const domains = candidateDomains(host);
		let allCached = true;
		for (let i = 0; i < domains.length; i++) {
			if (!this.#domainCache.has(domains[i])) {
				allCached = false;
				break;
			}
		}
		let groups: JarCookie[][];
		if (allCached) {
			groups = new Array(domains.length);
			for (let i = 0; i < domains.length; i++) {
				groups[i] = this.#domainCache.get(domains[i])!;
			}
		} else {
			groups = await Promise.all(
				domains.map((domain) => this.#getDomainCookies(domain)),
			);
		}
		const pathname = url.pathname;
		const secure = isSecureURL(url);
		const hostIsIP = isIP(host);
		const crossSite = (ctx.site ?? 'same-site') === 'cross-site';
		const ctxPartKey = ctx.partitionKey;
		const ctxEphemeral = ephemeralKey(ctxPartKey);
		const now = Date.now();
		const result = new BrowserCookieArray();

		for (let g = 0; g < groups.length; g++) {
			const cookies = groups[g];
			for (let i = 0; i < cookies.length; i++) {
				const cookie = cookies[i];
				if (expired(cookie, now)) {
					this.invalidateCache(cookie.domain);
					this.db.delete(STORE, cookie.id);
					continue;
				}
				const dLen = cookie.domain.length;
				if (
					cookie.hostOnly
						? cookie.domain !== host
						: !(
								host === cookie.domain ||
								(!hostIsIP &&
									host.length > dLen &&
									host.charCodeAt(host.length - dLen - 1) === 46 &&
									host.endsWith(cookie.domain))
							)
				) {
					continue;
				}
				if (!pathMatches(pathname, cookie.path)) continue;
				if (cookie.secure && !secure) continue;
				if (crossSite && !sameSiteAllows(cookie, ctx)) continue;
				if (
					(cookie.partitioned ||
						ephemeralKey(cookie.partitionKey) ||
						ctxEphemeral) &&
					cookie.partitionKey !== ctxPartKey
				) {
					continue;
				}
				result.push(cookie);
			}
		}

		if (result.length > 1) {
			let sorted = true;
			let prevPathLen = result[0].path.length;
			let prevCreated = result[0].created;
			for (let i = 1; i < result.length; i++) {
				const c = result[i];
				const pLen = c.path.length;
				if (
					pLen > prevPathLen ||
					(pLen === prevPathLen && c.created < prevCreated)
				) {
					sorted = false;
					break;
				}
				prevPathLen = pLen;
				prevCreated = c.created;
			}
			if (!sorted) result.sort(compareCookies);
		}
		const capped = capCookieList(result, MAX_COOKIE_HEADER_BYTES);
		if (capped.length !== result.length) {
			const trimmed = new BrowserCookieArray();
			for (let i = 0; i < capped.length; i++) trimmed.push(capped[i]);
			return trimmed;
		}
		return result;
	}
	/** every stored cookie, or those a page of `origin` could receive */
	async list(origin?: string): Promise<CookieRecord[]> {
		await this.#settled();
		const host = origin ? fastHostnameOf(origin) : null;
		const records: CookieRecord[] = [];
		for (const cookie of (await this.db.getAll(STORE)) as JarCookie[]) {
			if (host !== null && !coversHost(cookie, host)) continue;
			records.push({
				name: cookie.name,
				value: cookie.value,
				domain: cookie.domain,
				path: cookie.path,
				expires:
					cookie.expires === undefined ||
					!Number.isFinite(cookie.expires) ||
					Math.abs(cookie.expires) > 8.64e15
						? null
						: cachedIsoString(cookie.expires),
				secure: cookie.secure,
				httpOnly: cookie.httpOnly,
				sameSite: cookie.sameSite,
				hostOnly: cookie.hostOnly,
			});
		}
		return records;
	}
	/** forget every cookie, or those a page of `origin` could receive */
	async clear(origin?: string): Promise<void> {
		if (!origin) {
			await this.db.clear(STORE);
			this.invalidateCache('');
			this.onChange?.('');
			return;
		}
		const host = fastHostnameOf(origin);
		for (const cookie of (await this.db.getAll(STORE)) as JarCookie[])
			if (coversHost(cookie, host)) await this.db.delete(STORE, cookie.id);
		this.invalidateCache(host);
		this.onChange?.(host);
	}
	/**
	 * Clear-Site-Data "cookies" in a response of `url`: the cookies of its
	 * site (its registrable domain and every host under it), unpartitioned
	 * or in the partition of the context that got the response
	 * (`partitionKey`, none for a first-party one)
	 */
	async clearSite(url: URL, partitionKey?: string): Promise<void> {
		const site = registrableDomain(url.hostname, this.#publicSuffix);
		let changed = false;
		const sLen = site.length;
		for (const cookie of (await this.db.getAll(STORE)) as JarCookie[]) {
			const cd = cookie.domain;
			if (
				cd !== site &&
				!(
					cd.length > sLen &&
					cd.charCodeAt(cd.length - sLen - 1) === 46 &&
					cd.endsWith(site)
				)
			)
				continue;
			if (
				(cookie.partitioned || cookie.partitionKey !== undefined) &&
				cookie.partitionKey !== partitionKey
			)
				continue;
			await this.db.delete(STORE, cookie.id);
			changed = true;
		}
		if (changed) {
			this.invalidateCache(site);
			this.onChange?.(site);
		}
	}
	/** apply a Cookie Store API write of a document at `url` (in `partitionKey`'s partition) */
	async store(
		write: CookieStoreWrite,
		url: URL | string,
		partitionKey?: string,
	): Promise<void> {
		if (typeof url === 'string') url = new URL(url);
		const now = Date.now();
		const cookie = storeCookie(
			write,
			url,
			this.#publicSuffix,
			now,
			partitionKeyOf(partitionKey),
		);
		if (cookie) await this.#put(cookie, 'script', now);
	}
	/**
	 * Apply Set-Cookie values from a response (or a script, when `source` says
	 * so) for `url`, the way RFC 6265bis 5.6 stores them; a Partitioned one in
	 * `partitionKey`'s partition (CookieRequestContext.partitionKey), and a
	 * response in a cross-site context sets no SameSite=Lax or Strict one
	 * (ParseOptions.crossSite).
	 */
	async set(
		cookies: string | string[],
		url: URL | string,
		source: CookieSource = 'http',
		partitionKey?: string,
		crossSite = false,
		// what each cookie did to the jar: its id and the cookie as stored,
		// or null when it deleted one (none for a cookie the jar refused)
		outcomes?: [string, JarCookie | null][],
		receipt?: string,
	): Promise<void> {
		partitionKey = partitionKeyOf(partitionKey);
		if (typeof url === 'string') url = new URL(url);
		const now = Date.now();

		if (!Array.isArray(cookies)) {
			cookies = [cookies];
		}

		for (const header of cookies) {
			const cookie = parseCookie(header, url, this.#publicSuffix, {
				source,
				now,
				partitionKey,
				crossSite,
			});
			if (!cookie) continue;

			// "leave secure cookies alone": an insecure origin cannot replace or
			// shadow a Secure cookie of the same name whose domain and path
			// would cover it (RFC 6265bis 5.6 step 21)
			if (!isSecureURL(url)) {
				const siblings = (await this.db.getAllFromIndex(
					STORE,
					'name',
					cookie.name,
				)) as JarCookie[];
				if (
					siblings.some(
						(existing) =>
							existing.secure &&
							!expired(existing, now) &&
							(domainMatches(cookie.domain, existing.domain) ||
								domainMatches(existing.domain, cookie.domain)) &&
							pathMatches(cookie.path, existing.path),
					)
				)
					continue;
			}

			const stored = await this.#put(cookie, source, now, receipt);
			if (stored !== undefined) outcomes?.push([cookie.id, stored]);
		}
	}
	/**
	 * store `cookie`, or delete it when it is expired: the cookie as stored,
	 * null for a deletion, undefined when nothing changed
	 */
	async #put(
		cookie: JarCookie,
		source: CookieSource,
		now: number,
		receipt?: string,
	): Promise<JarCookie | null | undefined> {
		const existing = (await this.db.get(STORE, cookie.id)) as
			JarCookie | undefined;
		// a script neither replaces nor deletes an HttpOnly cookie
		if (existing?.httpOnly && source === 'script') return;
		if (expired(cookie, now)) {
			// Max-Age=0 or a past Expires: the site is deleting it
			await this.db.delete(STORE, cookie.id);
			this.invalidateCache(cookie.domain);
			this.onChange?.(cookie.domain, receipt);
			return null;
		}
		// Chrome keeps the old creation time only when the value is
		// unchanged; a new value moves the cookie to the end of its path's
		// group in the Cookie header (RFC 6265bis 5.7 would always keep it)
		if (existing?.value === cookie.value) cookie.created = existing.created;
		else {
			cookie.created = Math.max(now, this.#lastCreated + 1);
			this.#lastCreated = cookie.created;
		}
		await this.db.put(STORE, cookie);
		await this.#enforceDomainLimit(cookie.domain, cookie.id, now);
		this.invalidateCache(cookie.domain);
		this.onChange?.(cookie.domain, receipt);
		return cookie;
	}
	/**
	 * Enforce Chrome's RFC 6265bis cap of 180 cookies per domain/host: evict
	 * expired cookies first, then non-Secure and oldest-created cookies.
	 */
	async #enforceDomainLimit(
		domain: string,
		keepId: string,
		now: number,
	): Promise<void> {
		const sameDomain = (await this.db.getAllFromIndex(
			STORE,
			'domain',
			domain,
		)) as JarCookie[];
		if (sameDomain.length <= MAX_COOKIES_PER_DOMAIN) return;
		const live: JarCookie[] = [];
		for (const entry of sameDomain) {
			if (entry.id !== keepId && expired(entry, now)) {
				await this.db.delete(STORE, entry.id);
				continue;
			}
			live.push(entry);
		}
		if (live.length <= MAX_COOKIES_PER_DOMAIN) return;
		const excess = live.length - MAX_COOKIES_PER_DOMAIN;
		if (excess === 1) {
			let victim: JarCookie | null = null;
			for (let i = 0; i < live.length; i++) {
				const entry = live[i];
				if (entry.id === keepId) continue;
				if (
					victim === null ||
					Number(entry.secure) < Number(victim.secure) ||
					(entry.secure === victim.secure && entry.created < victim.created)
				) {
					victim = entry;
				}
			}
			if (victim !== null) await this.db.delete(STORE, victim.id);
			return;
		}
		const insecure: JarCookie[] = [];
		const secure: JarCookie[] = [];
		let insecureSorted = true;
		let secureSorted = true;
		let prevInsec = -Infinity;
		let prevSec = -Infinity;
		for (let i = 0; i < live.length; i++) {
			const entry = live[i];
			if (entry.id === keepId) continue;
			if (entry.secure) {
				if (entry.created < prevSec) secureSorted = false;
				prevSec = entry.created;
				secure.push(entry);
			} else {
				if (entry.created < prevInsec) insecureSorted = false;
				prevInsec = entry.created;
				insecure.push(entry);
			}
		}
		if (!insecureSorted) insecure.sort((a, b) => a.created - b.created);
		let deleted = 0;
		for (let i = 0; i < insecure.length && deleted < excess; i++) {
			await this.db.delete(STORE, insecure[i].id);
			deleted++;
		}
		if (deleted < excess) {
			if (!secureSorted) secure.sort((a, b) => a.created - b.created);
			for (let i = 0; i < secure.length && deleted < excess; i++) {
				await this.db.delete(STORE, secure[i].id);
				deleted++;
			}
		}
	}
}

declare const clients: Clients | undefined;

const jarListeners = new Set<(domain: string) => void>();
/** hear every change of the jar (the emulated service workers' cookie change subscriptions) */
export function onJarChange(listener: (domain: string) => void) {
	jarListeners.add(listener);
}

/** the broadcasts of changes not yet posted to every window (changesTold) */
const telling = new Set<Promise<void>>();

/**
 * Tell the windows the jar changed for `domain`, so the documents it
 * covers drop their document.cookie cache. Started before the response
 * that carried the Set-Cookie is answered, and a navigation's answer waits
 * until it is posted (changesTold), so the page's next read is fresh.
 * A window whose document is of a host the cookies of `domain` are not for
 * is not told (the page's Cookies module would drop the message): see
 * windowURL.
 */
function broadcastChange(domain: string, receipt?: string) {
	if (typeof clients === 'undefined') return;
	const told = postChange({ domain, receipt }).catch(() => {});
	telling.add(told);
	void told.finally(() => telling.delete(told));
}

/**
 * Settles once every change of the jar so far is posted to the windows, or
 * after `ms`. A navigation whose response changed the jar is answered then:
 * natively the jar has the cookies before the document is seen, and a
 * sibling frame that reads document.cookie at the frame's load must read
 * them (cookie-cache). The new document tells no other of the change (a
 * fetch's inject does, JAR_MARKER), so the message is their only word of
 * it, and it reached them after the frame had loaded when the answer went
 * out first.
 */
export function changesTold(ms: number): Promise<void> {
	if (!telling.size) return Promise.resolve();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const clearTimer = () => {
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
		}
	};
	const all = Promise.all(telling).then(() => {});
	all.then(clearTimer, clearTimer);
	return Promise.race([
		all,
		new Promise<void>((resolve) => {
			timer = setTimeout(resolve, ms);
		}),
	]);
}

async function postChange(change: CookiesChange) {
	if (typeof clients === 'undefined') return;
	const windows = await clients.matchAll({
		type: 'window',
		includeUncontrolled: true,
	});
	const { domain } = change;
	const dLen = domain.length;
	for (const client of windows) {
		const host = domain === '' ? null : windowURL(client.url)?.hostname;
		if (
			host &&
			host !== domain &&
			!(
				host.length > dLen &&
				host.charCodeAt(host.length - dLen - 1) === 46 &&
				host.endsWith(domain)
			)
		)
			continue;
		try {
			client.postMessage({ [COOKIES_CHANGED]: change });
		} catch {
			// client navigated away or closed
		}
	}
}

/**
 * A record of the version 1 jar (two stores, Date expiry, raw Domain
 * attribute, no hostOnly flag) brought to the current shape. Its domain
 * cannot tell host-only from a dotless Domain attribute, so it stays a
 * domain cookie, which is what the old matching did with it.
 */
function migrateLegacy(
	record: Record<string, unknown>,
	session: boolean,
	now: number,
): JarCookie {
	const domain = stripLeadingDotLower(String(record.domain ?? ''));
	const rawExpires = session
		? undefined
		: new Date(record.expires as string | number | Date).getTime();
	const expires =
		rawExpires !== undefined && Number.isFinite(rawExpires)
			? rawExpires
			: undefined;
	const rawSameSite = record.sameSite;
	let sameSite: SameSite;
	if (
		rawSameSite === 'lax' ||
		rawSameSite === 'strict' ||
		rawSameSite === 'none'
	) {
		sameSite = rawSameSite;
	} else {
		const lowered = String(rawSameSite ?? '').toLowerCase();
		sameSite =
			lowered === 'lax' || lowered === 'strict' || lowered === 'none'
				? lowered
				: 'lax';
	}
	const name = String(record.name ?? '');
	const path = String(record.path ?? '/');
	return {
		id: cookieID(domain, path, name),
		name,
		value: String(record.value ?? ''),
		domain,
		hostOnly: false,
		path,
		secure: !!record.secure,
		httpOnly: !!record.httpOnly,
		sameSite,
		expires: Number.isNaN(expires) ? undefined : expires,
		created: now,
	};
}

/** the most domains a KeptJar keeps the cookies of */
const KEPT_DOMAINS = 4096;

/**
 * The scope's jar database, with each domain's cookies kept as it last
 * answered them until a write. Every request with credentials reads its
 * host's candidate domains (four for img.cdn.example.com), each a round
 * trip to the browser's IndexedDB backend: about a millisecond before the
 * request could leave, and tens of milliseconds behind each other while a
 * page loads hundreds of resources. A write of a cookie forgets what was
 * kept of the cookie's domain (the key of the index the reads go by), and
 * a read that a write of its domain overlapped is not kept, so what is kept
 * of a domain is never older than the last write of it this jar did or
 * heard of. It forgot every domain at every write: an ad-heavy page sets
 * the ad networks' cookies all the time (apnews.com: 2,900 writes in 40 s),
 * so 6,750 of 8,580 reads went to IndexedDB, 3,100 of them overlapped by a
 * write of some other domain. A write of the whole jar (clear) forgets
 * everything. Writers it does not do itself post on JAR_WRITES once they
 * are done, with the domain when they name it (another scope's worker, a
 * worker of the version before this one, which names none, the site
 * pool's jar server); with the site pool on nothing is kept
 * (jarWrittenElsewhere), since a slot's write must be read by the next
 * request whichever worker answers it.
 */
class KeptJar implements JarDB {
	#db: JarDB;
	#kept = new Map<string, unknown[]>();
	/** moves on at the start and the end of every write of the whole jar */
	#generation = 0;
	/** the same for each domain a write of one cookie was of */
	#written = new Map<string, number>();
	#channel: BroadcastChannel | null = null;
	constructor(db: JarDB) {
		this.#db = db;
		try {
			this.#channel = new BroadcastChannel(storeName(JAR_WRITES));
			// a writer that names the domain (a KeptJar) or one that does not
			this.#channel.onmessage = ({ data }) =>
				this.#forget(
					data !== null &&
						typeof data === 'object' &&
						typeof data.domain === 'string'
						? data.domain
						: undefined,
				);
		} catch (error) {
			// no BroadcastChannel: nothing that writes elsewhere can be heard
			keepsJar = false;
		}
	}
	/** what is kept of `domain`, or of every domain */
	#forget(domain?: string) {
		if (domain === undefined || this.#written.size >= KEPT_DOMAINS) {
			this.#kept.clear();
			this.#written.clear();
			this.#generation++;
			return;
		}
		this.#kept.delete(domain);
		this.#written.set(domain, (this.#written.get(domain) ?? 0) + 1);
	}
	async #write<T>(
		domain: string | undefined,
		write: () => Promise<T>,
	): Promise<T> {
		this.#forget(domain);
		try {
			return await write();
		} finally {
			this.#forget(domain);
			try {
				this.#channel?.postMessage(domain === undefined ? null : { domain });
			} catch {
				// broadcast channel closed
			}
		}
	}
	async getAllFromIndex(
		store: string,
		index: string,
		key: string,
	): Promise<unknown[]> {
		if (!keepsJar || store !== STORE || index !== 'domain')
			return this.#db.getAllFromIndex(store, index, key);
		const kept = this.#kept.get(key);
		if (kept) return kept;
		const generation = this.#generation;
		const written = this.#written.get(key);
		const found = await this.#db.getAllFromIndex(store, index, key);
		if (
			generation === this.#generation &&
			written === this.#written.get(key) &&
			keepsJar
		) {
			if (this.#kept.size >= KEPT_DOMAINS) {
				const batch = Math.max(1, KEPT_DOMAINS >> 3);
				let evicted = 0;
				for (const oldKey of this.#kept.keys()) {
					this.#kept.delete(oldKey);
					if (++evicted >= batch) break;
				}
			}
			this.#kept.set(key, found);
		}
		return found;
	}
	getAll(store: string) {
		return this.#db.getAll(store);
	}
	getAllKeys(store: string) {
		return this.#db.getAllKeys(store);
	}
	get(store: string, key: string) {
		return this.#db.get(store, key);
	}
	put(store: string, value: unknown, key?: string) {
		// a cookie (the store's key path is its id)
		return this.#write(
			store === STORE && key === undefined
				? (value as JarCookie).domain
				: undefined,
			() => this.#db.put(store, value, key),
		);
	}
	delete(store: string, key: string) {
		return this.#write(store === STORE ? domainOfID(key) : undefined, () =>
			this.#db.delete(store, key),
		);
	}
	clear(store: string) {
		return this.#write(undefined, () => this.#db.clear(store));
	}
}

/** the domain a cookie's id names (cookieID), or undefined */
function domainOfID(id: string): string | undefined {
	const sep = id.indexOf('@@');
	if (sep >= 2 && id.charCodeAt(0) === 34 && id.charCodeAt(sep - 1) === 34) {
		let plain = true;
		for (let i = 1; i < sep - 1; i++) {
			const c = id.charCodeAt(i);
			if (c < 32 || c === 34 || c === 92 || c >= 127) {
				plain = false;
				break;
			}
		}
		if (plain) return id.slice(1, sep - 1);
	}
	try {
		const domain: unknown = JSON.parse(id.slice(0, sep));
		return typeof domain === 'string' ? domain : undefined;
	} catch (error) {
		return undefined;
	}
}

/** whether a service worker's jar keeps what it read (KeptJar) */
let keepsJar = true;

/**
 * The site pool is on for this worker (it is the hub's, or a slot's): the
 * jar is written by other origins' workers through the jar server, and a
 * write of theirs must be seen by the very next request, so nothing read
 * is kept from now on
 */
export function jarWrittenElsewhere() {
	keepsJar = false;
}

let jarDB: Promise<IDBPDatabase<unknown>> | undefined;

/**
 * This origin's jar database, opened once for every scope's jar (and from
 * the handshake's start, while the codec's transaction runs: createServer)
 */
export function openJarDB(): Promise<IDBPDatabase<unknown>> {
	jarDB ??= openStoreDB(JAR_DATABASE, 2, {
		upgrade: async (db, oldVersion, _newVersion, tx) => {
			// nothing but the stores' own requests may be awaited in here (an
			// IndexedDB transaction commits during any foreign await)
			const legacy: JarCookie[] = [];
			const now = Date.now();
			if (oldVersion === 1) {
				for (const [name, session] of [
					['cookies', false],
					['sessionCookies', true],
				] as const)
					for (const record of await tx.objectStore(name).getAll())
						legacy.push(migrateLegacy(record, session, now));
				db.deleteObjectStore('cookies');
				db.deleteObjectStore('sessionCookies');
			}
			const store = db.createObjectStore(STORE, { keyPath: 'id' });
			// requests read the candidate domains of their host; an insecure
			// Set-Cookie looks up the Secure cookies of its name
			store.createIndex('domain', 'domain');
			store.createIndex('name', 'name');
			for (const cookie of legacy) await store.put(cookie);
		},
		blocking(_currentVersion, blockedVersion) {
			if (blockedVersion === null) jarDB = undefined;
		},
		terminated() {
			jarDB = undefined;
		},
	});
	jarDB.catch(() => (jarDB = undefined));
	return jarDB;
}

/**
 * The jar, opened once per scope (createServer shares it between the
 * controllers of a scope: a controller is a tab, and tabs share cookies).
 * With `remote` it is the host origin's jar, asked over the host's port
 * (the site pool: a slot's worker, src/server/jarDB.ts), and a change is
 * told to the other slots' workers and heard from them.
 */
export async function openCookies(
	// passed in, not imported (see PublicSuffix): a dynamic import here made
	// esbuild wrap every module of the inject bundles, which share this file,
	// in a lazy initializer that each module called at its start
	publicSuffix: PublicSuffix,
	remote?: RemoteJar,
): Promise<Cookies> {
	const heard = (domain: string, receipt?: string) => {
		broadcastChange(domain, receipt);
		for (const listener of jarListeners) listener(domain);
	};
	if (remote) {
		const cookies = new Cookies(remote, publicSuffix);
		cookies.onChange = (domain, receipt) => {
			heard(domain, receipt);
			remote.changed(domain);
		};
		remote.onChanged = (domain) => {
			cookies.invalidateCache(domain);
			heard(domain);
		};
		return cookies;
	}
	const db = await openJarDB();

	// session cookies (no expiry) stay until clear(): the service worker is
	// restarted whenever the browser idles it, which is not the end of the
	// user's session

	const cookies = new Cookies(
		new KeptJar(db as unknown as JarDB),
		publicSuffix,
	);
	cookies.onChange = heard;

	return cookies;
}

/** the page-facing routes of a server, over the scope's jar */
export function registerCookies(router: Router, cookies: Cookies): Cookies {
	// what page script may see: the jar without its HttpOnly cookies (the
	// request path and the host's cookies API get the whole jar)
	router.routes.set(
		/^\/cookies\/get$/,
		jsonAPI(async (url: string, context?: CookieRequestContext | null) =>
			forScript(await cookies.get(url, context ?? {})),
		),
	);
	router.routes.set(
		/^\/cookies\/set$/,
		jsonAPI(
			async (
				value: string | string[],
				url: string,
				source?: CookieSource,
				partitionKey?: string | null,
				// a document's own write: what it did to the jar, which the
				// document applies to what it knows, so its next read of
				// document.cookie needs no round trip of its own
				outcomes?: boolean | 'receipt',
			) => {
				const receipt =
					outcomes === 'receipt' ? crypto.randomUUID() : undefined;
				const done: [string, JarCookie | null][] | undefined = outcomes
					? []
					: undefined;
				await cookies.set(
					value,
					url,
					source,
					partitionKey ?? undefined,
					false,
					done,
					receipt,
				);
				return receipt ? { outcomes: done, receipt } : done;
			},
		),
	);
	router.routes.set(/^\/cookies\/ordered$/, (request) =>
		cookies.ordered(request),
	);

	return cookies;
}

/** the cookies page script may see: HttpOnly ones never reach it */
export function forScript<T extends { httpOnly: boolean }>(cookies: T[]): T[] {
	for (let i = 0; i < cookies.length; i++) {
		if (cookies[i].httpOnly) {
			const kept = i === 0 ? [] : cookies.slice(0, i);
			for (let j = i + 1; j < cookies.length; j++) {
				const cookie = cookies[j];
				if (!cookie.httpOnly) kept.push(cookie);
			}
			return kept;
		}
	}
	return cookies;
}
