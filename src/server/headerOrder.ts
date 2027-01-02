import type { RawHeaders } from '@mercuryworkshop/proxy-transports';
import { capitalizeHeader } from '../headers';
import { blinkHeaderMapOrder } from './blinkHeaderMap';
import {
	isHintName,
	NAVIGATION_HINT_ORDER,
	SUBRESOURCE_HINT_ORDER,
} from './hintNames';

/**
 * The request fields as Chrome puts them on the wire, so a request through
 * the proxy carries the field order (and the JA4H fingerprint) of the
 * browser the page runs in. Measured against Chrome 152 over HTTP/1.1 and
 * HTTP/2 (docs/fingerprint.md); the order is the same in both, HTTP/1.1
 * puts Host and Connection first (the transport adds those).
 *
 * A document's fields come from the browser process in a fixed order, the
 * client hints first in the order it adds them. A subresource's first group
 * comes from Blink's header map (the page's own fields, client hints,
 * User-Agent), then Accept, the rest from the network stack (Sec-Fetch-*,
 * Referer, Accept-Encoding, Accept-Language, Cookie, Priority). Blink's map
 * iterates in hash order (blinkHeaderMap.ts), so the page's own fields and
 * the hints a site asked for land among the defaults in an order that
 * depends on the whole set; the map is rebuilt here to get it. The page's
 * own fields are taken to be set before the hints (only a collision of two
 * hashes makes their order matter).
 */

/** what a request is, as far as its field order goes */
export interface RequestShape {
	/** a document, iframe or frame navigation */
	navigation: boolean;
	/** Sec-Fetch-Dest */
	destination: string;
	/** Sec-Fetch-Mode */
	mode: string;
	method: string;
	/** the request's cache mode, which Chrome's network stack spells as fields */
	cache?: RequestCache;
	/**
	 * the page set Accept-Language itself (the worker saw it), where the
	 * network stack would otherwise add the user's
	 */
	pageLanguage?: boolean;
	/** a CORS preflight the worker sends for the page's request */
	preflight?: boolean;
}

const OWN_CACHE_CONTROL = 1;
const OWN_PRAGMA = 2;
const OWN_ACCEPT_LANGUAGE = 4;
const OWN_ACCEPT = 8;

const isOwn = (own: number, name: string): boolean =>
	own !== 0 &&
	((name === 'cache-control' && (own & OWN_CACHE_CONTROL) !== 0) ||
		(name === 'pragma' && (own & OWN_PRAGMA) !== 0) ||
		(name === 'accept-language' && (own & OWN_ACCEPT_LANGUAGE) !== 0) ||
		(name === 'accept' && (own & OWN_ACCEPT) !== 0));

const NAVIGATION_FIRST = [
	...NAVIGATION_HINT_ORDER,
	'upgrade-insecure-requests',
	'content-type',
	'user-agent',
	'origin',
	'accept',
];

// what the network stack adds, in its order, after everything else
const NETWORK = [
	'sec-fetch-site',
	'sec-fetch-mode',
	'sec-fetch-user',
	'sec-fetch-dest',
	'sec-fetch-storage-access',
	'referer',
	'accept-encoding',
	'accept-language',
	'cookie',
	'priority',
];

function isNetworkHeader(name: string): boolean {
	switch (name) {
		case 'sec-fetch-site':
		case 'sec-fetch-mode':
		case 'sec-fetch-user':
		case 'sec-fetch-dest':
		case 'sec-fetch-storage-access':
		case 'referer':
		case 'accept-encoding':
		case 'accept-language':
		case 'cookie':
		case 'priority':
			return true;
		default:
			return false;
	}
}

// a CORS preflight, which the network stack builds whole (measured, Chrome
// 152 to 157): no client hints, no cache fields, Sec-Fetch-Mode before
// Sec-Fetch-Site
const PREFLIGHT = [
	'accept',
	'access-control-request-method',
	'access-control-request-headers',
	'origin',
	'user-agent',
	'sec-fetch-mode',
	'sec-fetch-site',
	'sec-fetch-dest',
	'referer',
	'accept-encoding',
	'accept-language',
	'priority',
];

/** what Chrome offers; a transport that decodes less says so (serveTransport) */
export const CHROME_ACCEPT_ENCODING = 'gzip, deflate, br, zstd';

