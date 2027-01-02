// Lightweight in-memory RFC-6265 cookie jar for direct frames.
// Avoids SW IPC, BroadcastChannel, and sync-cookie spinning while keeping
// per-origin and domain-scoped cookies coherent across ad and embed frames.

interface StoredCookie {
	name: string;
	value: string;
	domain: string;
	hostOnly: boolean;
	path: string;
	secure: boolean;
	httpOnly: boolean;
	expires: number; // ms epoch, Infinity for session cookie
}

function isSignedInt(value: string): boolean {
	const len = value.length;
	if (len === 0) return false;
	let i = 0;
	if (value.charCodeAt(0) === 45) {
		if (len === 1) return false;
		i = 1;
	}
	for (; i < len; i++) {
		const c = value.charCodeAt(i);
		if (c < 48 || c > 57) return false;
	}
	return true;
}

const COOKIE_DATE_CACHE_MAX = 256;
const COOKIE_DATE_CACHE = new Map<string, number>();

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

function parseCookieDateCached(raw: string): number {
	if (!isExplicitUtcDate(raw)) return Date.parse(raw);
	const hit = COOKIE_DATE_CACHE.get(raw);
	if (hit !== undefined) return hit;
	const parsed = Date.parse(raw);
	if (COOKIE_DATE_CACHE.size >= COOKIE_DATE_CACHE_MAX) {
		const oldest = COOKIE_DATE_CACHE.keys().next().value;
		if (oldest !== undefined) COOKIE_DATE_CACHE.delete(oldest);
	}
	COOKIE_DATE_CACHE.set(raw, parsed);
	return parsed;
}

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function isIpHost(host: string): boolean {
	if (host.includes(':')) return true;
	const len = host.length;
	if (len < 7 || len > 15) return false;
	const c0 = host.charCodeAt(0);
	return c0 >= 48 && c0 <= 57 && IPV4_RE.test(host);
}

function defaultPath(pathname: string): string {
	if (!pathname || !pathname.startsWith('/')) return '/';
	const slash = pathname.lastIndexOf('/');
	return slash <= 0 ? '/' : pathname.slice(0, slash);
}

function pathMatches(reqPath: string, cookiePath: string): boolean {
	if (reqPath === cookiePath) return true;
	if (!reqPath.startsWith(cookiePath)) return false;
	return cookiePath.endsWith('/') || reqPath[cookiePath.length] === '/';
}

export class DirectCookieJar {
	// Keyed by normalized domain -> Map<`${name}\0${path}`, StoredCookie>
	private domains = new Map<string, Map<string, StoredCookie>>();

