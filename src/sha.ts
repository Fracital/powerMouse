// SHA-256, SHA-384 and SHA-512 of a string's UTF-8 bytes, synchronously,
// as base64: what a policy's hash source names an inline script or style
// by (src/csp.ts). The page's inline code is rewritten, so the browser's
// own hash of it is not the page's; the inject compares the page's text
// while it decides (crypto.subtle answers only later, after the element
// has run or not).

/**
 * The round constants, made at the first digest: the first 64 fractional
 * bits of the cube roots of the first 80 primes (SHA-256 takes the high 32
 * of the first 64), exact by bisection
 */
let K512: Uint32Array | null = null;
function constants(): Uint32Array {
	if (K512) return K512;
	const made = new Uint32Array(160);
	const primes: number[] = [];
	for (let n = 2; primes.length < 80; n++)
		if (primes.every((p) => n % p)) primes.push(n);
	primes.forEach((prime, i) => {
		const target = BigInt(prime) << 192n;
		let lo = BigInt(Math.floor(Math.cbrt(prime))) << 64n;
		let hi = lo + (1n << 64n);
		while (hi - lo > 1n) {
			const mid = (lo + hi) >> 1n;
			if (mid * mid * mid <= target) lo = mid;
			else hi = mid;
		}
		made[i * 2] = Number((lo >> 32n) & 0xffffffffn);
		made[i * 2 + 1] = Number(lo & 0xffffffffn);
	});
	return (K512 = made);
}

import { encodeBase64 } from './base64';

// made on first use: this module is in every bundle that reads an integrity
// mark (routeURL), and a realm can load it before it has a TextEncoder
let encoder: TextEncoder | undefined;
let K256: Uint32Array | null = null;
let W256: Uint32Array | null = null;
let H256: Uint32Array | null = null;
let W512: Uint32Array | null = null;
let TAIL256: Uint8Array | null = null;
let TAIL512: Uint8Array | null = null;

const rotr32 = (x: number, n: number) => (x >>> n) | (x << (32 - n));

function readU32BE(buf: Uint8Array, offset: number): number {
	return (
		((buf[offset] << 24) |
			(buf[offset + 1] << 16) |
			(buf[offset + 2] << 8) |
			buf[offset + 3]) >>>
		0
	);
}

function writeU32BE(buf: Uint8Array, offset: number, value: number): void {
	buf[offset] = (value >>> 24) & 0xff;
	buf[offset + 1] = (value >>> 16) & 0xff;
	buf[offset + 2] = (value >>> 8) & 0xff;
	buf[offset + 3] = value & 0xff;
}

let B64_BUF: Uint8Array | null = null;

function base64(words: Uint32Array, count: number): string {
	const len = count * 4;
	const buf =
		len <= 64
			? (B64_BUF ??= new Uint8Array(64)).subarray(0, len)
			: new Uint8Array(len);
	for (let i = 0; i < count; i++) writeU32BE(buf, i * 4, words[i]);
	return encodeBase64(buf);
}

