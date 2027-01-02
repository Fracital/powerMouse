// The service worker's side of the site-marked routes (src/memoryMark.ts):
// the mark of each site, drawn from a secret this worker keeps in its own
// database (stompConfig, beside the codec keys) and never hands to a page or
// a config. A document is told its own site's mark in its shell; no page can
// work out another site's from its own, from the site's name or from the
// route's shape. The build is part of it, so a document of a new build never
// takes what one of an older build left in the renderer.
import { digest } from '../sha';
import { BUILD } from '../version';

/** the consts row the secret is kept under */
export const CACHE_SECRET_KEY = 'cacheMarkSecret';

/** how many characters of the digest a mark keeps (96 bits) */
const MARK_LENGTH = 16;

const MAX_MARKS = 4096;
const HEX_LUT: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX_LUT[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;
const isHex64 = (value: string): boolean => {
	if (value.length !== 64) return false;
	for (let i = 0; i < 64; i++) {
		const c = value.charCodeAt(i);
		if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
	}
	return true;
};
const B64_URL_RE = /[+/]/g;
const toB64UrlChar = (c: string) => (c === '+' ? '-' : '_');

let secret = '';
let secretPrefix = '';
const marks = new Map<string, string>();

/** a new secret, as the consts row keeps it */
export function newCacheSecret(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	let text = '';
	for (let i = 0; i < bytes.length; i++) {
		text += HEX_LUT[bytes[i]];
	}
	return text;
}

/** take on the secret the database keeps (createServer) */
export function useCacheSecret(kept: unknown) {
	if (typeof kept !== 'string' || !isHex64(kept)) return;
	if (kept === secret) return;
	secret = kept;
	secretPrefix = `${kept}\n${BUILD}\n`;
	marks.clear();
}

/**
 * The mark of the documents of `site` (a scheme and registrable domain,
 * src/partition.ts siteOf) that the emulated worker `controller` controls
 * (none: uncontrolled ones): '' for no site (an opaque origin's documents)
 * and before the worker has its secret, so their routes carry none
 */
export function cacheMarkOf(site: string | null, controller = ''): string {
	if (!secret || site === null) return '';
	const key = controller ? `${site}\n${controller}` : site;
	let mark = marks.get(key);
	if (mark === undefined) {
		const raw = digest('sha256', `${secretPrefix}${site}\n${controller}`).slice(
			0,
			MARK_LENGTH,
		);
		mark =
			raw.indexOf('+') === -1 && raw.indexOf('/') === -1
				? raw
				: raw.replace(B64_URL_RE, toB64UrlChar);
		if (marks.size >= MAX_MARKS) {
			let drop = Math.max(1, MAX_MARKS >> 3);
			for (const oldest of marks.keys()) {
				marks.delete(oldest);
				if (--drop === 0) break;
			}
		}
		marks.set(key, mark);
	}
	return mark;
}

/** what stores a secret drawn again (createServer: the consts row) */
let keeper: ((secret: string) => Promise<unknown>) | null = null;
export function keepCacheSecretWith(
	keep: (secret: string) => Promise<unknown>,
) {
	keeper = keep;
}

/**
 * Every site's mark from now on is another (the secret is drawn again and
 * kept): what the renderer keeps under an earlier mark is no document's
 * that loads after this. For a cache cleared by Clear-Site-Data or by the
 * host, which natively empties what the renderers kept too.
 */
export async function renewCacheSecret(): Promise<void> {
	const fresh = newCacheSecret();
	useCacheSecret(fresh);
	try {
		await keeper?.(fresh);
	} catch {
		// keep failures are non-fatal
	}
}
