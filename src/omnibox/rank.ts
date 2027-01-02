/**
 * The omnibox's ranking (SystemYA src/systemya/omni/rank.ts, after Fracital's
 * src/libs/omni/rank.ts), kept pure (no stores, no DOM) so a test can run it
 * in node (test/suites/omnibox-unit.mjs). Sources (sources.ts) turn what
 * they know into scored Suggestions with the helpers here; rankAndGroup then
 * dedupes, caps each kind, orders the groups and puts the default row ("Go
 * to ..." or "Search ... for ...") first. topPicks builds the empty box's
 * list.
 */

/**
 * What a row is: a site (history or a bookmark), an open tab, a page of the
 * host's own, the default row's search, an engine's completion, or a kind
 * of the host's (capped at three rows like a tab).
 */
export type SuggestionKind =
	'url' | 'tab' | 'page' | 'search' | 'completion' | (string & {});
/** A group's header: a kind, or one of the empty-box sections. */
export type GroupKey = SuggestionKind | 'default' | 'jump' | 'top';

export interface Suggestion {
	kind: SuggestionKind;
	/** Stable ("url:<canonical>", "tab:<id>", "completion:<text>"); unique among the rows. */
	id: string;
	/** A data value: the site's title, the completion's text. */
	title: string;
	/** A data value: the host, the about: address. */
	subtitle?: string;
	/** A favicon or artwork URL, a thumbnail data URI, or an icon node. */
	icon?: string | Node;
	/** Where picking it goes; absent for rows that act instead (switch to a tab). */
	url?: string;
	displayUrl?: string;
	run?: () => void;
	score: number;
	/** What Tab puts in the box; defaults to url, then title. */
	fill?: string;
	/** Shift+Delete on the highlighted row calls it (a history row forgets its page), and the box ranks again. */
	forget?: () => void;
}

export interface SuggestionGroup {
	key: GroupKey;
	rows: Suggestion[];
}

export interface Ranked {
	groups: SuggestionGroup[];
	/** Every row in display order (the default row first), for keyboard navigation. */
	rows: Suggestion[];
}

/** Rows per kind when there's a query; a host's own kind gets DEFAULT_CAP. */
const CAPS: Record<string, number> = {
	tab: 3,
	url: 4,
	page: 2,
	completion: 4,
	search: 0,
};
const DEFAULT_CAP = 3;
/** Rows after the default row. */
const MAX_ROWS = 10;
const MAX_PICKS = 8;

const PAST_ASCII_RE = /[\u0080-\uffff]/;
const DIAC_RE = /[\u0300-\u036f]/g;
const WS_RUN_RE = /\s+/g;

const FOLD_CACHE_MAX = 256;
const foldCache = new Map<string, string>();

/** Lowercase, unaccented, single-spaced, without a web address's scheme, "www." and trailing slash. */
export const fold = (s: string): string => {
	const cacheable = s.length <= 256;
	if (cacheable) {
		const cached = foldCache.get(s);
		if (cached !== undefined) return cached;
	}
	let out = PAST_ASCII_RE.test(s)
		? s.normalize('NFKD').replace(DIAC_RE, '')
		: s;
	out = out.toLowerCase().trim();
	if (out.startsWith('https://')) {
		out = out.slice(out.startsWith('www.', 8) ? 12 : 8);
	} else if (out.startsWith('http://')) {
		out = out.slice(out.startsWith('www.', 7) ? 11 : 7);
	}
	let end = out.length;
	while (end > 0 && out.charCodeAt(end - 1) === 47) end--;
	if (end !== out.length) out = out.slice(0, end);
	if (
		out.includes('  ') ||
		out.includes('\t') ||
		out.includes('\n') ||
		out.includes('\r')
	) {
		out = out.replace(WS_RUN_RE, ' ');
	}
	const result = out;
	if (cacheable) {
		if (foldCache.size >= FOLD_CACHE_MAX) {
			foldCache.delete(foldCache.keys().next().value!);
		}
		foldCache.set(s, result);
	}
	return result;
};

const tierOf = (word: string, text: string): number => {
	if (text === word) return 1;
	if (text.startsWith(word)) return 0.85;
	let pos = text.indexOf(word);
	if (pos === -1) return 0;
	while (pos !== -1) {
		if (pos === 0) return 0.7;
		const prev = text.charCodeAt(pos - 1);
		if (
			prev <= 32 ||
			prev === 46 ||
			prev === 47 ||
			prev === 58 ||
			prev === 95 ||
			prev === 45 ||
			prev === 63 ||
			prev === 61 ||
			prev === 38 ||
			prev === 35
		) {
			return 0.7;
		}
		pos = text.indexOf(word, pos + 1);
	}
	return 0.5;
};

