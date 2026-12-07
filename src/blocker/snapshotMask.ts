// Masking and gzip helpers for adblock-snapshot.dat.gz matching Blocker's
// `gunzipped()` in src/server/blocker.ts. Downstream bundlers can import these
// directly instead of reimplementing the `masked0\0` + XOR 0xa5 + gzip format.

export const SNAPSHOT_MASK_PREFIX = 'masked0\0';
export const SNAPSHOT_MASK_XOR = 0xa5;

/**
 * Apply the `masked0\0` header and XOR `0xa5` mask synchronously to raw
 * serialized adblock engine bytes (prior to gzip compression).
 */
export function maskAdblockSnapshotSync(
	plainEngineBytes: Uint8Array,
): Uint8Array<ArrayBuffer> {
	const prefixLen = SNAPSHOT_MASK_PREFIX.length;
	const out = new Uint8Array(
		new ArrayBuffer(prefixLen + plainEngineBytes.length),
	);
	for (let i = 0; i < prefixLen; i++) {
		out[i] = SNAPSHOT_MASK_PREFIX.charCodeAt(i);
	}
	for (let i = 0; i < plainEngineBytes.length; i++) {
		out[prefixLen + i] = plainEngineBytes[i]! ^ SNAPSHOT_MASK_XOR;
	}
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
	const masked = maskAdblockSnapshotSync(plain);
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
	if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
		const stream = new Blob([bytes])
			.stream()
			.pipeThrough(new DecompressionStream('gzip'));
		plain = new Uint8Array(await new Response(stream).arrayBuffer());
	} else {
		plain = bytes;
	}
	const prefixLen = SNAPSHOT_MASK_PREFIX.length;
	if (plain.length >= prefixLen) {
		let matches = true;
		for (let i = 0; i < prefixLen; i++) {
			if (plain[i] !== SNAPSHOT_MASK_PREFIX.charCodeAt(i)) {
				matches = false;
				break;
			}
		}
		if (matches) {
			const out = plain.slice(prefixLen);
			for (let i = 0; i < out.length; i++) out[i] ^= SNAPSHOT_MASK_XOR;
			return out;
		}
	}
	return plain;
}
