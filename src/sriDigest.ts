// Whether bytes match a load's integrity metadata (./sri.ts), by the
// digests of ./sha.ts: the bytes the service worker serves for a load the
// browser must refuse (refusalBytes), and a data: script's or stylesheet's
// check in a document (src/inject/dom/modules/DOMAttributes.ts), where it is
// a deferred part of the document bundle (src/inject/dom/deferred.ts) with
// the page's policy checks, which share the digests, and with the bytes of
// the data: URL it checks.
import { decodeBase64 } from './base64';
import { digestBytes } from './sha';
import { strongestItems, type Algorithm } from './sri';

/** whether `bytes` match `metadata` as the browser checks them (metadata naming nothing valid matches anything) */
export function integrityHoldsSync(
	bytes: Uint8Array,
	metadata: string,
): boolean {
	const items = strongestItems(metadata);
	if (!items.length) return true;
	const digests = new Map<Algorithm, string>();
	return items.some(({ algorithm, digest }) => {
		if (!digests.has(algorithm))
			digests.set(algorithm, digestBytes(algorithm, bytes));
		return digests.get(algorithm) === digest;
	});
}

/**
 * Bytes that match none of `metadata`'s digests under the SRI rules
 * (integrityHoldsSync), for the browser to refuse; null when the metadata
 * names nothing valid, which anything matches
 */
export function refusalBytes(metadata: string): Uint8Array | null {
	if (!strongestItems(metadata).length) return null;
	const encoder = new TextEncoder();
	for (let n = 0; ; n++) {
		const bytes = encoder.encode(n ? `/*${n}*/` : '');
		if (!integrityHoldsSync(bytes, metadata)) return bytes;
	}
}

/**
 * The bytes of a data: URL, as the fetch spec's data: URL processor makes
 * them: the body percent-decoded, and base64-decoded where the type says
 * `;base64`; null for one the browser would not load
 */
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');
const B64_CLEAN_RE = /^[A-Za-z0-9+/]*={0,2}$/;

function hexNibble(code: number): number {
	if (code >= 48 && code <= 57) return code - 48;
	const lower = code | 32;
	if (lower >= 97 && lower <= 102) return lower - 87;
	return -1;
}

function binaryToBytes(binary: string): Uint8Array {
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}

export function dataURLBytes(url: string): Uint8Array | null {
	const comma = url.indexOf(',');
	if (!/^data:/i.test(url) || comma === -1) return null;
	const header = url.slice(5, comma);
	const hash = url.indexOf('#', comma + 1);
	const body = hash === -1 ? url.slice(comma + 1) : url.slice(comma + 1, hash);
	const isBase64 = /;\s*base64\s*$/i.test(header);
	if (isBase64) {
		if (B64_CLEAN_RE.test(body)) {
			const rem = body.length % 4;
			if (rem === 1 || (rem !== 0 && body.endsWith('='))) return null;
			return decodeBase64(body);
		}
		if (body.indexOf('%') === -1) {
			try {
				return binaryToBytes(atob(body.replace(/[\t\n\f\r ]/g, '')));
			} catch {
				return null;
			}
		}
	}
	const encoded = textEncoder.encode(body);
	const bytes: number[] = [];
	for (let i = 0; i < encoded.length; i++) {
		const b = encoded[i];
		if (b === 0x25 && i + 2 < encoded.length) {
			const h1 = hexNibble(encoded[i + 1]);
			const h2 = hexNibble(encoded[i + 2]);
			if (h1 !== -1 && h2 !== -1) {
				bytes.push((h1 << 4) | h2);
				i += 2;
				continue;
			}
		}
		bytes.push(b);
	}
	if (!isBase64) return Uint8Array.from(bytes);
	// forgiving-base64: ASCII whitespace goes, and padding is optional
	const ascii = new Uint8Array(bytes.length);
	let outLen = 0;
	for (let i = 0; i < bytes.length; i++) {
		const b = bytes[i];
		if (b === 9 || b === 10 || b === 12 || b === 13 || b === 32) continue;
		if (b >= 128) return null;
		ascii[outLen++] = b;
	}
	try {
		return binaryToBytes(
			atob(
				textDecoder.decode(
					outLen === ascii.length ? ascii : ascii.subarray(0, outLen),
				),
			),
		);
	} catch {
		return null;
	}
}

/**
 * Whether a data: URL's bytes match `metadata` (a data: script's or
 * stylesheet's check in a document, src/inject/dom/modules/DOMAttributes.ts),
 * or null for a URL the browser would not load
 */
export function dataIntegrity(url: string, metadata: string): boolean | null {
	const bytes = dataURLBytes(url);
	return bytes && integrityHoldsSync(bytes, metadata);
}
