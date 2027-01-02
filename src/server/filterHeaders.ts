import { pastASCII, utf8Text } from '../byteString';
import StompURL from '../StompURL';
import { BYTES_MARKER } from '../transport/messages';
import { fieldList } from './fieldList';

const cspHeaders: string[] = [
	'Content-Security-Policy',
	'Content-Security-Policy-Report-Only',
	'X-Content-Security-Policy',
	'X-Content-Security-Policy-Report-Only',
	'X-WebKit-CSP',
	'X-WebKit-CSP-Report-Only',
];

// Access-Control-* answers pass: the worker applies the CORS protocol itself
// (cors.ts) and a page reads them as it would natively
const corsHeaders: string[] = [
	'Cross-Origin-Resource-Policy',
	'Cross-Origin-Opener-Policy',
	'Cross-Origin-Opener-Policy-Report-Only',
];

// headers that would bind the page to the proxy origin or reach past the
// frame: HSTS pins the proxy host (the worker keeps the site's for its
// partition: hsts.ts), Clear-Site-Data wipes every proxied origin's state
// at once, COEP blocks the page's own subresources once CORP
// is gone (the worker applies the page's policy itself, and serves its own
// where the host's page is isolated: src/isolation.ts), a
// Document-Isolation-Policy would move the frame into an agent cluster of
// its own, away from the documents of its origin, an Origin-Agent-Cluster
// would key the proxy origin's own agent cluster for every proxied document
// (the inject keys each document's as its header asks: DocumentClient
// siteKeyed), the reporting headers
// would post proxy URLs to the site, and Set-Cookie was consumed by the
// cookie jar (the browser must not store it for the proxy origin too)
const bindingHeaders: string[] = [
	'Strict-Transport-Security',
	'Clear-Site-Data',
	'Cross-Origin-Embedder-Policy',
	'Cross-Origin-Embedder-Policy-Report-Only',
	'Document-Isolation-Policy',
	'Document-Isolation-Policy-Report-Only',
	'Origin-Agent-Cluster',
	'Report-To',
	'NEL',
	'Reporting-Endpoints',
	'Permissions-Policy',
	'Feature-Policy',
	'X-Content-Type-Options',
	'Set-Cookie',
	// the browser would fetch the rules it names by itself, past the worker,
	// and act on none (src/scriptRoutes.ts NO_SPECULATION)
	'Speculation-Rules',
	// the browser would block STomp's own scripts, and the page's, whose
	// integrity the worker checks itself: the worker applies it
	// (contentPolicies.ts integrityPolicyDestinations)
	'Integrity-Policy',
	'Integrity-Policy-Report-Only',
	// state the browser would keep for the proxy origin, every site's at
	// once, which nothing of STomp reads: a login status (the inject's FedCM
	// has its own), a storage access grant, a compression dictionary
	'Set-Login',
	'Activate-Storage-Access',
	'Use-As-Dictionary',
];

const removeHeaders: string[] = [
	...cspHeaders,
	...corsHeaders,
	...bindingHeaders,
];

const removeHeaderSet = new Set(removeHeaders.map((h) => h.toLowerCase()));

export declare type RouteTransform = (
	resource: StompURL,
	url: StompURL,
	/** the route kind of the request whose response is filtered */
	kind?: string,
) => string;

export declare type AdditionalFilter = (
	headers: Readonly<Headers>,
	filteredHeaders: Headers,
	url: StompURL,
) => void;

const CHARSET_PARAM_RE = /;\s*charset\s*=\s*("[^"]*"|[^;\s]*)/i;
const MIME_ESSENCE_RE = /^[^\s/]+\/[^\s/]+$/;
const QUOTED_RE = /^"((?:[^"\\]|\\.)*)"?$/;
const PCT_HEX: string[] = new Array(128);
for (let i = 0; i < 128; i++) {
	const b = i + 0x80;
	PCT_HEX[i] = `%${'0123456789ABCDEF'[b >>> 4]}${'0123456789ABCDEF'[b & 15]}`;
}

function escapeHighBytes(value: string): string {
	let last = 0;
	let out = '';
	const len = value.length;
	for (let i = 0; i < len; i++) {
		const c = value.charCodeAt(i);
		if (c >= 0x80 && c <= 0xff) {
			out += value.slice(last, i) + PCT_HEX[c - 0x80];
			last = i + 1;
		}
	}
	return last === 0 ? value : out + value.slice(last);
}

