import type { IDBPDatabase } from 'idb';
import { potentiallyTrustworthy } from '../mixedContent';
import { openStoreDB } from '../storeDB';
import type { ClientHintsReport } from '../transport/messages';
import { normalizeHeadlessBrand, type UserAgentIdentity } from '../userAgent';
import {
	HINT_FEATURES,
	hintFeature,
	isEnabledForAll,
	isHintName,
	isSentByDefault,
	parseAcceptCH,
} from './hintNames';
import { collectMetaTags, metaAttr } from './metaScan';

/**
 * Client hints the way Chrome sends them, per proxied origin. The browser
 * sees the proxy origin only: it would keep a site's Accept-CH for the
 * proxy origin (every proxied site would then get it), retry the shell for
 * a Critical-CH, and decide delegation in proxy URL space, where every
 * request is same-origin. So the worker strips the hints the browser added
 * and builds them from Chrome's rules between the real origins
 * (docs/client-hints.md, measured against Chrome 152):
 *
 * - a top-level document's Accept-CH is kept for its origin (persisted, like
 *   Chrome's preference store) and applies at once to that document's own
 *   subresources; a frame's or a subresource's Accept-CH is ignored. A
 *   later top-level Accept-CH replaces the set; an empty one clears it.
 * - a top-level navigation whose Critical-CH names an accepted hint it did
 *   not carry is sent once more with the hints (Chrome restarts it).
 * - a document's subresource carries a hint when the top-level origin
 *   accepted it (or the top document's `<meta http-equiv="Accept-CH">` or
 *   `delegate-ch` named it) and the document's permissions policy allows
 *   its `ch-*` feature for the resource's origin: `self` by default, `*` for
 *   the low-entropy `sec-ch-ua`, `-mobile`, `-platform` and Save-Data.
 * - a frame's navigation is decided by the main frame's policy for the
 *   frame's origin, as the browser process decides it, with the parent's
 *   `delegate-ch` and the frame's `allow` attribute on top.
 *
 * The values are the real browser's: its userAgentData, device memory and
 * network estimate (read here, in the worker), and the pixel ratio, viewport
 * and media preferences each proxied document reports (CLIENT_HINTS).
 */

const WS_RE = /\s+/;
const HINT_NAMES = Object.keys(HINT_FEATURES);
const DEFAULT_HINT_NAMES = HINT_NAMES.filter((n) => isSentByDefault(n));
const UNIQUE_HINT_FEATURES = [...new Set(Object.values(HINT_FEATURES))];

/** an allowlist of a permissions policy */
export interface Allowlist {
	all: boolean;
	self: boolean;
	origins: string[];
}

function fastHttpOrigin(text: string, allowWildcard: boolean): string | null {
	let hostStart: number;
	if (text.startsWith('https://')) hostStart = 8;
	else if (text.startsWith('http://')) hostStart = 7;
	else return null;
	let i = hostStart;
	if (
		allowWildcard &&
		text.charCodeAt(i) === 42 &&
		text.charCodeAt(i + 1) === 46
	)
		i += 2;
	const dnsStart = i;
	const len = text.length;
	let labelStart = i;
	let prev = 0;
	for (; i < len; i++) {
		const c = text.charCodeAt(i);
		if (c === 47 || c === 63 || c === 35) break;
		if (c === 46) {
			if (i === labelStart || prev === 45) return null;
			labelStart = i + 1;
		} else if (c === 45) {
			if (
				i === labelStart ||
				(i === labelStart + 3 &&
					text.charCodeAt(labelStart) === 120 &&
					text.charCodeAt(labelStart + 1) === 110 &&
					text.charCodeAt(labelStart + 2) === 45)
			)
				return null;
		} else if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57))) {
			return null;
		}
		prev = c;
	}
	if (i === dnsStart || i === labelStart || prev === 45) return null;
	const lastChar = text.charCodeAt(labelStart);
	// Require final label to start with [a-z] so numeric/IPv4 hosts use URL parser.
	if (lastChar < 97 || lastChar > 122) return null;
	return i === len ? text : text.slice(0, i);
}

function originPattern(text: string): string | null {
	const fast = fastHttpOrigin(text, true);
	if (fast !== null) return fast;
	if (!text || text.indexOf(':') === -1) return null;
	try {
		const hasWildcard = text.includes('://*.');
		const url = new URL(
			hasWildcard ? text.replace('://*.', '://wildcard-placeholder.') : text,
		);
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
		return hasWildcard
			? url.origin.replace('://wildcard-placeholder.', '://*.')
			: url.origin;
	} catch (error) {
		return null;
	}
}

/** whether `list` allows `origin` for a document of origin `self` */
export function allowlistMatches(
	list: Allowlist,
	origin: string,
	self: string,
): boolean {
	if (list.all) return true;
	if (list.self && origin === self) return true;
	const origins = list.origins;
	for (let i = 0; i < origins.length; i++) {
		const pattern = origins[i];
		if (pattern === origin) return true;
		const star = pattern.indexOf('://*.');
		if (star !== -1) {
			const prefixLen = star + 3;
			const suffixStart = star + 4;
			const suffixLen = pattern.length - suffixStart;
			if (origin.length > prefixLen + suffixLen) {
				let match = true;
				for (let j = 0; j < prefixLen; j++) {
					if (origin.charCodeAt(j) !== pattern.charCodeAt(j)) {
						match = false;
						break;
					}
				}
				if (match) {
					const offset = origin.length - suffixLen;
					for (let j = 0; j < suffixLen; j++) {
						if (
							origin.charCodeAt(offset + j) !==
							pattern.charCodeAt(suffixStart + j)
						) {
							match = false;
							break;
						}
					}
					if (match) return true;
				}
			}
		}
	}
	return false;
}

const isAsciiSpace = (c: number): boolean =>
	c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;

const isSpace = (c: number): boolean =>
	isAsciiSpace(c) || (c >= 128 && WS_RE.test(String.fromCharCode(c)));

const isFeatureRest = (c: number): boolean =>
	(c >= 97 && c <= 122) ||
	(c >= 48 && c <= 57) ||
	c === 95 ||
	c === 45 ||
	c === 46 ||
	c === 42;

function addPolicyItem(
	list: Allowlist,
	value: string,
	start: number,
	end: number,
) {
	const len = end - start;
	if (len === 1 && value.charCodeAt(start) === 42) {
		list.all = true;
	} else if (
		len === 4 &&
		value.charCodeAt(start) === 115 &&
		value.charCodeAt(start + 1) === 101 &&
		value.charCodeAt(start + 2) === 108 &&
		value.charCodeAt(start + 3) === 102
	) {
		list.self = true;
	} else if (
		len >= 2 &&
		value.charCodeAt(start) === 34 &&
		value.charCodeAt(end - 1) === 34
	) {
		const origin = originPattern(value.slice(start + 1, end - 1));
		if (origin) list.origins.push(origin);
	}
}

