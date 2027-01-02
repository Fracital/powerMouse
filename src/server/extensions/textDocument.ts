// A text document Chrome shows (a JSON answer, a text file, a script opened
// as a page) is a document too: Chrome renders its text into a <pre>, and
// an extension's content scripts run in it as in any page. For a document
// an extension reaches, the worker serves that markup through the HTML
// shell (the extension's runtime and entries load in it); every other text
// answer passes through untouched, as Chrome renders it itself.

/** types Chrome downloads though they are text/* (net's kUnsupportedTextTypes) */
export const DOWNLOADED_TEXT = new Set([
	'text/calendar',
	'text/x-calendar',
	'text/x-vcalendar',
	'text/vcalendar',
	'text/vcard',
	'text/x-vcard',
	'text/directory',
	'text/ldif',
	'text/qif',
	'text/x-qif',
	'text/x-csv',
	'text/x-vcf',
	'text/rtf',
	'text/comma-separated-values',
	'text/csv',
	'text/tab-separated-values',
	'text/tsv',
	'text/ofx',
	'text/vnd.sun.j2me.app-descriptor',
	'text/x-ms-iqy',
	'text/x-ms-odc',
	'text/x-ms-rqy',
	'text/x-ms-contact',
]);

function isDownloadedText(mime: string): boolean {
	switch (mime.length) {
		case 8:
			return (
				mime === 'text/csv' ||
				mime === 'text/tsv' ||
				mime === 'text/qif' ||
				mime === 'text/rtf' ||
				mime === 'text/ofx'
			);
		case 9:
			return mime === 'text/ldif';
		case 10:
			return (
				mime === 'text/vcard' ||
				mime === 'text/x-qif' ||
				mime === 'text/x-csv' ||
				mime === 'text/x-vcf'
			);
		case 12:
			return mime === 'text/x-vcard';
		case 13:
			return (
				mime === 'text/calendar' ||
				mime === 'text/x-ms-iqy' ||
				mime === 'text/x-ms-odc' ||
				mime === 'text/x-ms-rqy'
			);
		case 14:
			return mime === 'text/vcalendar' || mime === 'text/directory';
		case 15:
			return mime === 'text/x-calendar';
		case 16:
			return mime === 'text/x-vcalendar';
		case 17:
			return mime === 'text/x-ms-contact';
		case 25:
			return mime === 'text/tab-separated-values';
		case 27:
			return mime === 'text/comma-separated-values';
		case 32:
			return mime === 'text/vnd.sun.j2me.app-descriptor';
		default:
			return false;
	}
}

/** Blink's JavaScript types, which it shows as text */
const isScriptType = (mime: string): boolean => {
	switch (mime.length) {
		case 12:
			return mime === 'text/jscript';
		case 15:
			return (
				mime === 'text/javascript' ||
				mime === 'text/ecmascript' ||
				mime === 'text/livescript'
			);
		case 17:
			return mime === 'text/x-javascript' || mime === 'text/x-ecmascript';
		case 18:
			return (
				mime === 'text/javascript1.0' ||
				mime === 'text/javascript1.1' ||
				mime === 'text/javascript1.2' ||
				mime === 'text/javascript1.3' ||
				mime === 'text/javascript1.4' ||
				mime === 'text/javascript1.5'
			);
		case 22:
			return (
				mime === 'application/javascript' || mime === 'application/ecmascript'
			);
		case 24:
			return (
				mime === 'application/x-javascript' ||
				mime === 'application/x-ecmascript'
			);
		default:
			return false;
	}
};

/**
 * how Chrome shows a navigation of `mime` (its essence, lowercased): as a
 * JSON document, as plain text, or not as text at all (null: HTML, XML,
 * anything else)
 */