const unescapeQuoted = (_all: string, quoted: string) => {
	let bs = quoted.indexOf('\\');
	if (bs === -1) return quoted;
	const len = quoted.length;
	let out = '';
	let last = 0;
	while (bs !== -1 && bs + 1 < len) {
		const next = quoted.charCodeAt(bs + 1);
		if (next !== 10 && next !== 13 && next !== 0x2028 && next !== 0x2029) {
			out += quoted.slice(last, bs);
			last = bs + 1;
			bs = quoted.indexOf('\\', bs + 2);
		} else {
			bs = quoted.indexOf('\\', bs + 1);
		}
	}
	return last === 0 ? quoted : out + quoted.slice(last);
};

function essenceOf(one: string): string {
	const semi = one.indexOf(';');
	const raw = semi === -1 ? one : one.slice(0, semi);
	switch (raw) {
		case 'text/html':
		case 'application/javascript':
		case 'text/javascript':
		case 'text/css':
		case 'application/json':
		case 'image/png':
		case 'image/webp':
		case 'image/svg+xml':
		case 'text/plain':
		case 'application/octet-stream':
			return raw;
		default:
			return trimHeaderSlice(one, 0, semi === -1 ? one.length : semi).toLowerCase();
	}
}

const isAsciiWs = (c: number): boolean =>
	c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;

function charsetOf(one: string): string | null {
	let semi = one.indexOf(';');
	if (semi === -1) return null;
	const len = one.length;
	while (semi !== -1) {
		let i = semi + 1;
		while (i < len && isAsciiWs(one.charCodeAt(i))) i++;
		if (
			i + 7 < len &&
			(one.charCodeAt(i) | 32) === 99 &&
			(one.charCodeAt(i + 1) | 32) === 104 &&
			(one.charCodeAt(i + 2) | 32) === 97 &&
			(one.charCodeAt(i + 3) | 32) === 114 &&
			(one.charCodeAt(i + 4) | 32) === 115 &&
			(one.charCodeAt(i + 5) | 32) === 101 &&
			(one.charCodeAt(i + 6) | 32) === 116
		) {
			let j = i + 7;
			while (j < len && isAsciiWs(one.charCodeAt(j))) j++;
			if (j < len && one.charCodeAt(j) === 61) {
				j++;
				while (j < len && isAsciiWs(one.charCodeAt(j))) j++;
				if (j < len && one.charCodeAt(j) === 34) {
					const close = one.indexOf('"', j + 1);
					if (close !== -1) return one.slice(j, close + 1);
				}
				const start = j;
				while (j < len) {
					const c = one.charCodeAt(j);
					if (c === 59 || isAsciiWs(c)) break;
					if (c > 127) return CHARSET_PARAM_RE.exec(one)?.[1] ?? null;
					j++;
				}
				return one.slice(start, j);
			}
		} else if (i < len && one.charCodeAt(i) > 127) {
			return CHARSET_PARAM_RE.exec(one)?.[1] ?? null;
		}
		semi = one.indexOf(';', semi + 1);
	}
	return null;
}

function paramKey(part: string): string {
	const eq = part.indexOf('=');
	return trimHeaderSlice(part, 0, eq === -1 ? part.length : eq).toLowerCase();
}

// A response may carry more than one Content-Type: two upstream headers,
// which the fetch Headers object joins into one value with ", ", or a single
// value a server wrote as a comma list. A resource has one Content-Type to
// the browser, so a joined value like "application/javascript, text/javascript"
// (seen on tiktok's sw.js) makes Chrome refuse a service worker or module
// script for an unsupported MIME type. The browser reads such a response by
// its last value that is a type at all (Fetch, "extract a MIME type":
// measured in Chrome 152 with application/octet-stream before
// application/javascript, which importScripts runs), and a value that names
// no charset keeps the one an earlier value of the same type named; a comma
// inside a quoted parameter is not a separator.
function trimHeaderSlice(value: string, from: number, to: number): string {
	let s = from;
	let e = to;
	while (s < e && isAsciiWs(value.charCodeAt(s))) s++;
	while (e > s && isAsciiWs(value.charCodeAt(e - 1))) e--;
	const out = value.slice(s, e);
	if (
		out.length > 0 &&
		(out.charCodeAt(0) > 127 || out.charCodeAt(out.length - 1) > 127)
	) {
		return out.trim();
	}
	return out;
}

