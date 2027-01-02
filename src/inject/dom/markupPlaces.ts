// Where the page's markup has a script or a handler (a deferred part,
// ./deferredParts.ts): the place V8 counts an inline script or a handler of
// the parser from (codePlace, handlerPlace, which the rewrite's position map
// takes: Client.ts rewriteInlineScripts, modules/DOMAttributes.ts) and the
// place a markup script's violation names (markupScriptSite). Apart from
// ./violations.ts, whose group is some 8 KB of code: a frame of the markup
// whose handler is placed as it is copied (most ad frames have one)
// evaluated all of it, about 10 KB of heap a frame, for these few
// functions (measured, Chrome 157, test/frame-memory.mjs).
import { LazyMap, LazyWeakMap } from '../ownCollections';
import type DocumentClient from './Client';
import type { Site } from './violations';

/** a URL as a violation names it: without its query and fragment */
const sourceName = (url: string) => {
	const q = url.indexOf('?');
	const h = url.indexOf('#');
	if (q === -1) return h === -1 ? url : url.slice(0, h);
	return url.slice(0, h === -1 || q < h ? q : h);
};
const normalizeCR = (s: string): string => {
	let i = s.indexOf('\r');
	if (i === -1) return s;
	const len = s.length;
	let out = '';
	let last = 0;
	while (i !== -1) {
		out += s.slice(last, i) + '\n';
		last = i + 1 < len && s.charCodeAt(i + 1) === 10 ? i + 2 : i + 1;
		i = s.indexOf('\r', last);
	}
	return out + s.slice(last);
};

/**
 * The markup's comments and raw text elements, each element's name, start
 * tag's rest and text (scripting on: a noscript's is text)
 */
const MARKUP_TEXTS =
	/<!--(?:>|->|[\s\S]*?(?:--!?>|$))|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript|plaintext)(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*>)([\s\S]*?)(?:<\/\1(?=[\s/>])[^>]*>|$)/gi;
/**
 * How far a client's markup is read for its scripts or the handlers of a
 * name: where the next search starts, and the place lines are counted to,
 * its line and the line's start
 */
type Scan = [number, number, number, number];
/** each client's scans: for its violations (markupScriptSite), its scripts' and handlers' positions (codePlace, handlerPlace) */
const scans = new LazyWeakMap<object, LazyMap<string, Scan>>();

/**
 * The line (from 1) of `at` in the client's markup, counted on from where
 * scan `which` last counted to (lines are line feeds: a carriage return
 * alone ends none), its next search to start at `next`
 */
function lineOf(
	client: DocumentClient,
	which: string,
	at: number,
	next: number,
): [number, number] {
	let kept = scans.get(client);
	if (!kept) scans.set(client, (kept = new LazyMap()));
	const scanned = kept.get(which);
	let pos = scanned ? scanned[1] : 0;
	let line = scanned ? scanned[2] : 1;
	let start = scanned ? scanned[3] : 0;
	const markup = client.markupSoFar;
	for (let end; (end = markup.indexOf('\n', pos)) !== -1 && end < at;) {
		line++;
		pos = start = end + 1;
	}
	if (scanned) {
		scanned[0] = next;
		scanned[1] = at;
		scanned[2] = line;
		scanned[3] = start;
	} else {
		kept.set(which, [next, at, line, start]);
	}
	return [line, start];
}

/**
 * Where the page's markup has the inline script of the parser whose text is
 * `text` (the next such one after the last scan `which` found): where its
 * text starts, its line and the line's start
 */
function scriptIn(
	client: DocumentClient,
	text: string,
	which: string,
): [number, number, number] | undefined {
	MARKUP_TEXTS.lastIndex = scans.get(client)?.get(which)?.[0] ?? 0;
	for (let match; (match = MARKUP_TEXTS.exec(client.markupSoFar));) {
		const tag = match[1];
		if (
			tag === undefined ||
			tag.length !== 6 ||
			(tag !== 'script' &&
				tag !== 'SCRIPT' &&
				!(
					(tag.charCodeAt(0) | 32) === 115 &&
					(tag.charCodeAt(1) | 32) === 99 &&
					(tag.charCodeAt(2) | 32) === 114 &&
					(tag.charCodeAt(3) | 32) === 105 &&
					(tag.charCodeAt(4) | 32) === 112 &&
					(tag.charCodeAt(5) | 32) === 116
				))
		)
			continue;
		if (normalizeCR(match[3]) !== text) continue;
		const at = match.index + match[1].length + match[2].length + 1;
		return [at, ...lineOf(client, which, at, MARKUP_TEXTS.lastIndex)];
	}
	return undefined;
}

