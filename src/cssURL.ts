// The CSSOM's serialization of a url() the page wrote, shared by the
// declaration readback (cssURLs) and the inject's (Unroute). It imports
// nothing: neither may bring the CSS parser into a frame or a worker.

/**
 * What a declaration value, an at-rule prelude or a selector must contain
 * for the walk to route anything in it: a url() token, a string inside
 * image-set() or src(), an @import's string, or a CSS escape (`\75 rl(` is
 * a url() token as well).
 */
export const MAY_ROUTE = /url\(|image-set|src\(|import|\\/i;

/**
 * Whether a url()'s target is a fragment alone (`url(#gradient)`), a local
 * URL (CSS Values 4): it names an element of the document itself (an SVG
 * paint server, clip path, mask, filter or marker), which the browser uses
 * without loading anything and reads back as written. Routed, it named
 * another document: nothing painted, the page was fetched again as an
 * image (Reddit's challenge page, under an img-src that refuses its own
 * origin, saw a violation natively absent). So it is left as written, and
 * where a property does load it (a background-image), the browser resolves
 * it against the proxied document's route, as natively against its URL.
 */
export const isLocalURL = (target: string): boolean => target.startsWith('#');

/** the contexts parsed lazily: values, preludes and selectors stay raw text */
export const LAZY_CONTEXTS = ['stylesheet', 'declarationList'];

const HEX_CHARS = '0123456789abcdef';
const CTRL_ESC: string[] = new Array(128);
for (let i = 0; i < 128; i++) {
	CTRL_ESC[i] =
		i < 16
			? `\\${HEX_CHARS[i]} `
			: `\\${HEX_CHARS[i >> 4]}${HEX_CHARS[i & 15]} `;
}

/** CSSOM's serialization of a string: quoted, `"` and `\` escaped, controls as code points */
function serializeCSSString(value: string): string {
	let result = '"';
	let start = 0;
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code > 0x1f && code !== 0x22 && code !== 0x5c && code !== 0x7f) {
			continue;
		}
		if (i > start) result += value.slice(start, i);
		if (code === 0) result += '\uFFFD';
		else if (code === 0x22) result += '\\"';
		else if (code === 0x5c) result += '\\\\';
		else result += CTRL_ESC[code]!;
		start = i + 1;
	}
	if (start === 0) return `"${value}"`;
	if (start < value.length) result += value.slice(start);
	return `${result}"`;
}

/** a URL as the CSSOM serializes a computed url() value: `url("...")` */
export function cssURLValue(url: string): string {
	return `url(${serializeCSSString(url)})`;
}

const URL_TOKEN_RE =
	/^url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^]*?))\s*\)$/i;
const CSS_ESCAPE_RE = /\\(?:([0-9a-fA-F]{1,6})(?:\r\n|[ \t\n\r\f])?|([^]))/g;

function unescapeCSS(_: string, hex?: string, char?: string): string {
	if (hex === undefined) return char ?? '';
	const code = Number.parseInt(hex, 16);
	return String.fromCodePoint(
		code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
			? 0xfffd
			: code,
	);
}

/**
 * A url() token the page wrote (`url(a.png)`, `url('a.png')`, ...) the way
 * the browser serializes the value it parsed from it: `url("a.png")`,
 * whatever quotes the page used. What does not look like a url() token is
 * given back as it is.
 */
export function serializeCSSURL(token: string): string {
	if (token.length < 5 || (token.charCodeAt(0) | 32) !== 117) return token;
	const match = URL_TOKEN_RE.exec(token);
	if (!match) return token;
	const written = match[1] ?? match[2] ?? match[3];
	// a CSS escape stands for its character (a hex one for its code point)
	const value = written.includes('\\')
		? written.replace(CSS_ESCAPE_RE, unescapeCSS)
		: written;
	return `url(${serializeCSSString(value)})`;
}
