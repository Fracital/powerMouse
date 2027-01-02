// The xor codec's wire (docs/codec.md): what a routed URL's last segment
// is under `codec: 'xor'`. The text's bytes, each XORed with a byte of a
// stream drawn from the controller's key, in the URL-safe base64 alphabet
// without padding: no character of the URL stands in its route, where the
// codec before this one XORed one character in four (or none, with one key
// in fifteen) and left the rest as written.
//
// The bytes of a text: its characters when every one is ASCII (what a URL
// serializes to), else 0xFF and then every UTF-16 code unit, high byte
// first, so any string comes back as it was, a surrogate with no other
// half included.
//
// The stream: byte `n` is XORed with byte `n & 3` (from the low end) of
// `word(n >> 2)`, `word(j) = mix(mix(a + j * 0x9E3779B9) ^ b)` in 32-bit
// arithmetic, `a` and `b` the halves of the key, `mix` MurmurHash3's
// finalizer.
//
// Two things write this wire and they write the same bytes for every text
// and key: the module (rust/codec, `codec.wasm`, src/wasm/codec.ts)
// wherever a realm has it, and `seal` and `open` here wherever it does not
// (a realm that may not compile one, a text before the first instance).
// rust/host/codec.mjs and the codec suite hold the two together.

/** the URL-safe base64 alphabet */
const ALPHABET =
	'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const CODES = new Uint8Array(64);
/** a character code's six bits; 0xFF for one outside the alphabet */
const SIX = new Uint8Array(128).fill(0xff);
for (let at = 0; at < 64; at++) {
	CODES[at] = ALPHABET.charCodeAt(at);
	SIX[CODES[at]] = at;
}

/** what leads the bytes of a text that is not all ASCII */
const WIDE = 0xff;

function mix(x: number): number {
	x ^= x >>> 16;
	x = Math.imul(x, 0x85ebca6b);
	x ^= x >>> 13;
	x = Math.imul(x, 0xc2b2ae35);
	return x ^ (x >>> 16);
}

/** word `j` of the stream of the key `a`, `b` (an int32) */
export function streamWord(a: number, b: number, j: number): number {
	return mix(mix((a + Math.imul(j, 0x9e3779b9)) | 0) ^ b);
}

/**
 * The bytes of `text` written to `bytes` from its start, when every
 * character is ASCII and they fit: how many, or -1
 */
export function asciiInto(text: string, bytes: Uint8Array): number {
	const length = text.length;
	if (length > bytes.length) return -1;
	if (length >= 128) {
		if (asciiEncoder === undefined) {
			asciiEncoder =
				typeof TextEncoder === 'function' ? new TextEncoder() : null;
		}
		if (asciiEncoder !== null) {
			const res = asciiEncoder.encodeInto(text, bytes);
			return res.read === length && res.written === length ? length : -1;
		}
	}
	for (let at = 0; at < length; at++) {
		const unit = text.charCodeAt(at);
		if (unit > 0x7f) return -1;
		bytes[at] = unit;
	}
	return length;
}

/** the bytes of `text` (see the top of the file) */
export function bytesOf(text: string): Uint8Array {
	const ascii = new Uint8Array(text.length);
	if (asciiInto(text, ascii) !== -1) return ascii;
	const bytes = new Uint8Array(1 + text.length * 2);
	bytes[0] = WIDE;
	for (let at = 0; at < text.length; at++) {
		const unit = text.charCodeAt(at);
		bytes[1 + at * 2] = unit >> 8;
		bytes[2 + at * 2] = unit & 0xff;
	}
	return bytes;
}

let asciiEncoder: TextEncoder | null | undefined;
let asciiDecoder: TextDecoder | null | undefined;
let utf16beDecoder: TextDecoder | null | undefined;
let b64Pairs: string[] | undefined;

function getB64Pairs(): string[] {
	if (!b64Pairs) {
		const table = new Array<string>(4096);
		for (let i = 0; i < 64; i++) {
			const c0 = ALPHABET[i];
			const row = i << 6;
			for (let j = 0; j < 64; j++) table[row | j] = c0 + ALPHABET[j];
		}
		b64Pairs = table;
	}
	return b64Pairs;
}

