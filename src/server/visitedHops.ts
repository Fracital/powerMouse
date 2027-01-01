// What the worker keeps between the hops of a navigation that began at a
// link route (src/visited.ts), by the URL the browser asks for next and for
// a few seconds:
//
// - at a link route the worker itself redirected to (the visited URL's own
//   site's, for Chrome's self-links, or the next URL of a site's own
//   redirect): the context the navigation began in, and the address and
//   route kind its document belongs at, which the first hop read from the
//   navigation's referrer or its document's hint;
// - at the document's address: the context, so a redirect the site answers
//   there goes on through a link route of the same context, as Chrome
//   records every URL of a redirect chain under the navigation's own key.
//
// With the site pool this is one slot's worker's memory: a navigation that
// leaves for another slot takes its hop along (SiteArrival `visited`).
import type { VisitedContext } from '../visited';

export interface VisitedHop {
	/** the context of the link (or script) that began the navigation */
	context: VisitedContext;
	/** the address of the controller the document belongs to */
	directory?: string;
	/** the nested route marker of the document's frame, false at the top level */
	nested?: string | false;
	/**
	 * How many redirects of the navigation so far were the worker's own (a
	 * link route's): the page's navigation timing counts the site's only
	 * (HOPS_MARKER)
	 */
	hops: number;
	/**
	 * A redirect of the site's own in this navigation went to another
	 * origin: natively the document's navigation timing shows no redirect
	 * then, however many there were
	 */
	crossed?: boolean;
}

const KEPT = 256;
const TTL_MS = 10000;

const hops = new Map<string, VisitedHop & { at: number }>();

const keyOf = (url: string) => {
	const hash = url.indexOf('#');
	return hash === -1 ? url : url.slice(0, hash);
};

function sweep(now: number) {
	for (const [k, entry] of hops) {
		if (now - entry.at > TTL_MS) hops.delete(k);
		else break;
	}
}

export function rememberVisitedHop(url: string, hop: VisitedHop) {
	const key = keyOf(url);
	const now = performance.now();
	if (hops.size) {
		sweep(now);
		hops.delete(key);
		if (hops.size >= KEPT) {
			let drop = Math.max(1, KEPT >> 3);
			for (const old of hops.keys()) {
				hops.delete(old);
				if (--drop === 0) break;
			}
		}
	}
	hops.set(key, { ...hop, at: now });
}

/**
 * The site pool: the visit a navigation another slot's worker sent here
 * makes (SiteArrival `visited.hop`), kept for `url` as if this worker's own
 * link route had begun it
 */
export function visitedArrived(url: string, visited: unknown) {
	const hop = (visited as { hop?: Partial<VisitedHop> } | undefined)?.hop;
	if (
		!hop ||
		typeof hop !== 'object' ||
		typeof hop.context?.frame !== 'string' ||
		typeof hop.context.top !== 'string' ||
		typeof hop.hops !== 'number' ||
		!Number.isInteger(hop.hops) ||
		hop.hops < 0
	)
		return;
	const entry: VisitedHop = {
		context: { frame: hop.context.frame, top: hop.context.top },
		hops: hop.hops,
	};
	if (typeof hop.directory === 'string') entry.directory = hop.directory;
	if (typeof hop.nested === 'string' || hop.nested === false)
		entry.nested = hop.nested;
	if (hop.crossed === true) entry.crossed = true;
	rememberVisitedHop(url, entry);
}

/** what the hop before a request for `url` left for it, taken */
export function takeVisitedHop(url: string): VisitedHop | null {
	if (!hops.size) return null;
	const key = keyOf(url);
	const hop = hops.get(key);
	if (!hop) return null;
	hops.delete(key);
	return performance.now() - hop.at > TTL_MS ? null : hop;
}