/** the SHA-256 of `bytes`: its eight words (pooled, valid until next call) */
function sha256Words(bytes: Uint8Array): Uint32Array {
	let h0 = 0x6a09e667;
	let h1 = 0xbb67ae85;
	let h2 = 0x3c6ef372;
	let h3 = 0xa54ff53a;
	let h4 = 0x510e527f;
	let h5 = 0x9b05688c;
	let h6 = 0x1f83d9ab;
	let h7 = 0x5be0cd19;
	const k512 = constants();
	const k256 = (K256 ??= (() => {
		const arr = new Uint32Array(64);
		for (let i = 0; i < 64; i++) arr[i] = k512[i * 2];
		return arr;
	})());
	const w = (W256 ??= new Uint32Array(64));
	const dataLen = bytes.length;
	const fullBytes = dataLen & ~63;
	const rem = dataLen - fullBytes;
	const tailLen = rem + 9 <= 64 ? 64 : 128;
	const tail = (TAIL256 ??= new Uint8Array(128));
	for (let i = 0; i < rem; i++) tail[i] = bytes[fullBytes + i];
	tail[rem] = 0x80;
	tail.fill(0, rem + 1, tailLen - 8);
	const bits = dataLen * 8;
	writeU32BE(tail, tailLen - 4, bits >>> 0);
	writeU32BE(tail, tailLen - 8, Math.floor(bits / 2 ** 32));
	const totalBlocks = (fullBytes + tailLen) >>> 6;
	let buf = bytes;
	let offset = 0;
	for (let blk = 0; blk < totalBlocks; blk++) {
		if (offset === fullBytes && buf !== tail) {
			buf = tail;
			offset = 0;
		}
		for (let i = 0; i < 16; i++) w[i] = readU32BE(buf, offset + (i << 2));
		for (let i = 16; i < 64; i++) {
			const a = w[i - 15];
			const b = w[i - 2];
			w[i] =
				(rotr32(b, 17) ^ rotr32(b, 19) ^ (b >>> 10)) +
				w[i - 7] +
				(rotr32(a, 7) ^ rotr32(a, 18) ^ (a >>> 3)) +
				w[i - 16];
		}
		let a = h0;
		let b = h1;
		let c = h2;
		let d = h3;
		let e = h4;
		let f = h5;
		let g = h6;
		let k = h7;
		for (let i = 0; i < 64; i++) {
			const t1 =
				(k +
					(rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) +
					((e & f) ^ (~e & g)) +
					k256[i] +
					w[i]) >>>
				0;
			const t2 =
				((rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) +
					((a & b) ^ (a & c) ^ (b & c))) >>>
				0;
			k = g;
			g = f;
			f = e;
			e = (d + t1) >>> 0;
			d = c;
			c = b;
			b = a;
			a = (t1 + t2) >>> 0;
		}
		h0 = (h0 + a) >>> 0;
		h1 = (h1 + b) >>> 0;
		h2 = (h2 + c) >>> 0;
		h3 = (h3 + d) >>> 0;
		h4 = (h4 + e) >>> 0;
		h5 = (h5 + f) >>> 0;
		h6 = (h6 + g) >>> 0;
		h7 = (h7 + k) >>> 0;
		offset += 64;
	}
	const h = (H256 ??= new Uint32Array(8));
	h[0] = h0;
	h[1] = h1;
	h[2] = h2;
	h[3] = h3;
	h[4] = h4;
	h[5] = h5;
	h[6] = h6;
	h[7] = h7;
	return h;
}

function sha256(bytes: Uint8Array): string {
	return base64(sha256Words(bytes), 8);
}

