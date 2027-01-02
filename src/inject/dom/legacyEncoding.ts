// What a document in a legacy encoding needs to encode a URL's query and a
// form's submission in it (DocumentClient.encodingParse, the FormQuery
// module): a deferred part (./deferredParts.ts), evaluated only once a page
// in such an encoding routes a URL or submits a form with text that the
// encoding writes otherwise than UTF-8. The encoder itself is the browser's,
// a link of the document (DocumentClient.legacyEncoder).

/** the document's legacy encoding and the browser's encoder for it */
export interface LegacyEncoder {
	/** the encoding, by Chrome's name for it (`Shift_JIS`) */
	encoding: string;
	/**
	 * `text` percent-encoded as the URL parser encodes a special URL's
	 * query in the encoding (a character it lacks as `%26%23<code
	 * point>%3B`); a `#` ends it and ASCII tabs and newlines go, as the
	 * parser has them. `fragment`: the query is not the input's end (its
	 * trailing spaces stay)
	 */
	encode: (text: string, fragment: boolean) => string;
}

const NON_ASCII_RE = /[^\0-\x7f]/;
const CHARSET_SPLIT_RE = /[\t\n\f\r ,]+/;
function isUnicodeEncoding(name: string): boolean {
	const len = name.length;
	if (len === 5) {
		return (
			name === 'utf-8' ||
			name === 'UTF-8' ||
			((name.charCodeAt(0) | 32) === 117 &&
				(name.charCodeAt(1) | 32) === 116 &&
				(name.charCodeAt(2) | 32) === 102 &&
				name.charCodeAt(3) === 45 &&
				name.charCodeAt(4) === 56)
		);
	}
	if (len === 8) {
		if (
			name === 'utf-16le' ||
			name === 'utf-16be' ||
			name === 'UTF-16LE' ||
			name === 'UTF-16BE'
		)
			return true;
		const c6 = name.charCodeAt(6) | 32;
		return (
			(name.charCodeAt(0) | 32) === 117 &&
			(name.charCodeAt(1) | 32) === 116 &&
			(name.charCodeAt(2) | 32) === 102 &&
			name.charCodeAt(3) === 45 &&
			name.charCodeAt(4) === 49 &&
			name.charCodeAt(5) === 54 &&
			(c6 === 108 || c6 === 98) &&
			(name.charCodeAt(7) | 32) === 101
		);
	}
	return false;
}

const escapeQueryText = (text: string): string => {
	const len = text.length;
	let out = '';
	let last = 0;
	for (let i = 0; i < len; i++) {
		const c = text.charCodeAt(i);
		if (c === 37) {
			out += text.slice(last, i) + '%25';
			last = i + 1;
		} else if (c === 35) {
			out += text.slice(last, i) + '%23';
			last = i + 1;
		} else if (c === 9) {
			out += text.slice(last, i) + '%09';
			last = i + 1;
		} else if (c === 10) {
			out += text.slice(last, i) + '%0a';
			last = i + 1;
		} else if (c === 13) {
			out += text.slice(last, i) + '%0d';
			last = i + 1;
		}
	}
	return last === 0 ? text : out + text.slice(last);
};
function decodePctEncoded(encoded: string): string {
	let pct = encoded.indexOf('%');
	if (pct === -1) return encoded;
	const len = encoded.length;
	let out = '';
	let last = 0;
	while (pct !== -1 && pct + 2 < len) {
		const c1 = encoded.charCodeAt(pct + 1);
		const c2 = encoded.charCodeAt(pct + 2);
		const h1 =
			c1 >= 48 && c1 <= 57
				? c1 - 48
				: (c1 | 32) >= 97 && (c1 | 32) <= 102
					? (c1 | 32) - 87
					: -1;
		const h2 =
			c2 >= 48 && c2 <= 57
				? c2 - 48
				: (c2 | 32) >= 97 && (c2 | 32) <= 102
					? (c2 | 32) - 87
					: -1;
		if (h1 !== -1 && h2 !== -1) {
			out += encoded.slice(last, pct) + String.fromCharCode((h1 << 4) | h2);
			last = pct + 3;
			pct = encoded.indexOf('%', last);
		} else {
			pct = encoded.indexOf('%', pct + 1);
		}
	}
	return last === 0 ? encoded : out + encoded.slice(last);
}
const HEX_UPPER = '0123456789ABCDEF';
const PCT_HEX: string[] = new Array(256);
for (let b = 0; b < 256; b++) {
	PCT_HEX[b] = `%${HEX_UPPER[b >>> 4]}${HEX_UPPER[b & 15]}`;
}

/** whether `text` holds a byte ISO-2022-JP cannot encode as itself (SO, SI, ESC) */
const hasISO2022Escape = (text: string) =>
	text.includes('\u000e') || text.includes('\u000f') || text.includes('\u001b');