function parsePolicyMember(
	policy: Map<string, Allowlist>,
	value: string,
	memberStart: number,
	memberEnd: number,
) {
	let i = memberStart;
	while (i < memberEnd && isSpace(value.charCodeAt(i))) i++;
	const featStart = i;
	if (i >= memberEnd) return;
	const first = value.charCodeAt(i);
	if (first < 97 || first > 122) return;
	i++;
	while (i < memberEnd && isFeatureRest(value.charCodeAt(i))) i++;
	const featEnd = i;
	while (i < memberEnd && isSpace(value.charCodeAt(i))) i++;
	if (i >= memberEnd || value.charCodeAt(i) !== 61) return;
	i++;
	while (i < memberEnd && isSpace(value.charCodeAt(i))) i++;
	let rawEnd = memberEnd;
	while (rawEnd > i && isSpace(value.charCodeAt(rawEnd - 1))) rawEnd--;
	const rawStart = i;
	const list: Allowlist = { all: false, self: false, origins: [] };
	if (rawStart < rawEnd && value.charCodeAt(rawStart) === 40) {
		const innerStart = rawStart + 1;
		let innerEnd: number;
		if (value.charCodeAt(rawEnd - 1) === 41) {
			innerEnd = rawEnd - 1;
		} else {
			const close = value.indexOf(');', innerStart);
			innerEnd = close !== -1 && close < rawEnd ? close : rawEnd;
		}
		let j = innerStart;
		while (j < innerEnd) {
			const c = value.charCodeAt(j);
			if (isSpace(c)) {
				j++;
				continue;
			}
			if (c === 34) {
				let k = j + 1;
				let closed = false;
				while (k < innerEnd) {
					const ch = value.charCodeAt(k);
					if (ch === 92) {
						k += 2;
						continue;
					}
					if (ch === 34) {
						closed = true;
						break;
					}
					k++;
				}
				if (closed) {
					const origin = originPattern(value.slice(j + 1, k));
					if (origin) list.origins.push(origin);
					j = k + 1;
				} else {
					j++;
				}
			} else {
				const itemStart = j;
				j++;
				while (j < innerEnd) {
					const ch = value.charCodeAt(j);
					if (ch === 34 || isSpace(ch)) break;
					j++;
				}
				addPolicyItem(list, value, itemStart, j);
			}
		}
	} else {
		const semi = value.indexOf(';', rawStart);
		const itemEnd = semi !== -1 && semi < rawEnd ? semi : rawEnd;
		addPolicyItem(list, value, rawStart, itemEnd);
	}
	policy.set(value.slice(featStart, featEnd), list);
}

/**
 * A Permissions-Policy header (a structured dictionary): each feature with
 * its allowlist, `*`, `self`, quoted origins or an inner list of those. A
 * member that is none of these is skipped, as Chrome skips it.
 */
export function parsePermissionsPolicy(
	value: string | null,
): Map<string, Allowlist> {
	const policy = new Map<string, Allowlist>();
	if (!value) return policy;
	// split on commas outside parentheses and quotes
	let depth = 0;
	let quoted = false;
	let start = 0;
	const len = value.length;
	for (let i = 0; i < len; i++) {
		const c = value.charCodeAt(i);
		if (quoted) {
			if (c === 92) i++;
			else if (c === 34) quoted = false;
		} else if (c === 34) quoted = true;
		else if (c === 40) depth++;
		else if (c === 41) depth--;
		else if (c === 44 && depth === 0) {
			parsePolicyMember(policy, value, start, i);
			start = i + 1;
		}
	}
	parsePolicyMember(policy, value, start, len);
	return policy;
}

/**
 * An iframe's `allow` attribute: features separated by semicolons, each
 * followed by its allowlist (`src` when none: the frame's own origin)
 */
const isPolicyWs = (c: number): boolean =>
	c === 32 ||
	c === 9 ||
	c === 10 ||
	c === 13 ||
	c === 12 ||
	c === 11 ||
	(c >= 128 && WS_RE.test(String.fromCharCode(c)));

export function parseAllowAttribute(
	value: string,
	src: string,
): Map<string, Allowlist> {
	const policy = new Map<string, Allowlist>();
	const len = value.length;
	if (!len) return policy;
	let dStart = 0;
	while (dStart < len) {
		const semi = value.indexOf(';', dStart);
		const dEnd = semi === -1 ? len : semi;
		let pos = dStart;
		while (pos < dEnd && isPolicyWs(value.charCodeAt(pos))) pos++;
		if (pos < dEnd) {
			let fEnd = pos;
			while (fEnd < dEnd && !isPolicyWs(value.charCodeAt(fEnd))) fEnd++;
			const feature = value.slice(pos, fEnd);
			const list: Allowlist = { all: false, self: false, origins: [] };
			let hasItem = false;
			pos = fEnd;
			while (pos < dEnd) {
				while (pos < dEnd && isPolicyWs(value.charCodeAt(pos))) pos++;
				if (pos >= dEnd) break;
				let tEnd = pos;
				while (tEnd < dEnd && !isPolicyWs(value.charCodeAt(tEnd))) tEnd++;
				hasItem = true;
				let start = pos;
				let end = tEnd;
				if (end > start && value.charCodeAt(start) === 39) start++;
				if (end > start && value.charCodeAt(end - 1) === 39) end--;
				const token = value.slice(start, end);
				if (token === '*') list.all = true;
				else if (token === 'src') list.origins.push(src);
				else if (token === 'self') list.self = true;
				else if (token !== 'none') {
					const origin = originPattern(token);
					if (origin) list.origins.push(origin);
				}
				pos = tEnd;
			}
			if (!hasItem) list.origins.push(src);
			policy.set(feature.toLowerCase(), list);
		}
		if (semi === -1) break;
		dStart = semi + 1;
	}
	return policy;
}

/** a `<meta http-equiv="delegate-ch">` content: each hint with the origins it is delegated to */
export function parseDelegateCH(value: string): Map<string, string[]> {
	const delegated = new Map<string, string[]>();
	const lower = value.toLowerCase();
	const totalLen = lower.length;
	let start = 0;
	while (start <= totalLen) {
		const semi = lower.indexOf(';', start);
		const end = semi === -1 ? totalLen : semi;
		let i = start;
		let j = end;
		while (i < j && lower.charCodeAt(i) <= 32) i++;
		while (j > i && lower.charCodeAt(j - 1) <= 32) j--;
		if (i < j) {
			let hintEnd = i;
			let hasNonAscii = false;
			while (hintEnd < j) {
				const c = lower.charCodeAt(hintEnd);
				if (c >= 128) {
					hasNonAscii = true;
					break;
				}
				if (c <= 32) break;
				hintEnd++;
			}
			if (hasNonAscii) {
				const parts = lower.slice(i, j).split(WS_RE);
				const hint = parts[0];
				if (hint && isHintName(hint)) {
					let target = delegated.get(hint);
					if (!target) {
						target = [];
						delegated.set(hint, target);
					}
					for (let k = 1; k < parts.length; k++) {
						const token = parts[k];
						const fast = fastHttpOrigin(token, false);
						if (fast !== null) {
							target.push(fast);
							continue;
						}
						if (!token || token.indexOf(':') === -1) continue;
						try {
							const url = new URL(token);
							if (url.protocol === 'http:' || url.protocol === 'https:')
								target.push(url.origin);
						} catch (error) {
							// an invalid origin is dropped
						}
					}
				}
			} else {
				const hint = lower.slice(i, hintEnd);
				if (hint && isHintName(hint)) {
					let target = delegated.get(hint);
					if (!target) {
						target = [];
						delegated.set(hint, target);
					}
					let pos = hintEnd;
					while (pos < j) {
						while (pos < j && lower.charCodeAt(pos) <= 32) pos++;
						if (pos >= j) break;
						const tokStart = pos;
						while (pos < j && lower.charCodeAt(pos) > 32) pos++;
						const token = lower.slice(tokStart, pos);
						const fast = fastHttpOrigin(token, false);
						if (fast !== null) {
							target.push(fast);
							continue;
						}
						if (!token || token.indexOf(':') === -1) continue;
						try {
							const url = new URL(token);
							if (url.protocol === 'http:' || url.protocol === 'https:')
								target.push(url.origin);
						} catch (error) {
							// an invalid origin is dropped
						}
					}
				}
			}
		}
		if (semi === -1) break;
		start = semi + 1;
	}
	return delegated;
}