	setFromHeader(url: URL, rawHeader: string, fromScript = false): void {
		const rawLen = rawHeader.length;
		let segEnd = rawHeader.indexOf(';');
		if (segEnd === -1) segEnd = rawLen;
		let fs = 0;
		let fe = segEnd;
		let wc: number;
		while (fs < fe && ((wc = rawHeader.charCodeAt(fs)) === 32 || wc === 9))
			fs++;
		while (fe > fs && ((wc = rawHeader.charCodeAt(fe - 1)) === 32 || wc === 9))
			fe--;
		if (fs >= fe) return;
		const eq = rawHeader.indexOf('=', fs);
		if (eq <= fs || eq >= fe) return;
		let ne = eq;
		while (ne > fs && ((wc = rawHeader.charCodeAt(ne - 1)) === 32 || wc === 9))
			ne--;
		if (ne <= fs) return;
		let vs = eq + 1;
		while (vs < fe && ((wc = rawHeader.charCodeAt(vs)) === 32 || wc === 9))
			vs++;
		const name = rawHeader.slice(fs, ne);
		const value = vs < fe ? rawHeader.slice(vs, fe) : '';

		// WHATWG URL.hostname is already lowercase.
		const host = url.hostname;
		let domain = host;
		let hostOnly = true;
		let hasDomainAttr = false;
		let path = defaultPath(url.pathname);
		let secure = false;
		let httpOnly = false;
		let expires = Number.POSITIVE_INFINITY;
		let now = -1;

		let pos = segEnd + 1;
		while (pos < rawLen) {
			let nextEnd = rawHeader.indexOf(';', pos);
			if (nextEnd === -1) nextEnd = rawLen;
			let gs = pos;
			let ge = nextEnd;
			pos = nextEnd + 1;
			while (gs < ge && ((wc = rawHeader.charCodeAt(gs)) === 32 || wc === 9))
				gs++;
			while (
				ge > gs &&
				((wc = rawHeader.charCodeAt(ge - 1)) === 32 || wc === 9)
			)
				ge--;
			if (gs >= ge) continue;
			const seg = rawHeader.slice(gs, ge);
			const sep = seg.indexOf('=');
			let s = 0;
			let e = sep < 0 ? seg.length : sep;
			let nonAscii = false;
			while (s < e) {
				const c = seg.charCodeAt(s);
				if (c === 32 || (c >= 9 && c <= 13)) s++;
				else {
					if (c >= 128) nonAscii = true;
					break;
				}
			}
			while (e > s) {
				const c = seg.charCodeAt(e - 1);
				if (c === 32 || (c >= 9 && c <= 13)) e--;
				else {
					if (c >= 128) nonAscii = true;
					break;
				}
			}
			let attrKind = 0;
			if (nonAscii) {
				const attr = (sep < 0 ? seg : seg.slice(0, sep)).trim().toLowerCase();
				if (attr === 'domain') attrKind = 1;
				else if (attr === 'path') attrKind = 2;
				else if (attr === 'secure') attrKind = 3;
				else if (attr === 'httponly') attrKind = 4;
				else if (attr === 'max-age') attrKind = 5;
				else if (attr === 'expires') attrKind = 6;
			} else {
				const span = e - s;
				if (span === 6) {
					const c0 = seg.charCodeAt(s) | 32;
					if (
						c0 === 100 &&
						(seg.charCodeAt(s + 1) | 32) === 111 &&
						(seg.charCodeAt(s + 2) | 32) === 109 &&
						(seg.charCodeAt(s + 3) | 32) === 97 &&
						(seg.charCodeAt(s + 4) | 32) === 105 &&
						(seg.charCodeAt(s + 5) | 32) === 110
					)
						attrKind = 1;
					else if (
						c0 === 115 &&
						(seg.charCodeAt(s + 1) | 32) === 101 &&
						(seg.charCodeAt(s + 2) | 32) === 99 &&
						(seg.charCodeAt(s + 3) | 32) === 117 &&
						(seg.charCodeAt(s + 4) | 32) === 114 &&
						(seg.charCodeAt(s + 5) | 32) === 101
					)
						attrKind = 3;
				} else if (span === 4) {
					if (
						(seg.charCodeAt(s) | 32) === 112 &&
						(seg.charCodeAt(s + 1) | 32) === 97 &&
						(seg.charCodeAt(s + 2) | 32) === 116 &&
						(seg.charCodeAt(s + 3) | 32) === 104
					)
						attrKind = 2;
				} else if (span === 8) {
					if (
						(seg.charCodeAt(s) | 32) === 104 &&
						(seg.charCodeAt(s + 1) | 32) === 116 &&
						(seg.charCodeAt(s + 2) | 32) === 116 &&
						(seg.charCodeAt(s + 3) | 32) === 112 &&
						(seg.charCodeAt(s + 4) | 32) === 111 &&
						(seg.charCodeAt(s + 5) | 32) === 110 &&
						(seg.charCodeAt(s + 6) | 32) === 108 &&
						(seg.charCodeAt(s + 7) | 32) === 121
					)
						attrKind = 4;
				} else if (span === 7) {
					const c0 = seg.charCodeAt(s) | 32;
					if (
						c0 === 109 &&
						(seg.charCodeAt(s + 1) | 32) === 97 &&
						(seg.charCodeAt(s + 2) | 32) === 120 &&
						seg.charCodeAt(s + 3) === 45 &&
						(seg.charCodeAt(s + 4) | 32) === 97 &&
						(seg.charCodeAt(s + 5) | 32) === 103 &&
						(seg.charCodeAt(s + 6) | 32) === 101
					)
						attrKind = 5;
					else if (
						c0 === 101 &&
						(seg.charCodeAt(s + 1) | 32) === 120 &&
						(seg.charCodeAt(s + 2) | 32) === 112 &&
						(seg.charCodeAt(s + 3) | 32) === 105 &&
						(seg.charCodeAt(s + 4) | 32) === 114 &&
						(seg.charCodeAt(s + 5) | 32) === 101 &&
						(seg.charCodeAt(s + 6) | 32) === 115
					)
						attrKind = 6;
				}
			}
			const attrVal = sep < 0 ? '' : seg.slice(sep + 1).trim();

			if (attrKind === 1 && attrVal) {
				let start = 0;
				while (start < attrVal.length && attrVal.charCodeAt(start) === 46)
					start++;
				const d = (start === 0 ? attrVal : attrVal.slice(start)).toLowerCase();
				if (!d) continue;
				hasDomainAttr = true;
				if (host === d) {
					domain = d;
					hostOnly = isIpHost(host);
				} else if (
					!isIpHost(host) &&
					d.includes('.') &&
					host.length > d.length &&
					host.charCodeAt(host.length - d.length - 1) === 46 &&
					host.endsWith(d)
				) {
					domain = d;
					hostOnly = false;
				} else {
					return; // reject invalid domain attribute
				}
			} else if (attrKind === 2 && attrVal.startsWith('/')) {
				path = attrVal;
			} else if (attrKind === 3) {
				secure = true;
			} else if (attrKind === 4) {
				httpOnly = true;
			} else if (attrKind === 5) {
				if (isSignedInt(attrVal)) {
					const secs = Number(attrVal);
					if (secs <= 0) {
						expires = 0;
					} else {
						if (now < 0) now = Date.now();
						expires = now + secs * 1000;
					}
				}
			} else if (attrKind === 6 && expires === Number.POSITIVE_INFINITY) {
				const parsed = parseCookieDateCached(attrVal);
				if (!Number.isNaN(parsed)) expires = parsed;
			}
		}

		// RFC 6265bis cookie prefix constraints (case-sensitive prefix match).
		if (name.startsWith('__Secure-')) {
			if (!secure || url.protocol !== 'https:') return;
		} else if (name.startsWith('__Host-')) {
			if (!secure || url.protocol !== 'https:' || hasDomainAttr || path !== '/')
				return;
		}

		if (fromScript && httpOnly) return;
		if (secure && url.protocol !== 'https:') return;

		let bucket = this.domains.get(domain);
		const key = `${name}\0${path}`;
		// Protect existing HttpOnly cookies from being overwritten or deleted by script.
		const existing = bucket?.get(key);
		if (fromScript && existing?.httpOnly) return;
		// RFC 6265bis (leave secure cookies alone): plain http cannot overwrite or delete a Secure cookie.
		if (existing?.secure && url.protocol !== 'https:') return;

		if (expires !== Number.POSITIVE_INFINITY) {
			if (now < 0) now = Date.now();
			if (expires <= now) {
				bucket?.delete(key);
				return;
			}
		}
		if (!bucket) {
			bucket = new Map();
			this.domains.set(domain, bucket);
		}
		const entry: StoredCookie = {
			name,
			value,
			domain,
			hostOnly,
			path,
			secure,
			httpOnly,
			expires,
		};
		if (existing) {
			bucket.set(key, entry);
			return;
		}
		bucket.set(key, entry);
		// Keep each domain bucket sorted by descending path length on insert.
		let prevLen = Number.POSITIVE_INFINITY;
		let ordered = true;
		for (const c of bucket.values()) {
			if (c.path.length > prevLen) {
				ordered = false;
				break;
			}
			prevLen = c.path.length;
		}
		if (!ordered) {
			const sorted: Array<[string, StoredCookie]> = new Array(bucket.size);
			let si = 0;
			for (const entry of bucket.entries()) sorted[si++] = entry;
			sorted.sort((a, b) => b[1].path.length - a[1].path.length);
			bucket.clear();
			for (let i = 0; i < sorted.length; i++) {
				bucket.set(sorted[i][0], sorted[i][1]);
			}
		}
	}

