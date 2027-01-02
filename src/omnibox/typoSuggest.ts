/**
 * Dyslexia-friendly URL & domain typo detector and suggester.
 *
 * Pure module (zero DOM dependencies) shared by:
 * - the omnibox dropdown (`src/omnibox/`, `demo/public/pm/main.js`)
 * - the ShadowFrame navigation error page (`src/vdom/ShadowFrame.ts`)
 * - unit tests (`test/vdom/typoSuggest.test.mjs`)
 */
import type { Suggestion } from './rank';

export const POPULAR_SITES: readonly string[] = [
	'krunk.io',
	'google.com',
	'youtube.com',
	'discord.com',
	'reddit.com',
	'open.spotify.com',
	'spotify.com',
	'roblox.com',
	'github.com',
	'fracit.al',
	'stomp.fracit.al',
	'twitch.tv',
	'kits4beats.com',
	'pages.eli.gift',
	'wikipedia.org',
	'x.com',
	'instagram.com',
	'tiktok.com',
	'netflix.com',
	'speedtest.net',
	'fast.com',
	'bing.com',
	'duckduckgo.com',
];

const KNOWN_TLDS = new Set([
	'com',
	'org',
	'net',
	'io',
	'tv',
	'al',
	'gift',
	'gg',
	'co',
	'uk',
	'edu',
	'gov',
	'dev',
	'app',
	'ai',
	'me',
	'us',
	'ca',
	'de',
	'fr',
	'jp',
	'xyz',
	'info',
	'biz',
	'site',
	'online',
	'store',
	'tech',
	'news',
	'live',
	'club',
	'pro',
	'sh',
	'to',
	'cc',
	'ly',
	'is',
	'it',
	'es',
	'nl',
	'se',
	'ch',
	'au',
	'nz',
	'in',
	'br',
	'mx',
	'kr',
	'ru',
	'pl',
	'cz',
	'eu',
]);

function fixTldTypo(tld: string): string | undefined {
	switch (tld) {
		case 'cmo':
		case 'ocm':
		case 'con':
		case 'cim':
		case 'xom':
		case 'vom':
		case 'cpm':
		case 'clm':
		case 'ckm':
		case 'comm':
		case 'coom':
		case 'comn':
		case 'omc':
			return 'com';
		case 'oi':
		case 'ip':
		case 'ioo':
		case 'iio':
			return 'io';
		case 'ogr':
		case 'rog':
		case 'orgg':
		case 'prg':
		case 'otg':
			return 'org';
		case 'nte':
		case 'ent':
		case 'nett':
		case 'nrt':
			return 'net';
		case 'vt':
		case 'tvv':
			return 'tv';
		case 'gfit':
		case 'giift':
			return 'gift';
		case 'la':
			return 'al';
		default:
			return undefined;
	}
}

export interface TypoSuggestion {
	/** Suggested full URL (e.g. `https://krunk.io/`). */
	url: string;
	/** Clean display hostname (e.g. `krunk.io`). */
	host: string;
	/** What kind of correction produced this suggestion. */
	reason: 'punctuation' | 'tld' | 'fuzzy';
	/** Edit distance (0 for punctuation/TLD fixes, 1-2 for fuzzy matches). */
	distance: number;
}

export interface TypoSuggestOptions {
	/** Extra URLs or hostnames from bookmarks and browsing history. */
	extraSites?: Iterable<string>;
}

/**
 * Optimal String Alignment (restricted Damerau-Levenshtein) distance.
 * Counts insertions, deletions, substitutions, and adjacent transpositions
 * (e.g. `kurnk` -> `krunk`, `gogole` -> `google`) each as cost 1.
 */
let dlRow0 = new Int32Array(64);
let dlRow1 = new Int32Array(64);
let dlRow2 = new Int32Array(64);

