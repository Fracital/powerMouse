/**
 * Standard FNV-1a 64-bit hash over UTF-8 bytes of `url`.
 * Bit-exact with Rust `stomp_edge::wire::fnv1a_64_url` and free of top-level side effects.
 * Uses four 16-bit unsigned limbs (`h * 0x100000001b3 = h * 0x1b3 + (h << 40) mod 2^64`)
 * so the loop allocates zero BigInts.
 */
export function fnv1a64UrlHash(url: string): bigint {
	// 0xcbf29ce484222325 in little-endian 16-bit limbs.
	let h0 = 0x2325;
	let h1 = 0x8422;
	let h2 = 0x9ce4;
	let h3 = 0xcbf2;
	for (let i = 0; i < url.length; i++) {
		let code = url.charCodeAt(i);
		if (code < 0x80) {
			h0 ^= code;
			const t0 = h0 * 0x01b3;
			const t1 = h1 * 0x01b3 + (t0 >>> 16);
			const t2 = h2 * 0x01b3 + (t1 >>> 16) + ((h0 & 0xff) << 8);
			const t3 = h3 * 0x01b3 + (t2 >>> 16) + (h0 >>> 8) + ((h1 & 0xff) << 8);
			h0 = t0 & 0xffff;
			h1 = t1 & 0xffff;
			h2 = t2 & 0xffff;
			h3 = t3 & 0xffff;
			continue;
		}
		let len: number;
		let b0: number;
		let b1: number;
		let b2 = 0;
		let b3 = 0;
		if (code < 0x800) {
			len = 2;
			b0 = 0xc0 | (code >> 6);
			b1 = 0x80 | (code & 0x3f);
		} else if (code >= 0xd800 && code <= 0xdbff && i + 1 < url.length) {
			const next = url.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
				i += 1;
				len = 4;
				b0 = 0xf0 | (code >> 18);
				b1 = 0x80 | ((code >> 12) & 0x3f);
				b2 = 0x80 | ((code >> 6) & 0x3f);
				b3 = 0x80 | (code & 0x3f);
			} else {
				// Match TextEncoder UTF-8 replacement (U+FFFD) for lone high surrogates.
				len = 3;
				b0 = 0xef;
				b1 = 0xbf;
				b2 = 0xbd;
			}
		} else if (code >= 0xd800 && code <= 0xdfff) {
			// Match TextEncoder UTF-8 replacement (U+FFFD) for lone surrogates.
			len = 3;
			b0 = 0xef;
			b1 = 0xbf;
			b2 = 0xbd;
		} else {
			len = 3;
			b0 = 0xe0 | (code >> 12);
			b1 = 0x80 | ((code >> 6) & 0x3f);
			b2 = 0x80 | (code & 0x3f);
		}
		for (let k = 0; k < len; k++) {
			h0 ^= k === 0 ? b0 : k === 1 ? b1 : k === 2 ? b2 : b3;
			const t0 = h0 * 0x01b3;
			const t1 = h1 * 0x01b3 + (t0 >>> 16);
			const t2 = h2 * 0x01b3 + (t1 >>> 16) + ((h0 & 0xff) << 8);
			const t3 = h3 * 0x01b3 + (t2 >>> 16) + (h0 >>> 8) + ((h1 & 0xff) << 8);
			h0 = t0 & 0xffff;
			h1 = t1 & 0xffff;
			h2 = t2 & 0xffff;
			h3 = t3 & 0xffff;
		}
	}
	const lo = ((h1 << 16) | h0) >>> 0;
	const hi = ((h3 << 16) | h2) >>> 0;
	return (BigInt(hi) << 32n) | BigInt(lo);
}
