// Chrome's MIME sniff of a navigation's answer (net/base/mime_sniffer.cc),
// as Chrome 157 does it (measured by adversarial-parse-html's mime-sniff
// family). An answer whose type says nothing (none, empty, unknown/unknown,
// application/unknown, */*, a type with no slash) is read as HTML when its
// first 512 bytes, past leading ASCII white space, start with one of the
// tags of the sniff table, compared ASCII case-insensitively and with
// nothing required after the name (`<htmlx>` sniffs). nosniff stops the
// sniff. text/plain is never read as HTML. The worker decides the same
// way, or a body it passes through as not a document is sniffed into one
// by the browser, its scripts unrewritten.

/** how far into the body the sniff looks */
export const SNIFF_BYTES = 512;

/** whether the browser sniffs an answer of MIME essence `mime` */
export const unknownMime = (mime: string) =>
	mime === '' ||
	mime === 'unknown/unknown' ||
	mime === 'application/unknown' ||
	mime === '*/*' ||
	!mime.includes('/');

// the order is Chrome's; <?xml sniffs to an XML document
const SNIFF_TABLE = [
	'<?xml',
	'<!doctype html',
	'<script',
	'<html',
	'<!--',
	'<head',
	'<iframe',
	'<h1',
	'<div',
	'<font',
	'<table',
	'<a',
	'<style',
	'<title',
	'<b',
	'<body',
	'<br',
	'<p',
];

const SNIFF_BYTES_TABLE: Uint8Array[] = SNIFF_TABLE.map((tag) => {
	const bytes = new Uint8Array(tag.length);
	for (let i = 0; i < tag.length; i++) bytes[i] = tag.charCodeAt(i);
	return bytes;
});

const lower = (byte: number) =>
	byte >= 0x41 && byte <= 0x5a ? byte | 0x20 : byte;

/** what the browser sniffs `bytes` (an answer's first bytes) as */
export function sniffDocument(bytes: Uint8Array): 'html' | 'xml' | null {
	const end = Math.min(bytes.length, SNIFF_BYTES);
	let at = 0;
	// space, tab, LF, VT, FF, CR (not NUL, a no-break space or a BOM)
	while (
		at < end &&
		(bytes[at] === 0x20 || (bytes[at] >= 9 && bytes[at] <= 13))
	)
		at++;
	if (at + 1 >= end || bytes[at] !== 0x3c) return null;
	const second = lower(bytes[at + 1]);
	const avail = end - at;
	for (let t = 0; t < SNIFF_BYTES_TABLE.length; t++) {
		const tag = SNIFF_BYTES_TABLE[t];
		if (tag[1] !== second || avail < tag.length) continue;
		let i = 2;
		while (i < tag.length && lower(bytes[at + i]) === tag[i]) i++;
		if (i === tag.length) return t === 0 ? 'xml' : 'html';
	}
	return null;
}

/** whether `headers` say nosniff (Fetch "determine nosniff") */
export const saysNosniff = (headers: Headers) => {
	const value = headers.get('x-content-type-options');
	if (!value) return false;
	if (value === 'nosniff') return true;
	const comma = value.indexOf(',');
	return (
		(comma === -1 ? value : value.slice(0, comma)).trim().toLowerCase() ===
		'nosniff'
	);
};

/**
 * The type an answer of `contentType` (essence `mime`) that says nosniff
 * has in the browser, where the worker must say it: where the type is
 * nothing the browser can parse (none, empty, no slash, *\/*), text,
 * which it shows as such (a service worker's answer like that is an empty
 * document instead). unknown/unknown and application/unknown keep theirs,
 * and the browser does not show them (null).
 */
export function nosniffType(
	mime: string,
	contentType: string | null,
): string | null {
	if (mime !== '' && mime !== '*/*' && mime.includes('/')) return null;
	const params = contentType?.indexOf(';') ?? -1;
	return `text/plain${params === -1 ? '' : contentType!.slice(params)}`;
}

const EMPTY_BYTES = new Uint8Array(0);
const ignore = () => {};

/**
 * The first `count` bytes of `response`'s body, read from a clone (the
 * response itself is left to be read or passed on).
 */
export async function firstBytes(
	response: Response,
	count = SNIFF_BYTES,
): Promise<Uint8Array> {
	if (!response.body || !(count > 0)) return EMPTY_BYTES;
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	let out: Uint8Array | undefined;
	let length = 0;
	let ended = false;
	try {
		reader = response.clone().body?.getReader();
		if (!reader) return EMPTY_BYTES;
		while (length < count) {
			const { done, value } = await reader.read();
			if (done) {
				ended = true;
				break;
			}
			if (!value || !value.byteLength) continue;
			if (!out) out = new Uint8Array(count);
			const take = Math.min(value.byteLength, count - length);
			out.set(value.subarray(0, take), length);
			length += take;
		}
	} catch {
		// the body failed: what came is all there is to sniff (the response
		// itself fails the same way wherever it goes)
	} finally {
		if (reader) {
			// On a tee'd response.clone() branch, cancel()'s promise waits for
			// the other branch (the caller's response.body) to cancel or drain,
			// so awaiting it here deadlocks whenever count < body length.
			if (!ended) void reader.cancel().catch(ignore);
			reader.releaseLock();
		}
	}
	return length === 0 ? EMPTY_BYTES : out!.subarray(0, length);
}
