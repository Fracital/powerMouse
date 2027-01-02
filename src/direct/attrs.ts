// Shared DOM/CSS/attribute constants and pure helpers used by both
// DirectLoader (HTML/CSS rewriting) and installDirectShim (runtime DOM/CSSOM).

import { deobfuscateId, obfuscateId } from '../domObfuscate';

// Neutral placeholder attributes emitted by rewriteHtmlSync/rewriteHtmlFragment
// for un-inlined external resources so the browser never bypasses the transport.
export const ATTR_SCRIPT_SRC = 'data-d-s';
export const ATTR_SCRIPT_INLINE = 'data-d-in';
export const ATTR_IMG_SRC = 'data-d-i';
export const ATTR_SRCSET = 'data-d-ss';
export const ATTR_SVG_IMAGE = 'data-d-si';
export const ATTR_POSTER = 'data-d-p';
export const ATTR_MEDIA_SRC = 'data-d-v';
export const ATTR_LINK_HREF = 'data-d-l';
export const ATTR_FRAME_SRC = 'data-d-f';
export const ATTR_FRAME_SRCDOC = 'data-d-sd';
export const ATTR_SCRIPT_MODULE = 'data-d-m';
export const ATTR_RAW_NAME = 'data-d-rn';
export const ATTR_SCRIPT_CURSRC = 'data-d-cs';

export const INTERNAL_ATTRS = new Set([
	ATTR_SCRIPT_SRC,
	ATTR_SCRIPT_INLINE,
	ATTR_IMG_SRC,
	ATTR_SRCSET,
	ATTR_SVG_IMAGE,
	ATTR_POSTER,
	ATTR_MEDIA_SRC,
	ATTR_LINK_HREF,
	ATTR_FRAME_SRC,
	ATTR_FRAME_SRCDOC,
	ATTR_SCRIPT_MODULE,
	ATTR_RAW_NAME,
	ATTR_SCRIPT_CURSRC,
]);

export const SINGLE_IDREF_ATTRS = new Set([
	'for',
	'form',
	'list',
	'popovertarget',
	'commandfor',
	'aria-activedescendant',
	'aria-details',
	'aria-errormessage',
]);

export const LIST_IDREF_ATTRS = new Set([
	'headers',
	'aria-labelledby',
	'aria-describedby',
	'aria-controls',
	'aria-owns',
	'aria-flowto',
]);

export const SVG_URL_ATTRS = new Set([
	'fill',
	'stroke',
	'clip-path',
	'mask',
	'filter',
	'marker-start',
	'marker-mid',
	'marker-end',
]);

export const JS_MIME_TYPES = new Set([
	'',
	'text/javascript',
	'application/javascript',
	'application/ecmascript',
	'application/x-ecmascript',
	'application/x-javascript',
	'text/ecmascript',
	'text/javascript1.0',
	'text/javascript1.1',
	'text/javascript1.2',
	'text/javascript1.3',
	'text/javascript1.4',
	'text/javascript1.5',
	'text/jscript',
	'text/livescript',
	'text/x-ecmascript',
	'text/x-javascript',
	'module',
]);

export function isInternalAttr(name: string): boolean {
	const len = name.length;
	if (len !== 8 && len !== 9) return false;
	if (
		name.charCodeAt(0) !== 100 ||
		name.charCodeAt(5) !== 100 ||
		name.charCodeAt(6) !== 45
	) {
		return false;
	}
	switch (name) {
		case ATTR_SCRIPT_SRC:
		case ATTR_SCRIPT_INLINE:
		case ATTR_IMG_SRC:
		case ATTR_SRCSET:
		case ATTR_SVG_IMAGE:
		case ATTR_POSTER:
		case ATTR_MEDIA_SRC:
		case ATTR_LINK_HREF:
		case ATTR_FRAME_SRC:
		case ATTR_FRAME_SRCDOC:
		case ATTR_SCRIPT_MODULE:
		case ATTR_RAW_NAME:
		case ATTR_SCRIPT_CURSRC:
			return true;
		default:
			return false;
	}
}

export function isSingleIdrefAttr(name: string): boolean {
	return (
		name === 'for' ||
		name === 'form' ||
		name === 'list' ||
		name === 'popovertarget' ||
		name === 'commandfor' ||
		name === 'aria-activedescendant' ||
		name === 'aria-details' ||
		name === 'aria-errormessage'
	);
}