function scoreFolded(fq: string, words: string[] | null, text: string): number {
	const ft = fold(text);
	if (!ft) return 0;
	if (words === null || words.length === 1) return tierOf(fq, ft);
	let total = 0;
	for (const w of words) {
		const t = tierOf(w, ft);
		if (!t) return 0;
		total += t;
	}
	return total / words.length;
}

const splitSpaces = (s: string, first: number): string[] => {
	const out: string[] = [s.slice(0, first)];
	let start = first + 1;
	for (;;) {
		const next = s.indexOf(' ', start);
		if (next === -1) {
			out.push(s.slice(start));
			return out;
		}
		out.push(s.slice(start, next));
		start = next + 1;
	}
};

/** How well `text` matches the typed `q`: exact 1, prefix 0.85, word prefix 0.7, substring 0.5, else 0. Every word of a multi-word query must hit. */
export function matchScore(q: string, text: string): number {
	const fq = fold(q);
	if (!fq) return 0;
	const sp = fq.indexOf(' ');
	return scoreFolded(fq, sp === -1 ? null : splitSpaces(fq, sp), text);
}

const stripWww = (host: string): string =>
	host.startsWith('www.') ? host.slice(4) : host;

const stripTrailingSlashes = (path: string): string => {
	let end = path.length;
	while (end > 0 && path.charCodeAt(end - 1) === 47) end--;
	return end === path.length ? path : path.slice(0, end);
};

export const hostOf = (url: string) => {
	const len = url.length;
	let start = 0;
	if (url.startsWith('https://')) start = 8;
	else if (url.startsWith('http://')) start = 7;
	if (start > 0) {
		let lastDot = -1;
		let i = start;
		let ok = true;
		while (i < len) {
			const c = url.charCodeAt(i);
			if (c === 47 || c === 63 || c === 35) break; // / ? #
			if (c === 46) {
				if (i === start || i === lastDot + 1) {
					ok = false;
					break;
				}
				lastDot = i;
			} else if (!(
				(c >= 97 && c <= 122) || // a-z
				(c >= 48 && c <= 57) || // 0-9
				c === 45 // -
			)) {
				ok = false;
				break;
			}
			i++;
		}
		if (ok && i > start && lastDot !== i - 1) {
			const lastLabelStart = lastDot === -1 ? start : lastDot + 1;
			const lc = url.charCodeAt(lastLabelStart);
			if (lc < 48 || lc > 57) return stripWww(url.slice(start, i));
		}
	}
	if (url.indexOf(':') === -1) return url;
	try {
		return stripWww(new URL(url).hostname);
	} catch {
		return url;
	}
};

