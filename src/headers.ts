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
export function rewriteLinkHeader(
	value: string,
	route: (
		target: string,
		params: Record<string, string>,
		raw: Record<string, string>,
	) => { href: string; rewritten: boolean },
): string {
	return value
		.split(/,(?=\s*<)/)
		.map((link) => {
			const match = /^\s*<([^>]*)>(.*)$/s.exec(link);
			if (!match) return link;
			// each parameter lower-cased (`params`) and as written (`raw`: an
			// integrity's digests are case-sensitive)
			const params: Record<string, string> = {};
			const raw: Record<string, string> = {};
			for (const param of match[2].split(';')) {
				const [name, ...rest] = param.split('=');
				if (!name.trim()) continue;
				const value = rest.join('=').trim().replace(/^"|"$/g, '');
				raw[name.trim().toLowerCase()] = value;
				params[name.trim().toLowerCase()] = value.toLowerCase();
			}
			try {
				const { href, rewritten } = route(match[1], params, raw);
				const rest = rewritten
					? match[2].replace(/;\s*integrity\s*=\s*(?:"[^"]*"|[^;]*)/gi, '')
					: match[2];
				return `<${href}>${rest}`;
			} catch (error) {
				return link;
			}
		})
		.join(',');
}

export function isStandardHeader(header: string) {
	return lowercaseStandardHeaderNames.includes(header.toLowerCase());
}
