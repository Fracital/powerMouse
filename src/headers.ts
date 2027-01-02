import type { RawHeaders } from '@mercuryworkshop/proxy-transports';

// ripped from https://quiche.googlesource.com/quiche/+/refs/heads/main/quiche/balsa/standard_header_map.cc
export const standardHeaderNames: string[] = [
	'Accept',
	'Accept-Charset',
	'Accept-CH',
	'Accept-CH-Lifetime',
	'Accept-Encoding',
	'Accept-Language',
	'Accept-Ranges',
	'Access-Control-Allow-Credentials',
	'Access-Control-Allow-Headers',
	'Access-Control-Allow-Methods',
	'Access-Control-Allow-Origin',
	'Access-Control-Expose-Headers',
	'Access-Control-Max-Age',
	'Access-Control-Request-Headers',
	'Access-Control-Request-Method',
	'Age',
	'Allow',
	'Authorization',
	'Cache-Control',
	'Connection',
	'Content-Disposition',
	'Content-Encoding',
	'Content-Language',
	'Content-Length',
	'Content-Location',
	'Content-Range',
	'Content-Security-Policy',
	'Content-Security-Policy-Report-Only',
	'X-Content-Security-Policy',
	'X-Content-Security-Policy-Report-Only',
	'X-WebKit-CSP',
	'X-WebKit-CSP-Report-Only',
	'Content-Type',
	'Content-MD5',
	'X-Content-Type-Options',
	'Cookie',
	'Cookie2',
	'Cross-Origin-Resource-Policy',
	'Cross-Origin-Opener-Policy',
	'Date',
	'DAV',
	'Depth',
	'Destination',
	'DNT',
	'DPR',
	'Early-Data',
	'ETag',
	'Expect',
	'Expires',
	'Follow-Only-When-Prerender-Shown',
	'Forwarded',
	'From',
	'Host',
	'HTTP2-Settings',
	'If',
	'If-Match',
	'If-Modified-Since',
	'If-None-Match',
	'If-Range',
	'If-Unmodified-Since',
	'Keep-Alive',
	'Label',
	'Last-Modified',
	'Link',
	'Location',
	'Lock-Token',
	'Max-Forwards',
	'MS-Author-Via',
	'Origin',
	'Overwrite',
	'P3P',
	'Ping-From',
	'Ping-To',
	'Pragma',
	'Proxy-Connection',
	'Proxy-Authenticate',
	'Public-Key-Pins',
	'Public-Key-Pins-Report-Only',
	'Range',
	'Referer',
	'Referrer-Policy',
	'Refresh',
	'Report-To',
	'Retry-After',
	'Sec-Fetch-Dest',
	'Sec-Fetch-Mode',
	'Sec-Fetch-Site',
	'Sec-Fetch-User',
	'Sec-Metadata',
	'Sec-Token-Binding',
	'Sec-Provided-Token-Binding-ID',
	'Sec-Referred-Token-Binding-ID',
	'Sec-WebSocket-Accept',
	'Sec-WebSocket-Extensions',
	'Sec-WebSocket-Key',
	'Sec-WebSocket-Protocol',
	'Sec-WebSocket-Version',
	'Server',
	'Server-Timing',
	'Service-Worker',
	'Service-Worker-Allowed',
	'Service-Worker-Navigation-Preload',
	'Set-Cookie',
	'Set-Cookie2',
	'Status-URI',
	'Strict-Transport-Security',
	'SourceMap',
	'Timeout',
	'Timing-Allow-Origin',
	'Tk',
	'Trailer',
	'Trailers',
	'Transfer-Encoding',
	'TE',
	'Upgrade',
	'Upgrade-Insecure-Requests',
	'User-Agent',
	'X-OperaMini-Phone-UA',
	'X-UCBrowser-UA',
	'X-UCBrowser-Device-UA',
	'X-Device-User-Agent',
	'Vary',
	'Via',
	'CDN-Loop',
	'Warning',
	'WWW-Authenticate',
	'X-Frame-Options',
];

export const lowercaseStandardHeaderNames = standardHeaderNames.map((header) =>
	header.toLowerCase(),
);

const standardHeaderMap = new Map(
	standardHeaderNames.map((header) => [header.toLowerCase(), header]),
);

export type { RawHeaders } from '@mercuryworkshop/proxy-transports';

export function capitalizeHeader(header: string) {
	return standardHeaderMap.get(header) ?? header;
}

export function capitalizeHeaders(headers: Headers): RawHeaders {
	const rawHeaders: RawHeaders = [];

	for (const [header, value] of headers) {
		rawHeaders.push([capitalizeHeader(header), value]);
	}

	return rawHeaders;
}

/**
 * Rewrite the URLs of a `Link` header (`<url>; rel=preload; as=style, ...`)
 * so preloads fetch through the proxy, by what each link is for. `route`
 * says where a link goes and whether that route rewrites the body: the
 * page's `integrity` names the origin's bytes, so it is left out of a link
 * to a rewritten copy, as DOMAttributes leaves it out of a <link> or
 * <script>. Kept, the browser checked the copy against it and failed the
 * preload, and the page's own <link> then took the failed preload (Discord's
 * Webflow stylesheet never applied); the route carries it instead, for the
 * service worker to check the origin's bytes against (src/sri.ts). A body
 * that crosses as it is keeps it, and the browser checks the origin's bytes
 * as natively.
 */