const canonicalAscii = (url: string): string | null => {
	const len = url.length;
	let proto: string;
	let authStart: number;
	const c0 = url.charCodeAt(0) | 32;
	if (
		c0 === 104 &&
		(url.charCodeAt(1) | 32) === 116 &&
		(url.charCodeAt(2) | 32) === 116 &&
		(url.charCodeAt(3) | 32) === 112
	) {
		if (
			(url.charCodeAt(4) | 32) === 115 &&
			url.charCodeAt(5) === 58 &&
			url.charCodeAt(6) === 47 &&
			url.charCodeAt(7) === 47
		) {
			proto = 'https://';
			authStart = 8;
		} else if (
			url.charCodeAt(4) === 58 &&
			url.charCodeAt(5) === 47 &&
			url.charCodeAt(6) === 47
		) {
			proto = 'http://';
			authStart = 7;
		} else {
			return null;
		}
	} else {
		return null;
	}
	if (authStart >= len) return null;
	let pathStart = -1;
	let searchStart = -1;
	let hashStart = -1;
	let hasUpper = false;
	for (let i = 0; i < authStart - 3; i++) {
		const ch = url.charCodeAt(i);
		if (ch >= 65 && ch <= 90) {
			hasUpper = true;
			break;
		}
	}
	let hostUpper = false;
	let lastHostDot = -1;
	for (let i = authStart; i < len; i++) {
		const ch = url.charCodeAt(i);
		if (ch <= 32 || ch >= 127 || ch === 92 || ch === 37) return null;
		if (ch >= 65 && ch <= 90) {
			hasUpper = true;
			if (pathStart === -1 && searchStart === -1 && hashStart === -1)
				hostUpper = true;
		}
		if (pathStart === -1 && searchStart === -1 && hashStart === -1) {
			if (ch === 58 || ch === 64 || ch === 91) return null;
			if (ch === 46) lastHostDot = i;
			else if (ch === 47) pathStart = i;
			else if (ch === 63) searchStart = i;
			else if (ch === 35) hashStart = i;
		} else if (searchStart === -1 && hashStart === -1) {
			if (ch === 63) searchStart = i;
			else if (ch === 35) hashStart = i;
			else if (ch === 46 && url.charCodeAt(i - 1) === 47) {
				const n1 = i + 1 < len ? url.charCodeAt(i + 1) : -1;
				if (n1 === -1 || n1 === 47 || n1 === 63 || n1 === 35) return null;
				if (n1 === 46) {
					const n2 = i + 2 < len ? url.charCodeAt(i + 2) : -1;
					if (n2 === -1 || n2 === 47 || n2 === 63 || n2 === 35) return null;
				}
			}
		} else if (hashStart === -1) {
			if (ch === 35) hashStart = i;
		}
	}
	const authEnd =
		pathStart !== -1
			? pathStart
			: searchStart !== -1
				? searchStart
				: hashStart !== -1
					? hashStart
					: len;
	if (authEnd === authStart) return null;
	// Avoid trailing dot / IPv4 oddities differing from WHATWG URL serialization
	if (url.charCodeAt(authEnd - 1) === 46) return null;
	const lastLabelStart = lastHostDot === -1 ? authStart : lastHostDot + 1;
	const lastLabelFirst = url.charCodeAt(lastLabelStart);
	if (lastLabelFirst >= 48 && lastLabelFirst <= 57) return null;
	const rawHost = url.slice(authStart, authEnd);
	const hostLower = hostUpper ? rawHost.toLowerCase() : rawHost;
	const host = stripWww(hostLower);
	const pathEnd =
		searchStart !== -1 ? searchStart : hashStart !== -1 ? hashStart : len;
	const rawPath = pathStart !== -1 ? url.slice(pathStart, pathEnd) : '';
	const path = stripTrailingSlashes(rawPath);
	const searchEnd = hashStart !== -1 ? hashStart : len;
	const rawSearch = searchStart !== -1 ? url.slice(searchStart, searchEnd) : '';
	const search = rawSearch.length === 1 ? '' : rawSearch;
	if (
		!hasUpper &&
		host.length === rawHost.length &&
		path.length === rawPath.length &&
		hashStart === -1 &&
		rawSearch.length !== 1
	)
		return url;
	const out = `${proto}${host}${path}${search}`;
	return hasUpper ? out.toLowerCase() : out;
};

/** The same page under one key: scheme, host (without "www."), path and query, without the hash or a trailing slash. */
export const canonicalUrl = (url: string) => {
	const fast = canonicalAscii(url);
	if (fast !== null) return fast;
	if (url.indexOf(':') === -1) return fold(url);
	try {
		const u = new URL(url);
		return `${u.protocol}//${stripWww(u.host)}${stripTrailingSlashes(u.pathname)}${u.search}`.toLowerCase();
	} catch {
		return fold(url);
	}
};

let lastUrlMatchQ: string | null = null;
let lastUrlMatchFq = '';
let lastUrlMatchWords: string[] | null = null;

/** The best of matching the site's name ("youtube"), its host, the whole address and the title. */
export const urlMatch = (q: string, url: string, title?: string) => {
	let fq: string;
	let words: string[] | null;
	if (q === lastUrlMatchQ) {
		fq = lastUrlMatchFq;
		words = lastUrlMatchWords;
	} else {
		fq = fold(q);
		const sp = fq.indexOf(' ');
		words = sp === -1 ? null : splitSpaces(fq, sp);
		lastUrlMatchQ = q;
		lastUrlMatchFq = fq;
		lastUrlMatchWords = words;
	}
	if (!fq) return 0;
	const host = hostOf(url);
	const dot = host.lastIndexOf('.');
	const baseHost =
		dot === -1 || dot === host.length - 1 ? host : host.slice(0, dot);
	let best = scoreFolded(fq, words, baseHost);
	if (best === 1) return 1;
	const sHost = scoreFolded(fq, words, host);
	if (sHost === 1) return 1;
	if (sHost > best) best = sHost;
	const sUrl = scoreFolded(fq, words, url);
	if (sUrl === 1) return 1;
	if (sUrl > best) best = sUrl;
	if (title) {
		const sTitle = scoreFolded(fq, words, title);
		if (sTitle > best) best = sTitle;
	}
	return best;
};