export function isListIdrefAttr(name: string): boolean {
	return (
		name === 'headers' ||
		name === 'aria-labelledby' ||
		name === 'aria-describedby' ||
		name === 'aria-controls' ||
		name === 'aria-owns' ||
		name === 'aria-flowto'
	);
}

export function isSvgUrlAttr(name: string): boolean {
	return (
		name === 'fill' ||
		name === 'stroke' ||
		name === 'clip-path' ||
		name === 'mask' ||
		name === 'filter' ||
		name === 'marker-start' ||
		name === 'marker-mid' ||
		name === 'marker-end'
	);
}

export function isJsMimeType(type: string): boolean {
	switch (type) {
		case '':
		case 'text/javascript':
		case 'application/javascript':
		case 'module':
		case 'application/ecmascript':
		case 'application/x-ecmascript':
		case 'application/x-javascript':
		case 'text/ecmascript':
		case 'text/javascript1.0':
		case 'text/javascript1.1':
		case 'text/javascript1.2':
		case 'text/javascript1.3':
		case 'text/javascript1.4':
		case 'text/javascript1.5':
		case 'text/jscript':
		case 'text/livescript':
		case 'text/x-ecmascript':
		case 'text/x-javascript':
			return true;
		default:
			return false;
	}
}

export function isJsScriptType(type: string | null | undefined): boolean {
	if (!type) return true;
	if (isJsMimeType(type)) return true;
	switch (type) {
		case 'module':
		case 'application/json':
		case 'application/ld+json':
		case 'importmap':
		case 'text/plain':
		case 'text/template':
		case 'text/html':
		case 'text/css':
			return false;
	}
	const semi = type.indexOf(';');
	const head = (semi >= 0 ? type.slice(0, semi) : type).trim().toLowerCase();
	return isJsMimeType(head);
}

export function isObfuscatedNameTag(tag: string | undefined): boolean {
	if (!tag) return false;
	const len = tag.length;
	if (len === 6) {
		return (
			(tag.charCodeAt(0) | 32) === 105 &&
			(tag.charCodeAt(1) | 32) === 102 &&
			(tag.charCodeAt(2) | 32) === 114 &&
			(tag.charCodeAt(3) | 32) === 97 &&
			(tag.charCodeAt(4) | 32) === 109 &&
			(tag.charCodeAt(5) | 32) === 101
		);
	}
	if (len === 5) {
		return (
			(tag.charCodeAt(0) | 32) === 102 &&
			(tag.charCodeAt(1) | 32) === 114 &&
			(tag.charCodeAt(2) | 32) === 97 &&
			(tag.charCodeAt(3) | 32) === 109 &&
			(tag.charCodeAt(4) | 32) === 101
		);
	}
	return false;
}

export function isSafeFramePayload(val: string): boolean {
	return val.length > 128 || val.includes(';') || val.includes('{');
}

