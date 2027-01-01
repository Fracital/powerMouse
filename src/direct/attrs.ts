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

export function isJsScriptType(type: string | null | undefined): boolean {
	if (!type) return true;
	return JS_MIME_TYPES.has(type.split(';')[0]!.trim().toLowerCase());
}

export function isObfuscatedNameTag(tag: string | undefined): boolean {
	if (!tag) return false;
	const upper = tag.toUpperCase();
	return upper === 'IFRAME' || upper === 'FRAME';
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
	if (!val.includes('#')) return val;
	return val.replace(
		RE_SVG_URL_REF,
		(_m, q: string, id: string) =>
			`url(${q}#${encode ? obfuscateId(id, key) : deobfuscateId(id, key)}${q})`,
	);
}

export function isExternalUrl(raw: string): boolean {
	if (!raw) return false;
	const trimmed = raw.trim();
	if (!trimmed) return false;
	const lower = trimmed.toLowerCase();
	if (
		lower.startsWith('blob:') ||
		lower.startsWith('data:') ||
		lower.startsWith('about:') ||
		lower.startsWith('javascript:') ||
		lower.startsWith('mailto:') ||
		lower.startsWith('tel:') ||
		lower.startsWith('sms:') ||
		lower.startsWith('#')
	) {
		return false;
	}
	return true;
}

export function resolveMaybe(raw: string, base: string): string | null {
	if (!isExternalUrl(raw)) return null;
	try {
		return new URL(raw.trim(), base).href;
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
export function parseSrcset(raw: string, baseUrl: string): SrcsetCandidate[] {
	const out: SrcsetCandidate[] = [];
	const n = raw.length;
	let i = 0;
	while (i < n) {
		while (i < n && (raw.charCodeAt(i) <= 32 || raw.charCodeAt(i) === 44)) i++;
		if (i >= n) break;
		const urlStart = i;
		const c0 = raw.charCodeAt(i) | 32;
		const isData =
			c0 === 100 &&
			i + 5 <= n &&
			(raw.charCodeAt(i + 1) | 32) === 97 &&
			(raw.charCodeAt(i + 2) | 32) === 116 &&
			(raw.charCodeAt(i + 3) | 32) === 97 &&
			raw.charCodeAt(i + 4) === 58;
		while (i < n && raw.charCodeAt(i) > 32) {
			if (!isData && raw.charCodeAt(i) === 44) break;
			i++;
		}
		const rawUrl = raw.slice(urlStart, i);
		let descriptor = '';
		if (i < n && raw.charCodeAt(i) === 44) {
			i++;
		} else {
			while (i < n && raw.charCodeAt(i) <= 32) i++;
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
			while (descEnd > descStart && raw.charCodeAt(descEnd - 1) <= 32)
				descEnd--;
			if (descEnd > descStart) descriptor = raw.slice(descStart, descEnd);
			if (i < n && raw.charCodeAt(i) === 44) i++;
		}
		if (!rawUrl) continue;
		const resolved = resolveMaybe(rawUrl, baseUrl);
		out.push({ url: resolved ?? rawUrl, descriptor });
	}
	return out;
}