const HINT_META_RE = /accept-ch|delegate-ch/i;
const HEAD_END_RE = /<\/head\s*>/i;
const BODY_START_RE = /<body[\s>]/i;

/**
 * Strip HTML comments while scanning only up to the first real `</head>` or
 * `<body>` tag so large commented documents avoid a full-markup regex pass.
 */
function scanHeadScope(markup: string): string {
	let out = '';
	let pos = 0;
	const len = markup.length;
	while (pos < len) {
		const cmt = markup.indexOf('<!--', pos);
		const chunk = cmt === -1 ? markup.slice(pos) : markup.slice(pos, cmt);
		const hIdx = chunk.search(HEAD_END_RE);
		const bIdx = chunk.search(BODY_START_RE);
		if (hIdx !== -1 || bIdx !== -1) {
			const stop =
				hIdx !== -1 && (bIdx === -1 || hIdx < bIdx) ? hIdx : bIdx;
			return out + chunk.slice(0, stop);
		}
		out += chunk;
		if (cmt === -1) break;
		// Match <!--> and <!---> abrupt closures before searching for --> / --!>.
		if (markup.charCodeAt(cmt + 4) === 62) {
			pos = cmt + 5;
		} else if (
			markup.charCodeAt(cmt + 4) === 45 &&
			markup.charCodeAt(cmt + 5) === 62
		) {
			pos = cmt + 6;
		} else {
			const end1 = markup.indexOf('-->', cmt + 4);
			const end2 = markup.indexOf('--!>', cmt + 4);
			if (end1 === -1 && end2 === -1) break;
			pos =
				end1 !== -1 && (end2 === -1 || end1 < end2) ? end1 + 3 : end2 + 4;
		}
	}
	return out;
}

/** the hints-relevant `<meta http-equiv>` of a document's markup */
const EMPTY_META_HINTS: {
	accept: string[];
	delegate: Map<string, string[]>;
} = Object.freeze({
	accept: Object.freeze([]) as unknown as string[],
	delegate: new Map<string, string[]>(),
});

export function metaHints(markup: string): {
	accept: string[];
	delegate: Map<string, string[]>;
} {
	const headEnd = markup.search(HEAD_END_RE);
	let scope: string;
	if (headEnd !== -1) {
		const rawHead = markup.slice(0, headEnd);
		scope = rawHead.includes('<!--') ? scanHeadScope(markup) : rawHead;
	} else {
		if (!HINT_META_RE.test(markup)) return EMPTY_META_HINTS;
		if (!markup.includes('<!--')) {
			const bodyStart = markup.search(BODY_START_RE);
			scope = bodyStart === -1 ? markup : markup.slice(0, bodyStart);
		} else {
			scope = scanHeadScope(markup);
		}
	}
	if (!HINT_META_RE.test(scope)) return EMPTY_META_HINTS;
	const accept: string[] = [];
	const delegate = new Map<string, string[]>();
	const metas = collectMetaTags(scope, true);
	for (const tag of metas) {
		if (!HINT_META_RE.test(tag)) continue;
		const rawEquiv = metaAttr(tag, 'http-equiv');
		if (rawEquiv === null || rawEquiv.length < 9) continue;
		let equiv: string;
		if (rawEquiv === 'accept-ch' || rawEquiv === 'Accept-CH') {
			equiv = 'accept-ch';
		} else if (rawEquiv === 'delegate-ch' || rawEquiv === 'Delegate-CH') {
			equiv = 'delegate-ch';
		} else {
			let s = 0;
			let e = rawEquiv.length;
			while (
				s < e &&
				(rawEquiv.charCodeAt(s) === 32 ||
					(rawEquiv.charCodeAt(s) >= 9 && rawEquiv.charCodeAt(s) <= 13))
			)
				s++;
			while (
				e > s &&
				(rawEquiv.charCodeAt(e - 1) === 32 ||
					(rawEquiv.charCodeAt(e - 1) >= 9 && rawEquiv.charCodeAt(e - 1) <= 13))
			)
				e--;
			if (
				(s < rawEquiv.length && rawEquiv.charCodeAt(s) > 127) ||
				(e > 0 && rawEquiv.charCodeAt(e - 1) > 127)
			) {
				equiv = rawEquiv.trim().toLowerCase();
			} else {
				const span = e - s;
				if (
					span === 9 &&
					(rawEquiv.charCodeAt(s) | 32) === 97 &&
					(rawEquiv.charCodeAt(s + 1) | 32) === 99 &&
					(rawEquiv.charCodeAt(s + 2) | 32) === 99 &&
					(rawEquiv.charCodeAt(s + 3) | 32) === 101 &&
					(rawEquiv.charCodeAt(s + 4) | 32) === 112 &&
					(rawEquiv.charCodeAt(s + 5) | 32) === 116 &&
					rawEquiv.charCodeAt(s + 6) === 45 &&
					(rawEquiv.charCodeAt(s + 7) | 32) === 99 &&
					(rawEquiv.charCodeAt(s + 8) | 32) === 104
				) {
					equiv = 'accept-ch';
				} else if (
					span === 11 &&
					(rawEquiv.charCodeAt(s) | 32) === 100 &&
					(rawEquiv.charCodeAt(s + 1) | 32) === 101 &&
					(rawEquiv.charCodeAt(s + 2) | 32) === 108 &&
					(rawEquiv.charCodeAt(s + 3) | 32) === 101 &&
					(rawEquiv.charCodeAt(s + 4) | 32) === 103 &&
					(rawEquiv.charCodeAt(s + 5) | 32) === 97 &&
					(rawEquiv.charCodeAt(s + 6) | 32) === 116 &&
					(rawEquiv.charCodeAt(s + 7) | 32) === 101 &&
					rawEquiv.charCodeAt(s + 8) === 45 &&
					(rawEquiv.charCodeAt(s + 9) | 32) === 99 &&
					(rawEquiv.charCodeAt(s + 10) | 32) === 104
				) {
					equiv = 'delegate-ch';
				} else {
					continue;
				}
			}
		}
		if (equiv !== 'accept-ch' && equiv !== 'delegate-ch') continue;
		const content = metaAttr(tag, 'content');
		if (content === null) continue;
		if (equiv === 'accept-ch') {
			const parsed = parseAcceptCH(content);
			if (parsed) {
				for (const hint of parsed)
					if (!accept.includes(hint)) accept.push(hint);
			}
		} else {
			for (const [hint, origins] of parseDelegateCH(content)) {
				const existing = delegate.get(hint);
				if (!existing) delegate.set(hint, origins);
				else for (let i = 0; i < origins.length; i++) existing.push(origins[i]);
			}
		}
	}
	return { accept, delegate };
}

