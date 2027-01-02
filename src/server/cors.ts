// The browser's CORS protocol, applied by the service worker to the real
// origins. Every proxied site shares the proxy's one real origin, so to the
// browser every proxied request is same-origin: it never preflights, never
// checks Access-Control-Allow-Origin and hands the page every response whole.
// The worker knows the request's mode, credentials mode and real initiator,
// so it does what the browser would have done between the real origins
// (https://fetch.spec.whatwg.org/#http-cors-protocol), the way Chrome does it.

/** CORS-safelisted methods: never preflighted */
const isSimpleMethod = (m: string) =>
	m === 'GET' || m === 'HEAD' || m === 'POST';

/** CORS-safelisted response header names: what a cors response always exposes */
const isSafelistedResponse = (name: string): boolean =>
	name === 'cache-control' ||
	name === 'content-language' ||
	name === 'content-length' ||
	name === 'content-type' ||
	name === 'expires' ||
	name === 'last-modified' ||
	name === 'pragma';

const isAsciiDigits = (value: string): boolean => {
	const len = value.length;
	if (len === 0) return false;
	for (let i = 0; i < len; i++) {
		const c = value.charCodeAt(i);
		if (c < 48 || c > 57) return false;
	}
	return true;
};

const LANG_VALUE_RE = /^[0-9A-Za-z *,\-.;=]*$/;

