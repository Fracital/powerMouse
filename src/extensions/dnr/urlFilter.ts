// urlFilter matching as Chromium's url_pattern_index does it
// (components/url_pattern_index/url_pattern.cc, fuzzy_pattern_matching.cc,
// ngram_extractor.h), on the canonical URL spec: the pattern is split on
// `*` into subpatterns, `^` matches one separator character (and the end
// of the URL when it ends the last subpattern), `|` anchors either end and
// `||` the start of a (sub-)domain of the host. Subpatterns are found
// leftmost-first, which for `*`-only globs is exact. Case-insensitive
// patterns are lowercased once and matched against the lowercased spec.

import { canonicalHttpSpan } from '../../urlShape';

export const ANCHOR_NONE = 0;
export const ANCHOR_BOUNDARY = 1;
export const ANCHOR_SUBDOMAIN = 2;
export type Anchor = 0 | 1 | 2;

const SEPARATOR = 0x5e; // ^

/** Chromium's IsSeparator: any ASCII but letters, digits, `_ - . %`; `^` is one */
export function isSeparator(code: number): boolean {
	if (code >= 0x80) return false;
	if (code >= 0x30 && code <= 0x39) return false;
	const lower = code | 0x20;
	if (lower >= 0x61 && lower <= 0x7a) return false;
	return code !== 0x5f && code !== 0x2d && code !== 0x2e && code !== 0x25;
}

const fuzzyEqual = (text: number, pattern: number) =>
	text === pattern || (pattern === SEPARATOR && isSeparator(text));

/** whether `sub` occurs (fuzzily) in `text` at `at` */
function fuzzyAt(text: string, at: number, sub: string): boolean {
	for (let i = 0; i < sub.length; i++)
		if (!fuzzyEqual(text.charCodeAt(at + i), sub.charCodeAt(i))) return false;
	return true;
}

const matchAt = (text: string, at: number, sub: string, fuzzy: boolean) =>
	fuzzy ? fuzzyAt(text, at, sub) : text.startsWith(sub, at);

/** the leftmost occurrence of `sub` in text[from, end), or -1 (FindFuzzy, or a plain find) */
function find(
	text: string,
	sub: string,
	fuzzy: boolean,
	from: number,
	end: number,
): number {
	if (from > end) return -1;
	if (!sub.length) return from;
	if (!fuzzy) {
		const at = text.indexOf(sub, from);
		return at < 0 || at + sub.length > end ? -1 : at;
	}
	const subLen = sub.length;
	const maxAt = end - subLen;
	const caret = sub.indexOf('^');
	if (caret > 0) {
		const prefix = sub.slice(0, caret);
		let at = text.indexOf(prefix, from);
		while (at !== -1 && at <= maxAt) {
			if (fuzzyAt(text, at, sub)) return at;
			at = text.indexOf(prefix, at + 1);
		}
		return -1;
	}
	for (let at = from; at <= maxAt; at++)
		if (fuzzyAt(text, at, sub)) return at;
	return -1;
}

/** a URL's spec and its host's place in it (GURL's parsed host component) */
export interface UrlInfo {
	spec: string;
	lower: string;
	hostBegin: number;
	hostEnd: number;
}

/**
 * Fast UrlInfo for canonical lowercase http/https URLs without allocating a URL
 * instance or running regex lowercasing; returns null when full URL parsing is required.
 */
export function fastUrlInfo(raw: string): UrlInfo | null {
	const span = canonicalHttpSpan(raw);
	if (!span) return null;
	const hostBegin = (span / 0x100000) | 0;
	const hostEnd = span & 0xfffff;
	const len = raw.length;
	if (hostEnd >= len || raw.charCodeAt(hostEnd) !== 47) return null;
	let inQuery = false;
	let hasUpper = false;
	for (let j = hostEnd; j < len; j++) {
		const c = raw.charCodeAt(j);
		if (c === 63) {
			inQuery = true;
			continue;
		}
		if (
			c <= 32 ||
			c >= 127 ||
			c === 34 ||
			c === 35 ||
			c === 37 ||
			c === 39 ||
			c === 60 ||
			c === 62 ||
			c === 92 ||
			c === 96 ||
			c === 123 ||
			c === 125
		) {
			return null;
		}
		if (c >= 65 && c <= 90) {
			hasUpper = true;
			continue;
		}
		if (!inQuery && c === 46 && raw.charCodeAt(j - 1) === 47) {
			const next = j + 1 < len ? raw.charCodeAt(j + 1) : 0;
			if (next === 0 || next === 47 || next === 63 || next === 35) return null;
			if (next === 46) {
				const after = j + 2 < len ? raw.charCodeAt(j + 2) : 0;
				if (after === 0 || after === 47 || after === 63 || after === 35) {
					return null;
				}
			}
		}
	}
	return {
		spec: raw,
		lower: hasUpper ? raw.toLowerCase() : raw,
		hostBegin,
		hostEnd,
	};
}