export function damerauLevenshtein(a: string, b: string): number {
	const la = a.length;
	const lb = b.length;
	if (a === b) return 0;
	if (la === 0) return lb;
	if (lb === 0) return la;

	const need = lb + 1;
	if (need > dlRow0.length) {
		const cap = Math.max(need, dlRow0.length * 2);
		dlRow0 = new Int32Array(cap);
		dlRow1 = new Int32Array(cap);
		dlRow2 = new Int32Array(cap);
	}
	let prevPrev = dlRow0;
	let prev = dlRow1;
	let curr = dlRow2;

	for (let j = 0; j <= lb; j++) prev[j] = j;

	for (let i = 1; i <= la; i++) {
		curr[0] = i;
		const ca = a.charCodeAt(i - 1);
		for (let j = 1; j <= lb; j++) {
			const cb = b.charCodeAt(j - 1);
			const cost = ca === cb ? 0 : 1;
			let d = prev[j] + 1;
			const ins = curr[j - 1] + 1;
			if (ins < d) d = ins;
			const sub = prev[j - 1] + cost;
			if (sub < d) d = sub;
			if (
				i > 1 &&
				j > 1 &&
				ca === b.charCodeAt(j - 2) &&
				a.charCodeAt(i - 2) === cb
			) {
				const trans = prevPrev[j - 2] + 1;
				if (trans < d) d = trans;
			}
			curr[j] = d;
		}
		const tmp = prevPrev;
		prevPrev = prev;
		prev = curr;
		curr = tmp;
	}
	return prev[lb];
}

const HOST_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;

function isHttpOrHttps(s: string): boolean {
	if (s.length < 7 || s.charCodeAt(0) !== 104) return false;
	if (
		s.charCodeAt(1) !== 116 ||
		s.charCodeAt(2) !== 116 ||
		s.charCodeAt(3) !== 112
	)
		return false;
	const c4 = s.charCodeAt(4);
	if (c4 === 115) {
		return (
			s.length >= 8 &&
			s.charCodeAt(5) === 58 &&
			s.charCodeAt(6) === 47 &&
			s.charCodeAt(7) === 47
		);
	}
	return c4 === 58 && s.charCodeAt(5) === 47 && s.charCodeAt(6) === 47;
}

function extractHostFromCandidate(entry: string): string | null {
	const trimmed = entry.trim().toLowerCase();
	if (!trimmed) return null;
	if (isHttpOrHttps(trimmed)) {
		const authStart = trimmed.charCodeAt(4) === 115 ? 8 : 7;
		const len = trimmed.length;
		let authEnd = len;
		let lastDot = -1;
		let fastOk = true;
		for (let i = authStart; i < len; i++) {
			const c = trimmed.charCodeAt(i);
			if (c === 47 || c === 63 || c === 35) {
				authEnd = i;
				break;
			}
			if (
				c <= 32 ||
				c >= 127 ||
				c === 58 ||
				c === 64 ||
				c === 91 ||
				c === 92 ||
				c === 37
			) {
				fastOk = false;
				break;
			}
			if (c === 46) {
				if (i === authStart || i === lastDot + 1) {
					fastOk = false;
					break;
				}
				lastDot = i;
			}
		}
		if (
			fastOk &&
			authEnd > authStart &&
			trimmed.charCodeAt(authEnd - 1) !== 46
		) {
			const lastLabelStart = lastDot === -1 ? authStart : lastDot + 1;
			const lc = trimmed.charCodeAt(lastLabelStart);
			if (lc < 48 || lc > 57) {
				const h = trimmed.slice(authStart, authEnd);
				return h.startsWith('www.') ? h.slice(4) : h;
			}
		}
		try {
			const h = new URL(trimmed).hostname;
			return h.startsWith('www.') ? h.slice(4) : h;
		} catch {
			return null;
		}
	}
	let splitAt = trimmed.length;
	for (let i = 0; i < splitAt; i++) {
		const c = trimmed.charCodeAt(i);
		if (c === 47 || c === 63 || c === 35) {
			splitAt = i;
			break;
		}
	}
	const start =
		splitAt >= 4 &&
		trimmed.charCodeAt(0) === 119 &&
		trimmed.charCodeAt(1) === 119 &&
		trimmed.charCodeAt(2) === 119 &&
		trimmed.charCodeAt(3) === 46
			? 4
			: 0;
	const host =
		start === 0 && splitAt === trimmed.length
			? trimmed
			: trimmed.slice(start, splitAt);
	return HOST_RE.test(host) ? host : null;
}

