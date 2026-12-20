// A refresh value's parse and its route (`<meta http-equiv=refresh>`, the
// `Refresh` header), apart from src/rewriteHTML.ts: the worker routes every
// Refresh header it serves, and in a page it is a deferred part
// (src/inject/dom/rareAttributes.ts), since few documents have a refresh
// meta.
import type { Config } from './config';
import { routeHTML } from './rewriteHTML';
import StompURL from './StompURL';

const isSpace = (c: number) =>
	c === 32 || c === 9 || c === 10 || c === 12 || c === 13;

/**
 * The HTML spec's parse of a refresh value (`<meta http-equiv=refresh>`, the
 * `Refresh` header): whitespace, the time (digits, then anything up to the
 * separator), an optional `;` or `,`, whitespace, an optional `url`
 * (any case) with `=`, whitespace, then the URL, which drops a matching pair
 * of quotes around it. Null when there is no URL (a reload after `time`).
 */
export function parseRefresh(value: string): {
	time: string;
	url: string | null;
} {
	const len = value.length;
	let i = 0;
	while (i < len && isSpace(value.charCodeAt(i))) i++;
	const timeStart = i;
	// anything before the separator belongs to the time (the browser ignores
	// trailing non-digits; "5.5" or "5abc" are both 5 seconds)
	while (i < len) {
		const c = value.charCodeAt(i);
		if (c === 59 || c === 44 || isSpace(c)) break;
		i++;
	}
	const time = value.slice(timeStart, i);
	while (i < len && isSpace(value.charCodeAt(i))) i++;
	if (i >= len) return { time, url: null };
	const sep = value.charCodeAt(i);
	if (sep === 59 || sep === 44) i++;
	while (i < len && isSpace(value.charCodeAt(i))) i++;
	if (i >= len) return { time, url: null };
	if (
		i + 3 <= len &&
		(value.charCodeAt(i) | 32) === 117 &&
		(value.charCodeAt(i + 1) | 32) === 114 &&
		(value.charCodeAt(i + 2) | 32) === 108
	) {
		let j = i + 3;
		while (j < len && isSpace(value.charCodeAt(j))) j++;
		if (j < len && value.charCodeAt(j) === 61) {
			i = j + 1;
			while (i < len && isSpace(value.charCodeAt(i))) i++;
		}
		// `url` without `=`: the browser takes what follows as the URL
	}
	let start = i;
	let end = len;
	if (start < end) {
		const quote = value.charCodeAt(start);
		if (quote === 34 || quote === 39) {
			start++;
			const close = value.indexOf(quote === 34 ? '"' : "'", start);
			if (close !== -1) end = close;
		}
	}
	// what the URL parser strips: C0 controls and space, not the Unicode
	// spaces String.prototype.trim drops too (a no-break space before
	// `javascript:` makes it a relative path, natively)
	while (start < end && value.charCodeAt(start) <= 0x20) start++;
	while (end > start && value.charCodeAt(end - 1) <= 0x20) end--;
	return { time, url: start === end ? null : value.slice(start, end) };
}

// excellent resource
// https://web.archive.org/web/20210514140514/https://www.otsukare.info/2015/03/26/refresh-http-header
export function modifyRefresh(
	script: string,
	url: StompURL,
	config: Config,
	nested: string | false = false,
) {
	const { time, url: target } = parseRefresh(script);
	if (target === null) return script;
	let resolved: URL;
	try {
		resolved = new URL(target, url.toString());
	} catch (error) {
		return script;
	}
	// a data: document is the page's markup like a frame's data: src, and
	// Chrome follows a refresh to one in a frame: routeHTML rewrites it, or
	// its scripts run raw. A javascript: refresh Chrome never follows.
	const proto = resolved.protocol;
	if (proto !== 'http:' && proto !== 'https:' && proto !== 'data:')
		return script;
	return `${time}; url=${routeHTML(
		StompURL.from(resolved, url),
		url,
		config,
		false,
		nested,
	)}`;
}