/** a document's view of the permissions policy for the `ch-*` features */
export interface HintsPolicy {
	/** the document's own origin (its `self`) */
	self: string;
	/** features its parent, or the frame's container, turned off for it */
	disabled: Set<string>;
	/** its own declarations (its header, its delegate-ch) */
	declared: Map<string, Allowlist>;
}

/** whether `policy` lets a request to `origin` carry the hints of `feature` */
export function policyAllows(
	policy: HintsPolicy,
	feature: string,
	origin: string,
): boolean {
	if (policy.disabled.has(feature)) return false;
	const declared = policy.declared.get(feature);
	if (declared) return allowlistMatches(declared, origin, policy.self);
	return isEnabledForAll(feature) || origin === policy.self;
}

/** a proxied document, as the hints of its requests go */
export interface HintsDocument {
	/** its real origin */
	origin: string;
	/** the proxied top's origin (its own for a top-level document) */
	top: string;
	topLevel: boolean;
	/** what its subresources may carry: its top origin's set when it committed, its meta's */
	enabled: Set<string>;
	policy: HintsPolicy;
	/** its delegate-ch, which its frames' containers carry */
	delegated: Map<string, Allowlist>;
	/** its viewport, as it reported it */
	viewport?: [number, number];
	/** a frame's parent's origin (its container's `self`) */
	parentOrigin: string;
	/**
	 * whether the document itself may use each powerful feature
	 * (permissions.ts): the browser decides it for the proxy origin, where
	 * every frame is same-origin with its parent
	 */
	features: Map<string, boolean>;
	/**
	 * whether the document may use each feature the browser knows, as
	 * natively: what reaches the browser (browserPolicy)
	 */
	allFeatures: Map<string, boolean>;
}

/**
 * Every policy-controlled feature Chrome 152, 156 or 158 knows
 * (`document.featurePolicy.features()`, measured on each). A document's
 * policy reaches the browser as `Permissions-Policy` naming the ones it may
 * not use (browserPolicy), so the browser itself refuses them and
 * `document.featurePolicy` reads as natively. `cross-origin-isolated` is
 * not among them: the host's isolation decides it (src/isolation.ts).
 */
const BROWSER_FEATURES: string[] = [
	'accelerometer',
	'aria-notify',
	'autoplay',
	'browsing-topics',
	'camera',
	'captured-surface-control',
	'ch-device-memory',
	'ch-downlink',
	'ch-dpr',
	'ch-ect',
	'ch-prefers-color-scheme',
	'ch-prefers-reduced-motion',
	'ch-prefers-reduced-transparency',
	'ch-rtt',
	'ch-save-data',
	'ch-ua',
	'ch-ua-arch',
	'ch-ua-bitness',
	'ch-ua-form-factors',
	'ch-ua-full-version',
	'ch-ua-full-version-list',
	'ch-ua-high-entropy-values',
	'ch-ua-mobile',
	'ch-ua-model',
	'ch-ua-platform',
	'ch-ua-platform-version',
	'ch-ua-wow64',
	'ch-viewport-height',
	'ch-viewport-width',
	'ch-width',
	'clipboard-read',
	'clipboard-write',
	'compute-pressure',
	'deferred-fetch',
	'deferred-fetch-minimal',
	'digital-credentials-create',
	'digital-credentials-get',
	'display-capture',
	'encrypted-media',
	'focus-without-user-activation',
	'fullscreen',
	'gamepad',
	'geolocation',
	'gyroscope',
	'hid',
	'identity-credentials-get',
	'idle-detection',
	'interest-cohort',
	'join-ad-interest-group',
	'keyboard-map',
	'language-detector',
	'language-model',
	'local-fonts',
	'local-network',
	'local-network-access',
	'loopback-network',
	'magnetometer',
	'media-playback-while-not-visible',
	'microphone',
	'midi',
	'on-device-speech-recognition',
	'otp-credentials',
	'payment',
	'picture-in-picture',
	'private-aggregation',
	'private-state-token-issuance',
	'private-state-token-redemption',
	'publickey-credentials-create',
	'publickey-credentials-get',
	'run-ad-auction',
	'screen-wake-lock',
	'serial',
	'shared-storage',
	'shared-storage-select-url',
	'speaker-selection',
	'storage-access',
	'summarizer',
	'sync-xhr',
	'translator',
	'unload',
	'usb',
	'web-app-installation',
	'window-management',
	'xr-spatial-tracking',
];

/**
 * The features one of those versions does not know, by the first major
 * version that does (`since`) or the last (`until`): a header naming a
 * feature the browser does not know earns a console warning
 */
const FEATURE_VERSIONS: Record<string, { since?: number; until?: number }> = {
	'digital-credentials-create': { since: 156 },
	'focus-without-user-activation': { since: 158 },
	'media-playback-while-not-visible': { since: 156 },
	'speaker-selection': { since: 156 },
	// navigator.install()
	'web-app-installation': { since: 158 },
	'join-ad-interest-group': { until: 155 },
	'private-aggregation': { until: 155 },
	'run-ad-auction': { until: 155 },
	'shared-storage': { until: 155 },
	'shared-storage-select-url': { until: 155 },
};

/** the browser's Chrome major version, from the worker's own user agent */
export function browserMajor(): number {
	const ua = globalThis.navigator?.userAgent ?? '';
	const at = ua.indexOf('Chrome/');
	if (at === -1) return 0;
	let val = 0;
	let i = at + 7;
	const start = i;
	while (i < ua.length) {
		const c = ua.charCodeAt(i);
		if (c < 48 || c > 57) break;
		val = val * 10 + (c - 48);
		i++;
	}
	return i === start ? 0 : val;
}

/** the features of BROWSER_FEATURES the browser running this worker knows */
let knownFeatures: string[] | undefined;
function browserFeatures(): string[] {
	if (knownFeatures) return knownFeatures;
	const major = browserMajor();
	return (knownFeatures = BROWSER_FEATURES.filter((feature) => {
		const versions = FEATURE_VERSIONS[feature];
		if (!versions || !major) return true;
		if (versions.since !== undefined && major < versions.since) return false;
		if (versions.until !== undefined && major > versions.until) return false;
		return true;
	}));
}

/**
 * The features whose default allowlist is `*`: a frame of another origin
 * has them without an allow attribute (measured on Chrome 152, 156 and
 * 158); every other one's is `self`
 */
function isDefaultAllFeature(feature: string): boolean {
	switch (feature) {
		case 'aria-notify':
		case 'browsing-topics':
		case 'ch-save-data':
		case 'ch-ua':
		case 'ch-ua-high-entropy-values':
		case 'ch-ua-mobile':
		case 'ch-ua-platform':
		case 'deferred-fetch-minimal':
		case 'focus-without-user-activation':
		case 'gamepad':
		case 'interest-cohort':
		case 'join-ad-interest-group':
		case 'media-playback-while-not-visible':
		case 'picture-in-picture':
		case 'private-aggregation':
		case 'private-state-token-issuance':
		case 'private-state-token-redemption':
		case 'run-ad-auction':
		case 'shared-storage':
		case 'shared-storage-select-url':
		case 'storage-access':
		case 'sync-xhr':
		case 'unload':
			return true;
		default:
			return false;
	}
}

/**
 * The policy-controlled features behind the permissions a page asks for
 * (default allowlist `self`): a frame of another origin gets one only when
 * its element's allow attribute names it
 */