/**
 * The Priority field Chrome sends over HTTP/2 and HTTP/3 (RFC 9218), by
 * destination, as it sends it for a load with the default priority: a
 * document and its frames u=0, i; a stylesheet and a font u=0; fetch and
 * XHR u=1, i; an image i (urgency 3); a beacon or report, and a dedicated
 * or shared worker's script (classic or module, measured Chrome 157), u=4,
 * i. A script sends none (urgency 3, not incremental, the default): Chrome
 * raises parser-blocking scripts to u=1, which the worker cannot tell from
 * the async and module scripts most pages load.
 */
export function chromePriority(shape: RequestShape): string | null {
	if (shape.navigation) return 'u=0, i';
	switch (shape.destination) {
		case 'style':
		case 'font':
			return 'u=0';
		case 'script':
		case 'serviceworker':
			return null;
		case 'image':
		case 'audio':
		case 'video':
		case 'track':
			return 'i';
		case 'report':
		case 'sharedworker':
		case 'worker':
			return 'u=4, i';
		default:
			return 'u=1, i';
	}
}

/**
 * Where a request of this shape waits for a connection to an HTTP/1 server
 * (src/transport/socketPool.ts): Chrome's urgency for it, as above, except a
 * script, which waits at 2. Chrome gives a script of the markup 1 or 2
 * (parser-blocking, or after an image of the body) and a script a page
 * inserts 3; the worker cannot tell them apart, and the markup's are most
 * of what waits behind images. Chrome raises an image in the viewport once
 * it is laid out, which the worker does not see either.
 */
export function queueUrgency(shape: RequestShape): number {
	if (shape.navigation) return 0;
	switch (shape.destination) {
		case 'style':
		case 'font':
			return 0;
		case 'script':
			return 2;
		case 'serviceworker':
		case 'image':
		case 'audio':
		case 'video':
		case 'track':
			return 3;
		case 'report':
		case 'sharedworker':
		case 'worker':
			return 4;
		default:
			return 1;
	}
}

function titleCaseHeader(name: string): string {
	const len = name.length;
	let out = '';
	let start = 0;
	for (let i = 0; i < len; i++) {
		if (i === 0 || name.charCodeAt(i - 1) === 45) {
			const c = name.charCodeAt(i);
			if (c >= 97 && c <= 122) {
				out += name.slice(start, i) + String.fromCharCode(c - 32);
				start = i + 1;
			}
		}
	}
	return start === 0 ? name : out + name.slice(start);
}

const CHROME_CASE_CACHE_MAX = 256;
const chromeCaseCache = new Map<string, string>();

/** Chrome's spelling: client hints and Priority lowercase, the rest title case */
function chromeCase(name: string): string {
	const cached = chromeCaseCache.get(name);
	if (cached !== undefined) return cached;
	let out: string;
	if (isHintName(name) || name.startsWith('sec-ch-') || name === 'priority') {
		out = name;
	} else {
		const standard = capitalizeHeader(name);
		out = standard !== name ? standard : titleCaseHeader(name);
	}
	if (chromeCaseCache.size >= CHROME_CASE_CACHE_MAX) {
		let drop = Math.max(1, CHROME_CASE_CACHE_MAX >> 3);
		for (const oldest of chromeCaseCache.keys()) {
			chromeCaseCache.delete(oldest);
			if (--drop <= 0) break;
		}
	}
	chromeCaseCache.set(name, out);
	return out;
}

function takeHeader(
	fields: Map<string, string>,
	out: RawHeaders,
	name: string,
): void {
	const value = fields.get(name);
	if (value === undefined) return;
	out.push([chromeCase(name), value]);
	fields.delete(name);
}

function takeAllHeaders(
	fields: Map<string, string>,
	out: RawHeaders,
	names: readonly string[],
): void {
	for (let i = 0; i < names.length; i++) {
		takeHeader(fields, out, names[i]);
	}
}

/**
 * `headers` as Chrome would send them for a request of this shape, with
 * Accept-Encoding and Priority added as Chrome adds them.
 */
