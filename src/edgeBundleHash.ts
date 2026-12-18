const FNV1A_64_OFFSET_BASIS = 0xcbf29ce484222325n;
const FNV1A_64_PRIME = 0x100000001b3n;
const U64_MASK = 0xffffffffffffffffn;

/**
 * Standard FNV-1a 64-bit hash over UTF-8 bytes of `url`.
 * Bit-exact with Rust `stomp_edge::wire::fnv1a_64_url` and free of top-level side effects.
 */
export function fnv1a64UrlHash(url: string): bigint {
	let hash = FNV1A_64_OFFSET_BASIS;
	for (let i = 0; i < url.length; i++) {
		let code = url.charCodeAt(i);
		if (code < 0x80) {
			hash ^= BigInt(code);
			hash = (hash * FNV1A_64_PRIME) & U64_MASK;
		} else if (code < 0x800) {
			hash ^= BigInt(0xc0 | (code >> 6));
			hash = (hash * FNV1A_64_PRIME) & U64_MASK;
			hash ^= BigInt(0x80 | (code & 0x3f));
			hash = (hash * FNV1A_64_PRIME) & U64_MASK;
		} else if (code >= 0xd800 && code <= 0xdbff && i + 1 < url.length) {
			const next = url.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
				i += 1;
				hash ^= BigInt(0xf0 | (code >> 18));
				hash = (hash * FNV1A_64_PRIME) & U64_MASK;
				hash ^= BigInt(0x80 | ((code >> 12) & 0x3f));
				hash = (hash * FNV1A_64_PRIME) & U64_MASK;
				hash ^= BigInt(0x80 | ((code >> 6) & 0x3f));
				hash = (hash * FNV1A_64_PRIME) & U64_MASK;
				hash ^= BigInt(0x80 | (code & 0x3f));
				hash = (hash * FNV1A_64_PRIME) & U64_MASK;
			} else {
				// Match TextEncoder UTF-8 replacement (U+FFFD) for lone high surrogates.
				hash ^= 0xefn;
				hash = (hash * FNV1A_64_PRIME) & U64_MASK;
				hash ^= 0xbfn;
				hash = (hash * FNV1A_64_PRIME) & U64_MASK;
				hash ^= 0xbdn;
				hash = (hash * FNV1A_64_PRIME) & U64_MASK;
			}
		} else if (code >= 0xd800 && code <= 0xdfff) {
			// Match TextEncoder UTF-8 replacement (U+FFFD) for lone surrogates.
			hash ^= 0xefn;
			hash = (hash * FNV1A_64_PRIME) & U64_MASK;
			hash ^= 0xbfn;
			hash = (hash * FNV1A_64_PRIME) & U64_MASK;
			hash ^= 0xbdn;
			hash = (hash * FNV1A_64_PRIME) & U64_MASK;
		} else {
			hash ^= BigInt(0xe0 | (code >> 12));
			hash = (hash * FNV1A_64_PRIME) & U64_MASK;
			hash ^= BigInt(0x80 | ((code >> 6) & 0x3f));
			hash = (hash * FNV1A_64_PRIME) & U64_MASK;
			hash ^= BigInt(0x80 | (code & 0x3f));
			hash = (hash * FNV1A_64_PRIME) & U64_MASK;
		}
	}
	return hash;
}
