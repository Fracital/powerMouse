// Decoding a document's bytes the way the browser would have, before the
// rewriter sees it. The order is the HTML standard's: a byte order mark, then
// the Content-Type charset, then a prescan of the first 1024 bytes for
// `<meta charset>` or `<meta http-equiv="content-type">`, then UTF-8. The
// shell of an HTML document goes out in the encoding the document was
// decoded with (documentContentType, encodeShell): the browser gives the
// document that encoding, which is what it encodes the query of an
// element's URL and a form's submission with, and what
// document.characterSet reads.

const PRESCAN_BYTES = 1024;

const HEADER_CHARSET_RE = /;\s*charset\s*=\s*"?([^";\s]+)/i;
const isAsciiWs = (c: number): boolean =>
	c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;
const headerCharset = (contentType: string | null): string | null => {
	if (!contentType) return null;
	let semi = contentType.indexOf(';');
	if (semi === -1) return null;
	const len = contentType.length;
	while (semi !== -1) {
		let i = semi + 1;
		while (i < len && isAsciiWs(contentType.charCodeAt(i))) i++;
		if (
			i + 7 < len &&
			(contentType.charCodeAt(i) | 32) === 99 &&
			(contentType.charCodeAt(i + 1) | 32) === 104 &&
			(contentType.charCodeAt(i + 2) | 32) === 97 &&
			(contentType.charCodeAt(i + 3) | 32) === 114 &&
			(contentType.charCodeAt(i + 4) | 32) === 115 &&
			(contentType.charCodeAt(i + 5) | 32) === 101 &&
			(contentType.charCodeAt(i + 6) | 32) === 116
		) {
			let j = i + 7;
			while (j < len && isAsciiWs(contentType.charCodeAt(j))) j++;
			if (j < len && contentType.charCodeAt(j) === 61) {
				j++;
				while (j < len && isAsciiWs(contentType.charCodeAt(j))) j++;
				if (j < len && contentType.charCodeAt(j) === 34) j++;
				const start = j;
				while (j < len) {
					const c = contentType.charCodeAt(j);
					if (c === 34 || c === 59 || isAsciiWs(c)) break;
					if (c > 127) return HEADER_CHARSET_RE.exec(contentType)?.[1] ?? null;
					j++;
				}
				if (j > start) return contentType.slice(start, j);
			}
		} else if (i < len && contentType.charCodeAt(i) > 127) {
			return HEADER_CHARSET_RE.exec(contentType)?.[1] ?? null;
		}
		semi = contentType.indexOf(';', semi + 1);
	}
	return null;
};
const META_CHARSET_RE =
	/<meta[^>]*?\scharset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;