const SCRATCH_SIZE = 512;
const sealScratch = new Uint8Array(SCRATCH_SIZE);
const openScratch = new Uint8Array(SCRATCH_SIZE);

/** ASCII bytes as a string */
export function asciiText(bytes: Uint8Array, len = bytes.length): string {
	if (len === 0) return '';
	if (len >= 48) {
		if (asciiDecoder === undefined) {
			asciiDecoder =
				typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null;
		}
		if (
			asciiDecoder !== null &&
			!(
				typeof SharedArrayBuffer === 'function' &&
				bytes.buffer instanceof SharedArrayBuffer
			)
		) {
			return asciiDecoder.decode(
				len === bytes.length ? bytes : bytes.subarray(0, len),
			);
		}
	}
	if (len <= SCRATCH_SIZE) {
		let out = '';
		let at = 0;
		const full = len & ~3;
		while (at < full) {
			out += String.fromCharCode(
				bytes[at],
				bytes[at + 1],
				bytes[at + 2],
				bytes[at + 3],
			);
			at += 4;
		}
		if (at < len) {
			const rem = len - at;
			if (rem === 1) out += String.fromCharCode(bytes[at]);
			else if (rem === 2) out += String.fromCharCode(bytes[at], bytes[at + 1]);
			else out += String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2]);
		}
		return out;
	}
	const src = len === bytes.length ? bytes : bytes.subarray(0, len);
	if (len <= 8192)
		return Reflect.apply(String.fromCharCode, null, src as unknown as number[]);
	let text = '';
	// (an argument list has a limit; a URL is rarely past the first piece)
	for (let at = 0; at < len; at += 8192)
		text += Reflect.apply(
			String.fromCharCode,
			null,
			src.subarray(at, at + 8192) as unknown as number[],
		);
	return text;
}

/**
 * The text `bytes` are the bytes of, or null when they are no text's: a
 * byte past ASCII without the lead, half a code unit, or the lead before
 * what is all ASCII (which is written without it: a text has one form)
 */
export function textOf(bytes: Uint8Array, len = bytes.length): string | null {
	if (len === 0) return '';
	if (bytes[0] !== WIDE) {
		const main = len & ~3;
		let at = 0;
		for (; at < main; at += 4) {
			if ((bytes[at] | bytes[at + 1] | bytes[at + 2] | bytes[at + 3]) > 0x7f)
				return null;
		}
		for (; at < len; at++) if (bytes[at] > 0x7f) return null;
		return asciiText(bytes, len);
	}
	if (len % 2 === 0) return null;
	let wide = false;
	let hasSurrogate = false;
	for (let at = 1; at < len; at += 2) {
		const hi = bytes[at];
		if (hi !== 0 || bytes[at + 1] > 0x7f) wide = true;
		if (hi >= 0xd8 && hi <= 0xdf) hasSurrogate = true;
	}
	if (!wide) return null;
	if (!hasSurrogate && len >= 65) {
		if (utf16beDecoder === undefined) {
			utf16beDecoder =
				typeof TextDecoder === 'function'
					? new TextDecoder('utf-16be', { ignoreBOM: true })
					: null;
		}
		if (
			utf16beDecoder !== null &&
			!(
				typeof SharedArrayBuffer === 'function' &&
				bytes.buffer instanceof SharedArrayBuffer
			)
		) {
			return utf16beDecoder.decode(bytes.subarray(1, len));
		}
	}
	let text = '';
	const units: number[] = [];
	for (let at = 1; at < len; at += 2) {
		units.push((bytes[at] << 8) | bytes[at + 1]);
		if (units.length === 8192) {
			text += String.fromCharCode.apply(null, units);
			units.length = 0;
		}
	}
	return text + String.fromCharCode.apply(null, units);
}

