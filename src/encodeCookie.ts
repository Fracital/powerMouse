// https://stackoverflow.com/a/45536811

const validChars =
	"abdefghijklmnqrstuvxyzABDEFGHIJKLMNQRSTUVXYZ0123456789!#$%&'()*+-./:<>?@[]^_`{|}~";
const VALID_ASCII = new Uint8Array(128);
for (let i = 0; i < validChars.length; i++)
	VALID_ASCII[validChars.charCodeAt(i)] = 1;
const COOKIE_COST = new Uint8Array(128);
for (let c = 0; c < 128; c++)
	COOKIE_COST[c] = VALID_ASCII[c] && c !== 0x25 ? 1 : 3;

/** length of encodeCookie(JSON.stringify(JSON.stringify(part))) without allocations */
export function encodedDoubleJsonLength(part: string): number {
	const len = part.length;
	// Outer/inner quotes: "\" ... \"" => %22%5c%22 (3+3+3 = 9) on each side
	let cost = 18;
	for (let i = 0; i < len; i++) {
		const c = part.charCodeAt(i);
		if (c < 128) {
			if (c >= 0x20) {
				if (c === 0x22 || c === 0x5c)
					cost += 12; // \\\" or \\\\ => 4*3
				else cost += COOKIE_COST[c];
			} else if (c === 8 || c === 9 || c === 10 || c === 12 || c === 13) {
				cost += 7; // \\b \\t \\n \\f \\r => %5c%5c (6) + letter (1)
			} else {
				// \u00xx: `c` (0x63) and `w` (0x77) are omitted from validChars
				// so their hex digits encode as %xx (3 bytes instead of 1)
				cost += c === 0x1c ? 13 : 11;
			}
		} else if (c <= 0xff) {
			cost += 3;
		} else if (c >= 0xd800 && c <= 0xdbff) {
			const next = i + 1 < len ? part.charCodeAt(i + 1) : 0;
			if (next >= 0xdc00 && next <= 0xdfff) {
				cost += 12; // surrogate pair: 2 * %uXXXX
				i++;
			} else {
				// lone high surrogate => \\udXXX (`c` in any hex nibble adds +2)
				cost +=
					11 +
					(((c >>> 8) & 0xf) === 0xc ? 2 : 0) +
					(((c >>> 4) & 0xf) === 0xc ? 2 : 0) +
					((c & 0xf) === 0xc ? 2 : 0);
			}
		} else if (c >= 0xdc00 && c <= 0xdfff) {
			// lone low surrogate => \\udXXX (`c` in any hex nibble adds +2)
			cost +=
				11 +
				(((c >>> 8) & 0xf) === 0xc ? 2 : 0) +
				(((c >>> 4) & 0xf) === 0xc ? 2 : 0) +
				((c & 0xf) === 0xc ? 2 : 0);
		} else {
			cost += 6; // %uXXXX
		}
	}
	return cost;
}
const HEX = '0123456789abcdef';
const HEX2 = new Array<string>(256);
const BYTE_HEX = new Array<string>(256);
for (let i = 0; i < 256; i++) {
	const pair = HEX[i >>> 4] + HEX[i & 0xf];
	HEX2[i] = pair;
	BYTE_HEX[i] = '%' + pair;
}
const HEX_VAL = new Int8Array(128);
HEX_VAL.fill(-1);
for (let i = 0; i < 10; i++) HEX_VAL[48 + i] = i;
for (let i = 0; i < 6; i++) {
	HEX_VAL[65 + i] = 10 + i;
	HEX_VAL[97 + i] = 10 + i;
}

function hexVal(code: number): number {
	return code < 128 ? HEX_VAL[code] : -1;
}

export function validCookie(cookie: string): boolean {
	for (let i = 0; i < cookie.length; i++) {
		const code = cookie.charCodeAt(i);
		if (code >= 128 || !VALID_ASCII[code]) {
			return false;
		}
	}

	return true;
}

export function encodeCookie(cookie: string): string {
	let result = '';
	let start = 0;

	for (let i = 0; i < cookie.length; i++) {
		const code = cookie.charCodeAt(i);
		if (code < 128 && VALID_ASCII[code] && code !== 0x25) continue;

		if (i > start) result += cookie.slice(start, i);
		// a code unit past U+00FF (UTF-8 text, U+FFFD) needs four digits; `u`
		// is no hex digit, so the two forms cannot be confused
		result +=
			code > 0xff
				? '%u' + HEX2[(code >>> 8) & 0xff] + HEX2[code & 0xff]
				: BYTE_HEX[code];
		start = i + 1;
	}

	if (start === 0) return cookie;
	return start < cookie.length ? result + cookie.slice(start) : result;
}

const JSON_COOKIE_ASCII_COST = new Uint8Array(128);
for (let c = 0; c < 128; c++) {
	// Subtract the surrounding %22 quotes (6 chars) from JSON.stringify output.
	JSON_COOKIE_ASCII_COST[c] =
		encodeCookie(JSON.stringify(String.fromCharCode(c))).length - 6;
}

