// An empty query (`/p?`) and an empty fragment (`/p#`) are part of a URL:
// `href` keeps them, and a page reads them in every URL it is given. The
// URL API's `search` and `hash` read both as '', the same as no query and
// no fragment at all, so a URL put together from those parts loses them.
// These read the parts as written, from the serialization.

const fragmentStart = (href: string) => href.indexOf('#');

/** `url` without its fragment: an empty query is kept */
export function beforeFragment(url: URL | string): string {
	const href = typeof url === 'string' ? url : url.href;
	const hash = fragmentStart(href);
	return hash === -1 ? href : href.slice(0, hash);
}

/** the fragment as written: `#` alone for an empty one, '' for none */
export function fragmentOf(url: URL | string): string {
	const href = typeof url === 'string' ? url : url.href;
	const hash = fragmentStart(href);
	return hash === -1 ? '' : href.slice(hash);
}

/** the query as written: `?` alone for an empty one, '' for none */
export function queryOf(url: URL | string): string {
	const href = typeof url === 'string' ? url : url.href;
	const query = href.indexOf('?');
	if (query === -1) return '';
	const hash = fragmentStart(href);
	if (hash !== -1 && query > hash) return '';
	return hash === -1 ? href.slice(query) : href.slice(query, hash);
}

/** what follows a `data:` URL's scheme, up to its fragment (a `?` in it is data too) */
export function dataBody(url: URL): string {
	const href = url.href;
	const hash = fragmentStart(href);
	const start = url.protocol.length;
	return hash === -1 ? href.slice(start) : href.slice(start, hash);
}

/**
 * `url` with its query replaced by `query` as written: `?` alone gives it an
 * empty one. Chrome's `search` setter makes `?` no query at all (measured,
 * 152 and 156; the spec, and node, keep an empty one), so the URL is parsed
 * again from its text instead.
 */
export function withQuery(url: URL, query: string): URL {
	const href = url.href;
	const hash = fragmentStart(href);
	const q = href.indexOf('?');
	const baseEnd =
		q !== -1 && (hash === -1 || q < hash)
			? q
			: hash === -1
				? href.length
				: hash;
	return new URL(
		href.slice(0, baseEnd) + query + (hash === -1 ? '' : href.slice(hash)),
	);
}

const WS_RE = /[\t\n\f\r ]/;
const FALLBACK_BASES = ['http://a/', 'https://a/'];

/**
 * Whether `value` is one URL no base resolves: no whitespace in it (a list
 * of URLs is not one), and the URL parser rejects it against `base` and
 * against a plain http and https base too (a bad host, `https://`, `//:0`).
 * Chrome loads nothing for it whatever the document's real base is; a
 * relative URL always resolves.
 */
function resolvesWith(value: string, base: string): boolean {
	if (typeof URL.canParse === 'function') {
		return URL.canParse(value, base);
	}
	try {
		new URL(value, base);
		return true;
	} catch (error) {
		return false;
	}
}

export function unresolvable(value: string, base: string): boolean {
	if (WS_RE.test(value.trim())) return false;
	if (resolvesWith(value, base)) return false;
	for (let i = 0; i < FALLBACK_BASES.length; i++) {
		if (resolvesWith(value, FALLBACK_BASES[i])) return false;
	}
	return true;
}

/**
 * Validate a lowercase canonical DNS host starting at `hostStart` and stop at
 * `/`, `?`, `#`, or (when `allowPort` is true) `:`. Returns the host end
 * index, or `0` when full `URL` parsing is required.
 */