export function shortSafeFrameToken(raw: string, key: string): string {
	let h = 2166136261;
	for (let i = 0; i < raw.length; i++) {
		h ^= raw.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return obfuscateId(`sf_${(h >>> 0).toString(36)}`, key);
}

const RE_SVG_URL_REF = /url\(\s*(["']?)#([^)"'\s]+)\1\s*\)/gi;

export function transformSvgUrlAttr(
	val: string,
	key: string,
	encode: boolean,
): string {
	if (!val.includes('#') || !val.includes('(')) return val;
	return val.replace(
		RE_SVG_URL_REF,
		(_m, q: string, id: string) =>
			`url(${q}#${encode ? obfuscateId(id, key) : deobfuscateId(id, key)}${q})`,
	);
}

/**
 * Fast canonical lowercase `http://` or `https://` origin extraction for URLs
 * whose host uses `[a-z0-9.-]` with a last label starting with `[a-z]`
 * (excluding ports, IPv4/numeric/hex hosts, uppercase, and userinfo).
 */
export function httpOriginOf(url: string): string {
	const len = url.length;
	let hostStart = 0;
	if (
		len > 8 &&
		url.charCodeAt(0) === 104 &&
		url.charCodeAt(1) === 116 &&
		url.charCodeAt(2) === 116 &&
		url.charCodeAt(3) === 112
	) {
		if (
			url.charCodeAt(4) === 115 &&
			url.charCodeAt(5) === 58 &&
			url.charCodeAt(6) === 47 &&
			url.charCodeAt(7) === 47
		)
			hostStart = 8;
		else if (
			url.charCodeAt(4) === 58 &&
			url.charCodeAt(5) === 47 &&
			url.charCodeAt(6) === 47
		)
			hostStart = 7;
	}
	if (hostStart) {
		let end = hostStart;
		let ok = true;
		let lastDot = hostStart - 1;
		while (end < len) {
			const c = url.charCodeAt(end);
			if (c === 47 || c === 63 || c === 35) break;
			if (c === 46) lastDot = end;
			else if (c === 45) {
				if (
					end === lastDot + 4 &&
					url.charCodeAt(lastDot + 1) === 120 &&
					url.charCodeAt(lastDot + 2) === 110 &&
					url.charCodeAt(lastDot + 3) === 45
				) {
					ok = false;
					break;
				}
			} else if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57))) {
				ok = false;
				break;
			}
			end++;
		}
		if (ok && end > hostStart && lastDot + 1 < end) {
			const tld0 = url.charCodeAt(lastDot + 1);
			if (tld0 >= 97 && tld0 <= 122)
				return end === len ? url : url.slice(0, end);
		}
	}
	return new URL(url).origin;
}

export function isExternalUrl(raw: string): boolean {
	if (!raw) return false;
	const c0 = raw.charCodeAt(0);
	if (c0 === 47) return true; // '/' root-relative or scheme-relative
	if (c0 === 35) return false; // '#' fragment
	if (raw.indexOf(':') === -1) {
		if (c0 > 32) return true;
		const trimmed = raw.trim();
		return trimmed.length > 0 && trimmed.charCodeAt(0) !== 35;
	}
	if (
		(c0 === 104 || c0 === 72) &&
		raw.length > 7 &&
		(raw.charCodeAt(4) === 58 || raw.charCodeAt(5) === 58)
	) {
		// http: / https: is always external (avoid trim + toLowerCase)
		const c1 = raw.charCodeAt(1) | 32;
		const c2 = raw.charCodeAt(2) | 32;
		const c3 = raw.charCodeAt(3) | 32;
		if (c1 === 116 && c2 === 116 && c3 === 112) {
			if (raw.charCodeAt(4) === 58) return true;
			if ((raw.charCodeAt(4) | 32) === 115 && raw.charCodeAt(5) === 58) {
				return true;
			}
		}
	}
	const trimmed = raw.trim();
	if (!trimmed) return false;
	const first = trimmed.charCodeAt(0);
	if (first === 35) return false;
	const t0 = first | 32;
	if (
		t0 === 97 ||
		t0 === 98 ||
		t0 === 100 ||
		t0 === 106 ||
		t0 === 109 ||
		t0 === 115 ||
		t0 === 116
	) {
		const colon = trimmed.indexOf(':');
		if (colon === 3) {
			const c0 = trimmed.charCodeAt(0) | 32;
			const c1 = trimmed.charCodeAt(1) | 32;
			const c2 = trimmed.charCodeAt(2) | 32;
			if (
				(c0 === 116 && c1 === 101 && c2 === 108) ||
				(c0 === 115 && c1 === 109 && c2 === 115)
			)
				return false;
		} else if (colon === 4) {
			const c0 = trimmed.charCodeAt(0) | 32;
			const c1 = trimmed.charCodeAt(1) | 32;
			const c2 = trimmed.charCodeAt(2) | 32;
			const c3 = trimmed.charCodeAt(3) | 32;
			if (
				(c0 === 98 && c1 === 108 && c2 === 111 && c3 === 98) ||
				(c0 === 100 && c1 === 97 && c2 === 116 && c3 === 97)
			)
				return false;
		} else if (colon === 5) {
			const c0 = trimmed.charCodeAt(0) | 32;
			const c1 = trimmed.charCodeAt(1) | 32;
			const c2 = trimmed.charCodeAt(2) | 32;
			const c3 = trimmed.charCodeAt(3) | 32;
			const c4 = trimmed.charCodeAt(4) | 32;
			if (c0 === 97 && c1 === 98 && c2 === 111 && c3 === 117 && c4 === 116)
				return false;
		} else if (colon === 6) {
			if (
				(trimmed.charCodeAt(0) | 32) === 109 &&
				(trimmed.charCodeAt(1) | 32) === 97 &&
				(trimmed.charCodeAt(2) | 32) === 105 &&
				(trimmed.charCodeAt(3) | 32) === 108 &&
				(trimmed.charCodeAt(4) | 32) === 116 &&
				(trimmed.charCodeAt(5) | 32) === 111
			)
				return false;
		} else if (colon === 10) {
			if (
				(trimmed.charCodeAt(0) | 32) === 106 &&
				(trimmed.charCodeAt(1) | 32) === 97 &&
				(trimmed.charCodeAt(2) | 32) === 118 &&
				(trimmed.charCodeAt(3) | 32) === 97 &&
				(trimmed.charCodeAt(4) | 32) === 115 &&
				(trimmed.charCodeAt(5) | 32) === 99 &&
				(trimmed.charCodeAt(6) | 32) === 114 &&
				(trimmed.charCodeAt(7) | 32) === 105 &&
				(trimmed.charCodeAt(8) | 32) === 112 &&
				(trimmed.charCodeAt(9) | 32) === 116
			)
				return false;
		}
	}
	return true;
}

function isSafeUrlTail(s: string, start: number): boolean {
	const n = s.length;
	let prev = 47; // '/'
	let inQuery = false;
	for (let i = start; i < n; i++) {
		const c = s.charCodeAt(i);
		// reject control/whitespace, non-ASCII, '\', '#', '%', and URL-encoded/special chars
		if (
			c <= 32 ||
			c >= 127 ||
			c === 92 || // '\\'
			c === 35 || // '#'
			c === 34 || // '"'
			c === 37 || // '%'
			c === 39 || // "'"
			c === 60 || // '<'
			c === 62 || // '>'
			c === 96 || // '`'
			c === 123 || // '{'
			c === 125 || // '}'
			c === 124 || // '|'
			c === 94 // '^'
		) {
			return false;
		}
		if (c === 63) {
			// '?' starts query string; dot-segments inside query are literal
			inQuery = true;
			prev = c;
			continue;
		}
		// reject '/.' and '/..' dot-segments in path (including '/.?' and '/..?')
		if (!inQuery && c === 46 && prev === 47) {
			const next = i + 1 < n ? s.charCodeAt(i + 1) : 47;
			if (next === 47 || next === 46 || next === 63) return false;
		}
		prev = c;
	}
	return true;
}

function isHostChar(c: number): boolean {
	return (
		(c >= 97 && c <= 122) || // a-z
		(c >= 48 && c <= 57) || // 0-9
		c === 45 || // '-'
		c === 46 // '.'
	);
}

function isCanonicalHttpUrl(s: string): boolean {
	let pos = 0;
	if (
		s.charCodeAt(0) === 104 &&
		s.charCodeAt(1) === 116 &&
		s.charCodeAt(2) === 116 &&
		s.charCodeAt(3) === 112
	) {
		if (
			s.charCodeAt(4) === 115 &&
			s.charCodeAt(5) === 58 &&
			s.charCodeAt(6) === 47 &&
			s.charCodeAt(7) === 47
		) {
			pos = 8;
		} else if (
			s.charCodeAt(4) === 58 &&
			s.charCodeAt(5) === 47 &&
			s.charCodeAt(6) === 47
		) {
			pos = 7;
		}
	}
	if (pos === 0) return false;
	const n = s.length;
	let i = pos;
	let hasDot = false;
	let lastDot = pos - 1;
	while (i < n) {
		const c = s.charCodeAt(i);
		if (c === 47) break;
		if (!isHostChar(c)) return false;
		if (c === 46) {
			if (i === lastDot + 1) return false;
			hasDot = true;
			lastDot = i;
		} else if (
			c === 45 &&
			i === lastDot + 4 &&
			s.charCodeAt(lastDot + 1) === 120 &&
			s.charCodeAt(lastDot + 2) === 110 &&
			s.charCodeAt(lastDot + 3) === 45
		) {
			return false;
		}
		i++;
	}
	if (i === pos || i >= n || s.charCodeAt(i) !== 47) return false;
	const lastLabelStart = lastDot + 1;
	if (lastLabelStart >= i) return false;
	const lc = s.charCodeAt(lastLabelStart);
	if (lc < 97 || lc > 122) return false;
	if (hasDot && s.charCodeAt(pos) === 46) return false;
	return isSafeUrlTail(s, i + 1);
}

function fastHttpOriginOf(base: string): string | null {
	let pos = 0;
	let defaultPort = 0;
	if (
		base.charCodeAt(0) === 104 &&
		base.charCodeAt(1) === 116 &&
		base.charCodeAt(2) === 116 &&
		base.charCodeAt(3) === 112
	) {
		if (
			base.charCodeAt(4) === 115 &&
			base.charCodeAt(5) === 58 &&
			base.charCodeAt(6) === 47 &&
			base.charCodeAt(7) === 47
		) {
			pos = 8;
			defaultPort = 443;
		} else if (
			base.charCodeAt(4) === 58 &&
			base.charCodeAt(5) === 47 &&
			base.charCodeAt(6) === 47
		) {
			pos = 7;
			defaultPort = 80;
		}
	}
	if (pos === 0) return null;
	const n = base.length;
	let i = pos;
	let lastDot = pos - 1;
	while (i < n) {
		const c = base.charCodeAt(i);
		if (c === 47 || c === 58 || c === 63 || c === 35) break;
		if (!isHostChar(c)) return null;
		if (c === 46) {
			if (i === lastDot + 1) return null;
			lastDot = i;
		} else if (
			c === 45 &&
			i === lastDot + 4 &&
			base.charCodeAt(lastDot + 1) === 120 &&
			base.charCodeAt(lastDot + 2) === 110 &&
			base.charCodeAt(lastDot + 3) === 45
		) {
			return null;
		}
		i++;
	}
	if (i === pos || base.charCodeAt(pos) === 46) return null;
	const lastLabelStart = lastDot + 1;
	if (lastLabelStart >= i) return null;
	const lc = base.charCodeAt(lastLabelStart);
	if (lc < 97 || lc > 122) return null;
	if (i < n && base.charCodeAt(i) === 58) {
		i++;
		const pStart = i;
		let port = 0;
		while (i < n) {
			const c = base.charCodeAt(i);
			if (c === 47 || c === 63 || c === 35) break;
			if (c < 48 || c > 57) return null;
			port = port * 10 + (c - 48);
			i++;
		}
		if (
			i === pStart ||
			base.charCodeAt(pStart) === 48 ||
			port === 0 ||
			port > 65535 ||
			port === defaultPort
		)
			return null;
	}
	if (i < n) {
		const c = base.charCodeAt(i);
		if (c !== 47 && c !== 63 && c !== 35) return null;
	}
	return base.slice(0, i);
}

function fastHttpBaseDir(base: string, origin: string): string | null {
	const oLen = origin.length;
	const bLen = base.length;
	if (oLen === bLen) return `${origin}/`;
	const c0 = base.charCodeAt(oLen);
	if (c0 === 63 || c0 === 35) return `${origin}/`;
	if (c0 !== 47) return null;
	let lastSlash = oLen;
	for (let i = oLen + 1; i < bLen; i++) {
		const c = base.charCodeAt(i);
		if (c === 63 || c === 35) break;
		if (c <= 32 || c >= 127 || c === 92 || c === 37) return null;
		if (c === 47) {
			if (i + 1 < bLen && base.charCodeAt(i + 1) === 46) return null;
			lastSlash = i;
		}
	}
	return base.slice(0, lastSlash + 1);
}

function isSimpleRelativeUrl(s: string): boolean {
	const len = s.length;
	if (len === 0) return false;
	const c0 = s.charCodeAt(0);
	if (c0 === 47 || c0 === 46 || c0 === 63 || c0 === 35) return false;
	for (let i = 0; i < len; i++) {
		const c = s.charCodeAt(i);
		if (
			c <= 32 ||
			c >= 127 ||
			c === 58 ||
			c === 92 ||
			c === 37 ||
			c === 34 ||
			c === 39 ||
			c === 60 ||
			c === 62 ||
			c === 96 ||
			c === 123 ||
			c === 125
		) {
			return false;
		}
		if (c === 63 || c === 35) {
			return isSafeUrlTail(s, i + 1);
		}
		if (c === 47 && i + 1 < len && s.charCodeAt(i + 1) === 46) return false;
	}
	return true;
}

export function resolveMaybe(raw: string, base: string): string | null {
	if (!raw) return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const c0 = trimmed.charCodeAt(0);
	if (c0 === 104 && isCanonicalHttpUrl(trimmed)) return trimmed;
	if (c0 === 47) {
		if (trimmed.length === 1 || trimmed.charCodeAt(1) !== 47) {
			if (isSafeUrlTail(trimmed, 1)) {
				const origin = fastHttpOriginOf(base);
				if (origin !== null) return origin + trimmed;
			}
		} else if (base.length > 7 && base.charCodeAt(0) === 104) {
			const scheme = base.startsWith('https://')
				? 'https:'
				: base.startsWith('http://')
					? 'http:'
					: null;
			if (scheme !== null) {
				const candidate = scheme + trimmed;
				if (isCanonicalHttpUrl(candidate)) return candidate;
			}
		}
	} else if (isSimpleRelativeUrl(trimmed)) {
		const origin = fastHttpOriginOf(base);
		if (origin !== null) {
			const dir = fastHttpBaseDir(base, origin);
			if (dir !== null) return dir + trimmed;
		}
	}
	if (!isExternalUrl(trimmed)) return null;
	try {
		return new URL(trimmed, base).href;
	} catch {
		return null;
	}
}

export interface SrcsetCandidate {
	url: string;
	descriptor: string;
}

/**
 * Parses an HTML `srcset` attribute into `[url, descriptor]` candidates per
 * the HTML srcset microsyntax, handling comma-without-space after descriptors
 * (`a.jpg 1x,b.jpg 2x`) as well as commas inside `data:` URLs.
 */
const isAsciiWs = (c: number): boolean =>
	c === 32 || c === 9 || c === 10 || c === 12 || c === 13;

export function parseSrcset(raw: string, baseUrl: string): SrcsetCandidate[] {
	const out: SrcsetCandidate[] = [];
	const n = raw.length;
	let i = 0;
	let baseOrigin: string | null | undefined;
	let baseDir: string | null | undefined;
	let baseScheme: string | null | undefined;
	while (i < n) {
		while (i < n && (isAsciiWs(raw.charCodeAt(i)) || raw.charCodeAt(i) === 44))
			i++;
		if (i >= n) break;
		const urlStart = i;
		while (i < n && !isAsciiWs(raw.charCodeAt(i))) i++;
		let urlEnd = i;
		let hadTrailingComma = false;
		while (urlEnd > urlStart && raw.charCodeAt(urlEnd - 1) === 44) {
			urlEnd--;
			hadTrailingComma = true;
		}
		const rawUrl = raw.slice(urlStart, urlEnd);
		let descriptor = '';
		if (!hadTrailingComma) {
			while (i < n && isAsciiWs(raw.charCodeAt(i))) i++;
			const descStart = i;
			let inParens = false;
			while (i < n) {
				const ch = raw.charCodeAt(i);
				if (ch === 40) inParens = true;
				else if (ch === 41) inParens = false;
				else if (ch === 44 && !inParens) break;
				i++;
			}
			let descEnd = i;
			while (descEnd > descStart && isAsciiWs(raw.charCodeAt(descEnd - 1)))
				descEnd--;
			if (descEnd > descStart) descriptor = raw.slice(descStart, descEnd);
			if (i < n && raw.charCodeAt(i) === 44) i++;
		}
		if (!rawUrl) continue;
		// rawUrl already has no ASCII whitespace; hoist base origin/dir/scheme across candidates.
		let resolved: string | null = null;
		const c0 = rawUrl.charCodeAt(0);
		if (c0 === 104 && isCanonicalHttpUrl(rawUrl)) {
			resolved = rawUrl;
		} else if (c0 === 47) {
			if (rawUrl.length === 1 || rawUrl.charCodeAt(1) !== 47) {
				if (isSafeUrlTail(rawUrl, 1)) {
					if (baseOrigin === undefined) baseOrigin = fastHttpOriginOf(baseUrl);
					if (baseOrigin !== null) resolved = baseOrigin + rawUrl;
				}
			} else {
				if (baseScheme === undefined) {
					baseScheme =
						baseUrl.length > 7 && baseUrl.charCodeAt(0) === 104
							? baseUrl.startsWith('https://')
								? 'https:'
								: baseUrl.startsWith('http://')
									? 'http:'
									: null
							: null;
				}
				if (baseScheme !== null) {
					const candidate = baseScheme + rawUrl;
					if (isCanonicalHttpUrl(candidate)) resolved = candidate;
				}
			}
		} else if (isSimpleRelativeUrl(rawUrl)) {
			if (baseOrigin === undefined) baseOrigin = fastHttpOriginOf(baseUrl);
			if (baseOrigin !== null) {
				if (baseDir === undefined)
					baseDir = fastHttpBaseDir(baseUrl, baseOrigin);
				if (baseDir !== null) resolved = baseDir + rawUrl;
			}
		}
		if (resolved === null) {
			resolved = resolveMaybe(rawUrl, baseUrl);
		}
		out.push({ url: resolved ?? rawUrl, descriptor });
	}
	return out;
}
