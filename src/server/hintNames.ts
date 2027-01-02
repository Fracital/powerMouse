// The client hints Chrome knows, as the worker builds them (clientHints.ts)
// and orders them (headerOrder.ts): a leaf module, so the field order needs
// none of the worker's state.

/** every hint Chrome knows, by header name */
const HINT_NAMES = [
	'device-memory',
	'sec-ch-device-memory',
	'dpr',
	'sec-ch-dpr',
	'viewport-width',
	'sec-ch-viewport-width',
	'sec-ch-viewport-height',
	'width',
	'sec-ch-width',
	'rtt',
	'downlink',
	'ect',
	'sec-ch-ua',
	'sec-ch-ua-arch',
	'sec-ch-ua-platform',
	'sec-ch-ua-model',
	'sec-ch-ua-mobile',
	'sec-ch-ua-full-version',
	'sec-ch-ua-platform-version',
	'sec-ch-ua-bitness',
	'sec-ch-ua-full-version-list',
	'sec-ch-ua-wow64',
	'sec-ch-ua-form-factors',
	'sec-ch-prefers-color-scheme',
	'sec-ch-prefers-reduced-motion',
	'sec-ch-prefers-reduced-transparency',
	'save-data',
];

/**
 * every hint Chrome knows, by header name, with the feature that gates it:
 * `ch-` and the name without its `sec-ch-` (every document bundle carries
 * this table, for a meta's Accept-CH)
 */
export const HINT_FEATURES: Record<string, string> = Object.fromEntries(
	HINT_NAMES.map((name) => [
		name,
		`ch-${name.startsWith('sec-ch-') ? name.slice(7) : name}`,
	]),
);
Object.setPrototypeOf(HINT_FEATURES, null);

export function hintFeature(name: string): string | undefined {
	switch (name) {
		case 'device-memory':
		case 'sec-ch-device-memory':
			return 'ch-device-memory';
		case 'dpr':
		case 'sec-ch-dpr':
			return 'ch-dpr';
		case 'viewport-width':
		case 'sec-ch-viewport-width':
			return 'ch-viewport-width';
		case 'sec-ch-viewport-height':
			return 'ch-viewport-height';
		case 'width':
		case 'sec-ch-width':
			return 'ch-width';
		case 'rtt':
			return 'ch-rtt';
		case 'downlink':
			return 'ch-downlink';
		case 'ect':
			return 'ch-ect';
		case 'sec-ch-ua':
			return 'ch-ua';
		case 'sec-ch-ua-arch':
			return 'ch-ua-arch';
		case 'sec-ch-ua-platform':
			return 'ch-ua-platform';
		case 'sec-ch-ua-model':
			return 'ch-ua-model';
		case 'sec-ch-ua-mobile':
			return 'ch-ua-mobile';
		case 'sec-ch-ua-full-version':
			return 'ch-ua-full-version';
		case 'sec-ch-ua-platform-version':
			return 'ch-ua-platform-version';
		case 'sec-ch-ua-bitness':
			return 'ch-ua-bitness';
		case 'sec-ch-ua-full-version-list':
			return 'ch-ua-full-version-list';
		case 'sec-ch-ua-wow64':
			return 'ch-ua-wow64';
		case 'sec-ch-ua-form-factors':
			return 'ch-ua-form-factors';
		case 'sec-ch-prefers-color-scheme':
			return 'ch-prefers-color-scheme';
		case 'sec-ch-prefers-reduced-motion':
			return 'ch-prefers-reduced-motion';
		case 'sec-ch-prefers-reduced-transparency':
			return 'ch-prefers-reduced-transparency';
		case 'save-data':
			return 'ch-save-data';
		default:
			return undefined;
	}
}