export const POLICY_FEATURES = [
	'geolocation',
	'camera',
	'microphone',
	'clipboard-read',
	'clipboard-write',
	'midi',
	'local-fonts',
	'idle-detection',
	'window-management',
	'display-capture',
	'captured-surface-control',
	'local-network-access',
	'screen-wake-lock',
	// an AudioContext's output (setSinkId), a feature since Chrome 156
	'speaker-selection',
];

/** a document's powerful features, as Chrome's permissions policy decides them */
function featuresOf(
	origin: string,
	topLevel: boolean,
	declared: Map<string, Allowlist>,
	parent: HintsDocument | null,
	parentOrigin: string,
	container: Map<string, Allowlist>,
	list: Iterable<string> = POLICY_FEATURES,
	parentFeatures: (doc: HintsDocument) => Map<string, boolean> = (doc) =>
		doc.features,
): Map<string, boolean> {
	const features = new Map<string, boolean>();
	for (const feature of list) {
		// its parent lets it have the feature: the parent has it, and the
		// parent's header (when it names the feature) names this origin
		const fromParent =
			topLevel ||
			((!parent || parentFeatures(parent).get(feature) !== false) &&
				(!parent?.policy.declared.has(feature) ||
					allowlistMatches(
						parent.policy.declared.get(feature)!,
						origin,
						parent.origin,
					)));
		// the container's allow attribute, else the default allowlist (self,
		// or * for the few features every frame has)
		const named = container.get(feature);
		const inherited =
			topLevel ||
			(fromParent &&
				(named
					? allowlistMatches(named, origin, parentOrigin)
					: isDefaultAllFeature(feature) || origin === parentOrigin));
		const own = declared.get(feature);
		features.set(
			feature,
			inherited && (!own || allowlistMatches(own, origin, origin)),
		);
	}
	return features;
}

const documents = new Map<string, HintsDocument>();
const DOCUMENTS_KEPT = 512;
const withoutHash = (url: string) => {
	const hash = url.indexOf('#');
	return hash === -1 ? url : url.slice(0, hash);
};

function keep(key: string, doc: HintsDocument) {
	documents.delete(key);
	if (documents.size >= DOCUMENTS_KEPT) {
		let drop = Math.max(1, DOCUMENTS_KEPT >> 3);
		for (const old of documents.keys()) {
			documents.delete(old);
			if (--drop === 0) break;
		}
	}
	documents.set(key, doc);
}

const MAX_TOPS = 256;
const MAX_VIEWPORTS = 128;
const MAX_ACCEPTED = 512;

function setCapped<K, V>(map: Map<K, V>, key: K, value: V, limit: number) {
	if (map.has(key)) map.delete(key);
	else if (map.size >= limit) {
		let drop = Math.max(1, limit >> 3);
		for (const old of map.keys()) {
			map.delete(old);
			if (--drop === 0) break;
		}
	}
	map.set(key, value);
}

/** the latest top-level document of each origin, the main frame its frames are judged by */
const tops = new Map<string, HintsDocument>();

/** the document a client is, or the one served at one of `routed` */
export function hintsDocument(
	clientId: string | undefined,
	...routed: (string | null | undefined)[]
): HintsDocument | null {
	if (clientId) {
		const known = documents.get(`client ${clientId}`);
		if (known) return known;
	}
	for (const url of routed) {
		const known = url ? documents.get(`url ${withoutHash(url)}`) : undefined;
		if (known) {
			if (clientId) keep(`client ${clientId}`, known);
			return known;
		}
	}
	return null;
}

/** the main frame a frame of `top` is judged by */
export function topDocument(top: string): HintsDocument | null {
	return tops.get(top) ?? null;
}

/**
 * The site pool: what this worker knows of a navigation's parent and main
 * frame, for the worker of the slot the navigation goes to, which served
 * neither (SiteContext.hints). `referrer`: the parent's routed URL (a
 * frame's navigation), `top`: its main frame's origin.
 */
export async function departingHints(
	referrer: string | null,
	top: string | null,
	directory: string,
): Promise<{
	parent?: HintsDocument;
	top?: HintsDocument;
	accepted?: string[];
	viewport?: [number, number];
}> {
	const parent = referrer ? hintsDocument(undefined, referrer) : null;
	const main = top ? topDocument(top) : null;
	const accepted = top ? [...(await acceptedHints(top))] : [];
	const viewport = topViewports.get(directory);
	const out: {
		parent?: HintsDocument;
		top?: HintsDocument;
		accepted?: string[];
		viewport?: [number, number];
	} = {};
	if (parent) out.parent = parent;
	if (main) out.top = main;
	if (accepted.length) out.accepted = accepted;
	if (viewport) out.viewport = viewport;
	return out;
}

/** a HintsDocument as another slot's worker sent it (structured-cloned) */
function isHintsDocument(value: unknown): value is HintsDocument {
	const doc = value as HintsDocument | null;
	return (
		typeof doc === 'object' &&
		doc !== null &&
		typeof doc.origin === 'string' &&
		typeof doc.top === 'string' &&
		typeof doc.parentOrigin === 'string' &&
		doc.enabled instanceof Set &&
		doc.delegated instanceof Map &&
		doc.features instanceof Map &&
		doc.allFeatures instanceof Map &&
		typeof doc.policy === 'object' &&
		doc.policy !== null &&
		doc.policy.disabled instanceof Set &&
		doc.policy.declared instanceof Map
	);
}

/**
 * The site pool: a navigation another slot's worker sent here, with what it
 * knew of the parent and the main frame (departingHints): kept as if this
 * worker had served them, the parent at `referrer` (its route on this
 * origin, as the navigation's referrer reads here), the main frame as its
 * origin's latest, the origin's accepted hints for this worker's life. A
 * later navigation in the frame finds them as it would have in one origin.
 */
export function arrivingHints(
	carried: {
		parent?: unknown;
		top?: unknown;
		accepted?: unknown;
		viewport?: unknown;
	},
	referrer: string | null,
	directory: string,
	topLevel: boolean,
) {
	if (referrer && isHintsDocument(carried.parent))
		keep(`url ${withoutHash(referrer)}`, carried.parent);
	if (isHintsDocument(carried.top) && carried.top.topLevel)
		setCapped(tops, carried.top.origin, carried.top, MAX_TOPS);
	if (
		isHintsDocument(carried.top) &&
		Array.isArray(carried.accepted) &&
		carried.accepted.every((hint) => typeof hint === 'string')
	)
		setCapped(accepted, carried.top.origin, carried.accepted, MAX_ACCEPTED);
	const viewport = carried.viewport;
	if (
		topLevel &&
		Array.isArray(viewport) &&
		viewport.length === 2 &&
		viewport.every((side) => typeof side === 'number' && side > 0)
	)
		setCapped(
			topViewports,
			directory,
			viewport as [number, number],
			MAX_VIEWPORTS,
		);
}

/** display state, reported by the proxied documents (and the controller) */
interface Display {
	dpr: number;
	colorScheme: 'light' | 'dark';
	reducedMotion: 'no-preference' | 'reduce';
	reducedTransparency: 'no-preference' | 'reduce';
}
let display: Display | null = null;
/** the viewport of the latest top-level document that reported one, per controller address */
const topViewports = new Map<string, [number, number]>();