export function chromeOrderedHeaders(
	headers: Headers,
	shape: RequestShape,
): RawHeaders {
	const fields = new Map<string, string>();
	for (const [name, value] of headers) fields.set(name, value);
	// A subresource's fields that the page set itself sit in Blink's map
	// with its other fields, where the defaults of the same names come later
	// (measured, Chrome 152 to 157 over HTTP/2): its own Accept (any value,
	// but a fetch's or an XHR's default is */*, which the worker cannot tell
	// from one the page wrote), its Accept-Language, and its Cache-Control
	// and Pragma unless the cache mode has the network stack write those
	let own = 0;
	if (!shape.navigation) {
		const writesCacheControl =
			shape.cache === 'no-cache' ||
			shape.cache === 'reload' ||
			shape.cache === 'no-store';
		const writesPragma = shape.cache === 'reload' || shape.cache === 'no-store';
		if (fields.has('cache-control') && !writesCacheControl)
			own |= OWN_CACHE_CONTROL;
		if (fields.has('pragma') && !writesPragma) own |= OWN_PRAGMA;
		if (shape.pageLanguage && fields.has('accept-language'))
			own |= OWN_ACCEPT_LANGUAGE;
		const accept = fields.get('accept');
		if (
			accept !== undefined &&
			accept !== '*/*' &&
			(shape.destination === 'empty' || shape.destination === '')
		)
			own |= OWN_ACCEPT;
	}
	fields.set('accept-encoding', CHROME_ACCEPT_ENCODING);
	// a revalidating load (fetch's no-cache, a reload, a form's POST
	// navigation) asks for max-age=0; one that bypasses the cache (a hard
	// reload, no-store) for no-cache, with the HTTP/1.0 Pragma
	if (!fields.has('cache-control') && !shape.preflight) {
		if (shape.cache === 'reload' || shape.cache === 'no-store') {
			fields.set('cache-control', 'no-cache');
			if (!fields.has('pragma')) fields.set('pragma', 'no-cache');
		} else if (
			shape.cache === 'no-cache' ||
			(shape.navigation && shape.method === 'POST')
		)
			fields.set('cache-control', 'max-age=0');
	}
	const priority = chromePriority(shape);
	if (priority !== null && !fields.has('priority'))
		fields.set('priority', priority);

	const out: RawHeaders = [];
	if (shape.preflight) {
		takeAllHeaders(fields, out, PREFLIGHT);
		if (fields.size > 0) {
			for (const [name, value] of fields) out.push([chromeCase(name), value]);
		}
		return out;
	}
	takeHeader(fields, out, 'content-length');
	if ((own & OWN_PRAGMA) === 0) takeHeader(fields, out, 'pragma');
	if ((own & OWN_CACHE_CONTROL) === 0) takeHeader(fields, out, 'cache-control');
	if (shape.navigation) {
		takeAllHeaders(fields, out, NAVIGATION_FIRST);
		// anything else, before the network stack's fields
		if (fields.size > 0) {
			for (const name of fields.keys())
				if (!isNetworkHeader(name)) takeHeader(fields, out, name);
		}
	} else {
		// Blink sets Origin in its map for a CORS load an element starts (a
		// module script, a crossorigin image); for a fetch or an XHR
		// (destination empty) and for any other method the network stack
		// adds it, after Accept (measured: browserleaks' HTTP/2 page,
		// field-order suite)
		const blinkOrigin =
			shape.mode === 'cors' &&
			shape.destination !== 'empty' &&
			(shape.method === 'GET' || shape.method === 'HEAD');
		const mapped: string[] = [];
		if (blinkOrigin && fields.has('origin')) mapped.push('origin');
		let hasHint = false;
		for (const name of fields.keys()) {
			const hint = isHintName(name);
			if (hint) hasHint = true;
			if (
				isOwn(own, name) ||
				(!isNetworkHeader(name) &&
					name !== 'origin' &&
					name !== 'accept' &&
					name !== 'user-agent' &&
					!hint)
			)
				mapped.push(name);
		}
		if (hasHint) {
			for (let i = 0; i < SUBRESOURCE_HINT_ORDER.length; i++) {
				const name = SUBRESOURCE_HINT_ORDER[i];
				if (fields.has(name)) mapped.push(name);
			}
		}
		if (fields.has('user-agent')) mapped.push('user-agent');
		if (mapped.length > 0) {
			takeAllHeaders(
				fields,
				out,
				mapped.length === 1 ? mapped : blinkHeaderMapOrder(mapped),
			);
		}
		takeHeader(fields, out, 'accept');
		takeHeader(fields, out, 'origin');
	}
	takeAllHeaders(fields, out, NETWORK);
	// nothing is dropped
	if (fields.size > 0) {
		for (const [name, value] of fields) out.push([chromeCase(name), value]);
	}
	return out;
}
