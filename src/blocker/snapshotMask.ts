// Masking and gzip helpers for adblock-snapshot.dat.gz matching Blocker's
// `gunzipped()` in src/server/blocker.ts. Downstream bundlers can import these
// directly instead of reimplementing the `masked0\0` + XOR 0xa5 + gzip format.

export const SNAPSHOT_MASK_PREFIX = 'masked0\0';
export const SNAPSHOT_MASK_XOR = 0xa5;

const PREFIX_BYTES = new Uint8Array(SNAPSHOT_MASK_PREFIX.length);
for (let i = 0; i < SNAPSHOT_MASK_PREFIX.length; i++) {
	PREFIX_BYTES[i] = SNAPSHOT_MASK_PREFIX.charCodeAt(i);
}
const MASK_XOR_32 = (SNAPSHOT_MASK_XOR * 0x01010101) >>> 0;

function xorMaskInPlace(buf: Uint8Array, start: number, len: number): void {
	if (len <= 0) return;
	const end = start + len;
	let i = start;
	const misalign = (buf.byteOffset + i) & 3;
	if (misalign !== 0) {
		const headEnd = Math.min(end, i + (4 - misalign));
		for (; i < headEnd; i++) {
			buf[i] ^= SNAPSHOT_MASK_XOR;
		}
	}
	const words = (end - i) >>> 2;
	if (words > 0) {
		const u32 = new Uint32Array(buf.buffer, buf.byteOffset + i, words);
		for (let w = 0; w < words; w++) {
			u32[w] ^= MASK_XOR_32;
		}
		i += words * 4;
	}
	for (; i < end; i++) {
		buf[i] ^= SNAPSHOT_MASK_XOR;
	}
}

/**
 * Apply the `masked0\0` header and XOR `0xa5` mask synchronously to raw
 * serialized adblock engine bytes (prior to gzip compression).
 */
export function maskAdblockSnapshotSync(
	plainEngineBytes: Uint8Array,
): Uint8Array<ArrayBuffer> {
	const prefixLen = PREFIX_BYTES.length;
	const out = new Uint8Array(
		new ArrayBuffer(prefixLen + plainEngineBytes.length),
	);
	out.set(PREFIX_BYTES, 0);
	out.set(plainEngineBytes, prefixLen);
	xorMaskInPlace(out, prefixLen, plainEngineBytes.length);
	return out;
}

/**
 * Mask and gzip serialized adblock engine bytes into the exact format
 * consumed by `Blocker` (`adblock-snapshot.dat.gz`). If `input` is already
 * gzipped (magic bytes `1f 8b`), it is automatically gunzipped first so
 * bundlers can pass `adblock-snapshot.dat.gz` directly.
 */
export async function maskAdblockSnapshot(
	input: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
	let plain: Uint8Array = input;
	if (input.length >= 2 && input[0] === 0x1f && input[1] === 0x8b) {
		const gunzip = new Blob([input as Uint8Array<ArrayBuffer>])
			.stream()
			.pipeThrough(new DecompressionStream('gzip'));
		plain = new Uint8Array(await new Response(gunzip).arrayBuffer());
	}
	const prefixLen = PREFIX_BYTES.length;
	let alreadyMasked = plain.length >= prefixLen;
	for (let i = 0; alreadyMasked && i < prefixLen; i++) {
		if (plain[i] !== PREFIX_BYTES[i]) alreadyMasked = false;
	}
	const masked = alreadyMasked
		? new Uint8Array(plain)
		: maskAdblockSnapshotSync(plain);
	const stream = new Blob([masked])
		.stream()
		.pipeThrough(new CompressionStream('gzip'));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Reverse `maskAdblockSnapshot` (gunzip and strip `masked0\0` + XOR `0xa5`
 * when present), matching `Blocker`'s `gunzipped()` loader.
 */
export async function unmaskAdblockSnapshot(
	bytes: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
	let plain: Uint8Array<ArrayBuffer>;
	const wasGzipped =
		bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
	if (wasGzipped) {
		const stream = new Blob([bytes])
			.stream()
			.pipeThrough(new DecompressionStream('gzip'));
		plain = new Uint8Array(await new Response(stream).arrayBuffer());
	} else {
		plain = bytes;
	}
	const prefixLen = PREFIX_BYTES.length;
	if (plain.length >= prefixLen) {
		let matches = true;
		for (let i = 0; i < prefixLen; i++) {
			if (plain[i] !== PREFIX_BYTES[i]) {
				matches = false;
				break;
			}
		}
		if (matches) {
			// Gunzip returns a freshly allocated buffer, so unmask in place via subarray
			// to avoid copying the multi-megabyte snapshot.
			const out = wasGzipped
				? plain.subarray(prefixLen)
				: plain.slice(prefixLen);
			xorMaskInPlace(out, 0, out.length);
			return out;
		}
	}
	return plain;
}