const HOUR = 3_600_000;
/** What one visit is worth by its age (Firefox's frecency buckets). */
export const recencyWeight = (ageMs: number) =>
	ageMs < 4 * HOUR
		? 1
		: ageMs < 24 * HOUR
			? 0.7
			: ageMs < 7 * 24 * HOUR
				? 0.5
				: ageMs < 30 * 24 * HOUR
					? 0.3
					: 0.1;
/** 0..1 from a frecency sum; three recent visits are about 0.5. */
export const saturate = (frecency: number) => frecency / (frecency + 3);
/** A site's score from how well it matches and how often it's visited lately. */
export const scoreUrl = (match: number, frecency: number) =>
	match * (0.6 + 0.4 * saturate(frecency));

export interface HistoryEntry {
	url: string;
	title: string;
	icon?: string;
	at: number;
}
export interface FrecentSite {
	url: string;
	canonical: string;
	title: string;
	icon?: string;
	frecency: number;
	lastAt: number;
	visits: number;
}

export function isWebUrl(url: string): boolean {
	const len = url.length;
	if (len < 7) return false;
	if (
		(url.charCodeAt(0) | 32) !== 104 ||
		(url.charCodeAt(1) | 32) !== 116 ||
		(url.charCodeAt(2) | 32) !== 116 ||
		(url.charCodeAt(3) | 32) !== 112
	)
		return false;
	let i = 4;
	if ((url.charCodeAt(i) | 32) === 115) i++;
	return (
		len >= i + 3 &&
		url.charCodeAt(i) === 58 &&
		url.charCodeAt(i + 1) === 47 &&
		url.charCodeAt(i + 2) === 47
	);
}

/** History grouped by page, most frecent first. */
export function frecentSites(
	visits: HistoryEntry[],
	now = Date.now(),
): FrecentSite[] {
	const byPage = new Map<string, FrecentSite>();
	for (const v of visits) {
		if (!isWebUrl(v.url)) continue;
		const canonical = canonicalUrl(v.url);
		const w = recencyWeight(Math.max(0, now - v.at));
		const site = byPage.get(canonical);
		if (site) {
			site.frecency += w;
			site.visits += 1;
			if (v.at > site.lastAt) {
				site.lastAt = v.at;
				site.url = v.url;
				if (v.title) site.title = v.title;
				if (v.icon) site.icon = v.icon;
			}
		} else
			byPage.set(canonical, {
				url: v.url,
				canonical,
				title: v.title || hostOf(v.url),
				icon: v.icon,
				frecency: w,
				lastAt: v.at,
				visits: 1,
			});
	}
	const pageCount = byPage.size;
	if (pageCount === 0) return [];
	if (pageCount === 1) return [byPage.values().next().value!];
	const pages: FrecentSite[] = new Array(pageCount);
	let pi = 0;
	let sorted = true;
	for (const site of byPage.values()) {
		if (pi > 0) {
			const prev = pages[pi - 1];
			if (
				site.frecency > prev.frecency ||
				(site.frecency === prev.frecency && site.lastAt > prev.lastAt)
			) {
				sorted = false;
			}
		}
		pages[pi++] = site;
	}
	if (!sorted) {
		pages.sort((a, b) => b.frecency - a.frecency || b.lastAt - a.lastAt);
	}
	return pages;
}

export interface RankOptions {
	/** The typed text reads as an address, not a search: its URL (SearchBuilder's rules, box.ts) is no results page of the engine. */
	urlLike: boolean;
	/** Where the default row goes: the address as typed, or the search engine's results. */
	defaultUrl: string;
}

/** The row that's always first: open what was typed. */
export const defaultRow = (query: string, opts: RankOptions): Suggestion => ({
	kind: opts.urlLike ? 'url' : 'search',
	id: 'default',
	title: query,
	url: opts.defaultUrl,
	displayUrl: query,
	score: 1.1,
	fill: query,
});

