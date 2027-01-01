// Byte strings: a header's bytes as JS has them, one character a byte
// (U+0000 to U+00FF), the way a browser exposes a header value and the
// transport hands one over.

const PAST_ASCII_RE = /[\u0080-\uffff]/;

/** whether `text` has a character past ASCII */
export const pastASCII = (text: string) => PAST_ASCII_RE.test(text);

/**
 * A byte string read as UTF-8, or null when its bytes are not UTF-8. escape
 * writes each byte as %XX, which decodeURIComponent reads as UTF-8 and
 * refuses when it is not (and a character past U+00FF, no byte at all, as
 * %uXXXX).
 */
export function utf8Text(bytes: string): string | null {
	if (!PAST_ASCII_RE.test(bytes)) return bytes;
	try {
		return decodeURIComponent(escape(bytes));
	} catch (error) {
		return null;
	}
}

let encoder: TextEncoder | undefined;

/** `text` as its UTF-8 bytes, a character each (a lone surrogate as U+FFFD's) */
export function utf8Bytes(text: string): string {
	if (!PAST_ASCII_RE.test(text)) return text;
	encoder ??= new TextEncoder();
	const encoded = encoder.encode(text);
	const len = encoded.length;
	let bytes = '';
	if (len < 32) {
		for (let i = 0; i < len; i++) bytes += String.fromCharCode(encoded[i]);
		return bytes;
	}
	for (let i = 0; i < len; i += 8192) {
		bytes += String.fromCharCode.apply(
			null,
			encoded.subarray(i, i + 8192) as unknown as number[],
		);
	}
	return bytes;
}
