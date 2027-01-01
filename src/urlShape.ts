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