/** `bytes[0..len)` XORed in place with the stream of the key `a`, `b` from its first byte */
function mask(
	bytes: Uint8Array,
	a: number,
	b: number,
	len = bytes.length,
): Uint8Array {
	const full = len & ~3;
	let at = 0;
	for (let acc = a; at < full; at += 4, acc = (acc + 0x9e3779b9) | 0) {
		let x = mix(acc) ^ b;
		x ^= x >>> 16;
		x = Math.imul(x, 0x85ebca6b);
		x ^= x >>> 13;
		x = Math.imul(x, 0xc2b2ae35);
		const word = x ^ (x >>> 16);
		bytes[at] ^= word;
		bytes[at + 1] ^= word >>> 8;
		bytes[at + 2] ^= word >>> 16;
		bytes[at + 3] ^= word >>> 24;
	}
	if (at < len) {
		const word = streamWord(a, b, at >>> 2);
		bytes[at] ^= word;
		if (at + 1 < len) bytes[at + 1] ^= word >>> 8;
		if (at + 2 < len) bytes[at + 2] ^= word >>> 16;
	}
	return bytes;
}

let b64U16Pairs: Uint16Array | null = null;
let b64Scratch = new Uint8Array(0);
let b64ScratchU16 = new Uint16Array(b64Scratch.buffer);
let b64Utf8Decoder: TextDecoder | null = null;

function getB64U16Pairs(): Uint16Array {
	if (b64U16Pairs !== null) return b64U16Pairs;
	const table = new Uint16Array(4096);
	const isLE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
	for (let i = 0; i < 64; i++) {
		const c0 = ALPHABET.charCodeAt(i);
		const base = i << 6;
		for (let j = 0; j < 64; j++) {
			const c1 = ALPHABET.charCodeAt(j);
			table[base | j] = isLE ? c0 | (c1 << 8) : (c0 << 8) | c1;
		}
	}
	b64U16Pairs = table;
	return table;
}

/** `bytes` in the URL-safe base64 alphabet, without padding */
export function base64(bytes: Uint8Array, length = bytes.length): string {
	const rest = length % 3;
	const whole = length - rest;
	if (length > 128) {
		const outLen = (whole / 3) * 4 + (rest ? rest + 1 : 0);
		if (b64Scratch.length < outLen) {
			const cap = outLen + (outLen & 1);
			b64Scratch = new Uint8Array(cap);
			b64ScratchU16 = new Uint16Array(b64Scratch.buffer);
		}
		const u16Table = getB64U16Pairs();
		const u16 = b64ScratchU16;
		let at = 0;
		let o = 0;
		for (; at < whole; at += 3) {
			const bits = (bytes[at] << 16) | (bytes[at + 1] << 8) | bytes[at + 2];
			u16[o++] = u16Table[bits >> 12];
			u16[o++] = u16Table[bits & 0xfff];
		}
		if (rest) {
			const bits = (bytes[at] << 16) | (rest === 2 ? bytes[at + 1] << 8 : 0);
			u16[o] = u16Table[bits >> 12];
			if (rest === 2) {
				b64Scratch[outLen - 1] = ALPHABET.charCodeAt((bits >> 6) & 63);
			}
		}
		b64Utf8Decoder ??= new TextDecoder('utf-8');
		return b64Utf8Decoder.decode(b64Scratch.subarray(0, outLen));
	}
	const pairs = getB64Pairs();
	let out = '';
	let at = 0;
	for (; at < whole; at += 3) {
		const bits = (bytes[at] << 16) | (bytes[at + 1] << 8) | bytes[at + 2];
		out += pairs[bits >> 12] + pairs[bits & 0xfff];
	}
	if (rest) {
		const bits = (bytes[at] << 16) | (rest === 2 ? bytes[at + 1] << 8 : 0);
		out += pairs[bits >> 12];
		if (rest === 2) out += ALPHABET[(bits >> 6) & 63];
	}
	return out;
}

let lastUnbase64Len = 0;

/**
 * The bytes `text` is the base64 of, or null when it is none as `base64`
 * writes it: a character outside the alphabet, a length it never has, bits
 * set after the last byte
 */
