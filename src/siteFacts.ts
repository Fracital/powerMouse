// What a document is told of its own host's site, so that it need not hold
// the public suffix list to know it. The service worker asks the list
// (src/suffix.ts) when it serves a document and writes the answers into
// the shell: for the document's host and each name above it (for
// www.example.co.uk: example.co.uk, co.uk, uk), the registrable domain and
// the public suffix as the inject asks for them. The inject keeps them by
// name (src/inject/sites.ts) and asks the list itself only about a name
// it was not told of.
//
// The answers are the list's own for exactly these names, not worked out
// from one another: under the list's wildcard and exception rules a name's
// suffix does not follow from the suffix of the name below it (city.kobe.jp
// is registrable under kobe.jp, whose own suffix is jp).

/**
 * One host's answers, as the shell carries them: the host, then for the
 * host and each name above it two spans of the host (start and end; -1
 * and -1 for null): `getDomain` and `getPublicSuffix`, both with the
 * list's private section, which is where Chrome ends a site (two
 * customers of github.io are two sites)
 */
export type SiteFacts = [host: string, ...spans: number[]];

/** the two answers for a name, in the order the spans are written */
export type SiteAnswers = [domain: string | null, publicSuffix: string | null];

/** numbers per name: a start and an end for each answer */
const SPANS = 4;

/** what answers a host's site: src/suffix.ts in the service worker */
export interface SiteLookups {
	getDomain(host: string, privateDomains?: boolean): string | null;
	getPublicSuffix(host: string, privateDomains?: boolean): string | null;
}

/** more names than any real host has; a longer one keeps its shortest */
const MAX_NAMES = 12;

/** where `host` and each name above it start in `host` */
function nameStarts(host: string): number[] {
	const starts = [0];
	for (
		let dot = host.indexOf('.');
		dot >= 0 && dot + 1 < host.length;
		dot = host.indexOf('.', dot + 1)
	)
		starts.push(dot + 1);
	if (starts.length > MAX_NAMES) {
		const out = starts.slice(starts.length - MAX_NAMES);
		out[0] = 0;
		return out;
	}
	return starts;
}

function pushSpan(
	facts: SiteFacts,
	name: string,
	start: number,
	answer: string | null,
): boolean {
	if (answer === null) {
		facts.push(-1, -1);
		return true;
	}
	const at = name.lastIndexOf(answer);
	if (at < 0) return false;
	facts.push(start + at, start + at + answer.length);
	return true;
}

/**
 * The facts of `host` as `lookups` answers them, or null when there is
 * nothing to say (no host) or an answer is not a piece of the host
 */
export function siteFacts(
	host: string,
	lookups: SiteLookups,
): SiteFacts | null {
	if (host === '') return null;
	const starts = nameStarts(host);
	const facts: SiteFacts = [host];
	for (let i = 0; i < starts.length; i++) {
		const start = starts[i];
		const name = start === 0 ? host : host.slice(start);
		if (
			!pushSpan(facts, name, start, lookups.getDomain(name, true)) ||
			!pushSpan(facts, name, start, lookups.getPublicSuffix(name, true))
		)
			return null;
	}
	return facts;
}

function readSpan(
	host: string,
	start: number,
	from: unknown,
	to: unknown,
): string | null | undefined {
	if (from === -1 && to === -1) return null;
	if (
		typeof from !== 'number' ||
		typeof to !== 'number' ||
		!Number.isInteger(from) ||
		!Number.isInteger(to) ||
		from < start ||
		to <= from ||
		to > host.length
	)
		return undefined;
	return from === 0 && to === host.length ? host : host.slice(from, to);
}

/**
 * The answers `facts` holds, by name; null for anything that is not facts
 * as siteFacts writes them (the shell's text is the service worker's, but
 * a table read wrongly would answer a site wrongly)
 */
export function readSiteFacts(
	facts: unknown,
): [name: string, answers: SiteAnswers][] | null {
	if (!Array.isArray(facts) || typeof facts[0] !== 'string' || facts[0] === '')
		return null;
	const host: string = facts[0];
	const starts = nameStarts(host);
	if (facts.length !== 1 + starts.length * SPANS) return null;
	const read: [string, SiteAnswers][] = new Array(starts.length);
	for (let i = 0, at = 1; i < starts.length; i++, at += SPANS) {
		const start = starts[i];
		const domain = readSpan(host, start, facts[at], facts[at + 1]);
		if (domain === undefined) return null;
		const suffix = readSpan(host, start, facts[at + 2], facts[at + 3]);
		if (suffix === undefined) return null;
		read[i] = [start === 0 ? host : host.slice(start), [domain, suffix]];
	}
	return read;
}
