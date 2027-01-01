// The service worker's side of subresource integrity (src/sri.ts): the
// origin's bytes against the metadata a route carries.
import { encodeBase64 } from '../base64';
import { digestBytes } from '../sha';
import { base64Standard, type Algorithm } from '../sri';

const SUBTLE_NAMES: Record<Algorithm, string> = {
	sha256: 'SHA-256',
	sha384: 'SHA-384',
	sha512: 'SHA-512',
};

const B64U_CHAR = new Uint8Array(128);
for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-') {
	B64U_CHAR[ch.charCodeAt(0)] = 1;
}
const ALG_BY_RANK: Algorithm[] = ['sha256', 'sha256', 'sha384', 'sha512'];

/**
 * Whether `bytes` match a route's mark, as the browser decides (the SRI
 * spec's "do bytes match metadataList"): only the strongest algorithm the
 * metadata names counts, and one of its digests must be the bytes'
 */
export async function integrityHolds(
	bytes: Uint8Array<ArrayBuffer>,
	mark: string,
): Promise<boolean> {
	if (!mark) return true;
	let strongestRank = 0;
	let digests: string[] | undefined;
	const len = mark.length;
	for (let start = 0; start < len;) {
		const dot = mark.indexOf('.', start);
		const end = dot === -1 ? len : dot;
		if (end - start >= 5 && mark.charCodeAt(start + 3) === 45) {
			const c0 = mark.charCodeAt(start);
			const c1 = mark.charCodeAt(start + 1);
			const c2 = mark.charCodeAt(start + 2);
			let rank = 0;
			if (c0 === 50 && c1 === 53 && c2 === 54) rank = 1;
			else if (c0 === 51 && c1 === 56 && c2 === 52) rank = 2;
			else if (c0 === 53 && c1 === 49 && c2 === 50) rank = 3;
			if (rank !== 0 && rank >= strongestRank) {
				let ok = true;
				for (let i = start + 4; i < end; i++) {
					const c = mark.charCodeAt(i);
					if (c >= 128 || !B64U_CHAR[c]) {
						ok = false;
						break;
					}
				}
				if (ok) {
					const b64 = base64Standard(mark.slice(start + 4, end));
					if (rank > strongestRank) {
						strongestRank = rank;
						digests = [b64];
					} else if (digests) {
						digests.push(b64);
					}
				}
			}
		}
		if (dot === -1) break;
		start = dot + 1;
	}
	if (strongestRank === 0 || !digests) return true;
	const strongest = ALG_BY_RANK[strongestRank];
	const subtle = globalThis.crypto?.subtle;
	let actual: string;
	if (subtle) {
		try {
			actual = encodeBase64(
				new Uint8Array(await subtle.digest(SUBTLE_NAMES[strongest], bytes)),
			);
		} catch {
			actual = digestBytes(strongest, bytes);
		}
	} else {
		actual = digestBytes(strongest, bytes);
	}
	return digests.includes(actual);
}
