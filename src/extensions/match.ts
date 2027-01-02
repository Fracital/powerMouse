// Match patterns (https://developer.chrome.com/docs/extensions/develop/concepts/match-patterns)
// and content-script globs, compiled once each. Ported from STicks
// (src/match.ts).

function isMatchScheme(s: string): boolean {
	return (
		s === 'https' ||
		s === 'http' ||
		s === 'wss' ||
		s === 'ws' ||
		s === 'ftp' ||
		s === 'file'
	);
}
const ESCAPE_RE = /[.+?^${}()|[\]\\]/g;
const ESCAPE_TEST_RE = /[.+?^${}()|[\]\\]/;
const ALL_URLS_RE = /^(https?|wss?|ftp|file):\/\//;
const GLOB_TOKEN_RE = /[.+?^${}()|[\]\\*]/g;
const GLOB_TOKEN_TEST_RE = /[.+?^${}()|[\]\\*]/;

function parseMatchPattern(pattern: string): [string, string, string] | null {
	const sep = pattern.indexOf('://');
	if (sep <= 0) return null;
	for (let i = 0; i < sep; i++) {
		const c = pattern.charCodeAt(i);
		if ((c < 97 || c > 122) && c !== 45 && !(sep === 1 && c === 42))
			return null;
	}
	const rest = sep + 3;
	const slash = pattern.indexOf('/', rest);
	if (slash === -1) return null;
	return [
		pattern.slice(0, sep),
		pattern.slice(rest, slash),
		pattern.slice(slash),
	];
}
const globToken = (c: string) =>
	c === '*' ? '.*' : c === '?' ? '.' : '\\' + c;

const escape = (text: string) =>
	ESCAPE_TEST_RE.test(text) ? text.replace(ESCAPE_RE, '\\$&') : text;

const COMPILED_CACHE_MAX = 4096;
const COMPILED_EVICT_BATCH = COMPILED_CACHE_MAX >> 3;
const GLOBS_CACHE_MAX = 1024;
const GLOBS_EVICT_BATCH = GLOBS_CACHE_MAX >> 3;

function evictOldest<K, V>(cache: Map<K, V>, count: number): void {
	let evicted = 0;
	for (const key of cache.keys()) {
		cache.delete(key);
		if (++evicted >= count) break;
	}
}

const compiled = new Map<string, RegExp | null>();

/** a match pattern as a RegExp over `scheme://host[:port]/path?query`, null for an invalid one */
export function patternToRegExp(pattern: string): RegExp | null {
	const hit = compiled.get(pattern);
	if (hit !== undefined) return hit;
	let result: RegExp | null = null;
	if (pattern === '<all_urls>') result = ALL_URLS_RE;
	else {
		const parts = parseMatchPattern(pattern);
		if (parts && (parts[0] === '*' || isMatchScheme(parts[0]))) {
			const scheme = parts[0] === '*' ? 'https?|wss?' : escape(parts[0]);
			const host = parts[1].toLowerCase();
			let hostRe: string | null;
			if (host === '') hostRe = parts[0] === 'file' ? '' : null;
			else if (host === '*') hostRe = '[^/?#]*';
			else if (host.startsWith('*.')) {
				const domain = host.slice(2);
				hostRe =
					domain && !domain.includes('*')
						? `(?:[^/?#]*\\.)?${escape(domain)}(?::\\d+)?`
						: null;
			} else if (host.includes('*')) hostRe = null;
			else hostRe = `${escape(host)}(?::\\d+)?`;
			if (hostRe !== null) {
				const rawPath = parts[2];
				let path: string;
				let star = rawPath.indexOf('*');
				if (star === -1) path = escape(rawPath);
				else {
					path = escape(rawPath.slice(0, star));
					let start = star + 1;
					while ((star = rawPath.indexOf('*', start)) !== -1) {
						path += '.*' + escape(rawPath.slice(start, star));
						start = star + 1;
					}
					path += '.*' + escape(rawPath.slice(start));
				}
				result = new RegExp(`^(?:${scheme}):\\/\\/${hostRe}${path}$`);
			}
		}
	}
	if (compiled.size >= COMPILED_CACHE_MAX)
		evictOldest(compiled, COMPILED_EVICT_BATCH);
	compiled.set(pattern, result);
	return result;
}

