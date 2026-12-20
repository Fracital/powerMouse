// Base64 for the synchronous bridge's bodies, written out rather than taken
// from atob/btoa: the inject bundle runs next to page code, which may have
// replaced those globals, and the service worker shares the module.

const ALPHABET =
	'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const VALUES = new Uint8Array(128);
for (let i = 0; i < ALPHABET.length; i++) VALUES[ALPHABET.charCodeAt(i)] = i;

export function encodeBase64(bytes: Uint8Array): string {
	const len = bytes.length;
	if (len === 0) return '';
	const rem = len % 3;
	const full = len - rem;
	let result = '';
	for (let i = 0; i < full; i += 3) {
		const a = bytes[i];
		const b = bytes[i + 1];
		const c = bytes[i + 2];
		result +=
			ALPHABET[a >> 2] +
			ALPHABET[((a & 3) << 4) | (b >> 4)] +
			ALPHABET[((b & 15) << 2) | (c >> 6)] +
			ALPHABET[c & 63];
	}
	if (rem === 1) {
		const a = bytes[full];
		result += ALPHABET[a >> 2] + ALPHABET[(a & 3) << 4] + '==';
	} else if (rem === 2) {
		const a = bytes[full];
		const b = bytes[full + 1];
		result +=
			ALPHABET[a >> 2] +
			ALPHABET[((a & 3) << 4) | (b >> 4)] +
			ALPHABET[(b & 15) << 2] +
			'=';
	}
	return result;
}

export function decodeBase64(text: string): Uint8Array<ArrayBuffer> {
	let end = text.length;
	while (end > 0 && text.charCodeAt(end - 1) === 61) end--;
	const bytes = new Uint8Array(Math.floor((end * 3) / 4));
	const full = end & ~3;
	let at = 0;
	for (let i = 0; i < full; i += 4) {
		const a = VALUES[text.charCodeAt(i)];
		const b = VALUES[text.charCodeAt(i + 1)];
		const c = VALUES[text.charCodeAt(i + 2)];
		const d = VALUES[text.charCodeAt(i + 3)];
		bytes[at++] = (a << 2) | (b >> 4);
		bytes[at++] = ((b & 15) << 4) | (c >> 2);
		bytes[at++] = ((c & 3) << 6) | d;
	}
	const rem = end - full;
	if (rem >= 2) {
		const a = VALUES[text.charCodeAt(full)];
		const b = VALUES[text.charCodeAt(full + 1)];
		bytes[at] = (a << 2) | (b >> 4);
		if (rem === 3) {
			const c = VALUES[text.charCodeAt(full + 2)];
			bytes[at + 1] = ((b & 15) << 4) | (c >> 2);
		}
	}
	return bytes;
}
