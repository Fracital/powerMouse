// The service worker's side of subresource integrity (src/sri.ts): the
// origin's bytes against the metadata a route carries.
import { encodeBase64 } from '../base64';
import { digestBytes } from '../sha';
import { base64Standard, type Algorithm } from '../sri';

const STRENGTH: Record<Algorithm, number> = { sha256: 1, sha384: 2, sha512: 3 };
const SUBTLE_NAMES: Record<Algorithm, string> = {
	sha256: 'SHA-256',
	sha384: 'SHA-384',
	sha512: 'SHA-512',
};

const PART_RE = /^(256|384|512)-([A-Za-z0-9_-]+)$/;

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
	let strongest: Algorithm | undefined;
	let strongestRank = 0;
	let digests: string[] | undefined;
	for (let start = 0; start < mark.length;) {
		const dot = mark.indexOf('.', start);
		if (dot !== start) {
			const part = dot === -1 ? mark.slice(start) : mark.slice(start, dot);
			const match = PART_RE.exec(part);
			if (match) {
				const algorithm = `sha${match[1]}` as Algorithm;
				const rank = STRENGTH[algorithm];
				if (rank > strongestRank) {
					strongest = algorithm;
					strongestRank = rank;
					digests = [base64Standard(match[2])];
				} else if (rank === strongestRank && digests) {
					digests.push(base64Standard(match[2]));
				}
			}
		}
		if (dot === -1) break;
		start = dot + 1;
	}
	if (!strongest || !digests) return true;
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
