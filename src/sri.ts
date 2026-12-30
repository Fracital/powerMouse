// Subresource integrity (an `integrity` attribute, a Link header's
// `integrity`) for the scripts and stylesheets STomp rewrites. The browser
// would hash the bytes it gets, which are the rewrite, and refuse a page's
// own correct hash; so the browser is never told the metadata. It rides in
// the route instead (a mark after the route's kind), and the service worker
// checks the origin's bytes against it, as the browser checks them natively:
// a mismatch, or a response the page could not read (another origin's
// without CORS), is a network error (src/server/integrity.ts).

/** what follows a route's kind when the load carries integrity metadata */
export const INTEGRITY_MARK = ';sri=';
/**
 * The mark's items for metadata that names nothing valid (`integrity=""`):
 * nothing is checked, and an import map's integrity does not apply either
 * (the element's own attribute stands, as natively)
 */
export const NO_INTEGRITY = 'none';
/**
 * The fragment of a refused stylesheet's route asked for again with the
 * page's metadata on the element: the worker answers a stylesheet request
 * that carries integrity with bytes that match none of it (./sriDigest.ts refusalBytes),
 * and the browser refuses them itself (no sheet, Chrome's own message;
 * DOMAttributes). Nothing of the origin's response is in them, so a page
 * that asks for such a URL itself learns nothing.
 */
export const REFUSED_FRAGMENT = '#stomp-sri-refused';
/** the route (under the directory) the inject gives a document's import map integrity on: [[module URL, metadata], ...] (server/integrityLoads.ts) */
export const IMPORT_MAP_ROUTE = 'sri/importmap';

export type Algorithm = 'sha256' | 'sha384' | 'sha512';

/** an algorithm by every name Chrome takes for it (lower case only) */
const ALGORITHMS: Record<string, Algorithm> = {
	sha256: 'sha256',
	'sha-256': 'sha256',
	sha384: 'sha384',
	'sha-384': 'sha384',
	sha512: 'sha512',
	'sha-512': 'sha512',
};

const DASH_RE = /-/g;
const UNDER_RE = /_/g;
const PADS = ['', '=', '==', '==='];
const WS_RE = /[\t\n\f\r ]+/;
const ITEM_RE = /^(sha-?(?:256|384|512))-([A-Za-z0-9+/_-]+={0,2})(?:\?.*)?$/;
function base64UrlNoPad(digest: string): string {
	let end = digest.length;
	while (end > 0 && digest.charCodeAt(end - 1) === 61) end--;
	let out = '';
	let last = 0;
	for (let i = 0; i < end; i++) {
		const c = digest.charCodeAt(i);
		if (c === 43) {
			out += digest.slice(last, i) + '-';
			last = i + 1;
		} else if (c === 47) {
			out += digest.slice(last, i) + '_';
			last = i + 1;
		}
	}
	if (last === 0) return end === digest.length ? digest : digest.slice(0, end);
	return out + digest.slice(last, end);
}
const RANK: Record<Algorithm, number> = { sha256: 0, sha384: 1, sha512: 2 };

interface IntegrityItem {
	algorithm: Algorithm;
	/** base64, padded */
	digest: string;
}

/** a base64 or base64url value as base64, padded */
export function base64Standard(value: string): string {
	let plain = value;
	if (plain.includes('-')) plain = plain.replace(DASH_RE, '+');
	if (plain.includes('_')) plain = plain.replace(UNDER_RE, '/');
	let end = plain.length;
	while (end > 0 && plain.charCodeAt(end - 1) === 61) end--;
	const pad = (4 - (end % 4)) % 4;
	if (plain.length === end + pad) return plain;
	return (end === plain.length ? plain : plain.slice(0, end)) + PADS[pad];
}

/**
 * The metadata's valid items (the SRI spec's "parse metadata"): a token
 * that names no known algorithm or has no digest is ignored, and so are
 * its options (`?...`)
 */
function parseIntegrity(metadata: string): IntegrityItem[] {
	const items: IntegrityItem[] = [];
	for (const token of metadata.split(WS_RE)) {
		const match = ITEM_RE.exec(token);
		if (!match) continue;
		items.push({
			algorithm: ALGORITHMS[match[1]],
			digest: base64Standard(match[2]),
		});
	}
	return items;
}

/**
 * The mark a route carries for `metadata` (a kind then this, before the
 * route's `/`): '' when there is nothing to check. The same metadata always
 * makes the same mark, so a preload and the load that uses it share a URL.
 */
export function integrityMark(metadata: string | null | undefined): string {
	if (metadata === null || metadata === undefined) return '';
	const items = parseIntegrity(metadata);
	if (!items.length) return INTEGRITY_MARK + NO_INTEGRITY;
	return (
		INTEGRITY_MARK +
		items
			.map(
				({ algorithm, digest }) =>
					`${algorithm.slice(3)}-${base64UrlNoPad(digest)}`,
			)
			.join('.')
	);
}

/**
 * `routed` with the mark of `metadata` after its kind (`directory` is the
 * route's path prefix, ending in `/`); as it is when there is nothing to
 * check or it is no route (a data: URL)
 */
export function markIntegrity(
	routed: string,
	metadata: string | null | undefined,
	directory: string,
): string {
	return withIntegrityMark(routed, integrityMark(metadata), directory);
}

/** `routed` with `mark` (an integrityMark, or '' for none) after its kind */
export function withIntegrityMark(
	routed: string,
	mark: string,
	directory: string,
): string {
	if (!mark) return routed;
	const scheme = routed.indexOf('://');
	if (scheme === -1) return routed;
	const start = routed.indexOf('/', scheme + 3);
	if (start <= scheme + 3) return routed;
	const q = routed.indexOf('?', scheme + 3);
	if (q !== -1 && q < start) return routed;
	const h = routed.indexOf('#', scheme + 3);
	if (h !== -1 && h < start) return routed;
	if (!routed.startsWith(directory, start)) return routed;
	const end = routed.indexOf('/', start + directory.length);
	if (end === -1) return routed;
	const markAt = routed.indexOf(INTEGRITY_MARK, start + directory.length);
	if (markAt !== -1 && markAt < end) return routed;
	return routed.slice(0, end) + mark + routed.slice(end);
}

/** a route kind without its integrity mark, and the mark's items ('' for none) */
export function splitIntegrityMark(kind: string): [string, string] {
	const at = kind.indexOf(INTEGRITY_MARK);
	return at === -1
		? [kind, '']
		: [kind.slice(0, at), kind.slice(at + INTEGRITY_MARK.length)];
}

/** the items of the strongest algorithm the metadata names (the only ones the SRI spec checks) */
export function strongestItems(metadata: string): IntegrityItem[] {
	const items = parseIntegrity(metadata);
	let best = -1;
	let strongest: IntegrityItem[] = [];
	for (let i = 0; i < items.length; i++) {
		const item = items[i];
		const rank = RANK[item.algorithm];
		if (rank > best) {
			best = rank;
			strongest = [item];
		} else if (rank === best) {
			strongest.push(item);
		}
	}
	return strongest;
}
