// Virtualized realm environment controller: pluggable network (fetch,
// WebSocket, WebTransport, EventSource, or holyWisp transport), virtual origin
// and location, partitioned cookie jar, partitioned localStorage/sessionStorage,
// tracked timers/microtasks/rAF with deterministic cancellation on dispose,
// and virtual CSP enforcement.

import { FALLBACK } from '../csp';
import { codeAllows, type CodeItem } from '../cspJudge';
import { sourcesMatch } from '../cspSources';

const REALM_COOKIE_DATE_CACHE_MAX = 128;
const REALM_COOKIE_DATE_CACHE = new Map<string, number>();

function parseRealmCookieDateCached(raw: string): number {
	if (raw.length === 0 || raw.length > 64 || !raw.endsWith('GMT')) {
		return Date.parse(raw);
	}
	const hit = REALM_COOKIE_DATE_CACHE.get(raw);
	if (hit !== undefined) return hit;
	const parsed = Date.parse(raw);
	if (REALM_COOKIE_DATE_CACHE.size >= REALM_COOKIE_DATE_CACHE_MAX) {
		const oldest = REALM_COOKIE_DATE_CACHE.keys().next().value;
		if (oldest !== undefined) REALM_COOKIE_DATE_CACHE.delete(oldest);
	}
	REALM_COOKIE_DATE_CACHE.set(raw, parsed);
	return parsed;
}

export interface HolyWispTransportLike {
	fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface CloseableConnection {
	close(code?: number, reason?: string): void;
}

export type NetworkEvent =
	| {
			type: 'requestWillBeSent';
			requestId: string;
			url: string;
			method: string;
			timestamp: number;
	  }
	| {
			type: 'responseReceived';
			requestId: string;
			url: string;
			status: number;
			timestamp: number;
	  }
	| {
			type: 'loadingFinished';
			requestId: string;
			url: string;
			timestamp: number;
	  }
	| {
			type: 'loadingFailed';
			requestId: string;
			url: string;
			errorText: string;
			timestamp: number;
	  };

export interface RealmNetworkConfig {
	/** Custom fetch implementation for this realm. */
	fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
	/** Optional holyWisp transport instance used when `fetch` is not provided. */
	holyWisp?: HolyWispTransportLike;
	/** Allow falling back to host `globalThis.fetch` when no custom transport is given. Defaults to false. */
	allowHostNetwork?: boolean;
	/** Pluggable WebSocket constructor or factory. */
	WebSocket?: new (
		url: string | URL,
		protocols?: string | string[],
	) => CloseableConnection;
	/** Pluggable WebTransport constructor or factory. */
	WebTransport?: new (
		url: string | URL,
		options?: Record<string, unknown>,
	) => CloseableConnection;
	/** Pluggable EventSource constructor or factory. */
	EventSource?: new (
		url: string | URL,
		init?: EventSourceInit,
	) => CloseableConnection;
	/** Optional observer for CDP Network domain events. */
	onNetworkEvent?: (event: NetworkEvent) => void;
}

export interface CSPCheckRequest {
	directive: string;
	url?: string | null;
	text?: string | null;
	nonce?: string | null;
	integrity?: string | null;
	wasm?: boolean;
}

export interface CSPViolationEvent {
	readonly directive: string;
	readonly blockedUri: string;
	readonly origin: string;
}

export type VirtualCSPChecker = (request: CSPCheckRequest) => boolean;

export type VirtualCSPConfig =
	string | { directives: Record<string, string[]> } | VirtualCSPChecker;

export interface RealmEnvironmentOptions {
	origin?: string;
	url?: string;
	network?: RealmNetworkConfig;
	csp?: VirtualCSPConfig;
	onCSPViolation?: (event: CSPViolationEvent) => void;
	onNavigate?: (url: string, replace: boolean) => void;
}

export interface StoredCookie {
	name: string;
	value: string;
	domain: string;
	path: string;
	expires: number | null;
	secure: boolean;
	httpOnly: boolean;
	sameSite: 'Strict' | 'Lax' | 'None';
	hostOnly: boolean;
}

export interface RealmEnvironmentStats {
	readonly disposed: boolean;
	readonly origin: string;
	readonly href: string;
	readonly activeTimers: number;
	readonly activeAnimationFrames: number;
	readonly activeAborts: number;
	readonly activeConnections: number;
	readonly cookieCount: number;
	readonly localStorageKeys: number;
	readonly sessionStorageKeys: number;
}

/** Partitioned in-memory Web Storage implementation. */
export class VirtualStorage {
	readonly #map = new Map<string, string>();
	#keysCache: string[] | null = null;

	get length(): number {
		return this.#map.size;
	}

	key(index: number): string | null {
		const idx = Number(index) >>> 0;
		if (idx >= this.#map.size) return null;
		if (this.#keysCache === null) {
			this.#keysCache = Array.from(this.#map.keys());
		}
		return this.#keysCache[idx] ?? null;
	}

	getItem(key: string): string | null {
		const value = this.#map.get(String(key));
		return value === undefined ? null : value;
	}

	setItem(key: string, value: string): void {
		const k = String(key);
		if (this.#keysCache !== null && !this.#map.has(k)) {
			this.#keysCache.push(k);
		}
		this.#map.set(k, String(value));
	}

	removeItem(key: string): void {
		if (this.#map.delete(String(key))) {
			this.#keysCache = null;
		}
	}

	clear(): void {
		this.#map.clear();
		this.#keysCache = null;
	}

	/** Returns a plain object copy of all entries for CDP Storage inspection. */
	snapshot(): Record<string, string> {
		const out: Record<string, string> = Object.create(null);
		for (const [k, v] of this.#map.entries()) {
			out[k] = v;
		}
		return out;
	}
}

/** Partitioned per-realm cookie jar with RFC 6265 attribute matching. */
export class VirtualCookieJar {
	readonly #cookies = new Map<string, StoredCookie>();

	#cookieKey(name: string, domain: string, path: string): string {
		return `${domain}\0${path}\0${name}`;
	}