/**
 * Where the page's markup has the inline script of the parser whose text is
 * `text` (the next such one after the last found): the place Chrome names
 * for its violation, the document's URL and the line and column where its
 * text starts: its lines are its line feeds (a carriage return alone ends
 * none) and its columns UTF-16 units (measured, Chrome 157)
 */
export function markupScriptSite(
	client: DocumentClient,
	text: string,
): Site | undefined {
	const found = scriptIn(client, text, '');
	return found
		? [sourceName(client.url.url.href), found[1], found[0] - found[2] + 1]
		: undefined;
}

/**
 * Where V8 counts a script of the document from (the next inline script of
 * the parser whose text is `text`): the lines before the one its text
 * starts on, and the column (UTF-16 units) it starts at there (measured,
 * Chrome 157: a frame's line is the document's, and so its first line's
 * column; the map of its rewrite places it, ../positionParts.ts keepCode)
 */
export function codePlace(
	client: DocumentClient,
	text: string,
): [number, number] | undefined {
	const found = scriptIn(client, text, 's');
	return found ? [found[1] - 1, found[0] - found[2]] : undefined;
}

/** a comment, or a start tag: its name and attributes */
const TAGS =
	/<!--(?:>|->|[\s\S]*?(?:--!?>|$))|<([a-zA-Z][^\s/>]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
/** the closing tag of each element whose text holds no tags */
const RAW_CLOSE_SCRIPT = /<\/script(?=[\s/>])/gi;
const RAW_CLOSE_STYLE = /<\/style(?=[\s/>])/gi;
const RAW_CLOSE_TEXTAREA = /<\/textarea(?=[\s/>])/gi;
const RAW_CLOSE_TITLE = /<\/title(?=[\s/>])/gi;
const RAW_CLOSE_XMP = /<\/xmp(?=[\s/>])/gi;
const RAW_CLOSE_IFRAME = /<\/iframe(?=[\s/>])/gi;
const RAW_CLOSE_NOEMBED = /<\/noembed(?=[\s/>])/gi;
const RAW_CLOSE_NOFRAMES = /<\/noframes(?=[\s/>])/gi;
const RAW_CLOSE_NOSCRIPT = /<\/noscript(?=[\s/>])/gi;
const RAW_CLOSE_PLAINTEXT = /<\/plaintext(?=[\s/>])/gi;

function rawCloseOf(tag: string): RegExp | undefined {
	switch (tag.length) {
		case 3:
			if (
				(tag.charCodeAt(0) | 32) === 120 &&
				(tag.charCodeAt(1) | 32) === 109 &&
				(tag.charCodeAt(2) | 32) === 112
			)
				return RAW_CLOSE_XMP;
			return undefined;
		case 5: {
			const c0 = tag.charCodeAt(0) | 32;
			if (
				c0 === 115 &&
				(tag.charCodeAt(1) | 32) === 116 &&
				(tag.charCodeAt(2) | 32) === 121 &&
				(tag.charCodeAt(3) | 32) === 108 &&
				(tag.charCodeAt(4) | 32) === 101
			)
				return RAW_CLOSE_STYLE;
			if (
				c0 === 116 &&
				(tag.charCodeAt(1) | 32) === 105 &&
				(tag.charCodeAt(2) | 32) === 116 &&
				(tag.charCodeAt(3) | 32) === 108 &&
				(tag.charCodeAt(4) | 32) === 101
			)
				return RAW_CLOSE_TITLE;
			return undefined;
		}
		case 6: {
			const c0 = tag.charCodeAt(0) | 32;
			if (
				c0 === 115 &&
				(tag.charCodeAt(1) | 32) === 99 &&
				(tag.charCodeAt(2) | 32) === 114 &&
				(tag.charCodeAt(3) | 32) === 105 &&
				(tag.charCodeAt(4) | 32) === 112 &&
				(tag.charCodeAt(5) | 32) === 116
			)
				return RAW_CLOSE_SCRIPT;
			if (
				c0 === 105 &&
				(tag.charCodeAt(1) | 32) === 102 &&
				(tag.charCodeAt(2) | 32) === 114 &&
				(tag.charCodeAt(3) | 32) === 97 &&
				(tag.charCodeAt(4) | 32) === 109 &&
				(tag.charCodeAt(5) | 32) === 101
			)
				return RAW_CLOSE_IFRAME;
			return undefined;
		}
		case 7:
			if (
				(tag.charCodeAt(0) | 32) === 110 &&
				(tag.charCodeAt(1) | 32) === 111 &&
				(tag.charCodeAt(2) | 32) === 101 &&
				(tag.charCodeAt(3) | 32) === 109 &&
				(tag.charCodeAt(4) | 32) === 98 &&
				(tag.charCodeAt(5) | 32) === 101 &&
				(tag.charCodeAt(6) | 32) === 100
			)
				return RAW_CLOSE_NOEMBED;
			return undefined;
		case 8: {
			const c0 = tag.charCodeAt(0) | 32;
			if (
				c0 === 116 &&
				(tag.charCodeAt(1) | 32) === 101 &&
				(tag.charCodeAt(2) | 32) === 120 &&
				(tag.charCodeAt(3) | 32) === 116 &&
				(tag.charCodeAt(4) | 32) === 97 &&
				(tag.charCodeAt(5) | 32) === 114 &&
				(tag.charCodeAt(6) | 32) === 101 &&
				(tag.charCodeAt(7) | 32) === 97
			)
				return RAW_CLOSE_TEXTAREA;
			if (
				c0 === 110 &&
				(tag.charCodeAt(1) | 32) === 111 &&
				(tag.charCodeAt(2) | 32) === 115 &&
				(tag.charCodeAt(3) | 32) === 99 &&
				(tag.charCodeAt(4) | 32) === 114 &&
				(tag.charCodeAt(5) | 32) === 105 &&
				(tag.charCodeAt(6) | 32) === 112 &&
				(tag.charCodeAt(7) | 32) === 116
			)
				return RAW_CLOSE_NOSCRIPT;
			if (
				c0 === 110 &&
				(tag.charCodeAt(1) | 32) === 111 &&
				(tag.charCodeAt(2) | 32) === 102 &&
				(tag.charCodeAt(3) | 32) === 114 &&
				(tag.charCodeAt(4) | 32) === 97 &&
				(tag.charCodeAt(5) | 32) === 109 &&
				(tag.charCodeAt(6) | 32) === 101 &&
				(tag.charCodeAt(7) | 32) === 115
			)
				return RAW_CLOSE_NOFRAMES;
			return undefined;
		}
		case 9:
			if (
				(tag.charCodeAt(0) | 32) === 112 &&
				(tag.charCodeAt(1) | 32) === 108 &&
				(tag.charCodeAt(2) | 32) === 97 &&
				(tag.charCodeAt(3) | 32) === 105 &&
				(tag.charCodeAt(4) | 32) === 110 &&
				(tag.charCodeAt(5) | 32) === 116 &&
				(tag.charCodeAt(6) | 32) === 101 &&
				(tag.charCodeAt(7) | 32) === 120 &&
				(tag.charCodeAt(8) | 32) === 116
			)
				return RAW_CLOSE_PLAINTEXT;
			return undefined;
		default:
			return undefined;
	}
}
/** an attribute and its value, quoted or not */
const ATTRIBUTE = /[\s/]([^\s"'>/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
/** the character references a handler is likely written with */
function decodeMarkupReferences(value: string): string {
	let amp = value.indexOf('&');
	if (amp === -1) return value;
	const len = value.length;
	let out = '';
	let last = 0;
	while (amp !== -1) {
		const start = amp + 1;
		if (start >= len) break;
		let end = -1;
		let rep: string | null = null;
		const c0 = value.charCodeAt(start);
		if (c0 === 35) {
			if (start + 1 < len) {
				const c1 = value.charCodeAt(start + 1);
				if (c1 === 120 || c1 === 88) {
					let i = start + 2;
					let cp = 0;
					while (i < len) {
						const c = value.charCodeAt(i);
						let d: number;
						if (c >= 48 && c <= 57) d = c - 48;
						else if ((c | 32) >= 97 && (c | 32) <= 102) d = (c | 32) - 87;
						else break;
						if (cp <= 0x10ffff) cp = cp * 16 + d;
						i++;
					}
					if (i > start + 2) {
						end = i < len && value.charCodeAt(i) === 59 ? i + 1 : i;
						rep = String.fromCodePoint(Math.min(cp, 0x10ffff));
					}
				} else if (c1 >= 48 && c1 <= 57) {
					let i = start + 1;
					let cp = 0;
					while (i < len) {
						const c = value.charCodeAt(i);
						if (c < 48 || c > 57) break;
						if (cp <= 0x10ffff) cp = cp * 10 + (c - 48);
						i++;
					}
					end = i < len && value.charCodeAt(i) === 59 ? i + 1 : i;
					rep = String.fromCodePoint(Math.min(cp, 0x10ffff));
				}
			}
		} else {
			const l0 = c0 | 32;
			if (
				l0 === 108 &&
				start + 1 < len &&
				(value.charCodeAt(start + 1) | 32) === 116
			) {
				end = start + 2;
				rep = '<';
			} else if (
				l0 === 103 &&
				start + 1 < len &&
				(value.charCodeAt(start + 1) | 32) === 116
			) {
				end = start + 2;
				rep = '>';
			} else if (
				l0 === 97 &&
				start + 2 < len &&
				(value.charCodeAt(start + 1) | 32) === 109 &&
				(value.charCodeAt(start + 2) | 32) === 112
			) {
				end = start + 3;
				rep = '&';
			} else if (start + 3 < len) {
				const l1 = value.charCodeAt(start + 1) | 32;
				const l2 = value.charCodeAt(start + 2) | 32;
				const l3 = value.charCodeAt(start + 3) | 32;
				if (l0 === 113 && l1 === 117 && l2 === 111 && l3 === 116) {
					end = start + 4;
					rep = '"';
				} else if (l0 === 97 && l1 === 112 && l2 === 111 && l3 === 115) {
					if (start + 4 < len && value.charCodeAt(start + 4) === 59) {
						end = start + 4;
						rep = "'";
					}
				} else if (l0 === 110 && l1 === 98 && l2 === 115 && l3 === 112) {
					end = start + 4;
					rep = '\u00a0';
				}
			}
			if (rep !== null) {
				if (end < len && value.charCodeAt(end) === 59) {
					end++;
				} else if (end < len) {
					const after = value.charCodeAt(end);
					if (
						after === 61 ||
						(after >= 48 && after <= 57) ||
						(after >= 65 && after <= 90) ||
						(after >= 97 && after <= 122)
					) {
						rep = null;
					}
				}
			}
		}
		if (rep !== null) {
			out += value.slice(last, amp) + rep;
			last = end;
			amp = value.indexOf('&', last);
		} else {
			amp = value.indexOf('&', start);
		}
	}
	return last === 0 ? value : out + value.slice(last);
}

/**
 * Where V8 counts a handler of the page's markup from (the next attribute
 * `name` whose value is `text`): where its start tag ends, the lines
 * before that one and the column (measured, Chrome 157: a handler's frame's
 * line is the tag end's and its body's, its first line's column the tag
 * end's and its own)
 */
export function handlerPlace(
	client: DocumentClient,
	name: string,
	text: string,
): [number, number] | undefined {
	const markup = client.markupSoFar;
	const targetName = name.toLowerCase();
	const which = 'h' + targetName;
	TAGS.lastIndex = scans.get(client)?.get(which)?.[0] ?? 0;
	for (let tag; (tag = TAGS.exec(markup));) {
		if (!tag[1]) continue;
		const end = TAGS.lastIndex;
		const close = rawCloseOf(tag[1]);
		if (close) {
			close.lastIndex = end;
			TAGS.lastIndex = close.test(markup) ? close.lastIndex : markup.length;
		}
		if (!tag[2]) continue;
		ATTRIBUTE.lastIndex = 0;
		for (let attr; (attr = ATTRIBUTE.exec(tag[2]));) {
			const attribute = attr[1]!;
			if (
				attribute !== targetName &&
				(attribute.length !== targetName.length ||
					attribute.toLowerCase() !== targetName)
			) {
				continue;
			}
			// (the first of a name is the element's)
			let value = attr[2] ?? attr[3] ?? attr[4]!;
			value = normalizeCR(value);
			value = decodeMarkupReferences(value);
			if (value !== text) break;
			const [line, start] = lineOf(client, which, end, TAGS.lastIndex);
			return [line - 1, end - start];
		}
	}
	return undefined;
}
