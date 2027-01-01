// MD5 (RFC 1321), for the one place the web still asks for it: a TURN
// server's long-term credential key is MD5(username ":" realm ":" password)
// (RFC 8489, section 9.2.2), and WebCrypto has no MD5.

const SHIFTS = [
	7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5,
	9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11,
	16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15,
	21,
];
const SINES = new Uint32Array(64);
for (let i = 0; i < 64; i++)
	SINES[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000);

// Reused scratch buffers (md5 is synchronous and non-reentrant).
const TAIL = new Uint8Array(128);
const WORDS = new Uint32Array(16);

function writeU32LE(buf: Uint8Array, offset: number, val: number): void {
	buf[offset] = val & 0xff;
	buf[offset + 1] = (val >>> 8) & 0xff;
	buf[offset + 2] = (val >>> 16) & 0xff;
	buf[offset + 3] = (val >>> 24) & 0xff;
}

export function md5(input: Uint8Array): Uint8Array {
	const length = input.length;
	const fullEnd = length & ~63;
	const rem = length - fullEnd;
	for (let i = 0; i < rem; i++) TAIL[i] = input[fullEnd + i];
	TAIL[rem] = 0x80;
	const tailLen = rem < 56 ? 64 : 128;
	for (let i = rem + 1; i < tailLen - 8; i++) TAIL[i] = 0;
	writeU32LE(TAIL, tailLen - 8, (length << 3) >>> 0);
	writeU32LE(TAIL, tailLen - 4, Math.floor(length / 0x20000000));

	let a0 = 0x67452301;
	let b0 = 0xefcdab89;
	let c0 = 0x98badcfe;
	let d0 = 0x10325476;

	const totalLen = fullEnd + tailLen;
	for (let at = 0; at < totalLen; at += 64) {
		const buf = at < fullEnd ? input : TAIL;
		const off = at < fullEnd ? at : at - fullEnd;
		for (let i = 0; i < 16; i++) {
			const p = off + (i << 2);
			WORDS[i] =
				(buf[p] |
					(buf[p + 1] << 8) |
					(buf[p + 2] << 16) |
					(buf[p + 3] << 24)) >>>
				0;
		}
		let a = a0;
		let b = b0;
		let c = c0;
		let d = d0;

		for (let i = 0; i < 16; i++) {
			const f = (b & c) | (~b & d);
			const sum = (a + f + SINES[i] + WORDS[i]) >>> 0;
			const s = SHIFTS[i];
			a = d;
			d = c;
			c = b;
			b = (b + ((sum << s) | (sum >>> (32 - s)))) >>> 0;
		}
		for (let i = 16; i < 32; i++) {
			const f = (d & b) | (~d & c);
			const g = (5 * i + 1) & 15;
			const sum = (a + f + SINES[i] + WORDS[g]) >>> 0;
			const s = SHIFTS[i];
			a = d;
			d = c;
			c = b;
			b = (b + ((sum << s) | (sum >>> (32 - s)))) >>> 0;
		}
		for (let i = 32; i < 48; i++) {
			const f = b ^ c ^ d;
			const g = (3 * i + 5) & 15;
			const sum = (a + f + SINES[i] + WORDS[g]) >>> 0;
			const s = SHIFTS[i];
			a = d;
			d = c;
			c = b;
			b = (b + ((sum << s) | (sum >>> (32 - s)))) >>> 0;
		}
		for (let i = 48; i < 64; i++) {
			const f = c ^ (b | ~d);
			const g = (7 * i) & 15;
			const sum = (a + f + SINES[i] + WORDS[g]) >>> 0;
			const s = SHIFTS[i];
			a = d;
			d = c;
			c = b;
			b = (b + ((sum << s) | (sum >>> (32 - s)))) >>> 0;
		}

		a0 = (a0 + a) >>> 0;
		b0 = (b0 + b) >>> 0;
		c0 = (c0 + c) >>> 0;
		d0 = (d0 + d) >>> 0;
	}

	const out = new Uint8Array(16);
	writeU32LE(out, 0, a0);
	writeU32LE(out, 4, b0);
	writeU32LE(out, 8, c0);
	writeU32LE(out, 12, d0);
	return out;
}