export function urlInfo(url: URL): UrlInfo {
	const spec = url.href;
	let hostBegin = 0;
	let hostEnd = 0;
	if (url.host) {
		hostBegin = spec.indexOf('//') + 2;
		if (url.username || url.password)
			hostBegin = spec.indexOf('@', hostBegin) + 1;
		hostEnd = hostBegin + url.hostname.length;
	}
	return { spec, lower: lowerAscii(spec), hostBegin, hostEnd };
}

export function lowerAscii(text: string): string {
	return text.toLowerCase();
}

function subdomainAnchored(
	text: string,
	hostBegin: number,
	hostEnd: number,
	at: number,
): boolean {
	return (
		at === hostBegin ||
		(at > hostBegin && at <= hostEnd && text.charCodeAt(at - 1) === 0x2e)
	);
}

/** FindSubdomainAnchoredSubpattern */
function findAnchored(
	text: string,
	hostBegin: number,
	hostEnd: number,
	sub: string,
	fuzzy: boolean,
): number {
	const limit = Math.min(text.length, hostEnd + sub.length);
	for (let at = hostBegin; at <= hostEnd; at++) {
		at = find(text, sub, fuzzy, at, limit);
		if (at < 0 || subdomainAnchored(text, hostBegin, hostEnd, at)) return at;
		at = text.indexOf('.', at);
		if (at < 0 || at >= hostEnd) break;
	}
	return -1;
}

/** DoesTextMatchLastSubpatternInternal, over text[begin, end) */
function lastInternal(
	left: Anchor,
	right: Anchor,
	text: string,
	begin: number,
	end: number,
	hostBegin: number,
	hostEnd: number,
	sub: string,
	fuzzy: boolean,
): boolean {
	const size = end - begin;
	if (left === ANCHOR_NONE)
		return right === ANCHOR_NONE
			? find(text, sub, fuzzy, begin, end) >= 0
			: sub.length <= size && matchAt(text, end - sub.length, sub, fuzzy);
	if (left === ANCHOR_BOUNDARY)
		return right === ANCHOR_NONE
			? sub.length <= size && matchAt(text, begin, sub, fuzzy)
			: size === sub.length && matchAt(text, begin, sub, fuzzy);
	if (hostEnd <= hostBegin) return false;
	if (right === ANCHOR_NONE)
		return findAnchored(text, hostBegin, hostEnd, sub, fuzzy) >= 0;
	return (
		size >= sub.length &&
		subdomainAnchored(text, hostBegin, hostEnd, end - sub.length) &&
		matchAt(text, end - sub.length, sub, fuzzy)
	);
}

function last(
	left: Anchor,
	right: Anchor,
	text: string,
	begin: number,
	end: number,
	hostBegin: number,
	hostEnd: number,
	sub: string,
	fuzzy: boolean,
): boolean {
	if (
		lastInternal(left, right, text, begin, end, hostBegin, hostEnd, sub, fuzzy)
	)
		return true;
	// a trailing separator also matches the end of the text
	if (
		fuzzy &&
		sub.charCodeAt(sub.length - 1) === SEPARATOR &&
		end - begin >= sub.length - 1
	) {
		const shorter = sub.slice(0, -1);
		return lastInternal(
			left,
			ANCHOR_BOUNDARY,
			text,
			begin,
			end,
			hostBegin,
			hostEnd,
			shorter,
			shorter.includes('^'),
		);
	}
	return false;
}

/** a urlFilter, parsed and prepared once (UrlFilterParser and UrlPattern) */
export interface UrlPattern {
	/** the subpatterns between the wildcards, empty ones left out */
	subs: string[];
	/** which of them hold a `^` */
	fuzzy: boolean[];
	left: Anchor;
	right: Anchor;
}

/**
 * UrlFilterParser: the anchors and the pattern between them. The pattern
 * is lowercased by the caller when it is case-insensitive. Returns the
 * pattern text too, for the n-gram index
 */
export function parseUrlFilter(filter: string): {
	pattern: string;
	left: Anchor;
	right: Anchor;
} {
	let index = 0;
	let left: Anchor = ANCHOR_NONE;
	if (filter[0] === '|') {
		index = 1;
		left = ANCHOR_BOUNDARY;
		if (filter[1] === '|') {
			index = 2;
			left = ANCHOR_SUBDOMAIN;
		}
	}
	let end = filter.length;
	let right: Anchor = ANCHOR_NONE;
	// a right anchor is a `|` that ends the filter and is not its first character
	if (end > 0 && filter[end - 1] === '|' && end - 1 >= index && end - 1 > 0) {
		end--;
		right = ANCHOR_BOUNDARY;
	}
	return { pattern: filter.slice(index, end), left, right };
}

