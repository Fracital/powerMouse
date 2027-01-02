// Opaque response blocking, as Chrome does it (ORB v0.2: by MIME type and by
// what the first bytes are, without parsing the body as a script). A no-cors
// response of another origin that is HTML, XML or JSON never reaches the
// renderer natively: a <script> that names one fires `error`, where a
// script that merely fails to parse fires `load`. Here every response is
// the worker's to hand over, so the worker decides the same way.
//
// https://github.com/annevk/orb, and Chrome's
// services/network/public/cpp/orb (the CORB sniffers it kept).

function isJavaScript(type: string): boolean {
	switch (type.length) {
		case 12:
			return type === 'text/jscript';
		case 15:
			return (
				type === 'text/javascript' ||
				type === 'text/ecmascript' ||
				type === 'text/livescript'
			);
		case 17:
			return type === 'text/x-javascript' || type === 'text/x-ecmascript';
		case 18:
			return (
				type === 'text/javascript1.0' ||
				type === 'text/javascript1.1' ||
				type === 'text/javascript1.2' ||
				type === 'text/javascript1.3' ||
				type === 'text/javascript1.4' ||
				type === 'text/javascript1.5'
			);
		case 22:
			return (
				type === 'application/javascript' || type === 'application/ecmascript'
			);
		case 24:
			return (
				type === 'application/x-javascript' ||
				type === 'application/x-ecmascript'
			);
		default:
			return false;
	}
}
const isSafelisted = (type: string): boolean =>
	type === 'text/css' ||
	type === 'image/svg+xml' ||
	type === 'application/dash+xml' ||
	type === 'application/x-mpegurl' ||
	type === 'application/vnd.apple.mpegurl' ||
	type === 'text/vtt';
function isNeverSniffed(type: string): boolean {
	switch (type.length) {
		case 8:
			return type === 'text/csv';
		case 15:
			return type === 'application/pdf' || type === 'application/zip';
		case 16:
			return type === 'application/gzip' || type === 'multipart/signed';
		case 17:
			return type === 'text/event-stream';
		case 18:
			return type === 'application/msword' || type === 'application/x-gzip';
		case 19:
			return type === 'application/msexcel';
		case 20:
			return type === 'multipart/byteranges';
		case 22:
			return type === 'application/x-protobuf';
		case 24:
			return type === 'application/mspowerpoint';
		case 27:
			return type === 'application/msword-template';
		case 28:
			return type === 'application/vnd.apple.pkpass';
		default:
			return false;
	}
}
const NEVER_SNIFFED_PREFIXES = [
	'application/vnd.ms-',
	'application/vnd.openxmlformats-officedocument.',
	'application/vnd.ces-quick',
	'application/vnd.presentation-openxml',
	'application/vnd.spreadsheet-openxml',
	'application/vnd.wordprocessing-openxml',
];

type Kind = 'html' | 'xml' | 'json' | 'plain' | 'other';

/** the MIME type's essence, lower case ('' when the header has none) */
function essence(headers: Headers): string {
	const raw = headers.get('content-type');
	if (!raw) return '';
	switch (raw) {
		case 'text/html':
		case 'text/plain':
		case 'text/css':
		case 'text/javascript':
		case 'application/javascript':
		case 'application/json':
		case 'application/octet-stream':
		case 'image/png':
		case 'image/jpeg':
		case 'image/webp':
		case 'image/gif':
		case 'image/svg+xml':
		case 'text/xml':
		case 'application/xml':
			return raw;
	}
	const semi = raw.indexOf(';');
	let end = semi < 0 ? raw.length : semi;
	let start = 0;
	while (start < end) {
		const c = raw.charCodeAt(start);
		if (c === 32 || c === 9 || c === 10 || c === 12 || c === 13) start++;
		else if (c > 127) return (semi < 0 ? raw : raw.slice(0, semi)).trim().toLowerCase();
		else break;
	}
	while (end > start) {
		const c = raw.charCodeAt(end - 1);
		if (c === 32 || c === 9 || c === 10 || c === 12 || c === 13) end--;
		else if (c > 127) return (semi < 0 ? raw : raw.slice(0, semi)).trim().toLowerCase();
		else break;
	}
	if (start === end) return '';
	const sliced = start === 0 && end === raw.length ? raw : raw.slice(start, end);
	return sliced.toLowerCase();
}
function kindOf(type: string): Kind {
	if (type === 'text/html') return 'html';
	if (
		type === 'application/json' ||
		type === 'text/json' ||
		type === 'text/x-json' ||
		type.endsWith('+json')
	)
		return 'json';
	if (
		type === 'text/xml' ||
		type === 'application/xml' ||
		type.endsWith('+xml')
	)
		return 'xml';
	if (type === 'text/plain') return 'plain';
	return 'other';
}