function unbase64Into(text: string, out: Uint8Array | null): Uint8Array | null {
	const length = text.length;
	const rest = length % 4;
	if (rest === 1) return null;
	const whole = length - rest;
	const byteLen = (whole / 4) * 3 + (rest ? rest - 1 : 0);
	const bytes =
		out !== null && byteLen <= out.length ? out : new Uint8Array(byteLen);
	lastUnbase64Len = byteLen;
	// every character's six bits are OR-ed here: one outside the alphabet
	// leaves a bit above them set
	let seen = 0;
	let written = 0;
	let at = 0;
	for (; at < whole; at += 4) {
		const c0 = text.charCodeAt(at);
		const c1 = text.charCodeAt(at + 1);
		const c2 = text.charCodeAt(at + 2);
		const c3 = text.charCodeAt(at + 3);
		if ((c0 | c1 | c2 | c3) & ~0x7f) return null;
		const v0 = SIX[c0];
		const v1 = SIX[c1];
		const v2 = SIX[c2];
		const v3 = SIX[c3];
		seen |= v0 | v1 | v2 | v3;
		const bits = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
		bytes[written] = bits >> 16;
		bytes[written + 1] = bits >> 8;
		bytes[written + 2] = bits;
		written += 3;
	}
	if (rest) {
		const c0 = text.charCodeAt(at);
		const c1 = text.charCodeAt(at + 1);
		const v0 = c0 < 128 ? SIX[c0] : 0xff;
		const v1 = c1 < 128 ? SIX[c1] : 0xff;
		let v2 = 0;
		if (rest === 3) {
			const c2 = text.charCodeAt(at + 2);
			v2 = c2 < 128 ? SIX[c2] : 0xff;
		}
		seen |= v0 | v1 | v2;
		const bits = (v0 << 18) | (v1 << 12) | (v2 << 6);
		if (bits & (rest === 3 ? 0xff : 0xffff)) return null;
		bytes[written] = bits >> 16;
		if (rest === 3) bytes[written + 1] = bits >> 8;
	}
	return seen & 0xc0 ? null : bytes;
}

export function unbase64(text: string): Uint8Array | null {
	return unbase64Into(text, null);
}

/**
 * `bytes` sealed under the key `a`, `b`: the JavaScript side of the wire.
 * The bytes are the caller's to give up (they are XORed where they stand).
 */
export function seal(bytes: Uint8Array, a: number, b: number): string {
	return base64(mask(bytes, a, b));
}

/**
 * Seal `text` directly under the key `a`, `b` using a module scratch buffer
 * for ASCII strings up to 512 bytes (avoids per-call Uint8Array and subarray allocations).
 */
export function sealString(text: string, a: number, b: number): string {
	const len = asciiInto(text, sealScratch);
	if (len !== -1) {
		mask(sealScratch, a, b, len);
		return base64(sealScratch, len);
	}
	return seal(bytesOf(text), a, b);
}

/**
 * The bytes the seal `text` holds under the key `a`, `b`, or null when it
 * is no seal (see `unbase64`)
 */
export function open(text: string, a: number, b: number): Uint8Array | null {
	const bytes = unbase64(text);
	return bytes && mask(bytes, a, b);
}

/**
 * Open the seal `text` directly to a string using a module scratch buffer
 * for payloads up to 512 bytes (avoids per-call Uint8Array and subarray allocations).
 */
export function openString(text: string, a: number, b: number): string | null {
	const bytes = unbase64Into(text, openScratch);
	if (!bytes) return null;
	const len = lastUnbase64Len;
	mask(bytes, a, b, len);
	return textOf(bytes, len);
}

const HEX_LUT = new Int8Array(128).fill(-1);
for (let i = 0; i < 10; i++) HEX_LUT[48 + i] = i;
for (let i = 0; i < 6; i++) {
	HEX_LUT[65 + i] = 10 + i;
	HEX_LUT[97 + i] = 10 + i;
}