export function preparePattern(
	pattern: string,
	left: Anchor,
	right: Anchor,
): UrlPattern {
	// "|*xyz" is "*xyz", "xyz*|" is "xyz*"
	if (pattern[0] === '*') left = ANCHOR_NONE;
	if (pattern[pattern.length - 1] === '*') right = ANCHOR_NONE;
	const subs: string[] = [];
	const fuzzy: boolean[] = [];
	for (let pos = 0; pos < pattern.length;) {
		const star = pattern.indexOf('*', pos);
		const end = star < 0 ? pattern.length : star;
		if (end > pos) {
			const sub = pattern.slice(pos, end);
			subs.push(sub);
			fuzzy.push(sub.includes('^'));
		}
		if (star < 0) break;
		pos = star + 1;
	}
	return { subs, fuzzy, left, right };
}

/** UrlPattern::MatchesUrl (IsCaseSensitiveMatch) on text, which is the spec or its lowercase */
export function matchPattern(
	pattern: UrlPattern,
	text: string,
	hostBegin: number,
	hostEnd: number,
): boolean {
	const { subs, fuzzy, left, right } = pattern;
	if (!subs.length) return left === ANCHOR_NONE || right === ANCHOR_NONE;
	if (subs.length === 1)
		return last(
			left,
			right,
			text,
			0,
			text.length,
			hostBegin,
			hostEnd,
			subs[0],
			fuzzy[0],
		);
	let begin = 0;
	let next = 0;
	if (left === ANCHOR_BOUNDARY) {
		if (!(subs[0].length <= text.length && matchAt(text, 0, subs[0], fuzzy[0])))
			return false;
		begin = subs[0].length;
		next = 1;
	} else if (left === ANCHOR_SUBDOMAIN) {
		if (hostEnd <= hostBegin) return false;
		const at = findAnchored(text, hostBegin, hostEnd, subs[0], fuzzy[0]);
		if (at < 0) return false;
		begin = at + subs[0].length;
		next = 1;
	}
	for (; next < subs.length - 1; next++) {
		const at = find(text, subs[next], fuzzy[next], begin, text.length);
		if (at < 0) return false;
		begin = at + subs[next].length;
	}
	return last(
		ANCHOR_NONE,
		right,
		text,
		begin,
		text.length,
		0,
		0,
		subs[subs.length - 1],
		fuzzy[subs.length - 1],
	);
}

/** url_pattern_index's n-gram size */
export const NGRAM_SIZE = 5;

/**
 * A five-byte n-gram as a small integer: the last four bytes in `low`, the
 * first in `high`, mixed into 30 bits (a V8 small integer, which a Map and
 * an Int32Array key cheaply; Chromium keys its table by the uint64). Two
 * n-grams sharing a hash share a bucket, which only adds candidates
 */
function ngramHash(high: number, low: number): number {
	// murmur3's finalizer, so the low bits a table indexes by are mixed
	let x = low ^ Math.imul(high + 0x100, 0x9e3779b1);
	x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
	x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
	return (x ^ (x >>> 16)) & 0x3fffffff;
}

/**
 * Every n-gram of the pattern that crosses no `*` or `^`, lowercased, hashed
 * (ngramHash), in order
 */
export function patternNgrams(pattern: string): number[] {
	const out: number[] = [];
	let run = 0;
	let low = 0;
	for (let i = 0; i < pattern.length; i++) {
		let code = pattern.charCodeAt(i);
		if (code === 0x2a || code === SEPARATOR || code >= 0x80) {
			run = 0;
			low = 0;
			continue;
		}
		if (code >= 0x41 && code <= 0x5a) code |= 0x20;
		const high = low >>> 24;
		low = (low << 8) | code;
		if (++run >= NGRAM_SIZE) out.push(ngramHash(high, low));
	}
	return out;
}

/** every n-gram of a lowercased spec, hashed, in order (the matcher's probes); returns the count */
export function textNgrams(lower: string, out: Int32Array): number {
	if (!out.length) return 0;
	const end = Math.min(lower.length, out.length + NGRAM_SIZE - 1);
	let low = 0;
	let count = 0;
	for (let i = 0; i < end; i++) {
		const high = low >>> 24;
		low = (low << 8) | (lower.charCodeAt(i) & 0xff);
		if (i >= NGRAM_SIZE - 1) out[count++] = ngramHash(high, low);
	}
	return count;
}