export function textDocumentKind(mime: string): 'json' | 'text' | null {
	if (
		mime === 'application/json' ||
		mime === 'text/json' ||
		(mime.startsWith('application/') && mime.endsWith('+json'))
	)
		return 'json';
	if (isScriptType(mime)) return 'text';
	if (
		mime.startsWith('text/') &&
		mime !== 'text/html' &&
		mime !== 'text/xml' &&
		mime !== 'text/xsl' &&
		!isDownloadedText(mime)
	)
		return 'text';
	return null;
}

// the markup Chrome's text documents have, as Chrome 157 serializes them
// (the leading newline after <pre> is the parser's to drop, so a text that
// starts with one keeps it)
const HEADS = {
	json: '<html><head><meta name="color-scheme" content="light dark"><meta charset="utf-8"></head><body><pre>\n',
	text: '<html><head><meta name="color-scheme" content="light dark"></head><body><pre style="word-wrap: break-word; white-space: pre-wrap;">\n',
};
const TAILS = {
	json: '</pre><div class="json-formatter-container"></div></body></html>',
	text: '</pre></body></html>',
};

const encoder = new TextEncoder();
const HEAD_BYTES = {
	json: encoder.encode(HEADS.json),
	text: encoder.encode(HEADS.text),
};
const TAIL_BYTES = {
	json: encoder.encode(TAILS.json),
	text: encoder.encode(TAILS.text),
};

const CHARSET_RE = /;\s*charset\s*=\s*"?([^";\s]+)/i;
const STREAM_OPT = { stream: true } as const;
/** text as a text node's markup: a NUL reads as U+FFFD, as Chrome's text parser makes it */
const escapeText = (text: string): string => {
	const len = text.length;
	let out = '';
	let last = 0;
	for (let i = 0; i < len; i++) {
		let rep: string;
		switch (text.charCodeAt(i)) {
			case 38:
				rep = '&amp;';
				break;
			case 60:
				rep = '&lt;';
				break;
			case 62:
				rep = '&gt;';
				break;
			case 0:
				rep = '\uFFFD';
				break;
			default:
				continue;
		}
		out += text.slice(last, i) + rep;
		last = i + 1;
	}
	return last === 0 ? text : out + text.slice(last);
};

/** the TextDecoder a Content-Type's charset names, or UTF-8 */
function decoderOf(contentType: string | null): TextDecoder {
	if (contentType && contentType.includes(';')) {
		const found = CHARSET_RE.exec(contentType);
		if (found)
			try {
				return new TextDecoder(found[1]);
			} catch (error) {
				// a label no decoder knows: Chrome falls back as for none
			}
	}
	return new TextDecoder();
}

/**
 * the HTML of a text document Chrome would render from `body`, as UTF-8
 * bytes, streamed as the body comes (a large JSON answer is written as it
 * arrives, as Chrome parses it)
 */
export function textDocumentBody(
	body: ReadableStream<Uint8Array> | null,
	contentType: string | null,
	kind: 'json' | 'text',
): ReadableStream<Uint8Array> {
	const decoder = decoderOf(contentType);
	let reader = body?.getReader() ?? null;
	let opened = false;
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			if (!opened) {
				opened = true;
				controller.enqueue(HEAD_BYTES[kind].slice());
				return;
			}
			for (;;) {
				const read = reader ? await reader.read() : { done: true as const };
				if (read.done) {
					if (reader) {
						reader.releaseLock();
						reader = null;
					}
					const rest = decoder.decode();
					try {
						controller.enqueue(
							rest
								? encoder.encode(escapeText(rest) + TAILS[kind])
								: TAIL_BYTES[kind].slice(),
						);
						controller.close();
					} catch {
						// stream controller already closed or cancelled
					}
					return;
				}
				const text = decoder.decode(read.value, STREAM_OPT);
				if (text) {
					try {
						controller.enqueue(encoder.encode(escapeText(text)));
					} catch {
						// stream controller already closed or cancelled
					}
					return;
				}
			}
		},
		cancel(reason) {
			return reader?.cancel(reason);
		},
	});
}
