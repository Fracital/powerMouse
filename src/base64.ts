// Base64 for the synchronous bridge's bodies, written out rather than taken
// from atob/btoa: the inject bundle runs next to page code, which may have
// replaced those globals, and the service worker shares the module.

const ALPHABET =
	'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const ALPHABET_CODES = new Uint8Array(64);
const VALUES = new Uint8Array(128);
for (let i = 0; i < ALPHABET.length; i++) {
	const code = ALPHABET.charCodeAt(i);
	ALPHABET_CODES[i] = code;
	VALUES[code] = i;
}

const IS_LE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const MAX_SCRATCH_BYTES = 262144;
let alphabetPairU16: Uint16Array | null = null;
let utf8Decoder: TextDecoder | null = null;
let encodeScratch: Uint8Array | null = null;
let encodeScratchU16: Uint16Array | null = null;

function getAlphabetPairU16(): Uint16Array {
	if (alphabetPairU16) return alphabetPairU16;
	const pairs = new Uint16Array(4096);
	for (let i = 0; i < 64; i++) {
		const c0 = ALPHABET_CODES[i];
		const base = i << 6;
		for (let j = 0; j < 64; j++) {
			const c1 = ALPHABET_CODES[j];
			pairs[base | j] = IS_LE ? c0 | (c1 << 8) : (c0 << 8) | c1;
		}
	}
	alphabetPairU16 = pairs;
	return pairs;
}

const NODE_BUFFER_MIN_LEN = 48;
type NodeBufferLike = {
	new (...args: never[]): unknown;
	from(
		input: ArrayBufferLike,
		byteOffset: number,
		length: number,
	): { toString(encoding: 'base64'): string };
	from(input: string, encoding: 'base64' | 'latin1'): Uint8Array;
};
const _maybeBuffer = (globalThis as { Buffer?: NodeBufferLike }).Buffer;
const NODE_BUFFER: NodeBufferLike | null =
	typeof _maybeBuffer === 'function' && typeof _maybeBuffer.from === 'function'
		? _maybeBuffer
		: null;

export function encodeBase64(bytes: Uint8Array): string {
	const len = bytes.length;
	if (len === 0) return '';
	if (len >= NODE_BUFFER_MIN_LEN && NODE_BUFFER !== null) {
		return NODE_BUFFER.from(bytes.buffer, bytes.byteOffset, len).toString(
			'base64',
		);
	}
	const rem = len % 3;
	const full = len - rem;
	if (len <= 48) {
		let result = '';
		for (let i = 0; i < full; i += 3) {
			const a = bytes[i];
			const b = bytes[i + 1];
			const c = bytes[i + 2];
			result += String.fromCharCode(
				ALPHABET_CODES[a >> 2],
				ALPHABET_CODES[((a & 3) << 4) | (b >> 4)],
				ALPHABET_CODES[((b & 15) << 2) | (c >> 6)],
				ALPHABET_CODES[c & 63],
			);
		}
		if (rem === 1) {
			const a = bytes[full];
			result += String.fromCharCode(
				ALPHABET_CODES[a >> 2],
				ALPHABET_CODES[(a & 3) << 4],
				61,
				61,
			);
		} else if (rem === 2) {
			const a = bytes[full];
			const b = bytes[full + 1];
			result += String.fromCharCode(
				ALPHABET_CODES[a >> 2],
				ALPHABET_CODES[((a & 3) << 4) | (b >> 4)],
				ALPHABET_CODES[(b & 15) << 2],
				61,
			);
		}
		return result;
	}
	const outLen = Math.ceil(len / 3) * 4;
	let outBytes: Uint8Array;
	let outU16: Uint16Array;
	if (encodeScratch && encodeScratch.length >= outLen) {
		outBytes = encodeScratch;
		outU16 = encodeScratchU16!;
	} else {
		const cap = Math.max(outLen, 1024);
		outBytes = new Uint8Array(cap);
		outU16 = new Uint16Array(outBytes.buffer);
		if (cap <= MAX_SCRATCH_BYTES) {
			encodeScratch = outBytes;
			encodeScratchU16 = outU16;
		}
	}
	const pairs = getAlphabetPairU16();
	let o = 0;
	for (let i = 0; i < full; i += 3) {
		const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
		outU16[o++] = pairs[n >> 12];
		outU16[o++] = pairs[n & 4095];
	}
	if (rem === 1) {
		const a = bytes[full];
		outU16[o++] = pairs[((a >> 2) << 6) | ((a & 3) << 4)];
		outU16[o] = 0x3d3d;
	} else if (rem === 2) {
		const a = bytes[full];
		const b = bytes[full + 1];
		outU16[o++] = pairs[((a >> 2) << 6) | ((a & 3) << 4) | (b >> 4)];
		const c2 = ALPHABET_CODES[(b & 15) << 2];
		outU16[o] = IS_LE ? c2 | (61 << 8) : (c2 << 8) | 61;
	}
	return (utf8Decoder ??= new TextDecoder('utf-8')).decode(
		outBytes.subarray(0, outLen),
	);
}

export function decodeBase64(text: string): Uint8Array<ArrayBuffer> {
	if (text.length >= NODE_BUFFER_MIN_LEN && NODE_BUFFER !== null) {
		const buf = NODE_BUFFER.from(text, 'base64');
		return new Uint8Array(
			buf.buffer as ArrayBuffer,
			buf.byteOffset,
			buf.byteLength,
		);
	}
	let end = text.length;
	while (end > 0 && text.charCodeAt(end - 1) === 61) end--;
	const bytes = new Uint8Array(Math.floor((end * 3) / 4));
	const full = end & ~3;
	let at = 0;
	for (let i = 0; i < full; i += 4) {
		const a = VALUES[text.charCodeAt(i)];
		const b = VALUES[text.charCodeAt(i + 1)];
		const c = VALUES[text.charCodeAt(i + 2)];
		const d = VALUES[text.charCodeAt(i + 3)];
		bytes[at++] = (a << 2) | (b >> 4);
		bytes[at++] = ((b & 15) << 4) | (c >> 2);
		bytes[at++] = ((c & 3) << 6) | d;
	}
	const rem = end - full;
	if (rem >= 2) {
		const a = VALUES[text.charCodeAt(full)];
		const b = VALUES[text.charCodeAt(full + 1)];
		bytes[at] = (a << 2) | (b >> 4);
		if (rem === 3) {
			const c = VALUES[text.charCodeAt(full + 2)];
			bytes[at + 1] = ((b & 15) << 4) | (c >> 2);
		}
	}
	return bytes;
}

const B64_STRICT_RE = /^[A-Za-z0-9+/]*={0,2}$/;

export function decodeBase64Strict(
	text: string,
): Uint8Array<ArrayBuffer> | null {
	if (text.length === 0) return new Uint8Array(0);
	if (NODE_BUFFER !== null && typeof atob === 'function') {
		try {
			const bin = atob(text);
			const buf = NODE_BUFFER.from(bin, 'latin1');
			return new Uint8Array(
				buf.buffer as ArrayBuffer,
				buf.byteOffset,
				buf.byteLength,
			);
		} catch {
			return null;
		}
	}
	if (B64_STRICT_RE.test(text)) {
		const rem = text.length % 4;
		if (rem === 1 || (rem !== 0 && text.endsWith('='))) return null;
		return decodeBase64(text);
	}
	if (typeof atob === 'function') {
		try {
			const bin = atob(text);
			const out = new Uint8Array(bin.length);
			for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
			return out;
		} catch {
			return null;
		}
	}
	return null;
}