/**
 * What the headers alone decide of a no-cors response of another origin:
 * it goes, it is blocked, or its first bytes decide (`orbSniff`).
 */
export function orbByHeaders(
	headers: Headers,
	status: number,
): 'allow' | 'block' | 'sniff' {
	const type = essence(headers);
	if (isJavaScript(type) || isSafelisted(type)) return 'allow';
	if (isNeverSniffed(type)) return 'block';
	if (type.startsWith('application/vnd.')) {
		for (let i = 0; i < NEVER_SNIFFED_PREFIXES.length; i++) {
			if (type.startsWith(NEVER_SNIFFED_PREFIXES[i])) return 'block';
		}
	}
	const kind = kindOf(type);
	const listed = kind === 'html' || kind === 'xml' || kind === 'json';
	if (status === 206 && listed) return 'block';
	if (!listed && kind !== 'plain') return 'sniff';
	const xcto = headers.get('x-content-type-options');
	let nosniff = false;
	if (xcto) {
		if (xcto === 'nosniff') nosniff = true;
		else {
			const comma = xcto.indexOf(',');
			let start = 0;
			let end = comma < 0 ? xcto.length : comma;
			while (
				start < end &&
				(xcto.charCodeAt(start) === 32 ||
					(xcto.charCodeAt(start) >= 9 && xcto.charCodeAt(start) <= 13))
			)
				start++;
			while (
				end > start &&
				(xcto.charCodeAt(end - 1) === 32 ||
					(xcto.charCodeAt(end - 1) >= 9 && xcto.charCodeAt(end - 1) <= 13))
			)
				end--;
			if (
				(start < end && xcto.charCodeAt(start) > 127) ||
				(end > start && xcto.charCodeAt(end - 1) > 127)
			) {
				nosniff = xcto.slice(start, end).trim().toLowerCase() === 'nosniff';
			} else {
				nosniff =
					end - start === 7 &&
					(xcto.charCodeAt(start) | 32) === 110 &&
					(xcto.charCodeAt(start + 1) | 32) === 111 &&
					(xcto.charCodeAt(start + 2) | 32) === 115 &&
					(xcto.charCodeAt(start + 3) | 32) === 110 &&
					(xcto.charCodeAt(start + 4) | 32) === 105 &&
					(xcto.charCodeAt(start + 5) | 32) === 102 &&
					(xcto.charCodeAt(start + 6) | 32) === 102;
			}
		}
	}
	return nosniff ? 'block' : 'sniff';
}