	#pruneExpired(now = Date.now()): void {
		for (const [key, cookie] of this.#cookies.entries()) {
			if (cookie.expires !== null && cookie.expires <= now) {
				this.#cookies.delete(key);
			}
		}
	}

	#isPublicSuffix(domain: string): boolean {
		if (!domain.includes('.')) return true;
		switch (domain.length) {
			case 5:
				return (
					domain === 'co.uk' ||
					domain === 'ac.uk' ||
					domain === 'co.jp' ||
					domain === 'ne.jp' ||
					domain === 'or.jp' ||
					domain === 'co.nz' ||
					domain === 'co.in' ||
					domain === 'co.za'
				);
			case 6:
				return (
					domain === 'org.uk' ||
					domain === 'gov.uk' ||
					domain === 'com.au' ||
					domain === 'net.au' ||
					domain === 'org.au' ||
					domain === 'edu.au' ||
					domain === 'com.br' ||
					domain === 'com.cn' ||
					domain === 'com.mx' ||
					domain === 'com.sg' ||
					domain === 'com.hk' ||
					domain === 'com.tw'
				);
			default:
				return false;
		}
	}

	#domainMatches(cookieDomain: string, hostname: string): boolean {
		if (cookieDomain === hostname && cookieDomain.charCodeAt(0) !== 46)
			return true;
		const lower = cookieDomain.toLowerCase();
		const normCookie = lower.charCodeAt(0) === 46 ? lower.slice(1) : lower;
		const normHost = hostname.toLowerCase();
		return this.#domainMatchesNorm(normCookie, normHost);
	}

	#domainMatchesNorm(normCookie: string, normHost: string): boolean {
		if (normHost === normCookie) return true;
		const diff = normHost.length - normCookie.length;
		return (
			diff > 1 &&
			normHost.charCodeAt(diff - 1) === 46 &&
			normHost.endsWith(normCookie)
		);
	}

	#pathMatches(cookiePath: string, pathname: string): boolean {
		if (cookiePath === '/' || pathname === cookiePath) return true;
		const pLen = cookiePath.length;
		if (pathname.length > pLen && pathname.startsWith(cookiePath)) {
			return (
				cookiePath.charCodeAt(pLen - 1) === 47 ||
				pathname.charCodeAt(pLen) === 47
			);
		}
		return false;
	}

	setCookie(raw: string, currentUrl: URL, fromHttp = false): void {
		const len = raw.length;
		let pos = 0;
		let first = '';
		while (pos < len) {
			let semi = raw.indexOf(';', pos);
			if (semi === -1) semi = len;
			let s = pos;
			let e = semi;
			while (s < e && isCspWs(raw.charCodeAt(s))) s++;
			while (e > s && isCspWs(raw.charCodeAt(e - 1))) e--;
			pos = semi + 1;
			if (s < e) {
				first = raw.slice(s, e);
				break;
			}
		}
		if (!first) return;

		const eqIdx = first.indexOf('=');
		if (eqIdx <= 0) return;
		const name = first.slice(0, eqIdx).trim();
		const value = first.slice(eqIdx + 1).trim();
		if (!name) return;

		let domain = currentUrl.hostname;
		let hasDomainAttr = false;
		const reqPath = currentUrl.pathname;
		const lastSlash = reqPath.lastIndexOf('/');
		let path =
			!reqPath || reqPath.charCodeAt(0) !== 47 || lastSlash === 0
				? '/'
				: reqPath.slice(0, lastSlash);
		let expires: number | null = null;
		let hasMaxAge = false;
		let secure = false;
		let httpOnly = false;
		let sameSite: 'Strict' | 'Lax' | 'None' = 'Lax';

		while (pos < len) {
			let semi = raw.indexOf(';', pos);
			if (semi === -1) semi = len;
			let s = pos;
			let e = semi;
			while (s < e && isCspWs(raw.charCodeAt(s))) s++;
			while (e > s && isCspWs(raw.charCodeAt(e - 1))) e--;
			pos = semi + 1;
			if (s >= e) continue;
			const aEq = raw.indexOf('=', s);
			const hasEq = aEq !== -1 && aEq < e;
			let nEnd = hasEq ? aEq : e;
			while (nEnd > s && isCspWs(raw.charCodeAt(nEnd - 1))) nEnd--;
			const nLen = nEnd - s;
			let attrKind = 0; // 1=domain, 2=path, 3=max-age, 4=expires, 5=secure, 6=httponly, 7=samesite
			const c0 = raw.charCodeAt(s) | 32;
			switch (nLen) {
				case 4:
					if (
						c0 === 112 &&
						(raw.charCodeAt(s + 1) | 32) === 97 &&
						(raw.charCodeAt(s + 2) | 32) === 116 &&
						(raw.charCodeAt(s + 3) | 32) === 104
					)
						attrKind = 2;
					break;
				case 6:
					if (
						c0 === 100 &&
						(raw.charCodeAt(s + 1) | 32) === 111 &&
						(raw.charCodeAt(s + 2) | 32) === 109 &&
						(raw.charCodeAt(s + 3) | 32) === 97 &&
						(raw.charCodeAt(s + 4) | 32) === 105 &&
						(raw.charCodeAt(s + 5) | 32) === 110
					)
						attrKind = 1;
					else if (
						c0 === 115 &&
						(raw.charCodeAt(s + 1) | 32) === 101 &&
						(raw.charCodeAt(s + 2) | 32) === 99 &&
						(raw.charCodeAt(s + 3) | 32) === 117 &&
						(raw.charCodeAt(s + 4) | 32) === 114 &&
						(raw.charCodeAt(s + 5) | 32) === 101
					)
						attrKind = 5;
					break;
				case 7:
					if (
						c0 === 109 &&
						(raw.charCodeAt(s + 1) | 32) === 97 &&
						(raw.charCodeAt(s + 2) | 32) === 120 &&
						raw.charCodeAt(s + 3) === 45 &&
						(raw.charCodeAt(s + 4) | 32) === 97 &&
						(raw.charCodeAt(s + 5) | 32) === 103 &&
						(raw.charCodeAt(s + 6) | 32) === 101
					)
						attrKind = 3;
					else if (
						c0 === 101 &&
						(raw.charCodeAt(s + 1) | 32) === 120 &&
						(raw.charCodeAt(s + 2) | 32) === 112 &&
						(raw.charCodeAt(s + 3) | 32) === 105 &&
						(raw.charCodeAt(s + 4) | 32) === 114 &&
						(raw.charCodeAt(s + 5) | 32) === 101 &&
						(raw.charCodeAt(s + 6) | 32) === 115
					)
						attrKind = 4;
					break;
				case 8:
					if (
						c0 === 104 &&
						(raw.charCodeAt(s + 1) | 32) === 116 &&
						(raw.charCodeAt(s + 2) | 32) === 116 &&
						(raw.charCodeAt(s + 3) | 32) === 112 &&
						(raw.charCodeAt(s + 4) | 32) === 111 &&
						(raw.charCodeAt(s + 5) | 32) === 110 &&
						(raw.charCodeAt(s + 6) | 32) === 108 &&
						(raw.charCodeAt(s + 7) | 32) === 121
					)
						attrKind = 6;
					else if (
						c0 === 115 &&
						(raw.charCodeAt(s + 1) | 32) === 97 &&
						(raw.charCodeAt(s + 2) | 32) === 109 &&
						(raw.charCodeAt(s + 3) | 32) === 101 &&
						(raw.charCodeAt(s + 4) | 32) === 115 &&
						(raw.charCodeAt(s + 5) | 32) === 105 &&
						(raw.charCodeAt(s + 6) | 32) === 116 &&
						(raw.charCodeAt(s + 7) | 32) === 101
					)
						attrKind = 7;
					break;
			}
			if (attrKind === 0) continue;
			if (attrKind === 5) {
				secure = true;
				continue;
			}
			if (attrKind === 6) {
				// RFC 6265 section 5.3: non-HTTP APIs must ignore HttpOnly cookies.
				if (!fromHttp) return;
				httpOnly = true;
				continue;
			}
			let attrVal = '';
			if (hasEq) {
				let vStart = aEq + 1;
				while (vStart < e && isCspWs(raw.charCodeAt(vStart))) vStart++;
				attrVal = raw.slice(vStart, e);
			}

			if (attrKind === 1 && attrVal) {
				hasDomainAttr = true;
				const lower = attrVal.toLowerCase();
				const candidate = lower.charCodeAt(0) === 46 ? lower.slice(1) : lower;
				if (
					this.#isPublicSuffix(candidate) ||
					!this.#domainMatchesNorm(candidate, currentUrl.hostname)
				) {
					return;
				}
				domain = candidate;
			} else if (attrKind === 2 && attrVal.startsWith('/')) {
				path = attrVal;
			} else if (attrKind === 3) {
				let isInt = attrVal.length > 0;
				let start = 0;
				if (isInt && attrVal.charCodeAt(0) === 45) {
					if (attrVal.length === 1) isInt = false;
					else start = 1;
				}
				if (isInt) {
					for (let k = start; k < attrVal.length; k++) {
						const c = attrVal.charCodeAt(k);
						if (c < 48 || c > 57) {
							isInt = false;
							break;
						}
					}
				}
				if (isInt) {
					const secs = Number(attrVal);
					if (Number.isFinite(secs)) {
						hasMaxAge = true;
						const target = Date.now() + secs * 1000;
						expires = Number.isFinite(target)
							? Math.max(-8.64e15, Math.min(8.64e15, target))
							: secs > 0
								? 8.64e15
								: -8.64e15;
					}
				}
			} else if (attrKind === 4) {
				if (!hasMaxAge) {
					const parsed = parseRealmCookieDateCached(attrVal);
					if (!Number.isNaN(parsed)) {
						expires = parsed;
					}
				}
			} else if (attrKind === 7) {
				const aLen = attrVal.length;
				if (
					aLen === 6 &&
					(attrVal.charCodeAt(0) | 32) === 115 &&
					(attrVal.charCodeAt(1) | 32) === 116 &&
					(attrVal.charCodeAt(2) | 32) === 114 &&
					(attrVal.charCodeAt(3) | 32) === 105 &&
					(attrVal.charCodeAt(4) | 32) === 99 &&
					(attrVal.charCodeAt(5) | 32) === 116
				) {
					sameSite = 'Strict';
				} else if (
					aLen === 4 &&
					(attrVal.charCodeAt(0) | 32) === 110 &&
					(attrVal.charCodeAt(1) | 32) === 111 &&
					(attrVal.charCodeAt(2) | 32) === 110 &&
					(attrVal.charCodeAt(3) | 32) === 101
				) {
					sameSite = 'None';
				} else {
					sameSite = 'Lax';
				}
			}
		}

		const isSecureOrigin = currentUrl.protocol === 'https:';
		// Non-HTTPS origins cannot set Secure cookies.
		if (secure && !isSecureOrigin) {
			return;
		}
		// RFC 6265bis: SameSite=None cookies require the Secure attribute.
		if (sameSite === 'None' && !secure) {
			return;
		}
		// RFC 6265bis cookie name prefixes (case-sensitive).
		if (name.startsWith('__Secure-') && !secure) {
			return;
		}
		if (
			name.startsWith('__Host-') &&
			(!secure || hasDomainAttr || path !== '/')
		) {
			return;
		}

		const key = this.#cookieKey(name, domain, path);
		// Prevent document.cookie from overwriting an existing HttpOnly cookie,
		// and prevent non-HTTPS origins from overwriting existing Secure cookies.
		const existing = this.#cookies.get(key);
		if (!fromHttp && existing?.httpOnly) {
			return;
		}
		if (existing?.secure && !isSecureOrigin) {
			return;
		}

		if (expires !== null && expires <= Date.now()) {
			this.#cookies.delete(key);
			return;
		}

		const entry: StoredCookie = {
			name,
			value,
			domain,
			path,
			expires,
			secure,
			httpOnly,
			sameSite,
			hostOnly: !hasDomainAttr,
		};
		this.#cookies.set(key, entry);
		if (!existing) {
			// Keep cookies sorted by descending path length on insert so
			// getCookieHeader() emits RFC 6265bis order without sorting per read.
			let prevLen = Number.POSITIVE_INFINITY;
			let ordered = true;
			for (const c of this.#cookies.values()) {
				if (c.path.length > prevLen) {
					ordered = false;
					break;
				}
				prevLen = c.path.length;
			}
			if (!ordered) {
				const sorted: Array<[string, StoredCookie]> = new Array(
					this.#cookies.size,
				);
				let si = 0;
				for (const entry of this.#cookies.entries()) sorted[si++] = entry;
				sorted.sort((a, b) => b[1].path.length - a[1].path.length);
				this.#cookies.clear();
				for (let i = 0; i < sorted.length; i++) {
					this.#cookies.set(sorted[i][0], sorted[i][1]);
				}
			}
		}
	}

	getCookieHeader(targetUrl: URL, includeHttpOnly = true): string {
		const cookies = this.#cookies;
		if (cookies.size === 0) return '';
		const isSecure = targetUrl.protocol === 'https:';
		const normHost = targetUrl.hostname;
		const pathname = targetUrl.pathname || '/';
		let now = 0;
		let matched: StoredCookie[] | null = null;
		let first: StoredCookie | null = null;
		let needSort = false;
		let prevPathLen = Infinity;
		for (const cookie of cookies.values()) {
			if (cookie.expires !== null) {
				if (now === 0) now = Date.now();
				if (cookie.expires <= now) {
					cookies.delete(
						this.#cookieKey(cookie.name, cookie.domain, cookie.path),
					);
					continue;
				}
			}
			if (!includeHttpOnly && cookie.httpOnly) continue;
			if (cookie.secure && !isSecure) continue;
			if (
				cookie.hostOnly
					? normHost !== cookie.domain
					: !this.#domainMatchesNorm(cookie.domain, normHost)
			) {
				continue;
			}
			if (!this.#pathMatches(cookie.path, pathname)) continue;
			const pLen = cookie.path.length;
			if (first === null) {
				first = cookie;
				prevPathLen = pLen;
			} else {
				if (matched === null) matched = [first];
				if (pLen > prevPathLen) needSort = true;
				prevPathLen = pLen;
				matched.push(cookie);
			}
		}
		if (first === null) return '';
		if (matched === null) return `${first.name}=${first.value}`;
		if (needSort) {
			matched.sort((a, b) => b.path.length - a.path.length);
		}
		let out = `${matched[0].name}=${matched[0].value}`;
		for (let i = 1; i < matched.length; i++) {
			const c = matched[i];
			out += `; ${c.name}=${c.value}`;
		}
		return out;
	}

	list(): StoredCookie[] {
		this.#pruneExpired();
		const out = new Array<StoredCookie>(this.#cookies.size);
		let i = 0;
		for (const c of this.#cookies.values()) {
			out[i++] = { ...c };
		}
		return out;
	}

	get size(): number {
		this.#pruneExpired();
		return this.#cookies.size;
	}

	clear(): void {
		this.#cookies.clear();
	}
}

/** Virtualized Location object bound to a RealmEnvironment. */
export class VirtualLocation {
	#url: URL;
	readonly #onNavigate?: (url: string, replace: boolean) => void;

	constructor(
		initialUrl: URL,
		onNavigate?: (url: string, replace: boolean) => void,
	) {
		this.#url = new URL(initialUrl.href);
		this.#onNavigate = onNavigate;
	}

	get href(): string {
		return this.#url.href;
	}
	set href(value: string) {
		this.assign(value);
	}

	get origin(): string {
		return this.#url.origin;
	}
	get protocol(): string {
		return this.#url.protocol;
	}
	set protocol(value: string) {
		this.#url.protocol = String(value);
		this.#onNavigate?.(this.#url.href, false);
	}
	get host(): string {
		return this.#url.host;
	}
	set host(value: string) {
		this.#url.host = String(value);
		this.#onNavigate?.(this.#url.href, false);
	}
	get hostname(): string {
		return this.#url.hostname;
	}
	set hostname(value: string) {
		this.#url.hostname = String(value);
		this.#onNavigate?.(this.#url.href, false);
	}
	get port(): string {
		return this.#url.port;
	}
	set port(value: string) {
		this.#url.port = String(value);
		this.#onNavigate?.(this.#url.href, false);
	}
	get pathname(): string {
		return this.#url.pathname;
	}
	set pathname(value: string) {
		this.#url.pathname = String(value);
		this.#onNavigate?.(this.#url.href, false);
	}
	get search(): string {
		return this.#url.search;
	}
	set search(value: string) {
		this.#url.search = String(value);
		this.#onNavigate?.(this.#url.href, false);
	}
	get hash(): string {
		return this.#url.hash;
	}
	set hash(value: string) {
		this.#url.hash = String(value);
		this.#onNavigate?.(this.#url.href, false);
	}

	assign(url: string): void {
		this.#url = new URL(url, this.#url.href);
		this.#onNavigate?.(this.#url.href, false);
	}

	replace(url: string): void {
		this.#url = new URL(url, this.#url.href);
		this.#onNavigate?.(this.#url.href, true);
	}

	reload(): void {
		this.#onNavigate?.(this.#url.href, true);
	}

	toString(): string {
		return this.#url.href;
	}

	/** Internal snapshot as a URL instance. */
	toURL(): URL {
		return new URL(this.#url.href);
	}

	/** @internal Read-only access to the underlying URL without cloning. */
	get internalUrl(): URL {
		return this.#url;
	}
}

function isCspWs(c: number): boolean {
	return c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;
}

/** Parses a Content-Security-Policy header string into a directive map. */
export function parseCSPHeader(header: string): Record<string, string[]> {
	const directives: Record<string, string[]> = Object.create(null);
	const len = header.length;
	let pos = 0;
	while (pos < len) {
		let semi = header.indexOf(';', pos);
		if (semi === -1) semi = len;
		let s = pos;
		let e = semi;
		while (s < e && isCspWs(header.charCodeAt(s))) s++;
		while (e > s && isCspWs(header.charCodeAt(e - 1))) e--;
		if (s < e) {
			let sp = s;
			while (sp < e && !isCspWs(header.charCodeAt(sp))) sp++;
			const name = header.slice(s, sp).toLowerCase();
			if (name && !Object.prototype.hasOwnProperty.call(directives, name)) {
				const vals: string[] = [];
				let p = sp;
				while (p < e) {
					while (p < e && isCspWs(header.charCodeAt(p))) p++;
					if (p >= e) break;
					let tokEnd = p;
					while (tokEnd < e && !isCspWs(header.charCodeAt(tokEnd))) tokEnd++;
					vals.push(header.slice(p, tokEnd));
					p = tokEnd;
				}
				directives[name] = vals;
			}
		}
		pos = semi + 1;
	}
	return directives;
}

/**
 * Owns all virtualized host capabilities for a single StompRealm or StompVM
 * context and guarantees deterministic teardown via `dispose()`.
 */
export class RealmEnvironment {
	readonly location: VirtualLocation;
	readonly cookieJar = new VirtualCookieJar();
	readonly localStorage = new VirtualStorage();
	readonly sessionStorage = new VirtualStorage();

	readonly #network: RealmNetworkConfig;
	readonly #cspChecker: VirtualCSPChecker | null;
	readonly #onCSPViolation?: (event: CSPViolationEvent) => void;

	#disposed = false;
	#loggedTimerErrors = 0;

	#reportTimerError(kind: string, err: unknown): void {
		if (this.#loggedTimerErrors >= 20) return;
		this.#loggedTimerErrors++;
		try {
			const fn = globalThis.console?.error;
			if (typeof fn !== 'function') return;
			let msg: string;
			if (err && typeof err === 'object') {
				const e = err as { stack?: unknown; message?: unknown };
				msg =
					typeof e.stack === 'string' && e.stack
						? e.stack
						: typeof e.message === 'string' && e.message
							? e.message
							: String(err);
			} else {
				msg = String(err);
			}
			fn.call(globalThis.console, `[realm:${kind}] ${msg.slice(0, 512)}`);
		} catch {
			// Never let diagnostic logging disrupt timer isolation.
		}
	}
	#nextTimerId = 1;
	#nextRafId = 1;
	#nextRequestSeq = 1;

	readonly #timers = new Map<
		number,
		{ kind: 'timeout' | 'interval'; handle: ReturnType<typeof setTimeout> }
	>();
	readonly #rafs = new Map<number, (timestamp: number) => void>();
	#rafNativeHandle: number | null = null;
	#rafTimerHandle: ReturnType<typeof setTimeout> | null = null;
	#rafWatchdogHandle: ReturnType<typeof setTimeout> | null = null;
	#rafProbeHandle: number | null = null;
	#workerRafStalled = false;
	#nextRafDeadlineMs = 0;
	readonly #activeAborts = new Set<AbortController>();
	readonly #activeConnections = new Set<CloseableConnection>();

	constructor(options: RealmEnvironmentOptions | null = {}) {
		const opts = options ?? {};
		const initialHref = opts.url ?? opts.origin ?? 'https://stomp.invalid/';
		const parsedUrl = new URL(initialHref);
		this.location = new VirtualLocation(parsedUrl, opts.onNavigate);
		this.#network = opts.network ?? {};
		this.#onCSPViolation = opts.onCSPViolation;
		this.#cspChecker = this.#buildCSPChecker(opts.csp);
	}

	get origin(): string {
		return this.location.origin;
	}

	get disposed(): boolean {
		return this.#disposed;
	}

	/** Checks a directive against the configured virtual CSP policy. */
	checkCSP(request: CSPCheckRequest): boolean {
		if (!this.#cspChecker) return true;
		const allowed = this.#cspChecker(request);
		if (!allowed) {
			this.#onCSPViolation?.({
				directive: request.directive,
				blockedUri: request.url ?? 'inline',
				origin: this.origin,
			});
		}
		return allowed;
	}

	/** Gets `document.cookie` string (excluding HttpOnly cookies). */
	getDocumentCookie(): string {
		return this.cookieJar.getCookieHeader(this.location.internalUrl, false);
	}

	/** Sets a cookie as `document.cookie` (cannot set or overwrite HttpOnly). */
	setDocumentCookie(value: string): void {
		if (this.#disposed) return;
		this.cookieJar.setCookie(String(value), this.location.internalUrl, false);
	}

	/** Virtualized fetch bound to this realm's network, CSP, cookies, and abort tracker. */
	async fetch(
		input: RequestInfo | URL,
		init?: RequestInit,
		cspDirective: 'connect-src' | 'script-src-elem' = 'connect-src',
	): Promise<Response> {
		if (this.#disposed) {
			throw new TypeError('StompRealm has been disposed');
		}

		// Duck-type cross-realm URL objects (which fail `instanceof URL` against host URL).
		const isUrlLike =
			typeof input === 'object' &&
			input !== null &&
			typeof (input as { href?: unknown }).href === 'string' &&
			typeof (input as { url?: unknown }).url !== 'string';
		const isRequestLike =
			typeof input === 'object' && input !== null && !isUrlLike;
		const reqObj = isRequestLike ? (input as Request) : null;
		const rawUrl =
			typeof input === 'string'
				? input
				: isUrlLike
					? (input as URL).href
					: reqObj
						? reqObj.url
						: String(input);
		const resolved = new URL(rawUrl, this.location.internalUrl.href);
		const rawMethod = init?.method ?? reqObj?.method ?? 'GET';
		const method =
			rawMethod === 'GET' ||
			rawMethod === 'POST' ||
			rawMethod === 'HEAD' ||
			rawMethod === 'PUT' ||
			rawMethod === 'DELETE'
				? rawMethod
				: rawMethod.toUpperCase();

		if (!this.checkCSP({ directive: cspDirective, url: resolved.href })) {
			throw new TypeError(
				`Blocked by virtual CSP (${cspDirective}): ${resolved.href}`,
			);
		}

		const transportFetch =
			this.#network.fetch ??
			(this.#network.holyWisp
				? (u: RequestInfo | URL, i?: RequestInit) =>
						this.#network.holyWisp!.fetch(u, i)
				: this.#network.allowHostNetwork
					? globalThis.fetch.bind(globalThis)
					: null);

		if (!transportFetch) {
			throw new TypeError(
				'Network access disabled for this StompRealm (configure options.network)',
			);
		}

		const controller = new AbortController();
		this.#activeAborts.add(controller);

		const externalSignal = init?.signal;
		const onExternalAbort = () => {
			controller.abort(externalSignal?.reason);
		};
		if (externalSignal) {
			if (externalSignal.aborted) {
				this.#activeAborts.delete(controller);
				controller.abort(externalSignal.reason);
				throw new DOMException('The operation was aborted.', 'AbortError');
			}
			externalSignal.addEventListener('abort', onExternalAbort, { once: true });
		}

		const credentials = init?.credentials ?? reqObj?.credentials;
		const headers = new Headers(init?.headers ?? reqObj?.headers);
		if (credentials !== 'omit' && !headers.has('cookie')) {
			const cookieHeader = this.cookieJar.getCookieHeader(resolved, true);
			if (cookieHeader) {
				headers.set('cookie', cookieHeader);
			}
		}

		const requestId = `req-${this.#nextRequestSeq++}`;
		this.#network.onNetworkEvent?.({
			type: 'requestWillBeSent',
			requestId,
			url: resolved.href,
			method,
			timestamp: Date.now(),
		});

		try {
			const fetchInit: RequestInit = init ? { ...init } : {};
			if (
				init?.body === undefined &&
				reqObj?.body !== undefined &&
				reqObj?.body !== null
			) {
				fetchInit.body = reqObj.body;
			}
			if (credentials !== undefined) fetchInit.credentials = credentials;
			fetchInit.method = method;
			fetchInit.headers = headers;
			fetchInit.signal = controller.signal;
			const response = await transportFetch(resolved.href, fetchInit);

			if (this.#disposed) {
				throw new TypeError('StompRealm has been disposed');
			}

			// Capture Set-Cookie headers into this realm's partitioned cookie jar.
			if (credentials !== 'omit') {
				const setCookies = this.#extractSetCookieHeaders(response.headers);
				for (const sc of setCookies) {
					this.cookieJar.setCookie(sc, resolved, true);
				}
			}

			this.#network.onNetworkEvent?.({
				type: 'responseReceived',
				requestId,
				url: resolved.href,
				status: response.status,
				timestamp: Date.now(),
			});
			this.#network.onNetworkEvent?.({
				type: 'loadingFinished',
				requestId,
				url: resolved.href,
				timestamp: Date.now(),
			});

			return response;
		} catch (error) {
			this.#network.onNetworkEvent?.({
				type: 'loadingFailed',
				requestId,
				url: resolved.href,
				errorText: error instanceof Error ? error.message : String(error),
				timestamp: Date.now(),
			});
			throw error;
		} finally {
			this.#activeAborts.delete(controller);
			if (externalSignal) {
				externalSignal.removeEventListener('abort', onExternalAbort);
			}
		}
	}

	#trackConnection(conn: CloseableConnection): CloseableConnection {
		this.#activeConnections.add(conn);
		const origClose = conn.close.bind(conn);
		conn.close = (...args: unknown[]) => {
			this.#activeConnections.delete(conn);
			return origClose(...(args as [number?, string?]));
		};
		const evTarget = conn as unknown as {
			addEventListener?: (type: string, fn: () => void, opts?: unknown) => void;
			closed?: Promise<unknown>;
		};
		if (typeof evTarget.addEventListener === 'function') {
			try {
				evTarget.addEventListener(
					'close',
					() => this.#activeConnections.delete(conn),
					{ once: true },
				);
			} catch {
				// ignore non-EventTarget connections
			}
		}
		if (evTarget.closed && typeof evTarget.closed.then === 'function') {
			const remove = () => {
				this.#activeConnections.delete(conn);
			};
			evTarget.closed.then(remove, remove);
		}
		return conn;
	}

	/** Creates a tracked WebSocket via the realm's pluggable network config. */
	createWebSocket(
		url: string | URL,
		protocols?: string | string[],
	): CloseableConnection {
		if (this.#disposed) throw new TypeError('StompRealm has been disposed');
		const resolved = new URL(String(url), this.location.internalUrl.href);
		if (!this.checkCSP({ directive: 'connect-src', url: resolved.href })) {
			throw new TypeError(
				`Blocked by virtual CSP (connect-src): ${resolved.href}`,
			);
		}
		if (!this.#network.WebSocket) {
			throw new TypeError(
				'WebSocket is not configured for this StompRealm (set options.network.WebSocket)',
			);
		}
		const ws = new this.#network.WebSocket(resolved.href, protocols);
		return this.#trackConnection(ws);
	}

	/** Creates a tracked WebTransport via the realm's pluggable network config. */
	createWebTransport(
		url: string | URL,
		options?: Record<string, unknown>,
	): CloseableConnection {
		if (this.#disposed) throw new TypeError('StompRealm has been disposed');
		const resolved = new URL(String(url), this.location.internalUrl.href);
		if (!this.checkCSP({ directive: 'connect-src', url: resolved.href })) {
			throw new TypeError(
				`Blocked by virtual CSP (connect-src): ${resolved.href}`,
			);
		}
		if (!this.#network.WebTransport) {
			throw new TypeError(
				'WebTransport is not configured for this StompRealm (set options.network.WebTransport)',
			);
		}
		const wt = new this.#network.WebTransport(resolved.href, options);
		return this.#trackConnection(wt);
	}

	/** Creates a tracked EventSource via the realm's pluggable network config. */
	createEventSource(
		url: string | URL,
		init?: EventSourceInit,
	): CloseableConnection {
		if (this.#disposed) throw new TypeError('StompRealm has been disposed');
		const resolved = new URL(String(url), this.location.internalUrl.href);
		if (!this.checkCSP({ directive: 'connect-src', url: resolved.href })) {
			throw new TypeError(
				`Blocked by virtual CSP (connect-src): ${resolved.href}`,
			);
		}
		if (!this.#network.EventSource) {
			throw new TypeError(
				'EventSource is not configured for this StompRealm (set options.network.EventSource)',
			);
		}
		const es = new this.#network.EventSource(resolved.href, init);
		return this.#trackConnection(es);
	}

	#clampDelay(delay: unknown): number {
		const n = Number(delay);
		return Number.isFinite(n) ? Math.max(0, Math.min(0x7fffffff, n)) : 0;
	}

	setTimeout(
		callback: (...args: unknown[]) => void,
		delay = 0,
		...args: unknown[]
	): number {
		if (typeof callback !== 'function') {
			throw new TypeError('setTimeout callback must be a function');
		}
		if (this.#disposed) return 0;
		const safeDelay = Number.isFinite(delay)
			? Math.min(0x7fffffff, Math.max(0, delay))
			: 0;
		const id = this.#nextTimerId++;
		const handle = globalThis.setTimeout(() => {
			this.#timers.delete(id);
			if (this.#disposed) return;
			try {
				callback(...args);
			} catch (err) {
				this.#reportTimerError('setTimeout', err);
			}
		}, safeDelay);
		this.#timers.set(id, { kind: 'timeout', handle });
		return id;
	}

	clearTimeout(id: number): void {
		const entry = this.#timers.get(id);
		if (!entry) return;
		this.#timers.delete(id);
		if (entry.kind === 'interval') {
			globalThis.clearInterval(entry.handle);
		} else {
			globalThis.clearTimeout(entry.handle);
		}
	}

	setInterval(
		callback: (...args: unknown[]) => void,
		delay = 0,
		...args: unknown[]
	): number {
		if (typeof callback !== 'function') {
			throw new TypeError('setInterval callback must be a function');
		}
		if (this.#disposed) return 0;
		const safeDelay = Number.isFinite(delay)
			? Math.min(0x7fffffff, Math.max(0, delay))
			: 0;
		const id = this.#nextTimerId++;
		const handle = globalThis.setInterval(() => {
			if (this.#disposed) {
				this.clearInterval(id);
				return;
			}
			try {
				callback(...args);
			} catch (err) {
				this.#reportTimerError('setInterval', err);
			}
		}, safeDelay);
		this.#timers.set(id, { kind: 'interval', handle });
		return id;
	}

	clearInterval(id: number): void {
		this.clearTimeout(id);
	}

	queueMicrotask(callback: () => void): void {
		if (this.#disposed) return;
		globalThis.queueMicrotask(() => {
			if (this.#disposed) return;
			try {
				callback();
			} catch (err) {
				this.#reportTimerError('queueMicrotask', err);
			}
		});
	}

	#perfNow(): number {
		return typeof performance !== 'undefined' &&
			typeof performance.now === 'function'
			? performance.now()
			: Date.now();
	}

	#cancelScheduledRafHandles(): void {
		if (
			this.#rafNativeHandle !== null &&
			typeof globalThis.cancelAnimationFrame === 'function'
		) {
			try {
				globalThis.cancelAnimationFrame(this.#rafNativeHandle);
			} catch {
				// Ignore cancel errors.
			}
		}
		this.#rafNativeHandle = null;
		if (this.#rafTimerHandle !== null) {
			globalThis.clearTimeout(this.#rafTimerHandle);
			this.#rafTimerHandle = null;
		}
		if (this.#rafWatchdogHandle !== null) {
			globalThis.clearTimeout(this.#rafWatchdogHandle);
			this.#rafWatchdogHandle = null;
		}
	}

	#armWorkerRafRecoveryProbe(): void {
		if (
			this.#disposed ||
			this.#rafProbeHandle !== null ||
			typeof globalThis.requestAnimationFrame !== 'function'
		) {
			return;
		}
		try {
			this.#rafProbeHandle = globalThis.requestAnimationFrame(() => {
				this.#rafProbeHandle = null;
				if (!this.#disposed) {
					this.#workerRafStalled = false;
				}
			});
		} catch {
			this.#rafProbeHandle = null;
		}
	}

	#flushRafTick(frameTs: number, fromNative: boolean): void {
		if (fromNative) {
			this.#rafNativeHandle = null;
			if (this.#rafWatchdogHandle !== null) {
				globalThis.clearTimeout(this.#rafWatchdogHandle);
				this.#rafWatchdogHandle = null;
			}
		} else {
			this.#rafTimerHandle = null;
		}
		if (this.#disposed) {
			this.#rafs.clear();
			return;
		}
		const ts =
			typeof frameTs === 'number' && Number.isFinite(frameTs)
				? frameTs
				: this.#perfNow();
		this.#nextRafDeadlineMs = this.#perfNow() + 1000 / 60;
		const rafs = this.#rafs;
		const batch = new Array<(timestamp: number) => void>(rafs.size);
		let batchIdx = 0;
		for (const cb of rafs.values()) {
			batch[batchIdx++] = cb;
		}
		rafs.clear();
		for (let i = 0; i < batch.length; i++) {
			if (this.#disposed) break;
			try {
				batch[i](ts);
			} catch {
				// Isolate guest rAF exceptions from host event loop.
			}
		}
	}

	#scheduleRafTick(): void {
		if (
			this.#disposed ||
			this.#rafs.size === 0 ||
			this.#rafNativeHandle !== null ||
			this.#rafTimerHandle !== null
		) {
			return;
		}
		const hasNativeRaf = typeof globalThis.requestAnimationFrame === 'function';
		if (typeof window !== 'undefined' && hasNativeRaf) {
			this.#rafNativeHandle = globalThis.requestAnimationFrame((ts) =>
				this.#flushRafTick(ts, true),
			);
			return;
		}
		// In Chromium Web Workers, DedicatedWorkerGlobalScope.requestAnimationFrame
		// provides true display-rate vsync (60/120/144Hz) for OffscreenCanvas games,
		// but WorkerAnimationFrameProvider can stall after long synchronous scripts
		// (e.g. YouTube's desktop_polymer.js). Race native Worker rAF against a
		// 50ms watchdog: if native rAF stalls, switch immediately to a
		// deadline-paced 60 Hz timer and arm a passive recovery probe.
		if (hasNativeRaf && !this.#workerRafStalled) {
			this.#rafNativeHandle = globalThis.requestAnimationFrame((ts) =>
				this.#flushRafTick(ts, true),
			);
			this.#rafWatchdogHandle = globalThis.setTimeout(() => {
				this.#rafWatchdogHandle = null;
				if (this.#disposed) return;
				if (
					this.#rafNativeHandle !== null &&
					typeof globalThis.cancelAnimationFrame === 'function'
				) {
					try {
						globalThis.cancelAnimationFrame(this.#rafNativeHandle);
					} catch {
						// Ignore cancel errors.
					}
				}
				this.#rafNativeHandle = null;
				this.#workerRafStalled = true;
				this.#armWorkerRafRecoveryProbe();
				this.#flushRafTick(this.#perfNow(), false);
			}, 50);
			return;
		}
		const now = this.#perfNow();
		const remaining =
			this.#nextRafDeadlineMs > 0 ? this.#nextRafDeadlineMs - now : 0;
		const delay = remaining > 0 ? Math.min(17, Math.round(remaining)) : 0;
		this.#rafTimerHandle = globalThis.setTimeout(
			() => this.#flushRafTick(this.#perfNow(), false),
			delay,
		);
	}

	requestAnimationFrame(callback: (timestamp: number) => void): number {
		if (this.#disposed || typeof callback !== 'function') return 0;
		const id = this.#nextRafId++;
		this.#rafs.set(id, callback);
		this.#scheduleRafTick();
		return id;
	}

	cancelAnimationFrame(id: number): void {
		if (!this.#rafs.delete(id)) return;
		if (this.#rafs.size === 0) {
			this.#cancelScheduledRafHandles();
		}
	}

	/** Returns live environment metrics for CDP inspection and leak tests. */
	stats(): RealmEnvironmentStats {
		return {
			disposed: this.#disposed,
			origin: this.origin,
			href: this.location.href,
			activeTimers: this.#timers.size,
			activeAnimationFrames: this.#rafs.size,
			activeAborts: this.#activeAborts.size,
			activeConnections: this.#activeConnections.size,
			cookieCount: this.cookieJar.size,
			localStorageKeys: this.localStorage.length,
			sessionStorageKeys: this.sessionStorage.length,
		};
	}

	/**
	 * Deterministic teardown: cancels all timers and rAF callbacks, aborts all
	 * in-flight fetches, closes tracked network sockets, and prevents queued
	 * microtasks from firing.
	 */
	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;

		for (const entry of this.#timers.values()) {
			if (entry.kind === 'interval') {
				globalThis.clearInterval(entry.handle);
			} else {
				globalThis.clearTimeout(entry.handle);
			}
		}
		this.#timers.clear();

		this.#cancelScheduledRafHandles();
		if (
			this.#rafProbeHandle !== null &&
			typeof globalThis.cancelAnimationFrame === 'function'
		) {
			try {
				globalThis.cancelAnimationFrame(this.#rafProbeHandle);
			} catch {
				// Ignore cancel errors.
			}
		}
		this.#rafProbeHandle = null;
		this.#rafs.clear();

		for (const controller of this.#activeAborts) {
			try {
				controller.abort(new DOMException('StompRealm disposed', 'AbortError'));
			} catch {
				// Ignore abort listener errors during teardown.
			}
		}
		this.#activeAborts.clear();

		for (const conn of this.#activeConnections) {
			try {
				conn.close(1000, 'StompRealm disposed');
			} catch {
				// Ignore connection teardown errors.
			}
		}
		this.#activeConnections.clear();
	}

	#buildCSPChecker(config?: VirtualCSPConfig): VirtualCSPChecker | null {
		if (!config) return null;
		if (typeof config === 'function') return config;

		const directives =
			typeof config === 'string' ? parseCSPHeader(config) : config.directives;

		const getDirective = (name: string): string[] | undefined =>
			Object.prototype.hasOwnProperty.call(directives, name)
				? directives[name]
				: undefined;

		return (req: CSPCheckRequest): boolean => {
			let effectiveSources: string[] | undefined;
			const chain = Object.prototype.hasOwnProperty.call(
				FALLBACK,
				req.directive,
			)
				? FALLBACK[req.directive]
				: undefined;
			if (chain) {
				for (let i = 0; i < chain.length; i++) {
					const found = getDirective(chain[i]);
					if (found) {
						effectiveSources = found;
						break;
					}
				}
			} else {
				effectiveSources =
					getDirective(req.directive) ?? getDirective('default-src');
			}
			if (!effectiveSources) return true;

			const selfUrl = this.location.internalUrl;
			let resolvedUrl: URL | null = null;
			if (req.url) {
				try {
					resolvedUrl = new URL(req.url, selfUrl);
				} catch {
					return false;
				}
			}
			if (
				req.directive === 'script-src' ||
				req.directive === 'script-src-elem' ||
				req.directive === 'script-src-attr' ||
				req.directive === 'style-src' ||
				req.directive === 'style-src-elem' ||
				req.directive === 'style-src-attr'
			) {
				const item: CodeItem = {
					url: resolvedUrl,
					text: req.text ?? null,
					nonce: req.nonce ?? null,
					integrity: req.integrity ?? null,
					self: selfUrl,
					wasm: req.wasm,
				};
				return codeAllows(effectiveSources, req.directive, item);
			}

			if (!resolvedUrl) return true;
			return sourcesMatch(effectiveSources, resolvedUrl, selfUrl);
		};
	}

	#extractSetCookieHeaders(headers: Headers): string[] {
		const withGetSetCookie = headers as Headers & {
			getSetCookie?: () => string[];
		};
		if (typeof withGetSetCookie.getSetCookie === 'function') {
			return withGetSetCookie.getSetCookie();
		}
		const single = headers.get('set-cookie');
		return single ? [single] : [];
	}
}