/**
 * Returns the largest `end` in `[at, text.length]` whose
 * `encodeCookie(JSON.stringify(text.slice(at, end))).length` is at most
 * `maxLength` (never splitting a surrogate pair).
 */
export function encodedJsonLengthPrefix(
	text: string,
	at: number,
	maxLength: number,
): number {
	const len = text.length;
	let cost = 6; // opening and closing %22 quotes
	if (cost > maxLength) return at;
	let i = at;
	while (i < len) {
		const code = text.charCodeAt(i);
		if (code < 128) {
			const add = JSON_COOKIE_ASCII_COST[code];
			if (cost + add > maxLength) return i;
			cost += add;
			i++;
			continue;
		}
		if (code <= 0xff) {
			if (cost + 3 > maxLength) return i;
			cost += 3;
			i++;
			continue;
		}
		if (code >= 0xd800 && code <= 0xdbff) {
			if (i + 1 < len) {
				const next = text.charCodeAt(i + 1);
				if (next >= 0xdc00 && next <= 0xdfff) {
					if (cost + 12 > maxLength) return i;
					cost += 12;
					i += 2;
					continue;
				}
			}
			// Lone high surrogate: JSON.stringify escapes it as \udxxx (3 + 5, plus 2 for any 'c' hex digit).
			const add =
				8 +
				((code & 0xf00) === 0xc00 ? 2 : 0) +
				((code & 0x0f0) === 0x0c0 ? 2 : 0) +
				((code & 0x00f) === 0x00c ? 2 : 0);
			if (cost + add > maxLength) return i;
			cost += add;
			i++;
			continue;
		}
		if (code >= 0xdc00 && code <= 0xdfff) {
			const add =
				8 +
				((code & 0xf00) === 0xc00 ? 2 : 0) +
				((code & 0x0f0) === 0x0c0 ? 2 : 0) +
				((code & 0x00f) === 0x00c ? 2 : 0);
			if (cost + add > maxLength) return i;
			cost += add;
			i++;
			continue;
		}
		if (cost + 6 > maxLength) return i;
		cost += 6;
		i++;
	}
	return len;
}

/**
 * Largest `end` in `[offset, value.length]` such that
 * `encodeCookie(JSON.stringify(JSON.stringify(value.slice(offset, end)))).length <= maxBytes`,
 * without splitting a valid surrogate pair or allocating intermediate strings.
 */
export function encodedDoubleJsonLengthPrefix(
	value: string,
	offset: number,
	maxBytes: number,
): number {
	const len = value.length;
	// Framing: outer '"' (%22=3) + inner '\"' (%5C%22=6) on both ends = 18.
	let cost = 18;
	let i = offset;
	while (i < len) {
		const code = value.charCodeAt(i);
		let add: number;
		let step = 1;
		if (code === 34 || code === 92) {
			// '"' -> \\" -> %5c%5c%5c%22 (12); '\' -> \\\\ -> %5c%5c%5c%5c (12)
			add = 12;
		} else if (
			code === 8 ||
			code === 9 ||
			code === 10 ||
			code === 12 ||
			code === 13
		) {
			// \b,\t,\n,\f,\r -> \\x -> %5c%5cx (7)
			add = 7;
		} else if (code < 32) {
			// other C0 control -> \\u00xx -> %5c%5cu00xx (11); hex 'c' encodes as %63 (+2)
			add = (code & 0xf) === 12 ? 13 : 11;
		} else if (code >= 0xd800 && code <= 0xdfff) {
			if (
				code <= 0xdbff &&
				i + 1 < len &&
				value.charCodeAt(i + 1) >= 0xdc00 &&
				value.charCodeAt(i + 1) <= 0xdfff
			) {
				// Valid surrogate pair: two %uXXXX sequences = 12
				add = 12;
				step = 2;
			} else {
				// Lone surrogate -> \\udxxx -> %5c%5cudxxx (11); each hex 'c' adds +2
				add =
					11 +
					(((code >>> 8) & 0xf) === 12 ? 2 : 0) +
					(((code >>> 4) & 0xf) === 12 ? 2 : 0) +
					((code & 0xf) === 12 ? 2 : 0);
			}
		} else if (code > 0xff) {
			// BMP > 0xFF -> %uXXXX (6)
			add = 6;
		} else if (code < 128 && VALID_ASCII[code] && code !== 0x25) {
			add = 1;
		} else {
			// %xx (3)
			add = 3;
		}
		if (cost + add > maxBytes) break;
		cost += add;
		i += step;
	}
	return i;
}