/** an image, a sound or a video, by its first bytes */
export function orbMedia(bytes: Uint8Array): boolean {
	if (bytes.length < 2) return false;
	const b0 = bytes[0];
	const b1 = bytes[1];
	const b2 = bytes[2];
	const b3 = bytes[3];
	return (
		(b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47) || // PNG
		(b0 === 0xff && b1 === 0xd8 && b2 === 0xff) || // JPEG
		(b0 === 0x47 && b1 === 0x49 && b2 === 0x46 && b3 === 0x38) || // GIF
		(b0 === 0x42 && b1 === 0x4d) || // BMP
		(b0 === 0x00 && b1 === 0x00 && b2 === 0x01 && b3 === 0x00) || // ICO
		(b0 === 0x00 && b1 === 0x00 && b2 === 0x02 && b3 === 0x00) || // CUR
		(b0 === 0x52 && b1 === 0x49 && b2 === 0x46 && b3 === 0x46) || // RIFF: WebP, WAV, AVI
		(b0 === 0x4f && b1 === 0x67 && b2 === 0x67 && b3 === 0x53) || // Ogg
		(b0 === 0x1a && b1 === 0x45 && b2 === 0xdf && b3 === 0xa3) || // WebM, Matroska
		(b0 === 0x49 && b1 === 0x44 && b2 === 0x33) || // MP3 with ID3
		(b0 === 0x66 && b1 === 0x4c && b2 === 0x61 && b3 === 0x43) || // FLAC
		(bytes.length >= 8 &&
			bytes[4] === 0x66 &&
			bytes[5] === 0x74 &&
			bytes[6] === 0x79 &&
			bytes[7] === 0x70) || // MP4, AVIF
		// an MPEG audio frame (MP3 without ID3, AAC in ADTS): eleven sync
		// bits and a layer; 0xFF 0xFE is UTF-16's byte order mark, not sound
		(b0 === 0xff && (b1 & 0xe0) === 0xe0 && b1 !== 0xfe && b1 !== 0xff)
	);
}

function isTagEnd(code: number): boolean {
	return (
		code === 0x20 || // ' '
		code === 0x09 || // '\t'
		code === 0x0a || // '\n'
		code === 0x0c || // '\f'
		code === 0x0d || // '\r'
		code === 0x3e || // '>'
		code === 0x2f // '/'
	);
}
const lowerAscii = (code: number): number =>
	code >= 0x41 && code <= 0x5a ? code | 0x20 : code;

const matchHtmlTagAt = (
	text: string,
	pos: number,
	len: number,
	tag: string,
): boolean => {
	const tLen = tag.length;
	const end = pos + tLen;
	if (end > len) return false;
	for (let i = 2; i < tLen; i++) {
		if (lowerAscii(text.charCodeAt(pos + i)) !== tag.charCodeAt(i))
			return false;
	}
	return end === len || isTagEnd(text.charCodeAt(end));
};