function singleContentType(value: string): string {
	if (value.indexOf(',') === -1) return value.trim();
	const len = value.length;
	let first: string | null = null;
	let type: string | null = null;
	let typeEssence: string | null = null;
	let charset: string | null = null;
	let typeHasCharset = false;
	const accept = (one: string) => {
		if (first === null) first = one;
		const essence = essenceOf(one);
		if (!MIME_ESSENCE_RE.test(essence) || essence === '*/*') return;
		const named = charsetOf(one);
		if (type === null || typeEssence !== essence) charset = named;
		else if (named !== null) charset = named;
		type = one;
		typeEssence = essence;
		typeHasCharset = named !== null;
	};
	if (value.indexOf('"') === -1) {
		let from = 0;
		while (from <= len) {
			const comma = value.indexOf(',', from);
			const end = comma === -1 ? len : comma;
			accept(trimHeaderSlice(value, from, end));
			if (comma === -1) break;
			from = comma + 1;
		}
	} else {
		let quoted = false;
		let from = 0;
		let count = 0;
		for (let i = 0; i < len; i++) {
			const ch = value.charCodeAt(i);
			if (ch === 92 && quoted) {
				i++;
				continue;
			}
			if (ch === 34) quoted = !quoted;
			else if (ch === 44 && !quoted) {
				count++;
				accept(trimHeaderSlice(value, from, i));
				from = i + 1;
			}
		}
		const last = trimHeaderSlice(value, from, len);
		if (count === 0) return last;
		accept(last);
	}
	// none of them is a type: the first, as it came
	if (type === null) return first ?? '';
	return charset !== null && !typeHasCharset
		? `${type};charset=${charset}`
		: type;
}

/**
 * The URL a Location names, null for none. A value with bytes past ASCII
 * is not a URL yet: Chrome escapes each such byte as it is (`%E2%98%83`
 * for a snowman a server sent as UTF-8, `%FF` for a byte that is no text
 * at all), where parsing the header as a string would encode each byte as
 * a character of its own
 */
export function locationURL(value: string, base: URL): URL | null {
	try {
		return new URL(pastASCII(value) ? escapeHighBytes(value) : value, base);
	} catch (error) {
		return null;
	}
}

// native as in the browser requesting an image from /binary/ or document from /html/
export function filterNativeRequestHeaders(
	headers: Readonly<Headers>,
	url: StompURL,
	additionalFilter: AdditionalFilter | void,
): Headers {
	const filteredHeaders = new Headers(fieldList(headers));

	if (additionalFilter) {
		additionalFilter(headers, filteredHeaders, url);
	}

	return filteredHeaders;
}

/** the statuses whose Location the browser follows */
export const REDIRECT_STATUSES = [301, 302, 303, 307, 308];

const isRedirectStatus = (status: number): boolean =>
	status === 301 ||
	status === 302 ||
	status === 303 ||
	status === 307 ||
	status === 308;

export function filterResponseHeaders(
	headers: Readonly<Headers>,
	status: number,
	url: StompURL,
	transformRoute: RouteTransform,
	additionalFilter: AdditionalFilter | void,
): Headers {
	const isRedirect = isRedirectStatus(status);
	const entries: [string, string][] = [];
	for (const entry of headers) {
		const name = entry[0];
		if (removeHeaderSet.has(name)) continue;
		if (isRedirect && name === 'location') {
			// Chrome follows a Location only for a redirect, and does nothing with
			// a Content-Location: a 201's Location, a 200's and every
			// Content-Location reach fetch() and XHR as the server sent them
			// (link-readback). A redirect's that is not a URL is left as it is
			const target = locationURL(entry[1], url.url);
			if (target)
				try {
					entry[1] = transformRoute(StompURL.from(target, url), url);
				} catch (error) {
					// no route for it: left as it is
				}
		} else if (name === 'content-type') {
			entry[1] = singleContentType(entry[1]);
		}
		entries.push(entry);
	}
	const filteredHeaders = new Headers(entries);

	if (additionalFilter) {
		additionalFilter(headers, filteredHeaders, url);
	}

	return filteredHeaders;
}

/** the parameters of a header value, split at each `;` outside quotes */
function parameters(value: string): string[] {
	if (value.indexOf(';') === -1) return [value];
	const parts: string[] = [];
	let quoted = false;
	let from = 0;
	const len = value.length;
	for (let i = 0; i < len; i++) {
		const ch = value.charCodeAt(i);
		if (ch === 92 && quoted) i++;
		else if (ch === 34) quoted = !quoted;
		else if (ch === 59 && !quoted) {
			parts.push(value.slice(from, i));
			from = i + 1;
		}
	}
	parts.push(value.slice(from));
	return parts;
}

/** RFC 8187's value characters, every other byte of the UTF-8 escaped */
function extendedValue(text: string): string {
	const enc = encodeURIComponent(text);
	let last = 0;
	let out = '';
	const len = enc.length;
	for (let i = 0; i < len; i++) {
		const c = enc.charCodeAt(i);
		if (c >= 39 && c <= 42) {
			out +=
				enc.slice(last, i) +
				(c === 39 ? '%27' : c === 40 ? '%28' : c === 41 ? '%29' : '%2A');
			last = i + 1;
		}
	}
	return last === 0 ? enc : out + enc.slice(last);
}