/** the hints every request carries unless a policy forbids them */
export const SENT_BY_DEFAULT = new Set([
	'sec-ch-ua',
	'sec-ch-ua-mobile',
	'sec-ch-ua-platform',
	'save-data',
]);
export function isSentByDefault(name: string): boolean {
	return (
		name === 'sec-ch-ua' ||
		name === 'sec-ch-ua-mobile' ||
		name === 'sec-ch-ua-platform' ||
		name === 'save-data'
	);
}
/** features whose default allowlist is `*` (Chrome's permissions_policy_features.json5) */
export const ENABLED_FOR_ALL = new Set([
	'ch-ua',
	'ch-ua-mobile',
	'ch-ua-platform',
	'ch-save-data',
]);
export function isEnabledForAll(feature: string): boolean {
	return (
		feature === 'ch-ua' ||
		feature === 'ch-ua-mobile' ||
		feature === 'ch-ua-platform' ||
		feature === 'ch-save-data'
	);
}
/** the hints the browser builds for a navigation, in the order it adds them */
export const NAVIGATION_HINT_ORDER = [
	'device-memory',
	'sec-ch-device-memory',
	'dpr',
	'sec-ch-dpr',
	'viewport-width',
	'sec-ch-viewport-width',
	'sec-ch-viewport-height',
	'rtt',
	'downlink',
	'ect',
	'sec-ch-ua',
	'sec-ch-ua-mobile',
	'sec-ch-ua-full-version',
	'sec-ch-ua-arch',
	'sec-ch-ua-platform',
	'sec-ch-ua-platform-version',
	'sec-ch-ua-model',
	'sec-ch-ua-bitness',
	'sec-ch-ua-wow64',
	'sec-ch-ua-full-version-list',
	'sec-ch-ua-form-factors',
	'sec-ch-prefers-color-scheme',
	'sec-ch-prefers-reduced-motion',
	'sec-ch-prefers-reduced-transparency',
	'save-data',
];
/** the hints Blink adds to a subresource, in the order it adds them */
export const SUBRESOURCE_HINT_ORDER = [
	'device-memory',
	'sec-ch-device-memory',
	'rtt',
	'downlink',
	'ect',
	'sec-ch-ua',
	'sec-ch-ua-mobile',
	'sec-ch-ua-arch',
	'sec-ch-ua-platform',
	'sec-ch-ua-platform-version',
	'sec-ch-ua-model',
	'sec-ch-ua-full-version',
	'sec-ch-ua-full-version-list',
	'sec-ch-ua-bitness',
	'sec-ch-ua-wow64',
	'sec-ch-ua-form-factors',
	'save-data',
	'sec-ch-prefers-reduced-transparency',
	'sec-ch-prefers-reduced-motion',
	'sec-ch-prefers-color-scheme',
	'dpr',
	'sec-ch-dpr',
	'viewport-width',
	'sec-ch-viewport-width',
	'sec-ch-viewport-height',
	'width',
	'sec-ch-width',
];

export const isHintName = (name: string) => hintFeature(name) !== undefined;

/**
 * An Accept-CH value (or a meta's content): a structured list of tokens,
 * the hints Chrome knows of them; null when the value is no such list (the
 * header is then ignored). Unknown tokens are skipped.
 */
const ACCEPT_CH_ITEM_RE = /^[a-z*][a-z0-9_\-.:%*/!#$&'^`|~+]*$/;
const ACCEPT_CH_CACHE_MAX = 64;
const acceptChCache = new Map<string, readonly string[] | null>();

const isAsciiWs = (c: number): boolean =>
	c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;

function evictAcceptChCache(): void {
	if (acceptChCache.size < ACCEPT_CH_CACHE_MAX) return;
	let drop = Math.max(1, ACCEPT_CH_CACHE_MAX >> 3);
	for (const oldest of acceptChCache.keys()) {
		acceptChCache.delete(oldest);
		if (--drop <= 0) break;
	}
}

function asciiLower(s: string): string {
	return s.toLowerCase();
}

export function parseAcceptCH(value: string): string[] | null {
	const cached = acceptChCache.get(value);
	if (cached !== undefined) return cached === null ? null : cached.slice();
	const len = value.length;
	let start = 0;
	let end = len;
	while (start < end && isAsciiWs(value.charCodeAt(start))) start++;
	while (end > start && isAsciiWs(value.charCodeAt(end - 1))) end--;
	const trimmed =
		start === 0 && end === len
			? len > 0 &&
				(value.charCodeAt(0) > 127 || value.charCodeAt(len - 1) > 127)
				? value.trim()
				: value
			: start < end &&
				  (value.charCodeAt(start) > 127 || value.charCodeAt(end - 1) > 127)
				? value.slice(start, end).trim()
				: value.slice(start, end);
	const hints: string[] = [];
	if (trimmed) {
		const tlen = trimmed.length;
		for (let at = 0; at <= tlen;) {
			let comma = trimmed.indexOf(',', at);
			if (comma === -1) comma = tlen;
			const semi = trimmed.indexOf(';', at);
			let itemEnd = semi !== -1 && semi < comma ? semi : comma;
			let itemStart = at;
			while (itemStart < itemEnd && isAsciiWs(trimmed.charCodeAt(itemStart)))
				itemStart++;
			while (itemEnd > itemStart && isAsciiWs(trimmed.charCodeAt(itemEnd - 1)))
				itemEnd--;
			const rawItem =
				itemStart === 0 && itemEnd === tlen
					? tlen > 0 &&
						(trimmed.charCodeAt(0) > 127 || trimmed.charCodeAt(tlen - 1) > 127)
						? trimmed.trim()
						: trimmed
					: itemStart < itemEnd &&
						  (trimmed.charCodeAt(itemStart) > 127 ||
								trimmed.charCodeAt(itemEnd - 1) > 127)
						? trimmed.slice(itemStart, itemEnd).trim()
						: trimmed.slice(itemStart, itemEnd);
			const item = asciiLower(rawItem);
			if (!ACCEPT_CH_ITEM_RE.test(item)) {
				evictAcceptChCache();
				acceptChCache.set(value, null);
				return null;
			}
			if (isHintName(item) && !hints.includes(item)) hints.push(item);
			if (comma === tlen) break;
			at = comma + 1;
		}
	}
	evictAcceptChCache();
	acceptChCache.set(value, hints);
	return hints.slice();
}