export function decodeCookie(cookie: string): string {
	let at = cookie.indexOf('%');
	if (at === -1) return cookie;

	let result = '';
	let start = 0;

	while (at !== -1) {
		if (at > start) result += cookie.slice(start, at);
		if (cookie.charCodeAt(at + 1) === 117) {
			const h0 =
				at + 5 < cookie.length ? hexVal(cookie.charCodeAt(at + 2)) : -1;
			const h1 =
				at + 5 < cookie.length ? hexVal(cookie.charCodeAt(at + 3)) : -1;
			const h2 =
				at + 5 < cookie.length ? hexVal(cookie.charCodeAt(at + 4)) : -1;
			const h3 =
				at + 5 < cookie.length ? hexVal(cookie.charCodeAt(at + 5)) : -1;
			const code =
				h0 >= 0 && h1 >= 0 && h2 >= 0 && h3 >= 0
					? (h0 << 12) | (h1 << 8) | (h2 << 4) | h3
					: parseInt(cookie.slice(at + 2, at + 6), 16);
			result += String.fromCharCode(code);
			start = at + 6;
		} else {
			const h0 =
				at + 2 < cookie.length ? hexVal(cookie.charCodeAt(at + 1)) : -1;
			const h1 =
				at + 2 < cookie.length ? hexVal(cookie.charCodeAt(at + 2)) : -1;
			const code =
				h0 >= 0 && h1 >= 0
					? (h0 << 4) | h1
					: parseInt(cookie.slice(at + 1, at + 3), 16);
			result += String.fromCharCode(code);
			start = at + 3;
		}
		at = cookie.indexOf('%', start);
	}

	return start < cookie.length ? result + cookie.slice(start) : result;
}

/** the most of an encoded answer one sync bridge cookie carries */
export const SYNC_CHUNK = 4000;

/**
 * The cookies that carry the service worker's answer to a synchronous
 * request, in the order to set them: the chunks, then the main cookie named
 * `id`, whose value is the number of chunks and the first piece, so a page
 * that sees it sees the whole answer. The count is that of the chunks left
 * once the first piece is cut (room is kept for a five-digit count); counted
 * from the whole length, it came out one short when the answer ran a
 * character or two past a multiple of the chunk size, and the page decoded a
 * cut answer ("Bad control character in string literal in JSON").
 */
export function splitAnswer(id: string, encoded: string): [string, string][] {
	if (encoded.length <= SYNC_CHUNK - 6) return [[id, `0,${encoded}`]];
	const head = encoded.slice(0, SYNC_CHUNK - 6);
	const rest = encoded.slice(head.length);
	const count = Math.ceil(rest.length / SYNC_CHUNK);
	const cookies: [string, string][] = [];
	for (let i = 0; i < count; i++)
		cookies.push([
			`${id}${i}`,
			rest.slice(i * SYNC_CHUNK, (i + 1) * SYNC_CHUNK),
		]);
	cookies.push([id, `${count},${head}`]);
	return cookies;
}

/**
 * A real cookie of the proxy origin the worker sets to a new value each time
 * an emulated service worker wrote the jar (its Cookie Store API). A
 * document's emulated document.cookie keeps what it read until something
 * says the jar changed, and the worker's word for other changes is a message
 * a page spinning on the bridge never hears; this one a read sees at once,
 * as natively a cookie a service worker set is in document.cookie at once.
 * A STomp loaded through this one waits on exactly that: its bridge's
 * answers are cookies its service worker sets.
 */
export const JAR_TURN_COOKIE = 'sync-jar-turn';

function findCookie(cookies: string, name: string): string | null {
	const needle = `${name}=`;
	let pos = cookies.indexOf(needle);
	while (pos !== -1) {
		if (
			pos === 0 ||
			(pos >= 2 &&
				cookies.charCodeAt(pos - 1) === 32 &&
				cookies.charCodeAt(pos - 2) === 59)
		) {
			const start = pos + needle.length;
			const end = cookies.indexOf(';', start);
			return end === -1 ? cookies.slice(start) : cookies.slice(start, end);
		}
		pos = cookies.indexOf(needle, pos + 1);
	}
	return null;
}

/**
 * The answer `splitAnswer` left in `cookies` (a `document.cookie` string) and
 * the names of the cookies that carried it, or null while it is not all there.
 */
export function joinAnswer(
	cookies: string,
	id: string,
): { value: string; names: string[] } | null {
	const raw = findCookie(cookies, id);
	if (raw === null) return null;
	const comma = raw.indexOf(',');
	if (comma <= 0) return null;
	let count = 0;
	for (let i = 0; i < comma; i++) {
		const c = raw.charCodeAt(i);
		if (c < 48 || c > 57) return null;
		count = count * 10 + (c - 48);
	}
	const names = [id];
	let value = raw.slice(comma + 1);
	for (let i = 0; i < count; i++) {
		const chunkName = `${id}${i}`;
		const chunk = findCookie(cookies, chunkName);
		if (chunk === null) return null;
		names.push(chunkName);
		value += chunk;
	}
	return { value, names };
}