/**
 * The name Chrome gives a download from its URL when the response names
 * none it can read: the last path segment, its escapes read as UTF-8, or
 * the host for none
 */
function urlName(url: URL): string {
	const segment = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
	return (segment && (utf8Text(unescape(segment)) ?? segment)) || url.hostname;
}

/**
 * A Content-Disposition as the browser has to read it to name a download as
 * it does natively, or null to keep it. Chrome takes `filename*`, else
 * reads `filename`'s bytes as UTF-8, and names a file whose bytes are not
 * UTF-8 from its URL (net::HttpContentDisposition; measured with Chrome
 * 157). The bytes would reach it encoded again (BYTES_MARKER), so the name
 * goes as a `filename*` of ASCII. A navigation's with no name at all gets
 * its URL's, or the browser would name the file after the route.
 */
function browserDisposition(
	value: string,
	url: URL,
	navigation: boolean,
): string | null {
	if (!navigation && !pastASCII(value)) return null;
	const parts = parameters(value);
	let hasExtended = false;
	let plain = -1;
	for (let i = 0; i < parts.length; i++) {
		const key = paramKey(parts[i]);
		if (key === 'filename*') {
			hasExtended = true;
			break;
		}
		if (plain === -1 && i > 0 && key === 'filename') plain = i;
	}
	if (hasExtended) {
		// a raw filename is not read beside it
		let kept: string[] | null = null;
		for (let i = 0; i < parts.length; i++) {
			const part = parts[i];
			if (paramKey(part) === 'filename' && pastASCII(part)) {
				if (kept === null) kept = parts.slice(0, i);
			} else if (kept !== null) {
				kept.push(part);
			}
		}
		if (kept === null) return null;
		let out = kept.length ? kept[0] : '';
		for (let i = 1; i < kept.length; i++) out += ';' + kept[i];
		return out;
	}
	let name: string;
	if (plain !== -1) {
		const part = parts[plain];
		if (!pastASCII(part)) return null;
		const trimmed = part.slice(part.indexOf('=') + 1).trim();
		let raw: string;
		if (trimmed.length === 0 || trimmed.charCodeAt(0) !== 34) {
			raw = trimmed;
		} else if (trimmed.indexOf('\\', 1) === -1) {
			const endQ = trimmed.indexOf('"', 1);
			raw =
				endQ === -1
					? trimmed.slice(1)
					: endQ === trimmed.length - 1
						? trimmed.slice(1, endQ)
						: trimmed;
		} else {
			raw = trimmed.replace(QUOTED_RE, unescapeQuoted);
		}
		name = utf8Text(raw) ?? urlName(url);
		parts.splice(plain, 1);
	} else if (navigation) name = urlName(url);
	else return null;
	parts.push(` filename*=UTF-8''${extendedValue(name)}`);
	let out = parts.length ? parts[0] : '';
	for (let i = 1; i < parts.length; i++) out += ';' + parts[i];
	return out;
}

/**
 * The response's header values with bytes past 0x7F, as the page and the
 * browser read them natively. The transport hands each value over as a
 * byte string, a character a byte, which is what a page reads, but Chrome
 * encodes every header of a service worker's Response as UTF-8 again: the
 * bytes go to the inject in a mark (BYTES_MARKER), and Content-Disposition,
 * which the browser reads itself, as it would name the download.
 */
export function browserBytes(
	headers: Headers,
	url: URL,
	navigation: boolean,
): void {
	let sent: string[] | null = null;
	let newDisposition: string | null = null;
	for (const [name, value] of headers) {
		if (name === 'content-disposition') {
			const browser = browserDisposition(value, url, navigation);
			if (browser !== null) {
				newDisposition = browser;
				(sent ??= []).push(`${name}:${escape(value)}`);
				continue;
			}
		}
		// (a site's own Server-Timing is shown without the worker's marks)
		if (name !== 'server-timing' && pastASCII(value))
			(sent ??= []).push(`${name}:${escape(value)}`);
	}
	if (newDisposition !== null)
		headers.set('content-disposition', newDisposition);
	if (sent !== null) {
		let desc = sent.length ? sent[0] : '';
		for (let i = 1; i < sent.length; i++) desc += ' ' + sent[i];
		headers.append('server-timing', `${BYTES_MARKER};desc="${desc}"`);
	}
}