const LINK_SPLIT_RE = /,(?=\s*<)/;
const LINK_ENTRY_RE = /^\s*<([^>]*)>(.*)$/s;
const LINK_INTEGRITY_RE = /;\s*integrity\s*=\s*(?:"[^"]*"|[^;]*)/gi;

const isAsciiWs = (c: number): boolean =>
	c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;

function stripOuterQuotes(value: string): string {
	const len = value.length;
	if (len === 0) return value;
	const a = value.charCodeAt(0) === 34 ? 1 : 0;
	const b = len > a && value.charCodeAt(len - 1) === 34 ? len - 1 : len;
	return a === 0 && b === len ? value : value.slice(a, b);
}

function findNextLink(value: string, from: number, len: number): number {
	let comma = value.indexOf(',', from);
	while (comma !== -1) {
		let j = comma + 1;
		while (j < len && isAsciiWs(value.charCodeAt(j))) j++;
		if (j < len) {
			const c = value.charCodeAt(j);
			if (c === 60) return comma;
			if (c > 127) {
				const m = LINK_SPLIT_RE.exec(value.slice(comma));
				if (m && m.index === 0) return comma;
			}
		}
		comma = value.indexOf(',', comma + 1);
	}
	return -1;
}

function sliceTrim(s: string, a: number, b: number): string {
	while (a < b && isAsciiWs(s.charCodeAt(a))) a++;
	while (b > a && isAsciiWs(s.charCodeAt(b - 1))) b--;
	if (a >= b) return '';
	if (s.charCodeAt(a) > 127 || s.charCodeAt(b - 1) > 127)
		return s.slice(a, b).trim();
	return s.slice(a, b);
}

export function rewriteLinkHeader(
	value: string,
	route: (
		target: string,
		params: Record<string, string>,
		raw: Record<string, string>,
	) => { href: string; rewritten: boolean },
): string {
	const len = value.length;
	let pos = 0;
	let out = '';
	let first = true;
	while (pos <= len) {
		const comma = findNextLink(value, pos, len);
		const entryEnd = comma === -1 ? len : comma;
		if (!first) out += ',';
		first = false;
		let lt = pos;
		while (lt < entryEnd && isAsciiWs(value.charCodeAt(lt))) lt++;
		if (lt < entryEnd && value.charCodeAt(lt) > 127) {
			const link = value.slice(pos, entryEnd);
			const match = LINK_ENTRY_RE.exec(link);
			if (!match) {
				out += link;
				if (comma === -1) break;
				pos = comma + 1;
				continue;
			}
			lt = pos + link.indexOf('<');
		}
		if (lt >= entryEnd || value.charCodeAt(lt) !== 60) {
			out += pos === 0 && entryEnd === len ? value : value.slice(pos, entryEnd);
			if (comma === -1) break;
			pos = comma + 1;
			continue;
		}
		const gt = value.indexOf('>', lt + 1);
		if (gt === -1 || gt >= entryEnd) {
			out += pos === 0 && entryEnd === len ? value : value.slice(pos, entryEnd);
			if (comma === -1) break;
			pos = comma + 1;
			continue;
		}
		const target = value.slice(lt + 1, gt);
		// each parameter lower-cased (`params`) and as written (`raw`: an
		// integrity's digests are case-sensitive)
		const params: Record<string, string> = {};
		const raw: Record<string, string> = {};
		let start = gt + 1;
		while (start <= entryEnd) {
			let semi = value.indexOf(';', start);
			if (semi === -1 || semi > entryEnd) semi = entryEnd;
			let eq = value.indexOf('=', start);
			if (eq === -1 || eq >= semi) eq = -1;
			const name = sliceTrim(value, start, eq === -1 ? semi : eq);
			if (name) {
				const lowerName = name.toLowerCase();
				const paramValue =
					eq === -1 ? '' : stripOuterQuotes(sliceTrim(value, eq + 1, semi));
				raw[lowerName] = paramValue;
				params[lowerName] = paramValue.toLowerCase();
			}
			if (semi === entryEnd) break;
			start = semi + 1;
		}
		try {
			const { href, rewritten } = route(target, params, raw);
			const tail = value.slice(gt + 1, entryEnd);
			const rest =
				rewritten && raw.integrity !== undefined
					? tail.replace(LINK_INTEGRITY_RE, '')
					: tail;
			out += `<${href}>${rest}`;
		} catch (error) {
			out += pos === 0 && entryEnd === len ? value : value.slice(pos, entryEnd);
		}
		if (comma === -1) break;
		pos = comma + 1;
	}
	return out;
}

export function isStandardHeader(header: string) {
	return (
		standardHeaderMap.has(header) ||
		standardHeaderMap.has(header.toLowerCase())
	);
}
