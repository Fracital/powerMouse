// Whether bytes match a load's integrity metadata (./sri.ts), by the
// digests of ./sha.ts: the bytes the service worker serves for a load the
// browser must refuse (refusalBytes), and a data: script's or stylesheet's
// check in a document (src/inject/dom/modules/DOMAttributes.ts), where it is
// a deferred part of the document bundle (src/inject/dom/deferred.ts) with
// the page's policy checks, which share the digests, and with the bytes of
// the data: URL it checks.
import { decodeBase64Strict } from './base64';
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
const textEncoder = new TextEncoder();
const EMPTY_BYTES = new Uint8Array(0);
function encodeAsciiOrUtf8(text: string): Uint8Array {
	const len = text.length;
	if (len === 0) return EMPTY_BYTES;
	if (len <= 128) {
		const out = new Uint8Array(len);
		for (let i = 0; i < len; i++) {
			const c = text.charCodeAt(i);
			if (c >= 0x80) return textEncoder.encode(text);
			out[i] = c;
		}
		return out;
	}
	return textEncoder.encode(text);
}

export function refusalBytes(metadata: string): Uint8Array | null {
	if (!strongestItems(metadata).length) return null;
	for (let n = 0; ; n++) {
		let bytes: Uint8Array;
		if (n === 0) {
			bytes = EMPTY_BYTES;
		} else {
			const digits = String(n);
			const dLen = digits.length;
			bytes = new Uint8Array(dLen + 4);
			bytes[0] = 47; // '/'
			bytes[1] = 42; // '*'
			for (let i = 0; i < dLen; i++) bytes[i + 2] = digits.charCodeAt(i);
			bytes[dLen + 2] = 42; // '*'
			bytes[dLen + 3] = 47; // '/'
		}
		if (!integrityHoldsSync(bytes, metadata)) return bytes;
	}
}

/**
 * The bytes of a data: URL, as the fetch spec's data: URL processor makes
 * them: the body percent-decoded, and base64-decoded where the type says
 * `;base64`; null for one the browser would not load
 */
const textDecoder = new TextDecoder('utf-8');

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
	if (
		url.length < 6 ||
		(url.charCodeAt(0) | 32) !== 100 ||
		(url.charCodeAt(1) | 32) !== 97 ||
		(url.charCodeAt(2) | 32) !== 116 ||
		(url.charCodeAt(3) | 32) !== 97 ||
		url.charCodeAt(4) !== 58
	) {
		return null;
	}
	const comma = url.indexOf(',', 5);
	if (comma === -1) return null;
	const header = url.slice(5, comma);
	const hash = url.indexOf('#', comma + 1);
	const body = hash === -1 ? url.slice(comma + 1) : url.slice(comma + 1, hash);
	const isBase64 =
		header.indexOf(';') !== -1 && /;\s*base64\s*$/i.test(header);
	if (isBase64) {
		const decoded = decodeBase64Strict(body);
		if (decoded !== null) return decoded;
		if (body.indexOf('%') === -1) return null;
	} else if (body.indexOf('%') === -1) {
		return encodeAsciiOrUtf8(body);
	}
	const encoded = encodeAsciiOrUtf8(body);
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
