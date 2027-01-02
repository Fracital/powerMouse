// An extension's emulated origin (docs/extensions.md): STomp routes http(s)
// only, and every layer above the transport keys on an http(s) origin, so
// `chrome-extension://<id>/` is served as `https://<id>.invalid/`, a site of
// its own per extension that no real host can be. The service worker answers
// that host from the package store; these map between the two forms.
import { EXTENSION_HOST_SUFFIX } from './types';

const CHROME_URL = /^chrome-extension:\/\/([a-p]{32})(?:\/(.*))?$/i;
const EXTENSION_SUFFIX_RE = /\.invalid(?:[/?#:]|$)/i;
/** `https://<id>.invalid` */
export function extensionOrigin(id: string): string {
	return `https://${id}${EXTENSION_HOST_SUFFIX}`;
}

/** the URL of a file of the extension */
export function extensionURL(id: string, path = ''): string {
	const raw = String(path);
	let start = 0;
	while (start < raw.length && raw.charCodeAt(start) === 47) start++;
	const clean = start === 0 ? raw : raw.slice(start);
	return `${extensionOrigin(id)}/${clean}`;
}

/**
 * The header the worker gives a request to an extension's origin: the
 * origin of the document that asked, which web_accessible_resources'
 * `matches` judge (Chrome judges the request's initiator, which a page's
 * referrer policy does not hide; the transport never sends it on)
 */
export const EXTENSION_INITIATOR = 'x-stomp-extension-initiator';

const isExtIdAt = (text: string, offset: number): boolean => {
	if (text.length < offset + 32) return false;
	for (let i = offset; i < offset + 32; i++) {
		const c = text.charCodeAt(i);
		if (c < 97 || c > 112) return false;
	}
	return true;
};

const isCleanExtRest = (text: string, start: number): boolean => {
	const len = text.length;
	for (let i = start; i < len; i++) {
		const c = text.charCodeAt(i);
		if (
			c <= 32 ||
			c >= 127 ||
			c === 34 ||
			c === 39 ||
			c === 60 ||
			c === 62 ||
			c === 92 ||
			c === 96 ||
			c === 123 ||
			c === 125
		)
			return false;
		if (c === 46 && (i === start || text.charCodeAt(i - 1) === 47)) {
			const next = i + 1 < len ? text.charCodeAt(i + 1) : 47;
			if (next === 47 || next === 63 || next === 35) return false;
			if (next === 46) {
				const next2 = i + 2 < len ? text.charCodeAt(i + 2) : 47;
				if (next2 === 47 || next2 === 63 || next2 === 35) return false;
			}
		}
	}
	return true;
};

/** the extension a host is the origin of, or null */
export function extensionOfHost(host: string): string | null {
	if (host.length !== 40 || !host.endsWith(EXTENSION_HOST_SUFFIX)) return null;
	return isExtIdAt(host, 0) ? host.slice(0, 32) : null;
}

/** the extension a URL (emulated or chrome-extension:) belongs to, or null */
export function extensionOfURL(url: string): string | null {
	if (url.length < 48) return null;
	const c0 = url.charCodeAt(0);
	if (c0 === 99 || c0 === 67) {
		if (url.length < 51) return null;
		if (
			c0 === 99 &&
			url.startsWith('chrome-extension://') &&
			isExtIdAt(url, 19) &&
			(url.length === 51 || url.charCodeAt(51) === 47)
		) {
			return url.slice(19, 51);
		}
		const chrome = CHROME_URL.exec(url);
		return chrome ? chrome[1].toLowerCase() : null;
	}
	if (c0 === 104 && url.startsWith('https://') && isExtIdAt(url, 8)) {
		if (url.startsWith(EXTENSION_HOST_SUFFIX, 40)) {
			if (url.length === 48) return url.slice(8, 40);
			const sep = url.charCodeAt(48);
			if (sep === 47 || sep === 63 || sep === 35) return url.slice(8, 40);
		}
	}
	if ((c0 !== 104 && c0 !== 72) || !EXTENSION_SUFFIX_RE.test(url)) return null;
	try {
		const parsed = new URL(url);
		return parsed.protocol === 'https:' && parsed.port === ''
			? extensionOfHost(parsed.hostname)
			: null;
	} catch (error) {
		return null;
	}
}

/** `chrome-extension://<id>/<path>` as the emulated URL; anything else as it is */
export function resolveExtensionURL(url: string): string {
	if (url.length < 51) return url;
	const c0 = url.charCodeAt(0);
	if (c0 !== 99 && c0 !== 67) return url;
	if (
		c0 === 99 &&
		url.startsWith('chrome-extension://') &&
		isExtIdAt(url, 19) &&
		(url.length === 51 || url.charCodeAt(51) === 47)
	) {
		return extensionURL(url.slice(19, 51), url.slice(51));
	}
	const chrome = CHROME_URL.exec(url);
	return chrome ? extensionURL(chrome[1].toLowerCase(), chrome[2] ?? '') : url;
}

/** the emulated URL as `chrome-extension://<id>/<path>`, for an address bar; anything else as it is */
export function displayExtensionURL(url: string): string {
	if (url.length < 48) return url;
	const c0 = url.charCodeAt(0);
	if (
		c0 === 104 &&
		url.startsWith('https://') &&
		isExtIdAt(url, 8) &&
		url.startsWith(EXTENSION_HOST_SUFFIX, 40)
	) {
		if (url.length === 48) return `chrome-extension://${url.slice(8, 40)}/`;
		if (url.charCodeAt(48) === 47 && isCleanExtRest(url, 48)) {
			return `chrome-extension://${url.slice(8, 40)}${url.slice(48)}`;
		}
	}
	if ((c0 !== 104 && c0 !== 72) || !EXTENSION_SUFFIX_RE.test(url)) return url;
	try {
		const parsed = new URL(url);
		const id =
			parsed.protocol === 'https:' && parsed.port === ''
				? extensionOfHost(parsed.hostname)
				: null;
		if (!id) return url;
		return `chrome-extension://${id}${parsed.pathname}${parsed.search}${parsed.hash}`;
	} catch (error) {
		return url;
	}
}

/** an emulated origin as Chrome's, `chrome-extension://<id>`; any other origin as it is */
export function displayExtensionOrigin(origin: string): string {
	if (origin.length !== 48 || !origin.startsWith('https://')) return origin;
	const id = extensionOfHost(origin.slice(8));
	return id ? `chrome-extension://${id}` : origin;
}

/**
 * The URL `chrome.runtime.getURL(path)` answers, as Chrome makes it
 * (measured, 157): `chrome-extension://<id>/` and the path without one
 * leading slash, parsed, so dot segments go and the query and fragment
 * stay (`https://x` is a path there, `//x` two slashes of one)
 */
export function chromeExtensionURL(id: string, path: unknown): string {
	const raw = String(path ?? '');
	const trimmed = raw.charCodeAt(0) === 47 ? raw.slice(1) : raw;
	if (id.length === 32 && isExtIdAt(id, 0) && isCleanExtRest(trimmed, 0)) {
		return `chrome-extension://${id}/${trimmed}`;
	}
	const url = `chrome-extension://${id}/${trimmed}`;
	try {
		return new URL(url).href;
	} catch (error) {
		return url;
	}
}

/** a path of the extension's, clean: no leading slash, no `..` past the root */
export function cleanPath(path: string): string {
	const raw = typeof path === 'string' ? path : String(path);
	const len = raw.length;
	let end = len;
	const q = raw.indexOf('?');
	if (q !== -1 && q < end) end = q;
	const h = raw.indexOf('#');
	if (h !== -1 && h < end) end = h;
	let start = 0;
	while (start < end && raw.charCodeAt(start) === 47) start++;
	if (start === end) return '';
	// Fast path: skip split/array/join when [start, end) has no trailing slash,
	// no empty segments ("//"), and no "." or ".." segments.
	if (raw.charCodeAt(end - 1) !== 47) {
		let clean = true;
		let segStart = start;
		for (let i = start; i < end; i++) {
			const c = raw.charCodeAt(i);
			if (c === 47) {
				if (i === segStart) {
					clean = false;
					break;
				}
				const segLen = i - segStart;
				if (
					(segLen === 1 && raw.charCodeAt(segStart) === 46) ||
					(segLen === 2 &&
						raw.charCodeAt(segStart) === 46 &&
						raw.charCodeAt(segStart + 1) === 46)
				) {
					clean = false;
					break;
				}
				segStart = i + 1;
			}
		}
		if (clean) {
			const tailLen = end - segStart;
			if (
				!(tailLen === 1 && raw.charCodeAt(segStart) === 46) &&
				!(
					tailLen === 2 &&
					raw.charCodeAt(segStart) === 46 &&
					raw.charCodeAt(segStart + 1) === 46
				)
			) {
				return start === 0 && end === len ? raw : raw.slice(start, end);
			}
		}
	}
	const base = start === 0 && end === len ? raw : raw.slice(start, end);
	const parts: string[] = [];
	const bLen = base.length;
	let pos = 0;
	while (pos <= bLen) {
		const slash = base.indexOf('/', pos);
		const segEnd = slash === -1 ? bLen : slash;
		const segLen = segEnd - pos;
		if (
			segLen === 2 &&
			base.charCodeAt(pos) === 46 &&
			base.charCodeAt(pos + 1) === 46
		) {
			parts.pop();
		} else if (segLen > 0 && !(segLen === 1 && base.charCodeAt(pos) === 46)) {
			parts.push(base.slice(pos, segEnd));
		}
		if (slash === -1) break;
		pos = slash + 1;
	}
	if (parts.length === 0) return '';
	let out = parts[0];
	for (let i = 1; i < parts.length; i++) out += '/' + parts[i];
	return out;
}