/** whether `text` encodes otherwise in `encoding` than in UTF-8 (what is not ASCII, and ISO-2022-JP's three escape bytes, which it lacks) */
const legacyText = (text: string, encoding: string): boolean =>
	NON_ASCII_RE.test(text) ||
	(encoding === 'ISO-2022-JP' && hasISO2022Escape(text));

/**
 * `input` with its query (from the first `?` to the fragment, if no `#`
 * came first) percent-encoded in the document's encoding, or null when
 * that writes nothing otherwise than UTF-8
 */
export function legacyQuery(
	input: string,
	encoder: LegacyEncoder,
): string | null {
	const start = input.indexOf('?');
	const hash = input.indexOf('#');
	if (start === -1 || (hash !== -1 && hash < start)) return null;
	const end = hash === -1 ? input.length : hash;
	const query = input.slice(start + 1, end);
	if (!legacyText(query, encoder.encoding)) return null;
	return (
		input.slice(0, start + 1) +
		encoder.encode(query, hash !== -1) +
		input.slice(end)
	);
}

/**
 * Which encoding a form's submission is in: the first encoding its
 * accept-charset names (split at spaces and commas), else the document's
 * (Chrome 157, measured: an accept-charset that names none is the
 * document's, where the HTML standard has UTF-8); `document` when that is
 * the document's legacy one (legacyFormQuery), `other` for another legacy
 * one
 */
const nativeTextDecoder = globalThis.TextDecoder;

export function formEncoding(
	acceptCharset: string | null,
	encoder: LegacyEncoder | null,
): 'utf-8' | 'document' | 'other' {
	let named = encoder?.encoding ?? 'utf-8';
	if (acceptCharset) {
		let s = 0;
		let e = acceptCharset.length;
		let wc: number;
		while (
			s < e &&
			((wc = acceptCharset.charCodeAt(s)) === 32 ||
				wc === 9 ||
				wc === 10 ||
				wc === 12 ||
				wc === 13)
		)
			s++;
		while (
			e > s &&
			((wc = acceptCharset.charCodeAt(e - 1)) === 32 ||
				wc === 9 ||
				wc === 10 ||
				wc === 12 ||
				wc === 13)
		)
			e--;
		if (
			e - s === 5 &&
			(acceptCharset.charCodeAt(s) | 32) === 117 &&
			(acceptCharset.charCodeAt(s + 1) | 32) === 116 &&
			(acceptCharset.charCodeAt(s + 2) | 32) === 102 &&
			acceptCharset.charCodeAt(s + 3) === 45 &&
			acceptCharset.charCodeAt(s + 4) === 56 &&
			globalThis.TextDecoder === nativeTextDecoder
		) {
			return 'utf-8';
		}
		for (const label of acceptCharset.split(CHARSET_SPLIT_RE)) {
			if (!label) continue;
			try {
				// (the realm's own TextDecoder: a page that replaced it misnames
				// only its own form's encoding)
				named = new globalThis.TextDecoder(label).encoding;
				break;
			} catch {
				// not an encoding: the next
			}
		}
	}
	if (isUnicodeEncoding(named)) return 'utf-8';
	return named.toLowerCase() === encoder?.encoding.toLowerCase()
		? 'document'
		: 'other';
}

/**
 * A GET form's entries as the browser's application/x-www-form-urlencoded
 * serializer writes them in the document's legacy encoding (formEncoding)
 */
export function legacyFormQuery(
	entries: [string, string][],
	encoder: LegacyEncoder,
): string {
	const component = (text: string): string => {
		let bytes = text;
		if (legacyText(text, encoder.encoding)) {
			// every character the parser would not hand on as it is (a `%`, a
			// `#`, a tab or newline) goes in escaped; the rest come back
			// percent-encoded or as they are, and are read back as bytes
			const encoded = encoder.encode(escapeQueryText(text), true);
			bytes = decodePctEncoded(encoded);
		}
		let out = '';
		for (let i = 0; i < bytes.length; i++) {
			const byte = bytes.charCodeAt(i);
			if (byte === 0x20) {
				out += '+';
			} else if (
				(byte >= 0x41 && byte <= 0x5a) ||
				(byte >= 0x61 && byte <= 0x7a) ||
				(byte >= 0x30 && byte <= 0x39) ||
				byte === 0x2a ||
				byte === 0x2d ||
				byte === 0x2e ||
				byte === 0x5f
			) {
				out += bytes[i];
			} else {
				out += PCT_HEX[byte];
			}
		}
		return out;
	};
	let result = '';
	for (let i = 0; i < entries.length; i++) {
		if (i > 0) result += '&';
		const entry = entries[i];
		result += `${component(entry[0])}=${component(entry[1])}`;
	}
	return result;
}