const SIMPLE_URL_RE =
	/^https?:\/\/(?:[a-z0-9-]+\.)*[a-z][a-z0-9-]*(?::([1-9]\d{0,4}))?\/[a-zA-Z0-9\-._~:/?[\]@!$&'()*+,;=%]*$/;

/** the URL as match patterns read it: no fragment, no credentials */
function bare(url: string): string | null {
	const hash = url.indexOf('#');
	const candidate = hash === -1 ? url : url.slice(0, hash);
	const m = SIMPLE_URL_RE.exec(candidate);
	if (m && !candidate.includes('/.')) {
		const port = m[1];
		if (!port) return candidate;
		const n = +port;
		if (n <= 65535 && n !== (candidate.charCodeAt(4) === 115 ? 443 : 80))
			return candidate;
	}
	if (!url || url.indexOf(':') === -1) return null;
	try {
		const parsed = new URL(url);
		return `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search}`;
	} catch (error) {
		return null;
	}
}

function matchesAnyBare(patterns: string[] | undefined, text: string): boolean {
	if (!patterns) return false;
	for (let i = 0; i < patterns.length; i++) {
		const re = patternToRegExp(patterns[i]);
		if (re && re.test(text)) return true;
	}
	return false;
}

export function matchesPattern(pattern: string, url: string): boolean {
	const re = patternToRegExp(pattern);
	if (!re) return false;
	const text = bare(url);
	return text !== null && re.test(text);
}

export function matchesAny(patterns: string[] | undefined, url: string) {
	if (!patterns?.length) return false;
	const text = bare(url);
	return text !== null && matchesAnyBare(patterns, text);
}

const globs = new Map<string, RegExp>();

function globToRegExp(glob: string): RegExp {
	let re = globs.get(glob);
	if (!re) {
		const body = GLOB_TOKEN_TEST_RE.test(glob)
			? glob.replace(GLOB_TOKEN_RE, globToken)
			: glob;
		re = new RegExp(`^${body}$`);
		if (globs.size >= GLOBS_CACHE_MAX) evictOldest(globs, GLOBS_EVICT_BATCH);
		globs.set(glob, re);
	}
	return re;
}

export function matchesGlobs(
	include: string[] | undefined,
	exclude: string[] | undefined,
	url: string,
): boolean {
	if (include?.length) {
		let matched = false;
		for (let i = 0; i < include.length; i++) {
			if (globToRegExp(include[i]).test(url)) {
				matched = true;
				break;
			}
		}
		if (!matched) return false;
	}
	if (exclude) {
		for (let i = 0; i < exclude.length; i++) {
			if (globToRegExp(exclude[i]).test(url)) return false;
		}
	}
	return true;
}

/** whether a content-script registration runs on this URL */
export function scriptMatches(
	registration: {
		matches?: string[];
		exclude_matches?: string[];
		include_globs?: string[];
		exclude_globs?: string[];
	},
	url: string,
): boolean {
	if (!registration.matches?.length) return false;
	const text = bare(url);
	return (
		text !== null &&
		matchesAnyBare(registration.matches, text) &&
		!matchesAnyBare(registration.exclude_matches, text) &&
		matchesGlobs(registration.include_globs, registration.exclude_globs, url)
	);
}

/** whether granted host permissions cover `url` (`<all_urls>` and match patterns) */
export function hostPermitted(granted: Iterable<string>, url: string): boolean {
	let text: string | undefined;
	for (const permission of granted) {
		if (permission !== '<all_urls>' && !permission.includes('://')) continue;
		const re = patternToRegExp(permission);
		if (!re) continue;
		if (text === undefined) {
			const b = bare(url);
			if (b === null) return false;
			text = b;
		}
		if (re.test(text)) return true;
	}
	return false;
}