const HEX_LUT: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX_LUT[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;

/**
 * The SHA-256 of `text`'s UTF-8 bytes in hex: the hash V8 names a script
 * by (CallSite.getScriptHash, src/inject/positionMaps.ts)
 */
function encodeUtf8Fast(text: string): Uint8Array {
	const len = text.length;
	if (len <= 128) {
		const out = new Uint8Array(len);
		for (let i = 0; i < len; i++) {
			const c = text.charCodeAt(i);
			if (c >= 0x80) return (encoder ??= new TextEncoder()).encode(text);
			out[i] = c;
		}
		return out;
	}
	return (encoder ??= new TextEncoder()).encode(text);
}

export function sha256Hex(text: string): string {
	const words = sha256Words(encodeUtf8Fast(text));
	let hex = '';
	for (let i = 0; i < 8; i++) {
		const w = words[i];
		hex +=
			HEX_LUT[(w >>> 24) & 255] +
			HEX_LUT[(w >>> 16) & 255] +
			HEX_LUT[(w >>> 8) & 255] +
			HEX_LUT[w & 255];
	}
	return hex;
}

/** the raw 32-byte SHA-256 digest of a string's UTF-8 bytes or a byte slice */
export function sha256Bytes(input: string | Uint8Array): Uint8Array {
	const data = typeof input === 'string' ? encodeUtf8Fast(input) : input;
	const words = sha256Words(data);
	const out = new Uint8Array(32);
	for (let i = 0; i < 8; i++) writeU32BE(out, i << 2, words[i]);
	return out;
}

const INV32 = 1 / 0x100000000;

const SHA384_IV = new Uint32Array([
	0xcbbb9d5d, 0xc1059ed8, 0x629a292a, 0x367cd507, 0x9159015a, 0x3070dd17,
	0x152fecd8, 0xf70e5939, 0x67332667, 0xffc00b31, 0x8eb44a87, 0x68581511,
	0xdb0c2e0d, 0x64f98fa7, 0x47b5481d, 0xbefa4fa4,
]);
const SHA512_IV = new Uint32Array([
	0x6a09e667, 0xf3bcc908, 0xbb67ae85, 0x84caa73b, 0x3c6ef372, 0xfe94f82b,
	0xa54ff53a, 0x5f1d36f1, 0x510e527f, 0xade682d1, 0x9b05688c, 0x2b3e6c1f,
	0x1f83d9ab, 0xfb41bd6b, 0x5be0cd19, 0x137e2179,
]);

/** SHA-512 (or SHA-384, `short`) over 32-bit scalar halves with branchless float64 carry */
function sha512(bytes: Uint8Array, short: boolean): string {
	const h = new Uint32Array(short ? SHA384_IV : SHA512_IV);
	const dataLen = bytes.length;
	const fullBytes = dataLen & ~127;
	const rem = dataLen - fullBytes;
	const tailLen = rem + 17 <= 128 ? 128 : 256;
	const tail = (TAIL512 ??= new Uint8Array(256));
	for (let i = 0; i < rem; i++) tail[i] = bytes[fullBytes + i];
	tail[rem] = 0x80;
	tail.fill(0, rem + 1, tailLen - 8);
	const bits = dataLen * 8;
	writeU32BE(tail, tailLen - 4, bits >>> 0);
	writeU32BE(tail, tailLen - 8, Math.floor(bits / 2 ** 32));
	const totalBlocks = (fullBytes + tailLen) >>> 7;
	const k512 = constants();
	const w = (W512 ??= new Uint32Array(160));
	let buf = bytes;
	let offset = 0;
	for (let blk = 0; blk < totalBlocks; blk++) {
		if (offset === fullBytes && buf !== tail) {
			buf = tail;
			offset = 0;
		}
		for (let i = 0; i < 32; i++) w[i] = readU32BE(buf, offset + i * 4);
		offset += 128;
		for (let i = 16; i < 80; i++) {
			const j = i * 2;
			const ah = w[j - 30];
			const al = w[j - 29];
			const bh = w[j - 4];
			const bl = w[j - 3];
			// s0 = rotr(a, 1) ^ rotr(a, 8) ^ shr(a, 7)
			const s0h =
				(((ah >>> 1) | (al << 31)) ^ ((ah >>> 8) | (al << 24)) ^ (ah >>> 7)) >>>
				0;
			const s0l =
				(((al >>> 1) | (ah << 31)) ^
					((al >>> 8) | (ah << 24)) ^
					((al >>> 7) | (ah << 25))) >>>
				0;
			// s1 = rotr(b, 19) ^ rotr(b, 61) ^ shr(b, 6)
			// rotr(b, 61): m = 29 -> hi = (bl >>> 29) | (bh << 3), lo = (bh >>> 29) | (bl << 3)
			const s1h =
				(((bh >>> 19) | (bl << 13)) ^
					((bl >>> 29) | (bh << 3)) ^
					(bh >>> 6)) >>>
				0;
			const s1l =
				(((bl >>> 19) | (bh << 13)) ^
					((bh >>> 29) | (bl << 3)) ^
					((bl >>> 6) | (bh << 26))) >>>
				0;
			const l = s1l + w[j - 13] + s0l + w[j - 31];
			const hi = s1h + w[j - 14] + s0h + w[j - 32] + ((l * INV32) | 0);
			w[j] = hi >>> 0;
			w[j + 1] = l >>> 0;
		}
		let ah = h[0];
		let al = h[1];
		let bh = h[2];
		let bl = h[3];
		let ch = h[4];
		let cl = h[5];
		let dh = h[6];
		let dl = h[7];
		let eh = h[8];
		let el = h[9];
		let fh = h[10];
		let fl = h[11];
		let gh = h[12];
		let gl = h[13];
		let kh = h[14];
		let kl = h[15];
		for (let i = 0; i < 80; i++) {
			const j = i * 2;
			// S1 = rotr(e, 14) ^ rotr(e, 18) ^ rotr(e, 41)
			// rotr(e, 41): m = 9 -> hi = (el >>> 9) | (eh << 23), lo = (eh >>> 9) | (el << 23)
			const S1h =
				(((eh >>> 14) | (el << 18)) ^
					((eh >>> 18) | (el << 14)) ^
					((el >>> 9) | (eh << 23))) >>>
				0;
			const S1l =
				(((el >>> 14) | (eh << 18)) ^
					((el >>> 18) | (eh << 14)) ^
					((eh >>> 9) | (el << 23))) >>>
				0;
			const chh = ((eh & fh) ^ (~eh & gh)) >>> 0;
			const chl = ((el & fl) ^ (~el & gl)) >>> 0;
			const t1l = kl + S1l + chl + k512[j + 1] + w[j + 1];
			const t1h =
				(kh + S1h + chh + k512[j] + w[j] + ((t1l * INV32) | 0)) >>> 0;
			const t1lo = t1l >>> 0;

			// S0 = rotr(a, 28) ^ rotr(a, 34) ^ rotr(a, 39)
			// rotr(a, 34): m = 2; rotr(a, 39): m = 7
			const S0h =
				(((ah >>> 28) | (al << 4)) ^
					((al >>> 2) | (ah << 30)) ^
					((al >>> 7) | (ah << 25))) >>>
				0;
			const S0l =
				(((al >>> 28) | (ah << 4)) ^
					((ah >>> 2) | (al << 30)) ^
					((ah >>> 7) | (al << 25))) >>>
				0;
			const majh = ((ah & bh) ^ (ah & ch) ^ (bh & ch)) >>> 0;
			const majl = ((al & bl) ^ (al & cl) ^ (bl & cl)) >>> 0;
			const t2lSum = S0l + majl;
			const t2l = t2lSum >>> 0;
			const t2h = (S0h + majh + ((t2lSum * INV32) | 0)) >>> 0;

			kh = gh;
			kl = gl;
			gh = fh;
			gl = fl;
			fh = eh;
			fl = el;
			const nel = dl + t1lo;
			el = nel >>> 0;
			eh = (dh + t1h + ((nel * INV32) | 0)) >>> 0;
			dh = ch;
			dl = cl;
			ch = bh;
			cl = bl;
			bh = ah;
			bl = al;
			const nal = t1lo + t2l;
			al = nal >>> 0;
			ah = (t1h + t2h + ((nal * INV32) | 0)) >>> 0;
		}
		let sum = h[1] + al;
		h[1] = sum >>> 0;
		h[0] = (h[0] + ah + ((sum * INV32) | 0)) >>> 0;
		sum = h[3] + bl;
		h[3] = sum >>> 0;
		h[2] = (h[2] + bh + ((sum * INV32) | 0)) >>> 0;
		sum = h[5] + cl;
		h[5] = sum >>> 0;
		h[4] = (h[4] + ch + ((sum * INV32) | 0)) >>> 0;
		sum = h[7] + dl;
		h[7] = sum >>> 0;
		h[6] = (h[6] + dh + ((sum * INV32) | 0)) >>> 0;
		sum = h[9] + el;
		h[9] = sum >>> 0;
		h[8] = (h[8] + eh + ((sum * INV32) | 0)) >>> 0;
		sum = h[11] + fl;
		h[11] = sum >>> 0;
		h[10] = (h[10] + fh + ((sum * INV32) | 0)) >>> 0;
		sum = h[13] + gl;
		h[13] = sum >>> 0;
		h[12] = (h[12] + gh + ((sum * INV32) | 0)) >>> 0;
		sum = h[15] + kl;
		h[15] = sum >>> 0;
		h[14] = (h[14] + kh + ((sum * INV32) | 0)) >>> 0;
	}
	return base64(h, short ? 12 : 16);
}

/** the base64 digest of `text`'s UTF-8 bytes by `algorithm` (sha256, sha384, sha512) */
export function digest(
	algorithm: 'sha256' | 'sha384' | 'sha512',
	text: string,
): string {
	return digestBytes(algorithm, encodeUtf8Fast(text));
}

/** the base64 digest of `bytes` by `algorithm` (sha256, sha384, sha512) */
export function digestBytes(
	algorithm: 'sha256' | 'sha384' | 'sha512',
	bytes: Uint8Array,
): string {
	return algorithm === 'sha256'
		? sha256(bytes)
		: sha512(bytes, algorithm === 'sha384');
}