function htmlCommentEndAt(text: string, pos: number): number {
	if (text.charCodeAt(pos + 4) === 62) return pos + 5;
	if (text.charCodeAt(pos + 4) === 45 && text.charCodeAt(pos + 5) === 62)
		return pos + 6;
	const end = text.indexOf('-->', pos + 4);
	const bangEnd = text.indexOf('--!>', pos + 4);
	if (end < 0 && bangEnd < 0) return -1;
	return bangEnd >= 0 && (end < 0 || bangEnd < end) ? bangEnd + 4 : end + 3;
}
function html(text: string): boolean {
	const len = text.length;
	let pos = 0;
	while (pos < len && isWsAt(text, pos)) pos++;
	// comments before the first tag are skipped
	while (
		pos + 3 < len &&
		text.charCodeAt(pos) === 0x3c &&
		text.charCodeAt(pos + 1) === 0x21 &&
		text.charCodeAt(pos + 2) === 0x2d &&
		text.charCodeAt(pos + 3) === 0x2d
	) {
		const next = htmlCommentEndAt(text, pos);
		if (next < 0) return false;
		pos = next;
		while (pos < len && isWsAt(text, pos)) pos++;
	}
	if (pos + 1 >= len || text.charCodeAt(pos) !== 0x3c) return false;
	const second = lowerAscii(text.charCodeAt(pos + 1));
	switch (second) {
		case 0x21: // !
			return matchHtmlTagAt(text, pos, len, '<!doctype html');
		case 0x73: // s
			return (
				matchHtmlTagAt(text, pos, len, '<script') ||
				matchHtmlTagAt(text, pos, len, '<style')
			);
		case 0x68: // h
			return (
				matchHtmlTagAt(text, pos, len, '<html') ||
				matchHtmlTagAt(text, pos, len, '<head') ||
				matchHtmlTagAt(text, pos, len, '<h1')
			);
		case 0x69: // i
			return matchHtmlTagAt(text, pos, len, '<iframe');
		case 0x64: // d
			return matchHtmlTagAt(text, pos, len, '<div');
		case 0x66: // f
			return matchHtmlTagAt(text, pos, len, '<font');
		case 0x74: // t
			return (
				matchHtmlTagAt(text, pos, len, '<table') ||
				matchHtmlTagAt(text, pos, len, '<title')
			);
		case 0x61: // a
			return matchHtmlTagAt(text, pos, len, '<a');
		case 0x62: // b
			return (
				matchHtmlTagAt(text, pos, len, '<b') ||
				matchHtmlTagAt(text, pos, len, '<body') ||
				matchHtmlTagAt(text, pos, len, '<br')
			);
		case 0x70: // p
			return matchHtmlTagAt(text, pos, len, '<p');
		default:
			return false;
	}
}
const xml = (text: string): boolean => {
	const len = text.length;
	let pos = 0;
	while (pos < len && isWsAt(text, pos)) pos++;
	return pos + 5 <= len && text.startsWith('<?xml', pos);
};
const WS_CHAR_RE = /\s/;
const isWsAt = (text: string, i: number) => {
	const c = text.charCodeAt(i);
	return (
		c === 32 || (c >= 9 && c <= 13) || (c > 127 && WS_CHAR_RE.test(text[i]))
	);
};
/** an object with a first key: `{ "key" :` */
const json = (text: string): boolean => {
	const len = text.length;
	let i = 0;
	while (i < len && isWsAt(text, i)) i++;
	if (i >= len || text.charCodeAt(i) !== 123) return false;
	i++;
	while (i < len && isWsAt(text, i)) i++;
	if (i >= len || text.charCodeAt(i) !== 34) return false;
	i++;
	while (i < len) {
		const c = text.charCodeAt(i);
		if (c === 34) {
			i++;
			while (i < len && isWsAt(text, i)) i++;
			return i < len && text.charCodeAt(i) === 58;
		}
		if (c === 92) {
			if (i + 1 >= len) return false;
			const next = text.charCodeAt(i + 1);
			if (next === 10 || next === 13 || next === 0x2028 || next === 0x2029)
				return false;
			i += 2;
			continue;
		}
		i++;
	}
	return false;
};
/** the prefixes sites put before JSON so that it is no script */
const FETCH_ONLY = [")]}'", '{}&&', 'for(;;);', 'while(1);'];
function fetchOnly(text: string): boolean {
	const len = text.length;
	let start = 0;
	while (start < len && isWsAt(text, start)) start++;
	if (start >= len) return false;
	const c0 = text.charCodeAt(start) | 32;
	for (let p = 0; p < FETCH_ONLY.length; p++) {
		const target = FETCH_ONLY[p];
		if (c0 !== target.charCodeAt(0)) continue;
		const tlen = target.length;
		let j = 1;
		let ti = start + 1;
		while (j < tlen && ti < len) {
			while (ti < len && isWsAt(text, ti)) ti++;
			if (ti >= len) break;
			let c = text.charCodeAt(ti);
			if (c >= 65 && c <= 90) c += 32;
			if (c !== target.charCodeAt(j)) break;
			j++;
			ti++;
		}
		if (j === tlen) return true;
	}
	return false;
}

const orbUtf8Decoder = new TextDecoder('utf-8');

function isAsciiBytes(bytes: Uint8Array): boolean {
	const len = bytes.length;
	let i = 0;
	// Align to 4 bytes before reading Uint32 words.
	const prefix = (4 - (bytes.byteOffset & 3)) & 3;
	const alignEnd = prefix < len ? prefix : len;
	for (; i < alignEnd; i++) {
		if (bytes[i] >= 0x80) return false;
	}
	const wordCount = (len - i) >>> 2;
	if (wordCount > 0) {
		const words = new Uint32Array(
			bytes.buffer,
			bytes.byteOffset + i,
			wordCount,
		);
		for (let w = 0; w < wordCount; w++) {
			if ((words[w] & 0x80808080) !== 0) return false;
		}
		i += wordCount << 2;
	}
	for (; i < len; i++) {
		if (bytes[i] >= 0x80) return false;
	}
	return true;
}