/** Dedupes, caps and orders candidates for a query; the default row is first, then groups by their best row. */
export function rankAndGroup(
	query: string,
	candidates: Suggestion[],
	opts: RankOptions,
): Ranked {
	const fq = fold(query);
	const aboutOnly = fq.startsWith('about:');
	let openPages: Set<string> | undefined;
	const seen = new Set<string>();
	const kept: Suggestion[] = [];
	for (let i = 0; i < candidates.length; i++) {
		const c = candidates[i];
		if (c.score <= 0 || (aboutOnly && c.kind !== 'page')) continue;
		// An open tab for the page beats reopening it from history; a completion that just repeats the query says nothing.
		if (c.kind === 'completion' && fold(c.title) === fq) continue;
		if (seen.has(c.id)) continue;
		if (c.kind === 'url' && c.url) {
			if (openPages === undefined) {
				openPages = new Set<string>();
				for (let j = 0; j < candidates.length; j++) {
					const t = candidates[j];
					if (t.kind === 'tab' && t.url) openPages.add(canonicalUrl(t.url));
				}
			}
			if (openPages.size > 0 && openPages.has(canonicalUrl(c.url))) continue;
		}
		seen.add(c.id);
		kept.push(c);
	}
	if (kept.length > 1) {
		let sorted = true;
		for (let i = 1; i < kept.length; i++) {
			if (kept[i].score > kept[i - 1].score) {
				sorted = false;
				break;
			}
		}
		if (!sorted) kept.sort((a, b) => b.score - a.score);
	}
	const perKind = new Map<SuggestionKind, number>();
	const rows: Suggestion[] = [];
	for (const c of kept) {
		if (rows.length >= MAX_ROWS) break;
		const n = perKind.get(c.kind) ?? 0;
		if (n >= (CAPS[c.kind] ?? DEFAULT_CAP)) continue;
		perKind.set(c.kind, n + 1);
		rows.push(c);
	}
	const groups: SuggestionGroup[] = [
		{ key: 'default', rows: [defaultRow(query, opts)] },
	];
	const byKind = new Map<SuggestionKind, Suggestion[]>();
	for (const r of rows) {
		let bucket = byKind.get(r.kind);
		if (!bucket) {
			bucket = [];
			byKind.set(r.kind, bucket);
		}
		bucket.push(r);
	}
	// Rows arrive best first, so a group's first row is its best; Map insertion order matches score order.
	for (const [key, bucket] of byKind) {
		groups.push({ key, rows: bucket });
	}
	const flat: Suggestion[] = [];
	for (let i = 0; i < groups.length; i++) {
		const gr = groups[i].rows;
		for (let j = 0; j < gr.length; j++) flat.push(gr[j]);
	}
	return { groups, rows: flat };
}

export interface PickParts {
	/** The host's own rows to go back to (SystemYA's games and last song), shown first, three at most. */
	jump?: Suggestion[];
	/** Most recent first; sites open in a tab are left out by the caller. */
	recentSites: Suggestion[];
	/** Most frecent first. */
	topSites: Suggestion[];
	openTabs: Suggestion[];
}

/** The empty box's list: what to go back to, the sites visited most, and the other open tabs. Empty when there's nothing. */
export function topPicks(parts: PickParts): Ranked {
	const used = new Set<string>();
	const takeInto = (out: Suggestion[], list: Suggestion[], n: number) => {
		let count = 0;
		for (const s of list) {
			if (count >= n) break;
			if (used.has(s.id)) continue;
			used.add(s.id);
			out.push(s);
			count++;
		}
	};
	const take = (list: Suggestion[], n: number) => {
		const out: Suggestion[] = [];
		takeInto(out, list, n);
		return out;
	};
	const jump: Suggestion[] = [];
	if (parts.jump) takeInto(jump, parts.jump, 3);
	takeInto(jump, parts.recentSites, 2);
	const top = take(parts.topSites, 4);
	const tabs = take(parts.openTabs, 2);
	const groups: SuggestionGroup[] = [];
	let left = MAX_PICKS;
	for (const [key, list] of [
		['jump', jump],
		['top', top],
		['tab', tabs],
	] as [GroupKey, Suggestion[]][]) {
		const rows = list.slice(0, left);
		left -= rows.length;
		if (rows.length) groups.push({ key, rows });
	}
	const flat: Suggestion[] = [];
	for (let i = 0; i < groups.length; i++) {
		const gr = groups[i].rows;
		for (let j = 0; j < gr.length; j++) flat.push(gr[j]);
	}
	return { groups, rows: flat };
}
