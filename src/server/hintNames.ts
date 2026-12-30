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
	HINT_NAMES.map((name) => [name, `ch-${name.replace(/^sec-ch-/, '')}`]),
);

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

export const isHintName = (name: string) =>
	Object.prototype.hasOwnProperty.call(HINT_FEATURES, name);

/**
 * An Accept-CH value (or a meta's content): a structured list of tokens,
 * the hints Chrome knows of them; null when the value is no such list (the
 * header is then ignored). Unknown tokens are skipped.
 */
const ACCEPT_CH_ITEM_RE = /^[a-z*][a-z0-9_\-.:%*/!#$&'^`|~+]*$/;

export function parseAcceptCH(value: string): string[] | null {
	const hints: string[] = [];
	const trimmed = value.trim();
	if (!trimmed) return hints;
	for (const member of trimmed.split(',')) {
		const semi = member.indexOf(';');
		const item = (semi === -1 ? member : member.slice(0, semi))
			.trim()
			.toLowerCase();
		if (!ACCEPT_CH_ITEM_RE.test(item)) return null;
		if (isHintName(item) && !hints.includes(item)) hints.push(item);
	}
	return hints;
}