/** the key's two halves, `a` then `b`, of its 16 hex digits (0 for what is none) */
export function keyHalves(key: string): [number, number] {
	if (key.length === 16) {
		const a0 = key.charCodeAt(0);
		const a1 = key.charCodeAt(1);
		const a2 = key.charCodeAt(2);
		const a3 = key.charCodeAt(3);
		const a4 = key.charCodeAt(4);
		const a5 = key.charCodeAt(5);
		const a6 = key.charCodeAt(6);
		const a7 = key.charCodeAt(7);
		const b0 = key.charCodeAt(8);
		const b1 = key.charCodeAt(9);
		const b2 = key.charCodeAt(10);
		const b3 = key.charCodeAt(11);
		const b4 = key.charCodeAt(12);
		const b5 = key.charCodeAt(13);
		const b6 = key.charCodeAt(14);
		const b7 = key.charCodeAt(15);
		if (
			(a0 |
				a1 |
				a2 |
				a3 |
				a4 |
				a5 |
				a6 |
				a7 |
				b0 |
				b1 |
				b2 |
				b3 |
				b4 |
				b5 |
				b6 |
				b7) <
			128
		) {
			const h0 = HEX_LUT[a0]!;
			const h1 = HEX_LUT[a1]!;
			const h2 = HEX_LUT[a2]!;
			const h3 = HEX_LUT[a3]!;
			const h4 = HEX_LUT[a4]!;
			const h5 = HEX_LUT[a5]!;
			const h6 = HEX_LUT[a6]!;
			const h7 = HEX_LUT[a7]!;
			const l0 = HEX_LUT[b0]!;
			const l1 = HEX_LUT[b1]!;
			const l2 = HEX_LUT[b2]!;
			const l3 = HEX_LUT[b3]!;
			const l4 = HEX_LUT[b4]!;
			const l5 = HEX_LUT[b5]!;
			const l6 = HEX_LUT[b6]!;
			const l7 = HEX_LUT[b7]!;
			if (
				(h0 |
					h1 |
					h2 |
					h3 |
					h4 |
					h5 |
					h6 |
					h7 |
					l0 |
					l1 |
					l2 |
					l3 |
					l4 |
					l5 |
					l6 |
					l7) >=
				0
			) {
				return [
					(h0 << 28) |
						(h1 << 24) |
						(h2 << 20) |
						(h3 << 16) |
						(h4 << 12) |
						(h5 << 8) |
						(h6 << 4) |
						h7 |
						0,
					(l0 << 28) |
						(l1 << 24) |
						(l2 << 20) |
						(l3 << 16) |
						(l4 << 12) |
						(l5 << 8) |
						(l6 << 4) |
						l7 |
						0,
				];
			}
		}
	}
	return [
		parseInt(key.slice(0, 8), 16) | 0,
		parseInt(key.slice(8, 16), 16) | 0,
	];
}

/** whether `key` is a key of this wire: 16 lower-case hex digits */
export function validKey(key: unknown): key is string {
	if (typeof key !== 'string' || key.length !== 16) return false;
	for (let i = 0; i < 16; i++) {
		const c = key.charCodeAt(i);
		if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
	}
	return true;
}

const HEX_CHARS = '0123456789abcdef';

function hex32(w: number): string {
	return (
		HEX_CHARS[(w >>> 28) & 15] +
		HEX_CHARS[(w >>> 24) & 15] +
		HEX_CHARS[(w >>> 20) & 15] +
		HEX_CHARS[(w >>> 16) & 15] +
		HEX_CHARS[(w >>> 12) & 15] +
		HEX_CHARS[(w >>> 8) & 15] +
		HEX_CHARS[(w >>> 4) & 15] +
		HEX_CHARS[w & 15]
	);
}

const KEY_POOL_WORDS = 256;
let keyPool: Uint32Array<ArrayBuffer> | null = null;
let keyPoolAt = KEY_POOL_WORDS;

/** a new key, from the platform's random source */
export function generateKey(): string {
	if (keyPool === null || keyPoolAt + 2 > KEY_POOL_WORDS) {
		keyPool ??= new Uint32Array(KEY_POOL_WORDS);
		crypto.getRandomValues(keyPool);
		keyPoolAt = 0;
	}
	const w0 = keyPool[keyPoolAt];
	const w1 = keyPool[keyPoolAt + 1];
	keyPool[keyPoolAt] = 0;
	keyPool[keyPoolAt + 1] = 0;
	keyPoolAt += 2;
	return hex32(w0) + hex32(w1);
}
