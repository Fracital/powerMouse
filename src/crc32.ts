// Shared IEEE 802.3 CRC-32 using slicing-by-8 (zero side effects on import).

let tables: Uint32Array | null = null;
let isLE = false;

function getTables(): Uint32Array {
	if (tables !== null) return tables;
	isLE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
	const t = new Uint32Array(2048);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) {
			c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		t[n] = c >>> 0;
	}
	for (let n = 0; n < 256; n++) {
		let c = t[n];
		for (let s = 1; s < 8; s++) {
			c = t[c & 0xff] ^ (c >>> 8);
			t[s * 256 + n] = c >>> 0;
		}
	}
	tables = t;
	return t;
}

export function crc32(bytes: Uint8Array): number {
	const t = getTables();
	let crc = 0xffffffff;
	const len = bytes.length;
	const main = len & ~7;
	let i = 0;
	if (isLE && main >= 64 && (bytes.byteOffset & 3) === 0) {
		const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset, len >>> 2);
		const words = main >>> 2;
		for (let w = 0; w < words; w += 2) {
			const lo = crc ^ u32[w];
			const hi = u32[w + 1];
			crc =
				t[1792 + (lo & 0xff)] ^
				t[1536 + ((lo >>> 8) & 0xff)] ^
				t[1280 + ((lo >>> 16) & 0xff)] ^
				t[1024 + (lo >>> 24)] ^
				t[768 + (hi & 0xff)] ^
				t[512 + ((hi >>> 8) & 0xff)] ^
				t[256 + ((hi >>> 16) & 0xff)] ^
				t[hi >>> 24];
		}
		i = main;
	} else {
		for (; i < main; i += 8) {
			const lo =
				crc ^
				bytes[i] ^
				(bytes[i + 1] << 8) ^
				(bytes[i + 2] << 16) ^
				(bytes[i + 3] << 24);
			const hi =
				bytes[i + 4] ^
				(bytes[i + 5] << 8) ^
				(bytes[i + 6] << 16) ^
				(bytes[i + 7] << 24);
			crc =
				t[1792 + (lo & 0xff)] ^
				t[1536 + ((lo >>> 8) & 0xff)] ^
				t[1280 + ((lo >>> 16) & 0xff)] ^
				t[1024 + (lo >>> 24)] ^
				t[768 + (hi & 0xff)] ^
				t[512 + ((hi >>> 8) & 0xff)] ^
				t[256 + ((hi >>> 16) & 0xff)] ^
				t[hi >>> 24];
		}
	}
	for (; i < len; i++) {
		crc = t[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}
