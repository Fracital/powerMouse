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

const PADS = ['', '=', '==', '==='];
function isSriWs(c: number): boolean {
	return c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
}
function isBase64Char(c: number): boolean {
	return (
		(c >= 65 && c <= 90) ||
		(c >= 97 && c <= 122) ||
		(c >= 48 && c <= 57) ||
		c === 43 ||
		c === 47 ||
		c === 95 ||
		c === 45
	);
}
function base64UrlNoPadSlice(
	source: string,
	start: number,
	end: number,
): string {
	while (end > start && source.charCodeAt(end - 1) === 61) end--;
	let out = '';
	let last = start;
	for (let i = start; i < end; i++) {
		const c = source.charCodeAt(i);
		if (c === 43) {
			out += source.slice(last, i) + '-';
			last = i + 1;
		} else if (c === 47) {
			out += source.slice(last, i) + '_';
			last = i + 1;
		}
	}
	return last === start
		? source.slice(start, end)
		: out + source.slice(last, end);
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
	const len = value.length;
	let out = '';
	let last = 0;
	for (let i = 0; i < len; i++) {
		const c = value.charCodeAt(i);
		if (c === 45) {
			out += value.slice(last, i) + '+';
			last = i + 1;
		} else if (c === 95) {
			out += value.slice(last, i) + '/';
			last = i + 1;
		}
	}
	if (last !== 0) plain = out + value.slice(last);
	let end = plain.length;
	while (end > 0 && plain.charCodeAt(end - 1) === 61) end--;
	const pad = (4 - (end % 4)) % 4;
	if (plain.length === end + pad) return plain;
	return (end === plain.length ? plain : plain.slice(0, end)) + PADS[pad];
}

function scanToken(
	metadata: string,
	start: number,
	end: number,
	onItem: (
		algorithm: Algorithm,
		algoDigits: string,
		digestStart: number,
		digestEnd: number,
	) => void,
): void {
	if (end - start < 8) return;
	if (
		(metadata.charCodeAt(start) | 32) !== 115 ||
		(metadata.charCodeAt(start + 1) | 32) !== 104 ||
		(metadata.charCodeAt(start + 2) | 32) !== 97
	)
		return;
	let pos = start + 3;
	const d0 = metadata.charCodeAt(pos);
	const d1 = metadata.charCodeAt(pos + 1);
	const d2 = metadata.charCodeAt(pos + 2);
	let algorithm: Algorithm;
	let algoDigits: string;
	if (d0 === 50 && d1 === 53 && d2 === 54) {
		algorithm = 'sha256';
		algoDigits = '256';
	} else if (d0 === 51 && d1 === 56 && d2 === 52) {
		algorithm = 'sha384';
		algoDigits = '384';
	} else if (d0 === 53 && d1 === 49 && d2 === 50) {
		algorithm = 'sha512';
		algoDigits = '512';
	} else {
		return;
	}
	pos += 3;
	if (metadata.charCodeAt(pos) !== 45) return;
	pos++;
	const digestStart = pos;
	while (pos < end && isBase64Char(metadata.charCodeAt(pos))) pos++;
	if (pos === digestStart) return;
	let eq = 0;
	while (pos < end && metadata.charCodeAt(pos) === 61 && eq < 2) {
		pos++;
		eq++;
	}
	const digestEnd = pos;
	if (pos < end && metadata.charCodeAt(pos) !== 63) return;
	onItem(algorithm, algoDigits, digestStart, digestEnd);
}

/**
 * The metadata's valid items (the SRI spec's "parse metadata"): a token
 * that names no known algorithm or has no digest is ignored, and so are
 * its options (`?...`)
 */
function parseIntegrity(metadata: string): IntegrityItem[] {
	const items: IntegrityItem[] = [];
	const len = metadata.length;
	let i = 0;
	while (i < len) {
		while (i < len && isSriWs(metadata.charCodeAt(i))) i++;
		if (i >= len) break;
		const start = i;
		while (i < len && !isSriWs(metadata.charCodeAt(i))) i++;
		scanToken(metadata, start, i, (algorithm, _digits, ds, de) => {
			items.push({
				algorithm,
				digest: base64Standard(metadata.slice(ds, de)),
			});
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
	let out = '';
	const len = metadata.length;
	let i = 0;
	while (i < len) {
		while (i < len && isSriWs(metadata.charCodeAt(i))) i++;
		if (i >= len) break;
		const start = i;
		while (i < len && !isSriWs(metadata.charCodeAt(i))) i++;
		scanToken(metadata, start, i, (_algorithm, digits, ds, de) => {
			const part = `${digits}-${base64UrlNoPadSlice(metadata, ds, de)}`;
			out = out ? `${out}.${part}` : `${INTEGRITY_MARK}${part}`;
		});
	}
	return out || INTEGRITY_MARK + NO_INTEGRITY;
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