function splitInput(raw: string): {
	scheme: string;
	rawHost: string;
	port: string;
	suffix: string;
	hadScheme: boolean;
} | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;

	// Normalize common scheme typos like `htps://`, `https;//`, `https:/`
	let rest = trimmed;
	let scheme = 'https:';
	let hadScheme = false;
	const rl = rest.length;
	const schemeMatch =
		rl >= 5 &&
		(rest.charCodeAt(3) === 58 ||
			rest.charCodeAt(3) === 59 ||
			rest.charCodeAt(4) === 58 ||
			rest.charCodeAt(4) === 59 ||
			(rl > 5 && (rest.charCodeAt(5) === 58 || rest.charCodeAt(5) === 59)))
			? rest.match(/^(h?t?t?p?s?)[:;][/\\]{1,2}(.+)$/i)
			: null;
	let isHttpTypo = false;
	if (schemeMatch) {
		const s = schemeMatch[1];
		const sLen = s.length;
		if (sLen >= 3 && sLen <= 5) {
			let i = 0;
			if ((s.charCodeAt(i) | 32) === 104) i++;
			let tCount = 0;
			while (i < sLen && (s.charCodeAt(i) | 32) === 116) {
				tCount++;
				i++;
			}
			if (
				tCount >= 1 &&
				tCount <= 2 &&
				i < sLen &&
				(s.charCodeAt(i) | 32) === 112
			) {
				i++;
				if (i < sLen && (s.charCodeAt(i) | 32) === 115) i++;
				isHttpTypo = i === sLen;
			}
		}
	}
	if (schemeMatch && isHttpTypo) {
		hadScheme = true;
		scheme =
			(schemeMatch[1].charCodeAt(schemeMatch[1].length - 1) | 32) === 115
				? 'https:'
				: 'http:';
		rest = schemeMatch[2];
	}

	// Reject multi-word search queries (spaces not adjacent to punctuation)
	if (/\s/.test(rest)) {
		// Allow accidental space right after/before a dot like `krunk. io`
		if (/^[a-z0-9._,;:-]+\s*\.\s*[a-z]{2,6}(\/.*)?$/i.test(rest)) {
			rest = rest.replace(/\s*\.\s*/g, '.');
		} else {
			return null;
		}
	}

	// Split host from path/query/hash
	let slashIdx = -1;
	for (let i = 0; i < rest.length; i++) {
		const c = rest.charCodeAt(i);
		if (c === 47 || c === 63 || c === 35) {
			slashIdx = i;
			break;
		}
	}
	let rawHost = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
	let suffix = slashIdx === -1 ? '' : rest.slice(slashIdx);

	// Handle `reddit/com` or `reddit/com/r/all` where `/` was typed instead of `.`
	if (!rawHost.includes('.') && suffix.startsWith('/')) {
		const sl = suffix.length;
		let end = 1;
		const maxEnd = sl < 7 ? sl : 7;
		while (end < maxEnd) {
			const c = suffix.charCodeAt(end);
			if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) end++;
			else break;
		}
		const segLen = end - 1;
		if (
			segLen >= 2 &&
			(end === sl ||
				suffix.charCodeAt(end) === 47 ||
				suffix.charCodeAt(end) === 63 ||
				suffix.charCodeAt(end) === 35)
		) {
			const seg = suffix.slice(1, end).toLowerCase();
			if (KNOWN_TLDS.has(seg) || fixTldTypo(seg) !== undefined) {
				rawHost = `${rawHost}.${seg}`;
				suffix = end === sl ? '' : suffix.slice(end);
			}
		}
	}

	// Separate real numeric port (e.g. `:8080`) vs mistyped TLD separator (`discord:com`)
	let port = '';
	const colonIdx = rawHost.lastIndexOf(':');
	if (colonIdx > 0) {
		const afterColon = rawHost.slice(colonIdx + 1);
		if (isPortDigits(afterColon)) {
			port = `:${afterColon}`;
			rawHost = rawHost.slice(0, colonIdx);
		}
	}

	if (!rawHost) return null;
	return { scheme, rawHost, port, suffix, hadScheme };
}