function decodeOrbHead(head: Uint8Array): string {
	if (isAsciiBytes(head)) return orbUtf8Decoder.decode(head);
	if (head.length <= 0x4000) {
		return String.fromCharCode.apply(null, head as unknown as number[]);
	}
	let text = '';
	for (let i = 0; i < head.length; i += 0x4000) {
		text += String.fromCharCode.apply(
			null,
			head.subarray(i, i + 0x4000) as unknown as number[],
		);
	}
	return text;
}

/** whether the first bytes of a response `orbByHeaders` left to them block it */
export function orbSniff(
	headers: Headers,
	status: number,
	head: Uint8Array,
): boolean {
	if (orbMedia(head)) return false;
	if (status < 200 || status > 299) return true;
	const type = essence(headers);
	if (type === '') return false;
	if (
		type.startsWith('audio/') ||
		type.startsWith('image/') ||
		type.startsWith('video/')
	)
		return true;
	let text = decodeOrbHead(head);
	// a byte order mark is not content
	const c0 = text.charCodeAt(0);
	if (c0 >= 0xef) {
		if (
			c0 === 0xef &&
			text.charCodeAt(1) === 0xbb &&
			text.charCodeAt(2) === 0xbf
		)
			text = text.slice(3);
		else if (
			(c0 === 0xfe && text.charCodeAt(1) === 0xff) ||
			(c0 === 0xff && text.charCodeAt(1) === 0xfe)
		)
			text = text.slice(2);
	}
	switch (kindOf(type)) {
		case 'html':
			return html(text);
		case 'xml':
			return xml(text);
		case 'json':
			return json(text) || fetchOnly(text);
		case 'plain':
			return html(text) || xml(text) || json(text) || fetchOnly(text);
		default:
			return json(text) || fetchOnly(text);
	}
}

/** how much of a body the sniffers look at */
export const ORB_SNIFF_BYTES = 1024;

const ignore = () => {};

/**
 * The first bytes of a body, and the body again: what was read, then the
 * rest of the stream.
 */
export async function peekBody(
	stream: ReadableStream<Uint8Array>,
	bytes: number,
): Promise<{ head: Uint8Array; body: ReadableStream<Uint8Array> }> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	let ended = false;
	try {
		while (size < bytes) {
			const { done, value } = await reader.read();
			if (done) {
				ended = true;
				break;
			}
			if (!value || value.byteLength === 0) continue;
			chunks.push(value);
			size += value.byteLength;
		}
	} catch (err) {
		await reader.cancel().catch(ignore);
		reader.releaseLock();
		throw err;
	}
	let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = ended
		? null
		: reader;
	if (ended) reader.releaseLock();
	const head = new Uint8Array(Math.min(size, bytes));
	let offset = 0;
	for (const chunk of chunks) {
		if (offset >= head.length) break;
		head.set(chunk.subarray(0, head.length - offset), offset);
		offset += chunk.byteLength;
	}
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (let i = 0; i < chunks.length; i++) controller.enqueue(chunks[i]);
			chunks.length = 0;
			if (ended) controller.close();
		},
		async pull(controller) {
			const current = activeReader;
			if (!current) {
				try {
					controller.close();
				} catch {
					// stream controller already closed or cancelled
				}
				return;
			}
			try {
				const { done, value } = await current.read();
				if (activeReader !== current) return;
				if (done) {
					activeReader = null;
					current.releaseLock();
					try {
						controller.close();
					} catch {
						// stream controller already closed or cancelled
					}
				} else {
					try {
						controller.enqueue(value);
					} catch {
						// stream controller already closed or cancelled
					}
				}
			} catch (error) {
				if (activeReader === current) {
					activeReader = null;
					current.releaseLock();
					try {
						controller.error(error);
					} catch {
						// stream controller already closed or cancelled
					}
				}
			}
		},
		async cancel(reason) {
			const current = activeReader;
			activeReader = null;
			if (!current) return;
			try {
				await current.cancel(reason).catch(ignore);
			} finally {
				try {
					current.releaseLock();
				} catch (error) {
					// A concurrent pull() read may still be pending until cancel settles.
				}
			}
		},
	});
	return { head, body };
}
