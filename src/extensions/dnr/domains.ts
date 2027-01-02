// Domain lists as Chromium matches them (url_pattern_index.cc
// GetLongestMatchingSubdomain and DoesHostMatchDomainLists, url_util.cc
// DomainIs): a list matches a host by its longest entry that is the host or
// a parent domain of it, and an excluded list wins only with a strictly
// longer entry than the longest included one. Lists are kept sorted as
// Chromium keeps them (longest first, then by code unit), which its
// binary search over the host's subdomains relies on (lists of more than
// five entries); a shorter list is walked with DomainIs, whose leading and
// trailing dot handling differs, and that difference is kept.

/** CompareDomains: longer first, then lexicographic */
export function compareDomains(a: string, b: string): number {
	if (a.length !== b.length) return a.length > b.length ? -1 : 1;
	return a < b ? -1 : a > b ? 1 : 0;
}

/** url::DomainIs */
export function domainIs(host: string, domain: string): boolean {
	if (!host.length || !domain.length) return false;
	let hostLength = host.length;
	if (
		host.charCodeAt(hostLength - 1) === 0x2e &&
		domain.charCodeAt(domain.length - 1) !== 0x2e
	)
		hostLength--;
	if (hostLength < domain.length) return false;
	const first = hostLength - domain.length;
	if (!host.startsWith(domain, first)) return false;
	return !(
		domain.charCodeAt(0) !== 0x2e &&
		hostLength > domain.length &&
		host.charCodeAt(first - 1) !== 0x2e
	);
}

/** GetLongestMatchingSubdomain over a sorted list */
export function longestMatchingSubdomain(
	host: string,
	domains: string[],
): number {
	const hLen = host.length;
	if (!hLen) return 0;
	let end = hLen;
	while (end > 1 && host.charCodeAt(end - 1) === 0x2e) end--;
	if (end !== hLen) host = host.slice(0, end);
	const dCount = domains.length;
	if (dCount <= 5) {
		for (let i = 0; i < dCount; i++)
			if (domainIs(host, domains[i])) return domains[i].length;
		return 0;
	}
	let left = 0;
	for (let position = 0; ; position++) {
		const subdomain = position === 0 ? host : host.slice(position);
		const subLen = subdomain.length;
		let right = dCount;
		while (left + 1 < right) {
			const middle = left + ((right - left) >> 1);
			const mid = domains[middle];
			const mLen = mid.length;
			if (mLen > subLen || (mLen === subLen && mid <= subdomain)) left = middle;
			else right = middle;
		}
		if (domains[left] === subdomain) return subLen;
		position = host.indexOf('.', position);
		if (position < 0) break;
	}
	return 0;
}

/** DoesHostMatchDomainLists */
export function hostMatchesLists(
	host: string,
	included: string[] | undefined,
	excluded: string[] | undefined,
): boolean {
	const longest = included ? longestMatchingSubdomain(host, included) : 1;
	if (longest && excluded)
		return longestMatchingSubdomain(host, excluded) < longest;
	return longest > 0;
}

/** a rule's domain list as Chromium indexes it (CanonicalizeDomains: lowercased, sorted) */
export function sortedDomains(domains: string[]): string[] {
	const result = new Array<string>(domains.length);
	let sorted = true;
	for (let i = 0; i < domains.length; i++) {
		const d = domains[i].toLowerCase();
		result[i] = d;
		if (i > 0 && compareDomains(d, result[i - 1]) < 0) sorted = false;
	}
	return sorted ? result : result.sort(compareDomains);
}

/**
 * The key a domain entry is filed under in the matcher's domain buckets:
 * the entry without leading and trailing dots, so that every host the
 * entry can match (by DomainIs or by the binary search) has the key as one
 * of its label suffixes (hostSuffixes)
 */
export function bucketKey(domain: string): string {
	let begin = 0;
	let end = domain.length;
	while (begin < end && domain.charCodeAt(begin) === 0x2e) begin++;
	while (end > begin && domain.charCodeAt(end - 1) === 0x2e) end--;
	return begin === 0 && end === domain.length
		? domain
		: domain.slice(begin, end);
}

const finalize = (x: number) => {
	x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
	x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
	return (x ^ (x >>> 16)) & 0x3fffffff;
};

/**
 * A domain bucket key as a small integer: FNV-1a over its characters from
 * the last to the first, so one pass over a host from its end yields the
 * key of each of its suffixes (suffixHashes)
 */
export function domainHash(domain: string): number {
	let h = 0x811c9dc5;
	for (let i = domain.length - 1; i >= 0; i--)
		h = Math.imul(h ^ domain.charCodeAt(i), 0x01000193);
	return finalize(h);
}

/** domainHash of the host and each parent domain of it (hostSuffixes' strings); returns the count */
export function suffixHashes(host: string, out: Int32Array): number {
	let end = host.length;
	while (end > 1 && host.charCodeAt(end - 1) === 0x2e) end--;
	let h = 0x811c9dc5;
	let count = 0;
	const cap = out.length;
	for (let i = end - 1; i >= 0; i--) {
		const code = host.charCodeAt(i);
		if (code === 0x2e && i + 1 < end) {
			if (count >= cap) return count;
			out[count++] = finalize(h);
		}
		h = Math.imul(h ^ code, 0x01000193);
	}
	if (end > 0 && count < cap) out[count++] = finalize(h);
	return count;
}

/** the host and each parent domain of it, longest first, trailing dots dropped */
export function hostSuffixes(host: string, out: string[]): string[] {
	out.length = 0;
	let end = host.length;
	while (end > 1 && host.charCodeAt(end - 1) === 0x2e) end--;
	if (end !== host.length) host = host.slice(0, end);
	if (!host.length) return out;
	out.push(host);
	for (let at = host.indexOf('.'); at >= 0; at = host.indexOf('.', at + 1))
		if (at + 1 < host.length) out.push(host.slice(at + 1));
	return out;
}
