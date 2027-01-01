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

const MAX_AGE_RE = /^-?\d+$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function isIpHost(host: string): boolean {
	return host.includes(':') || IPV4_RE.test(host);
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
		const parts = rawHeader.split(';');
		const first = parts[0]?.trim();
		if (!first) return;
		const eq = first.indexOf('=');
		if (eq <= 0) return;

		const name = first.slice(0, eq).trim();
		const value = first.slice(eq + 1).trim();
		if (!name) return;

		const host = url.hostname.toLowerCase();
		let domain = host;
		let hostOnly = true;
		let hasDomainAttr = false;
		let path = defaultPath(url.pathname);
		let secure = false;
		let httpOnly = false;
		let expires = Number.POSITIVE_INFINITY;

		for (let i = 1; i < parts.length; i++) {
			const seg = parts[i]?.trim();
			if (!seg) continue;
			const sep = seg.indexOf('=');
			const attr = (sep < 0 ? seg : seg.slice(0, sep)).trim().toLowerCase();
			const attrVal = sep < 0 ? '' : seg.slice(sep + 1).trim();

			if (attr === 'domain' && attrVal) {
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
					host.endsWith('.' + d)
				) {
					domain = d;
					hostOnly = false;
				} else {
					return; // reject invalid domain attribute
				}
			} else if (attr === 'path' && attrVal.startsWith('/')) {
				path = attrVal;
			} else if (attr === 'secure') {
				secure = true;
			} else if (attr === 'httponly') {
				httpOnly = true;
			} else if (attr === 'max-age') {
				if (MAX_AGE_RE.test(attrVal)) {
					const secs = Number(attrVal);
					expires = secs <= 0 ? 0 : Date.now() + secs * 1000;
				}
			} else if (attr === 'expires' && expires === Number.POSITIVE_INFINITY) {
				const parsed = Date.parse(attrVal);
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

		if (expires <= Date.now()) {
			bucket?.delete(key);
			return;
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
			const sorted = Array.from(bucket.entries()).sort(
				(a, b) => b[1].path.length - a[1].path.length,
			);
			bucket.clear();
			for (let i = 0; i < sorted.length; i++) {
				bucket.set(sorted[i][0], sorted[i][1]);
			}
		}
	}

	getHeader(url: URL, forScript = false): string {
		const host = url.hostname.toLowerCase();
		const reqPath = url.pathname || '/';
		const isSecure = url.protocol === 'https:';
		const now = Date.now();
		let matched: StoredCookie[] | null = null;
		let firstBucketOut = '';
		let firstBucketCount = 0;
		let lastPathLen = Number.POSITIVE_INFINITY;
		let needsSort = false;
		let bucketsHit = 0;

		// Walk host and its parent domain suffixes
		let candidate = host;
		for (;;) {
			const bucket = this.domains.get(candidate);
			if (bucket) {
				const isExactHost = candidate === host;
				let hitInBucket = false;
				for (const c of bucket.values()) {
					if (c.expires <= now) {
						bucket.delete(`${c.name}\0${c.path}`);
						continue;
					}
					if (forScript && c.httpOnly) continue;
					if (c.secure && !isSecure) continue;
					if (!isExactHost && c.hostOnly) continue;
					if (!pathMatches(reqPath, c.path)) continue;
					if (!hitInBucket) {
						hitInBucket = true;
						bucketsHit++;
					}
					if (c.path.length > lastPathLen) needsSort = true;
					lastPathLen = c.path.length;
					if (bucketsHit === 1 && !matched) {
						firstBucketOut =
							firstBucketCount === 0
								? `${c.name}=${c.value}`
								: `${firstBucketOut}; ${c.name}=${c.value}`;
						firstBucketCount++;
					} else {
						if (!matched) {
							matched = [];
							// Backfill matches from the first bucket when a second domain bucket matches.
							let c2 = host;
							while (c2 !== candidate) {
								const b2 = this.domains.get(c2);
								if (b2) {
									const isExact2 = c2 === host;
									for (const item of b2.values()) {
										if (
											item.expires > now &&
											!(forScript && item.httpOnly) &&
											!(item.secure && !isSecure) &&
											(isExact2 || !item.hostOnly) &&
											pathMatches(reqPath, item.path)
										) {
											matched.push(item);
										}
									}
								}
								const d2 = c2.indexOf('.');
								if (d2 < 0) break;
								c2 = c2.slice(d2 + 1);
							}
						}
						matched.push(c);
					}
				}
			}
			const dot = candidate.indexOf('.');
			if (dot < 0) break;
			candidate = candidate.slice(dot + 1);
		}

		if (!matched) return firstBucketOut;
		if (needsSort) {
			matched.sort((a, b) => b.path.length - a.path.length);
		}
		if (matched.length === 0) return '';
		let out = `${matched[0].name}=${matched[0].value}`;
		for (let i = 1; i < matched.length; i++) {
			out += `; ${matched[i].name}=${matched[i].value}`;
		}
		return out;
	}

	clear(): void {
		this.domains.clear();
	}
}