export interface ViewportAndDisplay {
	width: number;
	height: number;
	dpr: number;
	colorScheme: 'light' | 'dark';
	reducedMotion: 'no-preference' | 'reduce';
	reducedTransparency: 'no-preference' | 'reduce';
}

/** Latest reported viewport and display preferences for a controller directory. */
export function getCurrentViewportAndDisplay(
	directory: string,
): ViewportAndDisplay {
	const vp = topViewports.get(directory);
	return {
		width: vp?.[0] ?? 1280,
		height: vp?.[1] ?? 720,
		dpr: display?.dpr ?? 1,
		colorScheme: display?.colorScheme ?? 'light',
		reducedMotion: display?.reducedMotion ?? 'no-preference',
		reducedTransparency: display?.reducedTransparency ?? 'no-preference',
	};
}

/** a document (or the controller) told the worker what it sees */
export function recordReport(
	directory: string,
	clientId: string | undefined,
	report: ClientHintsReport,
) {
	const number = (value: unknown, max: number) =>
		typeof value === 'number' && Number.isFinite(value) && value >= 0
			? Math.min(value, max)
			: null;
	const dpr = number(report.dpr, 32);
	if (dpr !== null && dpr > 0)
		display = {
			dpr,
			colorScheme: report.colorScheme === 'dark' ? 'dark' : 'light',
			reducedMotion:
				report.reducedMotion === 'reduce' ? 'reduce' : 'no-preference',
			reducedTransparency:
				report.reducedTransparency === 'reduce' ? 'reduce' : 'no-preference',
		};
	const width = number(report.viewport?.[0], 1e5);
	const height = number(report.viewport?.[1], 1e5);
	if (!clientId) {
		// the controller's: a host frame about to navigate
		if (report.top && width && height)
			setCapped(
				topViewports,
				directory,
				[Math.round(width), Math.round(height)],
				MAX_VIEWPORTS,
			);
		return;
	}
	const doc = documents.get(`client ${clientId}`);
	if (doc && width !== null && height !== null) {
		doc.viewport = [Math.round(width), Math.round(height)];
		if (doc.topLevel)
			setCapped(topViewports, directory, doc.viewport, MAX_VIEWPORTS);
	}
	if (doc?.topLevel && Array.isArray(report.accept))
		for (const hint of report.accept)
			if (typeof hint === 'string' && isHintName(hint)) {
				doc.enabled.add(hint);
			}
}

// the origins' accepted hints (Chrome's preference store), persisted
let store: Promise<IDBPDatabase | null> | null = null;
const accepted = new Map<string, string[]>();
let loaded: Promise<void> | null = null;

function openStore(): Promise<IDBPDatabase | null> {
	if (!store) {
		const pending = openStoreDB('stompClientHints', 1, {
			upgrade: (db) => {
				db.createObjectStore('accepted');
			},
			blocking(_currentVersion, blockedVersion) {
				if (blockedVersion === null && store === pending) store = null;
			},
			terminated() {
				if (store === pending) store = null;
			},
		}).catch(() => {
			if (store === pending) store = null;
			return null;
		});
		store = pending;
	}
	return store;
}

function loadAccepted(): Promise<void> {
	if (!loaded) {
		const pending = openStore().then(async (db) => {
			if (!db) {
				if (loaded === pending) loaded = null;
				return;
			}
			try {
				const tx = db.transaction('accepted', 'readonly');
				const keys = (await tx.store.getAllKeys()) as string[];
				const values = (await tx.store.getAll()) as string[][];
				await tx.done;
				for (let i = 0; i < keys.length; i++) {
					const key = keys[i];
					if (!accepted.has(key) && Array.isArray(values[i]))
						setCapped(accepted, key, values[i], MAX_ACCEPTED);
				}
			} catch (error) {
				if (loaded === pending) loaded = null;
				// no store: the session's own answers only
			}
		});
		loaded = pending;
	}
	return loaded;
}

/**
 * Load what a request's hints are read from before one asks: the origins'
 * accepted hints (an IndexedDB read) and the browser's high-entropy user
 * agent values (an asynchronous answer). Both are read once per worker
 * start, and the first navigation after it waited for each in turn.
 */
export function warmClientHints(): Promise<unknown> {
	return Promise.all([loadAccepted(), userAgentValues()]);
}

export const EMPTY_HINT_SET: ReadonlySet<string> = new Set();

/** the hints `origin` accepted, as the browser keeps them */
export async function acceptedHints(
	origin: string,
): Promise<ReadonlySet<string>> {
	await loadAccepted();
	const list = accepted.get(origin);
	return list ? new Set(list) : EMPTY_HINT_SET;
}

/** keep a top-level response's Accept-CH for its origin; the set now accepted */
export async function persistAcceptCH(
	origin: string,
	header: string | null,
): Promise<ReadonlySet<string>> {
	await loadAccepted();
	if (header !== null) {
		const hints = parseAcceptCH(header);
		if (hints !== null) {
			if (hints.length) setCapped(accepted, origin, hints, MAX_ACCEPTED);
			else accepted.delete(origin);
			const db = await openStore();
			try {
				if (hints.length) await db?.put('accepted', hints, origin);
				else await db?.delete('accepted', origin);
			} catch (error) {
				// kept for this worker's life only
			}
		}
	}
	const list = accepted.get(origin);
	return list ? new Set(list) : EMPTY_HINT_SET;
}

/**
 * The document a navigation creates, recorded once its response is in:
 * its own Permissions-Policy, under what its parent (for a frame, the main
 * frame) allows it, and the hints it may send
 */
export function recordDocument(
	routed: string,
	clientId: string | undefined,
	init: {
		origin: string;
		top: string;
		topLevel: boolean;
		enabled: ReadonlySet<string>;
		permissionsPolicy: string | null;
		/** the parent document, when the worker knows it (a frame's) */
		parent: HintsDocument | null;
		/** a frame element's allow attribute, when its parent said */
		allow?: string;
	},
): HintsDocument {
	const declared = parsePermissionsPolicy(init.permissionsPolicy);
	// a frame inherits what its parent's policy allows its origin (the
	// parent's delegate-ch included), unless its element's allow attribute
	// names the feature: then the attribute decides (Chrome lets an
	// iframe's allow delegate a hint its parent's policy keeps to itself,
	// measured)
	const disabled = new Set<string>();
	const parent = init.parent;
	const parentOrigin = parent?.origin ?? init.top;
	const container = parseAllowAttribute(init.allow ?? '', init.origin);
	if (!init.topLevel)
		for (let i = 0; i < UNIQUE_HINT_FEATURES.length; i++) {
			const feature = UNIQUE_HINT_FEATURES[i];
			const named = container.get(feature);
			const allowed = named
				? allowlistMatches(named, init.origin, parentOrigin)
				: parent
					? policyAllows(parent.policy, feature, init.origin)
					: isEnabledForAll(feature) || init.origin === init.top;
			if (!allowed) disabled.add(feature);
		}
	const doc: HintsDocument = {
		origin: init.origin,
		top: init.top,
		topLevel: init.topLevel,
		enabled: new Set(init.enabled),
		policy: { self: init.origin, disabled, declared },
		delegated: new Map(),
		parentOrigin,
		features: featuresOf(
			init.origin,
			init.topLevel,
			declared,
			parent,
			parentOrigin,
			container,
		),
		allFeatures: featuresOf(
			init.origin,
			init.topLevel,
			declared,
			parent,
			parentOrigin,
			container,
			browserFeatures(),
			(doc) => doc.allFeatures,
		),
	};
	keep(`url ${withoutHash(routed)}`, doc);
	if (clientId) keep(`client ${clientId}`, doc);
	if (init.topLevel) setCapped(tops, init.origin, doc, MAX_TOPS);
	return doc;
}

