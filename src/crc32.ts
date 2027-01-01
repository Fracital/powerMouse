// Shared IEEE 802.3 CRC-32 using slicing-by-4 (zero side effects on import).

let tables: Uint32Array | null = null;

function getTables(): Uint32Array {
	if (tables !== null) return tables;
	const t = new Uint32Array(1024);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) {
			c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		t[n] = c >>> 0;
	}
	for (let n = 0; n < 256; n++) {
		const c0 = t[n];
		const c1 = t[c0 & 0xff] ^ (c0 >>> 8);
		const c2 = t[c1 & 0xff] ^ (c1 >>> 8);
		const c3 = t[c2 & 0xff] ^ (c2 >>> 8);
		t[256 + n] = c1 >>> 0;
		t[512 + n] = c2 >>> 0;
		t[768 + n] = c3 >>> 0;
	}
	tables = t;
	return t;
}

export function crc32(bytes: Uint8Array): number {
	const t = getTables();
	let crc = 0xffffffff;
	const len = bytes.length;
	const main = len & ~3;
	let i = 0;
	for (; i < main; i += 4) {
		const c =
			crc ^
			bytes[i] ^
			(bytes[i + 1] << 8) ^
			(bytes[i + 2] << 16) ^
			(bytes[i + 3] << 24);
		crc =
			t[768 + (c & 0xff)] ^
			t[512 + ((c >>> 8) & 0xff)] ^
			t[256 + ((c >>> 16) & 0xff)] ^
			t[c >>> 24];
	}
	for (; i < len; i++) {
		crc = t[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}
