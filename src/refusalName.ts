// The URL the worker sends a frame's redirect its parent's frame-src
// refuses to, its host naming the URL refused (./csp.ts refusalNamed reads
// it back): the service worker's, and in a document a deferred part's
// (src/inject/dom/siteEvents.ts), so no document bundle carries it. Its
// top level reads no global.
import { BASE32, NAMED_REFUSAL } from './csp';

/**
 * A URL like REFUSED_URL whose host names `url` (its origin alone when the
 * whole does not fit in a host name): where the worker sends a frame's
 * redirect its parent's frame-src refuses. Chrome names a refused
 * navigation by the URL it refused, its origin only when it is another
 * origin than the policy's document's, and the inject reads the host back
 * (refusalNamed) as the page's URL.
 */
// Lazy so top level reads no global.
let encoder: TextEncoder | null = null;

export function namedRefusal(url: string): string {
	const encode = (text: string) => {
		let bits = 0;
		let value = 0;
		let out = '';
		const len = text.length;
		let ascii = true;
		for (let i = 0; i < len; i++) {
			const c = text.charCodeAt(i);
			if (c > 0x7f) {
				ascii = false;
				break;
			}
			value = (value << 8) | c;
			bits += 8;
			while (bits >= 5) {
				out += BASE32[(value >>> (bits - 5)) & 31];
				bits -= 5;
			}
		}
		if (!ascii) {
			bits = 0;
			value = 0;
			out = '';
			if (!encoder) encoder = new TextEncoder();
			for (const byte of encoder.encode(text)) {
				value = (value << 8) | byte;
				bits += 8;
				while (bits >= 5) {
					out += BASE32[(value >>> (bits - 5)) & 31];
					bits -= 5;
				}
			}
		}
		if (bits) out += BASE32[(value << (5 - bits)) & 31];
		return out;
	};
	const hash = url.indexOf('#');
	let name = encode(hash === -1 ? url : url.slice(0, hash));
	if (name.length > 220) name = encode(new URL(url).origin);
	let chunked = name.slice(0, 60);
	for (let i = 60; i < name.length; i += 60) {
		chunked += `.${name.slice(i, i + 60)}`;
	}
	return `https://${chunked}${NAMED_REFUSAL}:1/`;
}