/**
 * The `Permissions-Policy` a document is served to the browser with: every
 * feature the document may not use, off. The browser sees each proxied
 * document as same-origin with its parent, so a frame of another site would
 * otherwise have every `self` feature, and a page's own policy (which never
 * reaches the browser as the page sent it: its origins are not the proxy's)
 * would turn nothing off. Null when the document may use them all.
 */
export function browserPolicy(doc: HintsDocument): string | null {
	const off: string[] = [];
	for (const [feature, allowed] of doc.allFeatures)
		// `sync-xhr` is never served off: STomp's own inject makes a
		// synchronous XMLHttpRequest (the WebRTC rtcStack loader,
		// src/inject/dom/modules/WebRTC.ts), which the browser would refuse
		// along with the page's own. The real state is kept (syncXHRBlocked)
		// and the inject emulates it for the guest's requests
		// (src/inject/dom/modules/XMLHttpRequest.ts).
		if (!allowed && feature !== 'sync-xhr') off.push(`${feature}=()`);
	if (!off.length) return null;
	let policy = off[0];
	for (let i = 1; i < off.length; i++) policy += `, ${off[i]}`;
	return policy;
}

/**
 * Whether `doc`'s real permissions policy blocks a synchronous XMLHttpRequest
 * (its `sync-xhr` feature is off, as the page declared or inherited): what
 * browserPolicy no longer serves, so the inject enforces it for the guest.
 */
export function syncXHRBlocked(doc: HintsDocument): boolean {
	return doc.allFeatures.get('sync-xhr') === false;
}

/** a top-level document's static meta: its own hints, and the hints it delegates */
export function applyMeta(doc: HintsDocument, markup: string) {
	if (!doc.topLevel) return;
	const { accept, delegate } = metaHints(markup);
	for (const hint of accept) {
		doc.enabled.add(hint);
	}
	for (const [hint, origins] of delegate) {
		doc.enabled.add(hint);
		const feature = hintFeature(hint)!;
		// the delegation overrides the header's allowlist for the feature:
		// its own origin and the named ones
		const list: Allowlist = { all: false, self: true, origins };
		doc.policy.declared.set(feature, list);
		doc.delegated.set(feature, list);
	}
}

interface UAValues {
	brands: { brand: string; version: string }[];
	fullVersionList: { brand: string; version: string }[];
	mobile: boolean;
	platform: string;
	architecture: string;
	bitness: string;
	model: string;
	platformVersion: string;
	uaFullVersion: string;
	wow64: boolean;
	formFactors: string[];
}

let uaValues: Promise<UAValues | null> | null = null;

function userAgentValues(): Promise<UAValues | null> {
	uaValues ??= (async () => {
		const data = (
			navigator as Navigator & {
				userAgentData?: {
					getHighEntropyValues(hints: string[]): Promise<UAValues>;
				};
			}
		).userAgentData;
		if (!data) return null;
		try {
			return await data.getHighEntropyValues([
				'architecture',
				'bitness',
				'fullVersionList',
				'model',
				'platformVersion',
				'uaFullVersion',
				'wow64',
				'formFactors',
			]);
		} catch (error) {
			return null;
		}
	})();
	return uaValues;
}

const sfString = (value: string) => {
	if (value.indexOf('"') === -1 && value.indexOf('\\') === -1)
		return `"${value}"`;
	const len = value.length;
	let out = '"';
	let start = 0;
	for (let i = 0; i < len; i++) {
		const c = value.charCodeAt(i);
		if (c === 92 || c === 34) {
			out += value.slice(start, i) + (c === 92 ? '\\\\' : '\\"');
			start = i + 1;
		}
	}
	return start === 0 ? `"${value}"` : `${out}${value.slice(start)}"`;
};
const sfBoolean = (value: boolean) => (value ? '?1' : '?0');
const brandList = (brands: { brand: string; version: string }[]) => {
	let out = '';
	for (let i = 0; i < brands.length; i++) {
		const { brand, version } = brands[i];
		const entry = `${sfString(normalizeHeadlessBrand(brand))};v=${sfString(version)}`;
		out = i === 0 ? entry : `${out}, ${entry}`;
	}
	return out;
};

/** what a request to a document's subresource or a navigation carries */
export interface HintsContext {
	/** the request's target */
	target: URL;
	/** whether the browser would send hints to it at all (potentially trustworthy) */
	secure: boolean;
	navigation: boolean;
	topLevel: boolean;
	/** the requesting document (a subresource's), or the frame's parent (a frame's navigation) */
	doc: HintsDocument | null;
	/** the proxied top's origin, when known */
	top: string | null;
	/** the controller's address (its top-level viewport) */
	directory: string;
	/** the page's own request (fetch, XHR), whose fields of these names may be its own */
	pageRequest: boolean;
	/** a frame's navigation: its element's allow attribute, when its parent said */
	allow?: string;
}

let ownTrustworthy: boolean | undefined;

/**
 * The client hints of a request, set on `headers` (the browser's are
 * removed first); the names sent
 */