function isPortDigits(s: string): boolean {
	const len = s.length;
	if (len === 0 || len > 5) return false;
	for (let i = 0; i < len; i++) {
		const c = s.charCodeAt(i);
		if (c < 48 || c > 57) return false;
	}
	return true;
}

function cleanHostname(rawHost: string): {
	host: string;
	fixedPunctuation: boolean;
	fixedTld: boolean;
} {
	const lower = rawHost.toLowerCase();
	let h = lower;
	let needsPunctFix = false;
	let prevDot = false;
	const lowerLen = lower.length;
	for (let i = 0; i < lowerLen; i++) {
		const c = lower.charCodeAt(i);
		if (c === 46) {
			if (i === 0 || i === lowerLen - 1 || prevDot) {
				needsPunctFix = true;
				break;
			}
			prevDot = true;
			continue;
		}
		prevDot = false;
		if (
			(c >= 97 && c <= 122) ||
			(c >= 48 && c <= 57) ||
			c === 45 ||
			c === 95 ||
			c >= 128
		) {
			continue;
		}
		needsPunctFix = true;
		break;
	}

	if (needsPunctFix) {
		// Strip accidental punctuation adjacent to dots first (e.g. `krunk.;io`, `google,.com`)
		h = h.replace(/\.+[,;:'"`\\]+|[,;:'"`\\]+\.+/g, '.');

		// Replace separator typos between domain labels: `,`, `;`, `:` (non-port) -> `.`
		h = h.replace(/[,;:]+/g, '.');

		// Strip other stray punctuation inside hostname (quotes, brackets, etc.)
		{
			let out = '';
			let from = 0;
			for (let i = 0; i < h.length; i++) {
				const c = h.charCodeAt(i);
				if (
					c === 33 ||
					c === 34 ||
					c === 36 ||
					c === 37 ||
					c === 38 ||
					c === 39 ||
					c === 40 ||
					c === 41 ||
					c === 42 ||
					c === 43 ||
					c === 60 ||
					c === 61 ||
					c === 62 ||
					c === 63 ||
					c === 91 ||
					c === 92 ||
					c === 93 ||
					c === 94 ||
					c === 96 ||
					c === 123 ||
					c === 124 ||
					c === 125 ||
					c === 126
				) {
					if (from < i) out += h.slice(from, i);
					from = i + 1;
				}
			}
			if (from > 0) h = `${out}${h.slice(from)}`;
		}

		// Collapse repeated dots and strip leading/trailing dots
		{
			let start = 0;
			let end = h.length;
			while (start < end && h.charCodeAt(start) === 46) start++;
			while (end > start && h.charCodeAt(end - 1) === 46) end--;
			let collapsed = '';
			let from = start;
			let inDot = false;
			for (let i = start; i < end; i++) {
				if (h.charCodeAt(i) === 46) {
					if (inDot) {
						if (from < i) collapsed += h.slice(from, i);
						from = i + 1;
					} else {
						inDot = true;
					}
				} else {
					inDot = false;
				}
			}
			h =
				from === start
					? start === 0 && end === h.length
						? h
						: h.slice(start, end)
					: `${collapsed}${h.slice(from, end)}`;
		}
	}

	const fixedPunctuation = h !== lower;

	// Fix common TLD typos on the final label
	let fixedTld = false;
	const dot = h.lastIndexOf('.');
	if (dot !== -1) {
		const last = h.slice(dot + 1);
		const replacement = fixTldTypo(last);
		if (replacement) {
			h = `${h.slice(0, dot + 1)}${replacement}`;
			fixedTld = true;
		}
	}

	return { host: h, fixedPunctuation, fixedTld };
}

function isValidHost(host: string): boolean {
	const len = host.length;
	if (!len) return false;
	let labels = 0;
	let labelLen = 0;
	let labelAllAlpha = true;
	let lastChar = 0;
	for (let i = 0; i <= len; i++) {
		const c = i < len ? host.charCodeAt(i) : 46;
		if (c === 46) {
			if (labelLen === 0 || labelLen > 63 || lastChar === 45) return false;
			labels++;
			if (i < len) {
				labelLen = 0;
				labelAllAlpha = true;
				lastChar = 0;
			}
			continue;
		}
		const isAlpha = c >= 97 && c <= 122;
		const isDigit = c >= 48 && c <= 57;
		if (labelLen === 0) {
			if (!isAlpha && !isDigit) return false;
		} else if (!isAlpha && !isDigit && c !== 45) {
			return false;
		}
		if (!isAlpha) labelAllAlpha = false;
		labelLen++;
		lastChar = c;
	}
	return labels >= 2 && labelAllAlpha && labelLen >= 2 && labelLen <= 24;
}

function buildSuggestedUrl(
	scheme: string,
	host: string,
	port: string,
	suffix: string,
): string {
	const pathPart = suffix
		? suffix.startsWith('/')
			? suffix
			: `/${suffix}`
		: '/';
	return `${scheme}//${host}${port}${pathPart}`;
}

/**
 * Given a user-typed URL or domain (or failed navigation URL), returns a
 * suggested corrected URL if a punctuation typo, TLD typo, or close fuzzy
 * match against known sites / bookmarks / history is found.
 */
function rawHostHasDot(input: string): boolean {
	const len = input.length;
	let start = 0;
	while (start < len && input.charCodeAt(start) <= 32) start++;
	if (
		start + 6 < len &&
		(input.charCodeAt(start) | 32) === 104 &&
		(input.charCodeAt(start + 1) | 32) === 116 &&
		(input.charCodeAt(start + 2) | 32) === 116 &&
		(input.charCodeAt(start + 3) | 32) === 112
	) {
		if (
			start + 7 < len &&
			(input.charCodeAt(start + 4) | 32) === 115 &&
			input.charCodeAt(start + 5) === 58 &&
			input.charCodeAt(start + 6) === 47 &&
			input.charCodeAt(start + 7) === 47
		) {
			start += 8;
		} else if (
			input.charCodeAt(start + 4) === 58 &&
			input.charCodeAt(start + 5) === 47 &&
			input.charCodeAt(start + 6) === 47
		) {
			start += 7;
		}
	}
	for (let i = start; i < len; i++) {
		const c = input.charCodeAt(i);
		if (c === 47 || c === 63 || c === 35) return false;
		if (c === 46) return true;
	}
	return false;
}

export function suggestUrlTypo(
	input: string,
	options?: TypoSuggestOptions,
): TypoSuggestion | null {
	const parsed = splitInput(input);
	if (!parsed) return null;

	const { scheme, rawHost, port, suffix } = parsed;
	const hadSlashTldFix = !rawHostHasDot(input) && rawHost.includes('.');

	const { host: cleaned, fixedPunctuation, fixedTld } = cleanHostname(rawHost);
	const bareCleaned = cleaned.startsWith('www.') ? cleaned.slice(4) : cleaned;

	// Build deduplicated candidate host list (popular + bookmarks/history)
	const candidates: string[] = [];
	const seen = new Set<string>();
	const addCandidate = (host: string | null) => {
		if (!host || seen.has(host)) return;
		seen.add(host);
		candidates.push(host);
	};
	for (const site of POPULAR_SITES) addCandidate(site);
	if (options?.extraSites) {
		for (const entry of options.extraSites) {
			addCandidate(extractHostFromCandidate(entry));
		}
	}

	const punctuationChanged = fixedPunctuation || hadSlashTldFix;

	// If cleaned host is already an exact known site:
	// only return a suggestion if we actually fixed punctuation or TLD.
	if (seen.has(bareCleaned)) {
		if (!punctuationChanged && !fixedTld) return null;
		return {
			url: buildSuggestedUrl(scheme, bareCleaned, port, suffix),
			host: bareCleaned,
			reason: punctuationChanged ? 'punctuation' : 'tld',
			distance: 0,
		};
	}

	// Fuzzy match against known sites (Damerau-Levenshtein distance <= 2)
	const cleanedDot = bareCleaned.lastIndexOf('.');
	if (cleanedDot !== -1 && bareCleaned.length >= 4) {
		const cleanedSld = bareCleaned.slice(0, cleanedDot);
		const cleanedTld = bareCleaned.slice(cleanedDot + 1);

		let bestHost: string | null = null;
		let bestDist = Infinity;

		for (const candidate of candidates) {
			if (Math.abs(candidate.length - bareCleaned.length) > 2) continue;
			const dist = damerauLevenshtein(bareCleaned, candidate);
			if (dist === 0 || dist > 2) continue;

			const candDot = candidate.lastIndexOf('.');
			const candSld = candDot === -1 ? '' : candidate.slice(0, candDot);
			const candTld = candDot === -1 ? candidate : candidate.slice(candDot + 1);

			// Avoid false positives on very short domains like `x.com`
			if (candSld.length <= 2) {
				if (dist > 1 || cleanedTld !== candTld) continue;
			} else if (candSld.length <= 4) {
				if (dist > 1) continue;
			} else if (dist === 2) {
				// For distance 2, require the TLD to match or be within distance 1
				if (damerauLevenshtein(cleanedTld, candTld) > 1) continue;
				// And ensure the SLD itself isn't completely unrelated
				if (damerauLevenshtein(cleanedSld, candSld) > 2) continue;
			}

			if (dist < bestDist) {
				bestDist = dist;
				bestHost = candidate;
			}
		}

		if (bestHost) {
			return {
				url: buildSuggestedUrl(scheme, bestHost, port, suffix),
				host: bestHost,
				reason: 'fuzzy',
				distance: bestDist,
			};
		}
	}

	// Even if not in our popular/history list, still suggest a valid cleaned host
	// when we fixed clear punctuation or TLD typos (e.g. `mysite.;io` -> `mysite.io`).
	if ((punctuationChanged || fixedTld) && isValidHost(bareCleaned)) {
		return {
			url: buildSuggestedUrl(scheme, bareCleaned, port, suffix),
			host: bareCleaned,
			reason: punctuationChanged ? 'punctuation' : 'tld',
			distance: 0,
		};
	}

	return null;
}

/**
 * Omnibox source helper: returns a high-priority `Did you mean <host>?`
 * suggestion row when the typed query looks like a mistyped URL or domain.
 */
export function typoRows(
	query: string,
	options?: TypoSuggestOptions,
): Suggestion[] {
	const trimmed = query.trim();
	if (trimmed.length < 4) return [];
	const match = suggestUrlTypo(trimmed, options);
	if (!match) return [];
	return [
		{
			kind: 'typo',
			id: `typo:${match.host}`,
			title: `Did you mean ${match.host}?`,
			subtitle: match.url,
			url: match.url,
			displayUrl: match.url,
			// Scores right under defaultRow (1.1) so it appears first in the dropdown
			score: 1.08,
			fill: match.url,
		},
	];
}