function canonicalHostEnd(
	url: string,
	hostStart: number,
	allowPort = false,
): number {
	const len = url.length;
	let end = hostStart;
	let lastDot = hostStart - 1;
	let prevDash = false;
	while (end < len) {
		const c = url.charCodeAt(end);
		if (c === 47 || c === 63 || c === 35 || (allowPort && c === 58)) break;
		if (c === 46) {
			if (end === lastDot + 1 || prevDash) return 0;
			lastDot = end;
			prevDash = false;
		} else if (c === 45) {
			if (end === lastDot + 1) return 0;
			if (
				end === lastDot + 3 &&
				url.charCodeAt(end - 2) === 120 &&
				url.charCodeAt(end - 1) === 110 &&
				url.charCodeAt(end + 1) === 45
			)
				return 0;
			prevDash = true;
		} else if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57)) {
			prevDash = false;
		} else {
			return 0;
		}
		end++;
	}
	if (end <= hostStart || lastDot + 1 >= end || prevDash) return 0;
	const tld0 = url.charCodeAt(lastDot + 1);
	if (tld0 < 97 || tld0 > 122) return 0;
	return end;
}

function httpHostStart(url: string): number {
	const len = url.length;
	if (
		len > 8 &&
		url.charCodeAt(0) === 104 &&
		url.charCodeAt(1) === 116 &&
		url.charCodeAt(2) === 116 &&
		url.charCodeAt(3) === 112
	) {
		if (
			url.charCodeAt(4) === 115 &&
			url.charCodeAt(5) === 58 &&
			url.charCodeAt(6) === 47 &&
			url.charCodeAt(7) === 47
		)
			return 8;
		if (
			url.charCodeAt(4) === 58 &&
			url.charCodeAt(5) === 47 &&
			url.charCodeAt(6) === 47
		)
			return 7;
	}
	return 0;
}

export function canonicalHttpSpan(url: string): number {
	const hostStart = httpHostStart(url);
	if (!hostStart) return 0;
	const end = canonicalHostEnd(url, hostStart);
	return end ? hostStart * 0x100000 + end : 0;
}

/**
 * Return the hostname for a canonical lowercase `http://` or `https://` URL
 * (including valid numeric ports 0..65535) without allocating a `URL`
 * instance, or `null` when full `URL` parsing is required (uppercase,
 * IPv4/numeric/hex, IPv6, userinfo, invalid/empty ports, non-http schemes).
 */
export function fastCanonicalHost(url: string): string | null {
	const hostStart = httpHostStart(url);
	if (!hostStart) return null;
	const end = canonicalHostEnd(url, hostStart, true);
	if (!end) return null;
	const len = url.length;
	if (end < len && url.charCodeAt(end) === 58) {
		let p = end + 1;
		if (p >= len) return null;
		let port = 0;
		let digits = 0;
		while (p < len) {
			const c = url.charCodeAt(p);
			if (c === 47 || c === 63 || c === 35) break;
			if (c < 48 || c > 57) return null;
			port = port * 10 + (c - 48);
			if (port > 65535) return null;
			digits++;
			p++;
		}
		if (digits === 0) return null;
	}
	return url.slice(hostStart, end);
}

/**
 * Return the origin for a canonical lowercase `http://`, `https://`, `ws://`,
 * or `wss://` URL (including valid numeric ports 0..65535, stripping default
 * ports 80/443) without allocating a `URL` instance, or `null` when full
 * `URL` parsing is required (uppercase, IPv4/numeric/hex, IPv6, userinfo,
 * leading-zero non-default ports, invalid/empty ports, other schemes).
 */