// bytes no safelisted request header value may hold
// (https://fetch.spec.whatwg.org/#cors-unsafe-request-header-byte)
// eslint-disable-next-line no-control-regex
const UNSAFE_BYTES = /[\x00-\x08\x0a-\x1f"():<>?@[\\\]{}\x7f]/;

/**
 * Whether one request header is CORS-safelisted
 * (https://fetch.spec.whatwg.org/#cors-safelisted-request-header)
 */
function safelisted(name: string, value: string): boolean {
	if (value.length > 128) return false;
	switch (name) {
		case 'accept':
			return !UNSAFE_BYTES.test(value);
		case 'accept-language':
		case 'content-language':
			return LANG_VALUE_RE.test(value);
		case 'content-type': {
			if (UNSAFE_BYTES.test(value)) return false;
			const semi = value.indexOf(';');
			const raw = semi === -1 ? value : value.slice(0, semi);
			if (
				raw === 'application/x-www-form-urlencoded' ||
				raw === 'multipart/form-data' ||
				raw === 'text/plain'
			) {
				return true;
			}
			let s = 0;
			let e = raw.length;
			let nonAscii = false;
			while (s < e) {
				const c = raw.charCodeAt(s);
				if (c === 32 || (c >= 9 && c <= 13)) s++;
				else {
					if (c >= 128) nonAscii = true;
					break;
				}
			}
			while (e > s) {
				const c = raw.charCodeAt(e - 1);
				if (c === 32 || (c >= 9 && c <= 13)) e--;
				else {
					if (c >= 128) nonAscii = true;
					break;
				}
			}
			const span = e - s;
			if (!nonAscii && span !== 10 && span !== 19 && span !== 33) {
				return false;
			}
			const essence = (s === 0 && e === raw.length ? raw : raw.slice(s, e))
				.trim()
				.toLowerCase();
			return (
				essence === 'application/x-www-form-urlencoded' ||
				essence === 'multipart/form-data' ||
				essence === 'text/plain'
			);
		}
		case 'range': {
			if (!value.startsWith('bytes=')) return false;
			const len = value.length;
			let pos = 6;
			let startVal = 0;
			let startDigits = 0;
			while (pos < len) {
				const c = value.charCodeAt(pos);
				if (c < 48 || c > 57) break;
				startVal = startVal * 10 + (c - 48);
				startDigits++;
				pos++;
			}
			if (startDigits === 0 || pos >= len || value.charCodeAt(pos) !== 45)
				return false;
			pos++;
			if (pos === len) return true;
			let endVal = 0;
			let endDigits = 0;
			while (pos < len) {
				const c = value.charCodeAt(pos);
				if (c < 48 || c > 57) return false;
				endVal = endVal * 10 + (c - 48);
				endDigits++;
				pos++;
			}
			if (startDigits > 15 || endDigits > 15) {
				let s0 = 6;
				const sEnd = 6 + startDigits;
				while (s0 < sEnd && value.charCodeAt(s0) === 48) s0++;
				let e0 = sEnd + 1;
				while (e0 < len && value.charCodeAt(e0) === 48) e0++;
				const sLen = sEnd - s0;
				const eLen = len - e0;
				if (eLen !== sLen) return eLen > sLen;
				for (let k = 0; k < sLen; k++) {
					const dc = value.charCodeAt(e0 + k) - value.charCodeAt(s0 + k);
					if (dc !== 0) return dc > 0;
				}
				return true;
			}
			return endVal >= startVal;
		}
		default:
			return false;
	}
}

/**
 * The page's request headers that are not CORS-safelisted, lowercase and
 * sorted (the Access-Control-Request-Headers of a preflight); `ignore` names
 * headers that are not the page's (the proxy's own, the browser's)
 */
export function unsafeHeaderNames(
	headers: Headers,
	ignore: (name: string) => boolean,
): string[] {
	let unsafe: string[] | null = null;
	let safelistedLength = 0;
	for (const [name, value] of headers) {
		if (ignore(name)) continue;
		if (safelisted(name, value)) safelistedLength += value.length;
		else (unsafe ??= []).push(name);
	}
	// past 1024 bytes of safelisted values, each of them needs the preflight
	if (safelistedLength > 1024) {
		const all: string[] = [];
		for (const [name] of headers) {
			if (!ignore(name)) all.push(name);
		}
		if (all.length > 1) {
			let sorted = true;
			for (let i = 1; i < all.length; i++) {
				if (all[i] < all[i - 1]) {
					sorted = false;
					break;
				}
			}
			if (!sorted) all.sort();
		}
		return all;
	}
	if (!unsafe) return [];
	if (unsafe.length > 1) {
		let sorted = true;
		for (let i = 1; i < unsafe.length; i++) {
			if (unsafe[i] < unsafe[i - 1]) {
				sorted = false;
				break;
			}
		}
		if (!sorted) unsafe.sort();
	}
	return unsafe;
}

/** whether a request needs a preflight before it is sent */
export function needsPreflight(method: string, unsafe: string[]): boolean {
	return !isSimpleMethod(method) || unsafe.length > 0;
}

/**
 * The CORS check (https://fetch.spec.whatwg.org/#cors-check): whether a
 * response of another origin lets `origin` read it. A request with
 * credentials needs its own origin named and Allow-Credentials true; `*` is
 * not taken there. More than one value is no value
 */
export function corsCheck(
	headers: Headers,
	origin: string,
	credentials: boolean,
): boolean {
	const allowOrigin = headers.get('access-control-allow-origin');
	if (allowOrigin === null) return false;
	if (allowOrigin === '*' && !credentials) return true;
	if (allowOrigin !== origin) return false;
	if (!credentials) return true;
	return headers.get('access-control-allow-credentials') === 'true';
}

/** an HTTP token (https://httpwg.org/specs/rfc9110.html#tokens) */
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const EMPTY_STRINGS: string[] = [];

/** a comma list header as its trimmed, non-empty items */
function list(value: string | null): string[] {
	if (!value) return EMPTY_STRINGS;
	let comma = value.indexOf(',');
	if (comma === -1) {
		const t = value.trim();
		return t ? [t] : EMPTY_STRINGS;
	}
	const out: string[] = [];
	let start = 0;
	for (;;) {
		const item = (
			comma === -1 ? value.slice(start) : value.slice(start, comma)
		).trim();
		if (item !== '') out.push(item);
		if (comma === -1) break;
		start = comma + 1;
		comma = value.indexOf(',', start);
	}
	return out;
}

/**
 * The headers of a cors response the page may read: the safelisted ones and
 * those Access-Control-Expose-Headers names (`*`, without credentials,
 * exposes all). Set-Cookie never reaches a page
 */
const WS_CHAR_RE = /\s/;
const isWsAt = (s: string, i: number): boolean => {
	const c = s.charCodeAt(i);
	return c === 32 || (c >= 9 && c <= 13) || (c >= 127 && WS_CHAR_RE.test(s[i]));
};

export function exposedHeaders(
	headers: Headers,
	credentials: boolean,
): Headers {
	const raw = headers.get('access-control-expose-headers');
	let all = false;
	let e0 = '';
	let e1 = '';
	let e2 = '';
	let eCount = 0;
	let expose: Set<string> | null = null;
	if (raw) {
		const rLen = raw.length;
		let start = 0;
		while (start < rLen) {
			const comma = raw.indexOf(',', start);
			let a = start;
			let b = comma === -1 ? rLen : comma;
			while (a < b && isWsAt(raw, a)) a++;
			while (b > a && isWsAt(raw, b - 1)) b--;
			if (a < b) {
				if (!credentials && b - a === 1 && raw.charCodeAt(a) === 42) {
					all = true;
					break;
				}
				const lower = raw.slice(a, b).toLowerCase();
				if (expose !== null) {
					expose.add(lower);
				} else if (eCount === 0) {
					e0 = lower;
					eCount = 1;
				} else if (eCount === 1) {
					if (lower !== e0) {
						e1 = lower;
						eCount = 2;
					}
				} else if (eCount === 2) {
					if (lower !== e0 && lower !== e1) {
						e2 = lower;
						eCount = 3;
					}
				} else if (lower !== e0 && lower !== e1 && lower !== e2) {
					expose = new Set([e0, e1, e2, lower]);
				}
			}
			if (comma === -1) break;
			start = comma + 1;
		}
	}
	const result = new Headers();
	for (const [name, value] of headers) {
		if (name === 'set-cookie' || name === 'set-cookie2') continue;
		if (
			all ||
			isSafelistedResponse(name) ||
			(expose !== null
				? expose.has(name)
				: eCount > 0 &&
					(name === e0 ||
						(eCount > 1 && (name === e1 || (eCount > 2 && name === e2)))))
		)
			result.append(name, value);
	}
	return result;
}

/**
 * Only the CORS-safelisted headers of a response, whatever
 * Access-Control-Expose-Headers says: a background fetch's record of
 * another origin from Chrome 157 on (measured, `*` and named headers alike)
 */
export function safelistedHeaders(headers: Headers): [string, string][] {
	const out: [string, string][] = [];
	for (const [name, value] of headers)
		if (isSafelistedResponse(name)) out.push([name, value]);
	return out;
}

/**
 * Whether a resource's Timing-Allow-Origin lets `origin` see its timing
 * (https://w3c.github.io/resource-timing/#sec-timing-allow-origin)
 */
export function timingAllowed(headers: Headers, origin: string): boolean {
	const raw = headers.get('timing-allow-origin');
	if (!raw) return false;
	if (raw === '*' || raw === origin) return true;
	let start = 0;
	for (;;) {
		const comma = raw.indexOf(',', start);
		const item = (
			comma === -1 ? raw.slice(start) : raw.slice(start, comma)
		).trim();
		if (item !== '' && (item === '*' || item === origin)) return true;
		if (comma === -1) return false;
		start = comma + 1;
	}
}

interface PreflightEntry {
	expires: number;
	methods: Set<string>;
	anyMethod: boolean;
	headers: Set<string>;
	anyHeader: boolean;
}

/** Chrome's default and ceiling for Access-Control-Max-Age, in seconds */
const DEFAULT_MAX_AGE = 5;
const MAX_MAX_AGE = 7200;
const PREFLIGHT_KEPT = 1024;
const PREFLIGHT_EVICT_BATCH = Math.max(1, PREFLIGHT_KEPT >> 3);
/** what earlier preflights allowed, by origin, URL and credentials */
const preflights = new Map<string, PreflightEntry>();

/**
 * a preflight cache entry's key: Chrome keys the cache by the network
 * partition too (`partition`: the request's top-level and frame sites)
 */
const preflightKey = (
	origin: string,
	url: string,
	credentials: boolean,
	partition: string,
) => `${partition}\n${origin}\n${credentials ? 1 : 0}\n${url}`;

/** whether an earlier preflight still covers this request */
export function preflightCached(
	origin: string,
	url: string,
	credentials: boolean,
	method: string,
	unsafe: string[],
	partition = '',
): boolean {
	if (!preflights.size) return false;
	const key = preflightKey(origin, url, credentials, partition);
	const entry = preflights.get(key);
	if (!entry) return false;
	if (entry.expires <= performance.now()) {
		preflights.delete(key);
		return false;
	}
	if (
		!isSimpleMethod(method) &&
		!entry.methods.has(method) &&
		!(entry.anyMethod && !credentials)
	)
		return false;
	for (let i = 0; i < unsafe.length; i++) {
		const name = unsafe[i];
		if (
			!entry.headers.has(name) &&
			!(entry.anyHeader && !credentials && name !== 'authorization')
		)
			return false;
	}
	preflights.delete(key);
	preflights.set(key, entry);
	return true;
}

/**
 * Whether a preflight's answer allows the request, and if it does, its
 * allowance is kept for its max-age
 * (https://fetch.spec.whatwg.org/#cors-preflight-fetch)
 */
export function preflightAllows(
	response: { status: number; headers: Headers },
	origin: string,
	url: string,
	credentials: boolean,
	method: string,
	unsafe: string[],
	partition = '',
): boolean {
	if (response.status < 200 || response.status > 299) return false;
	if (!corsCheck(response.headers, origin, credentials)) return false;
	const methods = list(response.headers.get('access-control-allow-methods'));
	const names = list(response.headers.get('access-control-allow-headers'));
	// a list with an item that is no token is no answer at all (Chrome's
	// "invalid Access-Control-Allow-Methods/Headers in preflight response")
	const methodSet = new Set<string>();
	for (let i = 0; i < methods.length; i++) {
		const m = methods[i];
		if (!TOKEN.test(m)) return false;
		methodSet.add(m);
	}
	const headerSet = new Set<string>();
	for (let i = 0; i < names.length; i++) {
		const rawName = names[i];
		let lower: string;
		switch (rawName) {
			case 'Content-Type':
			case 'content-type':
				lower = 'content-type';
				break;
			case 'Authorization':
			case 'authorization':
				lower = 'authorization';
				break;
			case 'Accept':
			case 'accept':
				lower = 'accept';
				break;
			case 'Accept-Language':
			case 'accept-language':
				lower = 'accept-language';
				break;
			case 'Cache-Control':
			case 'cache-control':
				lower = 'cache-control';
				break;
			case 'X-Requested-With':
			case 'x-requested-with':
				lower = 'x-requested-with';
				break;
			case 'Range':
			case 'range':
				lower = 'range';
				break;
			default:
				lower = rawName.toLowerCase();
				break;
		}
		if (!TOKEN.test(lower)) return false;
		headerSet.add(lower);
	}
	const anyMethod = methodSet.has('*');
	const anyHeader = headerSet.has('*');
	if (
		!isSimpleMethod(method) &&
		!methodSet.has(method) &&
		!(anyMethod && !credentials)
	)
		return false;
	for (const name of unsafe)
		if (
			!headerSet.has(name) &&
			!(anyHeader && !credentials && name !== 'authorization')
		)
			return false;
	const rawAge = response.headers.get('access-control-max-age')?.trim();
	const seconds =
		rawAge && isAsciiDigits(rawAge)
			? Math.min(Number(rawAge), MAX_MAX_AGE)
			: DEFAULT_MAX_AGE;
	if (seconds > 0) {
		const key = preflightKey(origin, url, credentials, partition);
		const existing = preflights.get(key);
		const now = performance.now();
		const live = existing && existing.expires > now ? existing : undefined;
		if (existing) preflights.delete(key);
		else if (preflights.size >= PREFLIGHT_KEPT) {
			let removed = 0;
			for (const oldest of preflights.keys()) {
				preflights.delete(oldest);
				if (++removed >= PREFLIGHT_EVICT_BATCH) break;
			}
		}
		if (live) {
			for (const m of live.methods) methodSet.add(m);
			for (const h of live.headers) headerSet.add(h);
		}
		preflights.set(key, {
			expires: now + seconds * 1000,
			methods: methodSet,
			anyMethod: anyMethod || !!live?.anyMethod,
			headers: headerSet,
			anyHeader: anyHeader || !!live?.anyHeader,
		});
	}
	return true;
}

/**
 * Whether Cross-Origin-Resource-Policy refuses a no-cors response to a
 * request of `origin` (https://fetch.spec.whatwg.org/#cross-origin-resource-policy-check).
 * `sameSite` says whether the two are the same site
 */
export function corpBlocks(
	headers: Headers,
	origin: string,
	target: URL,
	sameSite: boolean,
): boolean {
	const rawPolicy = headers.get('cross-origin-resource-policy');
	if (!rawPolicy) return false;
	if (rawPolicy === 'cross-origin') return false;
	if (rawPolicy === 'same-origin') return origin !== target.origin;
	if (rawPolicy === 'same-site') {
		return (
			origin === 'null' ||
			!sameSite ||
			(target.protocol === 'https:' && !origin.startsWith('https:'))
		);
	}
	let s = 0;
	let e = rawPolicy.length;
	let nonAscii = false;
	while (s < e) {
		const c = rawPolicy.charCodeAt(s);
		if (c > 127) {
			nonAscii = true;
			break;
		}
		if (c !== 32 && (c < 9 || c > 13)) break;
		s++;
	}
	if (!nonAscii) {
		while (e > s) {
			const c = rawPolicy.charCodeAt(e - 1);
			if (c > 127) {
				nonAscii = true;
				break;
			}
			if (c !== 32 && (c < 9 || c > 13)) break;
			e--;
		}
	}
	if (!nonAscii) {
		const span = e - s;
		if (span === 11) {
			if (
				(rawPolicy.charCodeAt(s) | 32) === 115 &&
				(rawPolicy.charCodeAt(s + 1) | 32) === 97 &&
				(rawPolicy.charCodeAt(s + 2) | 32) === 109 &&
				(rawPolicy.charCodeAt(s + 3) | 32) === 101 &&
				rawPolicy.charCodeAt(s + 4) === 45 &&
				(rawPolicy.charCodeAt(s + 5) | 32) === 111 &&
				(rawPolicy.charCodeAt(s + 6) | 32) === 114 &&
				(rawPolicy.charCodeAt(s + 7) | 32) === 105 &&
				(rawPolicy.charCodeAt(s + 8) | 32) === 103 &&
				(rawPolicy.charCodeAt(s + 9) | 32) === 105 &&
				(rawPolicy.charCodeAt(s + 10) | 32) === 110
			) {
				return origin !== target.origin;
			}
		} else if (span === 9) {
			if (
				(rawPolicy.charCodeAt(s) | 32) === 115 &&
				(rawPolicy.charCodeAt(s + 1) | 32) === 97 &&
				(rawPolicy.charCodeAt(s + 2) | 32) === 109 &&
				(rawPolicy.charCodeAt(s + 3) | 32) === 101 &&
				rawPolicy.charCodeAt(s + 4) === 45 &&
				(rawPolicy.charCodeAt(s + 5) | 32) === 115 &&
				(rawPolicy.charCodeAt(s + 6) | 32) === 105 &&
				(rawPolicy.charCodeAt(s + 7) | 32) === 116 &&
				(rawPolicy.charCodeAt(s + 8) | 32) === 101
			) {
				return (
					origin === 'null' ||
					!sameSite ||
					(target.protocol === 'https:' && !origin.startsWith('https:'))
				);
			}
		}
		return false;
	}
	const policy = rawPolicy.trim().toLowerCase();
	if (policy === 'same-origin') return origin !== target.origin;
	if (policy === 'same-site')
		return (
			origin === 'null' ||
			!sameSite ||
			// a secure page's resource is not the same site to an insecure one
			(target.protocol === 'https:' && !origin.startsWith('https:'))
		);
	return false;
}
