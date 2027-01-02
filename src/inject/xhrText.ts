// How an XMLHttpRequest turns its bytes into text, as the XHR standard says:
// the charset of overrideMimeType() wins over the response's Content-Type
// charset, a byte order mark wins over both, with neither an XML response
// under the default type ('', not 'text') is read in the encoding its XML
// declaration names, and otherwise the text is UTF-8. A page reading binary through responseText relies on this: it
// overrides the type with `charset=x-user-defined`, which maps every byte
// past 0x7F to U+F780..U+F7FF so `charCodeAt(i) & 0xff` gives the byte back.

// taken when the bundle loads, before page code can replace it
const NativeTextDecoder = TextDecoder;
const decodeBytes = Function.prototype.call.bind(
	NativeTextDecoder.prototype.decode,
) as (decoder: TextDecoder, input: BufferSource) => string;
let utf8: TextDecoder | undefined;
const utf8Decoder = () => (utf8 ??= new NativeTextDecoder('utf-8'));
let latin1: TextDecoder | undefined;
const latin1Decoder = () => (latin1 ??= new NativeTextDecoder('latin1'));

export interface MimeType {
	essence: string;
	charset: string | null;
}

const TOKEN = /^[!#$%&'*+.^_`|~0-9a-z-]+\/[!#$%&'*+.^_`|~0-9a-z-]+$/;
function stripQuotes(s: string): string {
	const len = s.length;
	if (len < 2 || s.charCodeAt(0) !== 34 || s.charCodeAt(len - 1) !== 34)
		return s;
	for (let i = 1; i < len - 1; i++) {
		const c = s.charCodeAt(i);
		if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) return s;
	}
	return s.slice(1, -1);
}

/** a MIME type string's essence and charset, null when it does not parse */
export function parseMime(value: string | null): MimeType | null {
	if (value === null) return null;
	const semi = value.indexOf(';');
	const essence = (semi < 0 ? value : value.slice(0, semi))
		.trim()
		.toLowerCase();
	if (!TOKEN.test(essence)) return null;
	let charset: string | null = null;
	let pos = semi;
	while (pos >= 0) {
		const start = pos + 1;
		const next = value.indexOf(';', start);
		const end = next < 0 ? value.length : next;
		const eq = value.indexOf('=', start);
		if (eq >= 0 && eq < end && eq - start >= 7) {
			let ks = start;
			let ke = eq;
			let nonAscii = false;
			while (ks < ke) {
				const c = value.charCodeAt(ks);
				if (c === 32 || (c >= 9 && c <= 13)) ks++;
				else {
					if (c >= 128) nonAscii = true;
					break;
				}
			}
			while (ke > ks) {
				const c = value.charCodeAt(ke - 1);
				if (c === 32 || (c >= 9 && c <= 13)) ke--;
				else {
					if (c >= 128) nonAscii = true;
					break;
				}
			}
			let isCharset = false;
			if (nonAscii) {
				const key = value.slice(start, eq).trim();
				isCharset =
					key.length === 7 &&
					(key === 'charset' || key.toLowerCase() === 'charset');
			} else if (ke - ks === 7) {
				isCharset =
					(value.charCodeAt(ks) | 32) === 99 &&
					(value.charCodeAt(ks + 1) | 32) === 104 &&
					(value.charCodeAt(ks + 2) | 32) === 97 &&
					(value.charCodeAt(ks + 3) | 32) === 114 &&
					(value.charCodeAt(ks + 4) | 32) === 115 &&
					(value.charCodeAt(ks + 5) | 32) === 101 &&
					(value.charCodeAt(ks + 6) | 32) === 116;
			}
			if (isCharset) {
				charset = stripQuotes(value.slice(eq + 1, end).trim()) || null;
				break;
			}
		}
		pos = next;
	}
	return { essence, charset };
}

/** what overrideMimeType keeps for `value` (an invalid type is octet-stream) */
export function overrideMime(value: unknown): MimeType {
	return (
		parseMime(String(value)) ?? {
			essence: 'application/octet-stream',
			charset: null,
		}
	);
}

/**
 * The response's final MIME type: the override's essence when there is one,
 * and the override's charset, else the response's
 */
export function finalMime(
	override: MimeType | null,
	contentType: string | null,
): MimeType {
	if (override?.essence && override.charset !== null) {
		return { essence: override.essence, charset: override.charset };
	}
	const response = parseMime(contentType);
	return {
		essence: override?.essence ?? response?.essence ?? '',
		charset: override?.charset ?? response?.charset ?? null,
	};
}

/** whether a MIME type essence is an XML one (text/xml, application/xml, +xml) */
export function isXMLType(essence: string): boolean {
	return (
		essence === 'text/xml' ||
		essence === 'application/xml' ||
		essence.endsWith('+xml')
	);
}

const XML_DECLARATION =
	/^<\?xml\s+version\s*=\s*(["'])[^"']*\1\s+encoding\s*=\s*(["'])([A-Za-z][\w.-]*)\2/;

/** the encoding an XML declaration at the start of `view` names, or null */
function declaredEncoding(view: Uint8Array<ArrayBuffer>): string | null {
	if (
		view.length < 5 ||
		view[0] !== 0x3c ||
		view[1] !== 0x3f ||
		view[2] !== 0x78 ||
		view[3] !== 0x6d ||
		view[4] !== 0x6c
	)
		return null;
	const limit = view.length < 1024 ? view.length : 1024;
	let end = limit;
	for (let i = 5; i < limit - 1; i++) {
		if (view[i] === 0x3f && view[i + 1] === 0x3e) {
			end = i + 2;
			break;
		}
	}
	const head = decodeBytes(latin1Decoder(), view.subarray(0, end));
	return XML_DECLARATION.exec(head)?.[3] ?? null;
}

/**
 * The response text for `bytes` under `charset`, as the browser decodes it;
 * `xml`: an XML response under the default type, whose declaration may name
 * the encoding
 */
export function decodeText(
	bytes: ArrayBuffer,
	charset: string | null,
	xml = false,
): string {
	if (bytes.byteLength === 0) return '';
	const view = new Uint8Array(bytes);
	let label = charset ?? (xml ? declaredEncoding(view) : null) ?? 'utf-8';
	if (view[0] === 0xef && view[1] === 0xbb && view[2] === 0xbf) label = 'utf-8';
	else if (view[0] === 0xfe && view[1] === 0xff) label = 'utf-16be';
	else if (view[0] === 0xff && view[1] === 0xfe) label = 'utf-16le';
	let decoder: TextDecoder;
	if (
		label === 'utf-8' ||
		label === 'UTF-8' ||
		(label.length === 5 &&
			(label.charCodeAt(0) | 32) === 117 &&
			(label.charCodeAt(1) | 32) === 116 &&
			(label.charCodeAt(2) | 32) === 102 &&
			label.charCodeAt(3) === 45 &&
			label.charCodeAt(4) === 56) ||
		(label.length === 4 &&
			(label.charCodeAt(0) | 32) === 117 &&
			(label.charCodeAt(1) | 32) === 116 &&
			(label.charCodeAt(2) | 32) === 102 &&
			label.charCodeAt(3) === 56)
	) {
		decoder = utf8Decoder();
	} else {
		try {
			decoder = new NativeTextDecoder(label);
		} catch (error) {
			// a label the Encoding standard does not know means UTF-8
			decoder = utf8Decoder();
		}
	}
	return decodeBytes(decoder, view);
}