export function fastCanonicalOrigin(url: string): string | null {
	const len = url.length;
	let hostStart = 0;
	let defaultPort = 0;
	const c0 = url.charCodeAt(0);
	if (
		c0 === 104 &&
		len > 8 &&
		url.charCodeAt(1) === 116 &&
		url.charCodeAt(2) === 116 &&
		url.charCodeAt(3) === 112
	) {
		if (
			url.charCodeAt(4) === 115 &&
			url.charCodeAt(5) === 58 &&
			url.charCodeAt(6) === 47 &&
			url.charCodeAt(7) === 47
		) {
			hostStart = 8;
			defaultPort = 443;
		} else if (
			url.charCodeAt(4) === 58 &&
			url.charCodeAt(5) === 47 &&
			url.charCodeAt(6) === 47
		) {
			hostStart = 7;
			defaultPort = 80;
		}
	} else if (c0 === 119 && len > 6 && url.charCodeAt(1) === 115) {
		if (
			url.charCodeAt(2) === 115 &&
			url.charCodeAt(3) === 58 &&
			url.charCodeAt(4) === 47 &&
			url.charCodeAt(5) === 47
		) {
			hostStart = 6;
			defaultPort = 443;
		} else if (
			url.charCodeAt(2) === 58 &&
			url.charCodeAt(3) === 47 &&
			url.charCodeAt(4) === 47
		) {
			hostStart = 5;
			defaultPort = 80;
		}
	}
	if (!hostStart) return null;
	const end = canonicalHostEnd(url, hostStart, true);
	if (!end) return null;
	if (end < len && url.charCodeAt(end) === 58) {
		let p = end + 1;
		if (p >= len) return null;
		const firstDigit = url.charCodeAt(p);
		let port = 0;
		let digits = 0;
		while (p < len) {
			const c = url.charCodeAt(p);
			if (c === 47 || c === 63 || c === 35) break;
			if (c < 48 || c > 57) return null;
			port = port * 10 + (c - 48);
			if (port > 65535) return null;
			digits++;
			p++;
		}
		if (digits === 0) return null;
		if (port === defaultPort) return url.slice(0, end);
		if (firstDigit === 48) return null;
		return p === len ? url : url.slice(0, p);
	}
	return end === len ? url : url.slice(0, end);
}

/**
 * Strip the fragment from a canonical lowercase `http://` or `https://` URL
 * without allocating a `URL` instance, or return `null` when full `URL`
 * parsing/normalization is required.
 */
export function fastHttpStripHash(url: string): string | null {
	const span = canonicalHttpSpan(url);
	if (!span) return null;
	const i = span & 0xfffff;
	const len = url.length;
	if (i >= len || url.charCodeAt(i) !== 47) return null;
	let hash = -1;
	for (let j = i; j < len; j++) {
		const c = url.charCodeAt(j);
		if (c === 35) {
			hash = j;
			break;
		}
		if (
			c <= 32 ||
			c >= 127 ||
			c === 34 ||
			c === 37 ||
			c === 39 ||
			c === 60 ||
			c === 62 ||
			c === 92 ||
			c === 96 ||
			c === 123 ||
			c === 125
		)
			return null;
		if (c === 46 && url.charCodeAt(j - 1) === 47) {
			const next = j + 1 < len ? url.charCodeAt(j + 1) : 0;
			if (next === 0 || next === 47 || next === 63 || next === 35) return null;
			if (next === 46) {
				const after = j + 2 < len ? url.charCodeAt(j + 2) : 0;
				if (after === 0 || after === 47 || after === 63 || after === 35)
					return null;
			}
		}
	}
	return hash === -1 ? url : url.slice(0, hash);
}

/** Fast pathname slice for canonical http/https URLs without dot segments or escapes. */
export function fastPathnameOf(url: string): string | null {
	let start: number;
	if (url.startsWith('https://')) start = 8;
	else if (url.startsWith('http://')) start = 7;
	else return null;
	const len = url.length;
	let i = start;
	for (; i < len; i++) {
		const c = url.charCodeAt(i);
		if (c === 47) break;
		if (c === 63 || c === 35) return '/';
		if (c === 92 || c <= 32 || c >= 127) return null;
	}
	if (i === start) return null;
	if (i === len) return '/';
	let end = i;
	for (; end < len; end++) {
		const c = url.charCodeAt(end);
		if (c === 63 || c === 35) break;
		if (
			c <= 32 ||
			c >= 127 ||
			c === 34 ||
			c === 37 ||
			c === 60 ||
			c === 62 ||
			c === 92 ||
			c === 96 ||
			c === 123 ||
			c === 125
		)
			return null;
	}
	const path = url.slice(i, end);
	if (path.includes('/.')) return null;
	return path;
}