	getHeader(url: URL, forScript = false): string {
		if (this.domains.size === 0) return '';
		const host = url.hostname;
		const reqPath = url.pathname || '/';
		const isSecure = url.protocol === 'https:';
		let now = -1;
		let out = '';
		let matched: StoredCookie[] | null = null;
		let lastPathLen = Number.POSITIVE_INFINITY;
		let needsSort = false;

		// Walk host and its parent domain suffixes
		let candidate = host;
		for (;;) {
			const bucket = this.domains.get(candidate);
			if (bucket) {
				const isExactHost = candidate === host;
				for (const [k, c] of bucket) {
					if (c.expires !== Number.POSITIVE_INFINITY) {
						if (now < 0) now = Date.now();
						if (c.expires <= now) {
							bucket.delete(k);
							continue;
						}
					}
					if (forScript && c.httpOnly) continue;
					if (c.secure && !isSecure) continue;
					if (!isExactHost && c.hostOnly) continue;
					if (!pathMatches(reqPath, c.path)) continue;
					if (!needsSort && c.path.length > lastPathLen) {
						needsSort = true;
						matched = [];
						// Rare out-of-order path across domain buckets: backfill earlier matches once.
						let c2 = host;
						for (;;) {
							const b2 = this.domains.get(c2);
							if (b2) {
								const isExact2 = c2 === host;
								for (const item of b2.values()) {
									if (item === c) break;
									if (item.expires !== Number.POSITIVE_INFINITY) {
										if (now < 0) now = Date.now();
										if (item.expires <= now) continue;
									}
									if (forScript && item.httpOnly) continue;
									if (item.secure && !isSecure) continue;
									if (!isExact2 && item.hostOnly) continue;
									if (!pathMatches(reqPath, item.path)) continue;
									matched.push(item);
								}
							}
							if (c2 === candidate) break;
							const d2 = c2.indexOf('.');
							if (d2 < 0) break;
							c2 = c2.slice(d2 + 1);
						}
					}
					lastPathLen = c.path.length;
					if (matched) {
						matched.push(c);
					} else {
						out = out ? `${out}; ${c.name}=${c.value}` : `${c.name}=${c.value}`;
					}
				}
			}
			const dot = candidate.indexOf('.');
			if (dot < 0) break;
			candidate = candidate.slice(dot + 1);
		}

		if (!matched) return out;
		if (matched.length > 1) {
			let sorted = true;
			for (let i = 1; i < matched.length; i++) {
				if (matched[i].path.length > matched[i - 1].path.length) {
					sorted = false;
					break;
				}
			}
			if (!sorted) matched.sort((a, b) => b.path.length - a.path.length);
		}
		let sortedOut = `${matched[0].name}=${matched[0].value}`;
		for (let i = 1; i < matched.length; i++) {
			const c = matched[i];
			sortedOut += `; ${c.name}=${c.value}`;
		}
		return sortedOut;
	}

	clear(): void {
		this.domains.clear();
	}
}