const META_CONTENT_RE =
	/<meta[^>]*?http-equiv\s*=\s*["']?content-type["']?[^>]*?content\s*=\s*["']?[^"'>]*?charset\s*=\s*["']?\s*([a-z0-9_:.-]+)/i;
const META_CONTENT_REV_RE =
	/<meta[^>]*?content\s*=\s*["']?[^"'>]*?charset\s*=\s*["']?\s*([a-z0-9_:.-]+)[^>]*?http-equiv\s*=\s*["']?content-type["']?/i;
const XML_ENCODING_RE = /^<\?xml[^>]*?encoding\s*=\s*["']([a-z0-9_:.-]+)/i;
const xmlEncodingLabel = (head: string): string | null =>
	head.startsWith('<?') ? (XML_ENCODING_RE.exec(head)?.[1] ?? null) : null;
const isUserDefinedLabel = (label: string): boolean =>
	label.length === 14 && label.toLowerCase() === 'x-user-defined';
const HEX_LUT: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX_LUT[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;

export const utf8Encoder = new TextEncoder();

const labelCache = new Map<string, string | null>();
const decoders = new Map<string, TextDecoder>();

function evictMapBatch<K, V>(map: Map<K, V>, cap: number): void {
	const batch = Math.max(1, cap >> 3);
	let evicted = 0;
	for (const key of map.keys()) {
		map.delete(key);
		if (++evicted >= batch) break;
	}
}

/**
 * Decode bytes with a pooled stateless TextDecoder (stream: false).
 */
export function decodeText(
	bytes: AllowSharedBufferSource,
	encoding = 'utf-8',
): string {
	let decoder = decoders.get(encoding);
	if (!decoder) {
		try {
			decoder = new TextDecoder(encoding);
		} catch {
			// Fall back to utf-8 when a malformed or unsupported label reaches decodeText.
			decoder = decoders.get('utf-8') ?? new TextDecoder('utf-8');
			encoding = 'utf-8';
		}
		if (decoders.size >= 64) evictMapBatch(decoders, 64);
		decoders.set(encoding, decoder);
	}
	return decoder.decode(bytes);
}

let prescanDecoder: TextDecoder | null = null;

/** Latin-1 view of the first PRESCAN_BYTES for ASCII charset prescans */
function prescanHead(bytes: Uint8Array): string {
	const end = Math.min(bytes.length, PRESCAN_BYTES);
	if (!end) return '';
	prescanDecoder ??= new TextDecoder('latin1');
	return prescanDecoder.decode(
		bytes.length > end ? bytes.subarray(0, end) : bytes,
	);
}

/** index immediately after an HTML comment starting at `open` (`<!--`), or -1 if unclosed */
const htmlCommentEnd = (text: string, open: number): number => {
	const start = open + 4;
	if (text.charCodeAt(start) === 62) return start + 1;
	if (text.charCodeAt(start) === 45 && text.charCodeAt(start + 1) === 62)
		return start + 2;
	const end = text.indexOf('-->', start);
	const bangEnd = text.indexOf('--!>', start);
	if (end < 0 && bangEnd < 0) return -1;
	return bangEnd >= 0 && (end < 0 || bangEnd < end) ? bangEnd + 4 : end + 3;
};

/** strip HTML comments during charset prescan so commented-out meta tags are ignored */
const stripHtmlComments = (head: string): string => {
	let at = head.indexOf('<!--');
	if (at < 0) return head;
	let out = '';
	let from = 0;
	while (at >= 0) {
		out += head.slice(from, at);
		const next = htmlCommentEnd(head, at);
		if (next < 0) return out;
		from = next;
		at = head.indexOf('<!--', from);
	}
	return out + head.slice(from);
};

const CHARSET_SKIP = new Uint8Array(256).fill(7);
for (let k = 0; k < 6; k++) {
	const lower = 'charset'.charCodeAt(k);
	CHARSET_SKIP[lower] = 6 - k;
	CHARSET_SKIP[lower - 32] = 6 - k;
}

/** case-insensitive ASCII byte scan for "charset" in bytes[0..end) */
function hasAsciiCharset(bytes: Uint8Array, end: number): boolean {
	const limit = end - 7;
	let i = 0;
	while (i <= limit) {
		const last = bytes[i + 6];
		if ((last | 32) === 116) {
			if (
				(bytes[i] | 32) === 99 &&
				(bytes[i + 1] | 32) === 104 &&
				(bytes[i + 2] | 32) === 97 &&
				(bytes[i + 3] | 32) === 114 &&
				(bytes[i + 4] | 32) === 115 &&
				(bytes[i + 5] | 32) === 101
			) {
				return true;
			}
		}
		i += CHARSET_SKIP[last];
	}
	return false;
}

/** the label the HTML parser would start with, or null for "no idea" */
export function sniffCharset(
	bytes: Uint8Array,
	contentType: string | null,
): string | null {
	const bom = bomEncoding(bytes);
	if (bom) return bom;

	const fromHeader = headerCharset(contentType);
	if (fromHeader) return fromHeader;

	const end = Math.min(bytes.length, PRESCAN_BYTES);
	if (!end) return null;
	const hasCharset = hasAsciiCharset(bytes, end);
	const maybeXml = end >= 2 && bytes[0] === 60 && bytes[1] === 63;
	if (!hasCharset && !maybeXml) return null;

	// the prescan only has to find ASCII, so a Latin-1 view of the bytes is fine
	const rawHead = prescanHead(bytes);
	if (!rawHead) return null;
	if (hasCharset) {
		const head = stripHtmlComments(rawHead);
		// a charset attribute's whole value is the label (`iso-8859-8 visual`
		// names no encoding, where its first word would)
		const metaCharset = META_CHARSET_RE.exec(head);
		if (metaCharset) return metaCharset[1] ?? metaCharset[2] ?? metaCharset[3];
		const metaContent =
			META_CONTENT_RE.exec(head) ?? META_CONTENT_REV_RE.exec(head);
		if (metaContent) return metaContent[1];
	}
	if (maybeXml) {
		const xml = xmlEncodingLabel(rawHead);
		if (xml) return xml;
	}
	return null;
}

/**
 * The encoding the document is decoded with, by its name in the Encoding
 * Standard (TextDecoder's `encoding`: `utf-8`, `shift_jis`, `utf-16le`)
 */
export function documentEncoding(
	bytes: Uint8Array,
	contentType: string | null,
): string {
	const label = (sniffCharset(bytes, contentType) || 'utf-8').trim();
	// the standard maps the UTF-16 labels to UTF-8 when they come from a
	// declaration rather than a byte order mark; x-user-defined is Latin-1
	// for everything a page can render
	if (isUserDefinedLabel(label)) return 'windows-1252';
	const encoding = labelEncoding(label) ?? 'utf-8';
	if (
		(encoding === 'utf-16le' || encoding === 'utf-16be') &&
		!bomEncoding(bytes)
	)
		return 'utf-8';
	return encoding;
}

/**
 * The encoding an XML document is decoded with (Chrome's, by measurement:
 * xml-encoding suite): a byte order mark, then the Content-Type charset,
 * then the XML declaration's, then UTF-8. A meta names nothing, and a
 * UTF-16 label in a document without a byte order mark reads as UTF-8, as
 * in HTML
 */
export function xmlEncoding(
	bytes: Uint8Array,
	contentType: string | null,
): string {
	const bom = bomEncoding(bytes);
	if (bom) return bom;
	const resolve = (raw: string | null): string | null => {
		if (!raw) return null;
		const trimmed = raw.trim();
		if (isUserDefinedLabel(trimmed)) return 'windows-1252';
		return labelEncoding(trimmed);
	};
	const encoding =
		resolve(headerCharset(contentType)) ??
		(bytes.length >= 2 && bytes[0] === 60 && bytes[1] === 63
			? resolve(xmlEncodingLabel(prescanHead(bytes)))
			: null) ??
		'utf-8';
	if (encoding === 'utf-16le' || encoding === 'utf-16be') return 'utf-8';
	return encoding;
}

/** the document as text, decoded with the charset it declares */
export function decodeDocument(
	bytes: Uint8Array,
	contentType: string | null,
	encoding = documentEncoding(bytes, contentType),
): string {
	return decodeText(bytes, encoding);
}

/** the Content-Type header for the rewritten, UTF-8 document */
export function utf8ContentType(contentType: string | null): string {
	return documentContentType(contentType, 'utf-8');
}

/** the Content-Type header for a rewritten document served in `encoding` (encodeShell) */
export function documentContentType(
	contentType: string | null,
	encoding: string,
): string {
	const raw = contentType || 'text/html';
	const semi = raw.indexOf(';');
	const mime = (semi === -1 ? raw : raw.slice(0, semi)).trim() || 'text/html';
	return `${mime}; charset=${encoding}`;
}

/**
 * An HTML shell (src/rewriteHTML.ts) as the bytes the browser decodes back
 * to the same text in `encoding`, which the response names. UTF-8 and the
 * UTF-16 pair are written as they are. Any other encoding of the standard
 * reads ASCII bytes as ASCII (ISO-2022-JP too, from its initial state, so
 * long as no escape byte comes, and JSON escapes every control character),
 * so the shell goes out as ASCII: whatever is not ASCII in it is in a
 * script's string literal (the page's markup, its prewritten scripts and
 * the shell's other JSON; the tags and their URLs are ASCII), where a
 * `\uXXXX` escape of each UTF-16 unit is the same string. No encoder of the
 * document's own encoding is needed, and a lone surrogate the markup held
 * survives as it is.
 */
// eslint-disable-next-line no-control-regex
const NON_ASCII_RE = /[^\x00-\x7f]/;

export function encodeShell(
	text: string,
	encoding: string,
): Uint8Array<ArrayBuffer> {
	if (encoding === 'utf-16le' || encoding === 'utf-16be') {
		const bytes = new Uint8Array(text.length * 2);
		const little = encoding === 'utf-16le';
		for (let i = 0; i < text.length; i++) {
			const unit = text.charCodeAt(i);
			bytes[i * 2 + (little ? 0 : 1)] = unit & 0xff;
			bytes[i * 2 + (little ? 1 : 0)] = unit >> 8;
		}
		return bytes;
	}
	if (encoding !== 'utf-8' && NON_ASCII_RE.test(text)) {
		let last = 0;
		let out = '';
		const len = text.length;
		for (let i = 0; i < len; i++) {
			const code = text.charCodeAt(i);
			if (code >= 0x80) {
				out += `${text.slice(last, i)}\\u${HEX_LUT[(code >>> 8) & 255]}${HEX_LUT[code & 255]}`;
				last = i + 1;
			}
		}
		if (last !== 0) text = out + text.slice(last);
	}
	return utf8Encoder.encode(text);
}

/**
 * Whether a module script served as windows-1252 (or a label naming it:
 * latin1, iso-8859-1, us-ascii) is decoded so. Chrome 152 and 157 do, and
 * 159 reads it as UTF-8 (script-charset suite, which compares with the
 * browser it runs in: CI's Chrome is 157, devbox's 159). Read once as this
 * file loads, from the browser's own version (the brands of userAgentData
 * first), before any page's configured identity could stand in for it.
 */
const MODULE_TAKES_1252 = (() => {
	const nav = (
		globalThis as {
			navigator?: {
				userAgent?: string;
				userAgentData?: { brands?: { brand: string; version: string }[] };
			};
		}
	).navigator;
	const brand = nav?.userAgentData?.brands?.find(
		({ brand }) => brand === 'Chromium' || brand === 'Google Chrome',
	);
	const major = Number(
		brand?.version ?? /\bChrome\/(\d+)/.exec(nav?.userAgent ?? '')?.[1],
	);
	return !(major >= 159);
})();

/**
 * The encoding Chrome decodes a script's response with: a byte order mark
 * (UTF-8 only, for a module), then the Content-Type charset (a label
 * TextDecoder does not know is ignored; for a module only windows-1252 and
 * the labels that name it, and only before Chrome 159 (MODULE_TAKES_1252):
 * every version measured reads windows-1250 or shift_jis as UTF-8), else
 * UTF-8 (measured for classic
 * and module scripts of an element and a dedicated worker's script,
 * script-charset suite). A classic script of a document with neither takes
 * the document's encoding (`environment`, src/server/documentEncodings.ts;
 * its element's charset attribute, which would come first, is not known
 * here).
 */
export function scriptEncoding(
	bytes: Uint8Array,
	contentType: string | null,
	module: boolean,
	environment = 'utf-8',
): string {
	const bom = bomEncoding(bytes);
	// a module is not decoded by a UTF-16 byte order mark (it fails to
	// parse, natively too)
	if (bom && (!module || bom === 'utf-8')) return bom;
	const label = headerCharset(contentType) ?? undefined;
	const encoding = labelEncoding(label);
	if (
		encoding &&
		(!module || (MODULE_TAKES_1252 && encoding === 'windows-1252'))
	)
		return encoding;
	return module ? 'utf-8' : environment;
}

/** a script as text, decoded as the browser would have (scriptEncoding) */
export function decodeScript(
	bytes: Uint8Array,
	contentType: string | null,
	module: boolean,
	environment?: string,
): string {
	return decodeText(
		bytes,
		scriptEncoding(bytes, contentType, module, environment),
	);
}

/** the encoding a byte order mark names, or null without one */
function bomEncoding(bytes: Uint8Array): string | null {
	if (
		bytes.length >= 3 &&
		bytes[0] === 0xef &&
		bytes[1] === 0xbb &&
		bytes[2] === 0xbf
	)
		return 'utf-8';
	if (bytes.length >= 2) {
		if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
		if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
	}
	return null;
}

/** the encoding a label names (TextDecoder's), or null for none */
function labelEncoding(label: string | undefined): string | null {
	if (!label) return null;
	if (
		label === 'utf-8' ||
		label === 'UTF-8' ||
		label === 'utf8' ||
		label === 'UTF8'
	) {
		return 'utf-8';
	}
	const rawCached = labelCache.get(label);
	if (rawCached !== undefined) return rawCached;
	const trimmed = label.trim().toLowerCase();
	if (!trimmed) return null;
	if (trimmed === 'utf-8' || trimmed === 'utf8') {
		if (labelCache.size >= 128) evictMapBatch(labelCache, 128);
		labelCache.set(label, 'utf-8');
		return 'utf-8';
	}
	const cached = labelCache.get(trimmed);
	if (cached !== undefined) {
		if (labelCache.size >= 128) evictMapBatch(labelCache, 128);
		labelCache.set(label, cached);
		return cached;
	}
	let encoding: string | null;
	try {
		const decoder = new TextDecoder(trimmed);
		encoding = decoder.encoding;
		if (!decoders.has(encoding)) {
			if (decoders.size >= 64) evictMapBatch(decoders, 64);
			decoders.set(encoding, decoder);
		}
	} catch {
		encoding = null;
	}
	if (labelCache.size >= 128) evictMapBatch(labelCache, 128);
	labelCache.set(trimmed, encoding);
	if (label !== trimmed) {
		if (labelCache.size >= 128) evictMapBatch(labelCache, 128);
		labelCache.set(label, encoding);
	}
	return encoding;
}

/** `@charset "` as bytes: the rule counts only written exactly so, first */
const CHARSET_RULE = [
	0x40, 0x63, 0x68, 0x61, 0x72, 0x73, 0x65, 0x74, 0x20, 0x22,
];

/**
 * The encoding a stylesheet is decoded with (CSS Syntax, "determine the
 * fallback encoding", after the byte order mark): the Content-Type charset,
 * then an `@charset "<label>";` the sheet starts with (a UTF-16 one reads as
 * UTF-8), then `environment` (its document's encoding), then UTF-8
 */
export function stylesheetEncoding(
	bytes: Uint8Array,
	contentType: string | null,
	environment = 'utf-8',
): string {
	const bom = bomEncoding(bytes);
	if (bom) return bom;
	const header = labelEncoding(headerCharset(contentType) ?? undefined);
	if (header) return header;
	if (bytes.length > CHARSET_RULE.length) {
		let matched = true;
		for (let i = 0; i < CHARSET_RULE.length; i++) {
			if (bytes[i] !== CHARSET_RULE[i]) {
				matched = false;
				break;
			}
		}
		if (matched) {
			let label = '';
			const end = Math.min(bytes.length, PRESCAN_BYTES);
			for (let i = CHARSET_RULE.length; i < end; i++) {
				if (bytes[i] === 0x22) {
					if (bytes[i + 1] !== 0x3b) break;
					const encoding = labelEncoding(label);
					if (encoding === 'utf-16le' || encoding === 'utf-16be')
						return 'utf-8';
					if (encoding) return encoding;
					break;
				}
				label += String.fromCharCode(bytes[i]);
			}
		}
	}
	return environment;
}