export async function applyClientHints(
	headers: Headers,
	context: HintsContext,
	identity: UserAgentIdentity | null = null,
): Promise<Set<string>> {
	// the browser's own user-agent hints: when the proxy origin is one it
	// sends hints to and it sent none, it has them turned off (a DevTools
	// user-agent override without metadata; the --user-agent switch keeps
	// them, measured), and the site gets none either; when it sent them,
	// they are the ones to send
	const browserUA = identity ? null : headers.get('sec-ch-ua');
	const browserMobile = identity ? null : headers.get('sec-ch-ua-mobile');
	const browserPlatform = identity ? null : headers.get('sec-ch-ua-platform');
	const uaOff =
		!identity &&
		browserUA === null &&
		(ownTrustworthy ??= potentiallyTrustworthy(new URL(location.href)));
	let toDelete: string[] | null = null;
	for (const name of headers.keys()) {
		if (!isHintName(name)) continue;
		// a page may name a legacy hint (DPR, ECT) on a fetch of its own,
		// which a hint the request carries replaces, as Blink's does; the
		// browser adds none of those in proxy URL space (the worker strips
		// Accept-CH from the shell, the inject a meta's content), and no page
		// can set a Sec- field
		if (context.pageRequest && !name.startsWith('sec-ch-')) continue;
		(toDelete ??= []).push(name);
	}
	if (toDelete) {
		for (const name of toDelete) headers.delete(name);
	}
	const sent = new Set<string>();
	if (!context.secure) return sent;
	const origin = context.target.origin;
	const { enabled, allows, viewport } = await requestHints(context, origin);
	const ua: UAValues | null = identity
		? {
				brands: identity.brands,
				fullVersionList: identity.fullVersionList,
				mobile: identity.mobile,
				platform: identity.uaPlatform,
				architecture: identity.architecture,
				bitness: identity.bitness,
				model: identity.model,
				platformVersion: identity.platformVersion,
				uaFullVersion: identity.fullVersion,
				wow64: identity.wow64,
				formFactors: identity.formFactors,
			}
		: await userAgentValues();
	const connection = (
		navigator as Navigator & {
			connection?: {
				rtt?: number;
				downlink?: number;
				effectiveType?: string;
				saveData?: boolean;
			};
		}
	).connection;
	const deviceMemory = (navigator as Navigator & { deviceMemory?: number })
		.deviceMemory;
	const candidates = enabled.size ? HINT_NAMES : DEFAULT_HINT_NAMES;
	for (let i = 0; i < candidates.length; i++) {
		const name = candidates[i];
		if (!isSentByDefault(name) && !enabled.has(name)) continue;
		if (!allows(hintFeature(name)!)) continue;
		if (uaOff && name.startsWith('sec-ch-ua')) continue;
		let value: string | null;
		switch (name) {
			case 'sec-ch-ua':
				value =
					browserUA !== null
						? normalizeHeadlessBrand(browserUA)
						: ua
							? brandList(ua.brands)
							: null;
				break;
			case 'sec-ch-ua-mobile':
				value = browserMobile ?? (ua ? sfBoolean(ua.mobile) : null);
				break;
			case 'sec-ch-ua-platform':
				value = browserPlatform ?? (ua ? sfString(ua.platform) : null);
				break;
			case 'sec-ch-ua-arch':
				value = ua ? sfString(ua.architecture) : null;
				break;
			case 'sec-ch-ua-bitness':
				value = ua ? sfString(ua.bitness) : null;
				break;
			case 'sec-ch-ua-model':
				value = ua ? sfString(ua.model) : null;
				break;
			case 'sec-ch-ua-platform-version':
				value = ua ? sfString(ua.platformVersion) : null;
				break;
			case 'sec-ch-ua-full-version':
				value = ua ? sfString(ua.uaFullVersion) : null;
				break;
			case 'sec-ch-ua-full-version-list':
				value = ua ? brandList(ua.fullVersionList) : null;
				break;
			case 'sec-ch-ua-wow64':
				value = ua ? sfBoolean(ua.wow64) : null;
				break;
			case 'sec-ch-ua-form-factors': {
				if (!ua) {
					value = null;
					break;
				}
				const ff = ua.formFactors;
				if (!ff || ff.length === 0) {
					value = '';
				} else if (ff.length === 1) {
					value = sfString(ff[0]);
				} else {
					let out = sfString(ff[0]);
					for (let i = 1; i < ff.length; i++) out += ', ' + sfString(ff[i]);
					value = out;
				}
				break;
			}
			case 'device-memory':
			case 'sec-ch-device-memory':
				value = deviceMemory ? String(deviceMemory) : null;
				break;
			case 'rtt':
				value =
					typeof connection?.rtt === 'number' ? String(connection.rtt) : null;
				break;
			case 'downlink':
				value =
					typeof connection?.downlink === 'number'
						? String(connection.downlink)
						: null;
				break;
			case 'ect':
				value = connection?.effectiveType ?? null;
				break;
			case 'save-data':
				value = connection?.saveData ? 'on' : null;
				break;
			case 'dpr':
			case 'sec-ch-dpr':
				value = display ? String(display.dpr) : null;
				break;
			// zero is a viewport the browser could not measure: not sent
			case 'viewport-width':
			case 'sec-ch-viewport-width':
				value = viewport?.[0] ? String(viewport[0]) : null;
				break;
			case 'sec-ch-viewport-height':
				value = viewport?.[1] ? String(viewport[1]) : null;
				break;
			case 'sec-ch-prefers-color-scheme':
				value = display?.colorScheme ?? null;
				break;
			case 'sec-ch-prefers-reduced-motion':
				value = display?.reducedMotion ?? null;
				break;
			case 'sec-ch-prefers-reduced-transparency':
				value = display?.reducedTransparency ?? null;
				break;
			// an element's rendered width: the worker cannot know it
			case 'width':
			case 'sec-ch-width':
			default:
				value = null;
				break;
		}
		if (value === null) continue;
		headers.set(name, value);
		sent.add(name);
	}
	return sent;
}

/** what is enabled and allowed for a request, and the viewport it reports */
async function requestHints(
	context: HintsContext,
	origin: string,
): Promise<{
	enabled: ReadonlySet<string>;
	allows: (feature: string) => boolean;
	viewport: [number, number] | null;
}> {
	const topViewport = topViewports.get(context.directory) ?? null;
	if (context.navigation && context.topLevel)
		// the main frame's own navigation: the origin's set, every hint allowed
		return {
			enabled: await acceptedHints(origin),
			allows: () => true,
			viewport: topViewport,
		};
	if (context.navigation) {
		// a frame: the main frame's set and policy for the frame's origin
		// (the browser process decides it), with its parent's delegate-ch
		const top = context.top;
		const main = top ? topDocument(top) : null;
		// the origin's kept set, never the main frame's meta (measured)
		let enabled: ReadonlySet<string> = top
			? await acceptedHints(top)
			: EMPTY_HINT_SET;
		let mutableEnabled: Set<string> | null = null;
		const parent = context.doc;
		const parentOrigin = parent?.origin ?? top ?? origin;
		// the frame's container policy: its element's allow attribute, and
		// its parent's delegate-ch for what the attribute does not name; a
		// feature in it is the container's to decide, and turns on its hints
		// when it names the main frame's origin
		const container = parent?.delegated?.size
			? new Map(parent.delegated)
			: new Map();
		for (const [feature, list] of parseAllowAttribute(
			context.allow ?? '',
			origin,
		))
			if (feature.startsWith('ch-')) container.set(feature, list);
		for (const [feature, list] of container)
			if (main && allowlistMatches(list, main.origin, parentOrigin))
				for (let i = 0; i < HINT_NAMES.length; i++) {
					const hint = HINT_NAMES[i];
					if (hintFeature(hint) === feature) {
						if (mutableEnabled === null) {
							mutableEnabled =
								enabled === EMPTY_HINT_SET ? new Set() : new Set(enabled);
							enabled = mutableEnabled;
						}
						mutableEnabled.add(hint);
					}
				}
		return {
			enabled,
			allows: (feature) => {
				const named = container.get(feature);
				if (named) return allowlistMatches(named, origin, parentOrigin);
				if (main) return policyAllows(main.policy, feature, origin);
				return isEnabledForAll(feature) || origin === top;
			},
			viewport: main?.viewport ?? topViewport,
		};
	}
	const doc = context.doc;
	if (!doc)
		// a client the worker knows nothing of (a worker, a document it
		// served before it restarted): the defaults only
		return {
			enabled: new Set(),
			allows: (feature) => isEnabledForAll(feature),
			viewport: null,
		};
	return {
		enabled: doc.enabled,
		allows: (feature) => policyAllows(doc.policy, feature, origin),
		viewport: doc.viewport ?? (doc.topLevel ? topViewport : null),
	};
}

/**
 * Whether a top-level navigation's answer asks for it again with hints it
 * lacked: a Critical-CH hint the origin accepts and the request did not
 * carry, which the worker can send
 */
export function criticalRetry(
	critical: string | null,
	accepted: ReadonlySet<string>,
	sent: Set<string>,
): boolean {
	if (critical === null) return false;
	const hints = parseAcceptCH(critical) ?? [];
	return hints.some((hint) => accepted.has(hint) && !sent.has(hint));
}
