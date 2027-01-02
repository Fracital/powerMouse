// Chrome's third-party storage partitioning, as the proxy keys it. Natively
// a context's storage key is its origin and, when the top-level site is
// another site, that site too: a site framed by another shares no
// localStorage, IndexedDB, Cache Storage, OPFS, Web Locks, BroadcastChannel,
// SharedWorker or service worker registration with its own top-level pages,
// and a Partitioned cookie (CHIPS) is kept per top-level site. Every proxied
// site shares the proxy's real origin, so the proxy keys each store by a
// string of its own: the proxied origin, plus `^<top-level site>` when that
// differs (the partition). A first-party context's key is its origin alone,
// what every store was keyed by before partitioning, so nothing stored
// before is lost.

import type GenericCodec from './Codecs';
import { canonicalHttpSpan, fastCanonicalOrigin } from './urlShape';

/**
 * tldts getPublicSuffix with the private list (github.io counts): the public
 * suffix of a host, or null
 */
export type PublicSuffix = (host: string) => string | null;

function isSimpleIpv4(host: string): boolean {
	const len = host.length;
	if (len < 7 || len > 15) return false;
	let dots = 0;
	let digits = 0;
	for (let i = 0; i < len; i++) {
		const ch = host.charCodeAt(i);
		if (ch >= 48 && ch <= 57) {
			if (++digits > 3) return false;
		} else if (ch === 46) {
			if (digits === 0 || ++dots > 3) return false;
			digits = 0;
		} else {
			return false;
		}
	}
	return dots === 3 && digits > 0;
}

/**
 * The registrable domain of `host` (the public suffix and one label more),
 * or the host itself for an IP, a public suffix or a name with none
 */
export function registrableDomain(
	host: string,
	publicSuffix: PublicSuffix,
): string {
	const c = host.charCodeAt(0);
	if (c === 91 || (c >= 48 && c <= 57 && isSimpleIpv4(host))) return host;
	const suffix = publicSuffix(host);
	if (
		!suffix ||
		host.length <= suffix.length + 1 ||
		host.charCodeAt(host.length - suffix.length - 1) !== 46 ||
		!host.endsWith(suffix)
	)
		return host;
	const dot = host.lastIndexOf('.', host.length - suffix.length - 2);
	return dot === -1 ? host : host.slice(dot + 1);
}

const SIMPLE_ORIGIN = /^(https?:)\/\/([a-z0-9.-]+)(?::\d+)?$/;

/**
 * The site of `origin` as Chrome keys partitions by it: the scheme and the
 * registrable domain, without the port
 */
export function siteOf(
	origin: string | URL,
	publicSuffix: PublicSuffix,
): string {
	if (typeof origin === 'string') {
		const span = canonicalHttpSpan(origin);
		if (span) {
			const hostStart = (span / 0x100000) | 0;
			const scheme = hostStart === 8 ? 'https:' : 'http:';
			return `${scheme}//${registrableDomain(origin.slice(hostStart, span & 0xfffff), publicSuffix)}`;
		}
		const m = SIMPLE_ORIGIN.exec(origin);
		if (m) return `${m[1]}//${registrableDomain(m[2], publicSuffix)}`;
	}
	const url = typeof origin === 'string' ? new URL(origin) : origin;
	return `${url.protocol}//${registrableDomain(url.hostname, publicSuffix)}`;
}

/**
 * The partition of a context of `origin` whose top-level document is of
 * `topOrigin`: '' when the two are one site and no frame between them is of
 * another site (`crossAncestor`), else `^<top-level site>`. A site framed by
 * a frame of another site under its own top-level page (A in B in A) is
 * keyed apart from that page, as Chrome keys it (the ancestor chain bit of
 * its storage key): its key names its own site as the top-level one, which
 * no first-party key does.
 */
export function partitionOf(
	origin: string,
	topOrigin: string,
	publicSuffix: PublicSuffix,
	crossAncestor = false,
): string {
	if (crossAncestor) return `^${siteOf(topOrigin, publicSuffix)}`;
	if (origin === topOrigin) return '';
	const topSpan = canonicalHttpSpan(topOrigin);
	const ownSpan = canonicalHttpSpan(origin);
	if (topSpan && ownSpan) {
		const topHostStart = (topSpan / 0x100000) | 0;
		const ownHostStart = (ownSpan / 0x100000) | 0;
		const topHost = topOrigin.slice(topHostStart, topSpan & 0xfffff);
		if (topHostStart !== ownHostStart) {
			return `^${topHostStart === 8 ? 'https:' : 'http:'}//${registrableDomain(topHost, publicSuffix)}`;
		}
		const ownHost = origin.slice(ownHostStart, ownSpan & 0xfffff);
		if (topHost === ownHost) return '';
		const topReg = registrableDomain(topHost, publicSuffix);
		if (topReg === registrableDomain(ownHost, publicSuffix)) return '';
		return `^${topHostStart === 8 ? 'https:' : 'http:'}//${topReg}`;
	}
	const mTop = SIMPLE_ORIGIN.exec(topOrigin);
	const mOwn = SIMPLE_ORIGIN.exec(origin);
	if (mTop && mOwn) {
		if (mTop[1] === mOwn[1] && mTop[2] === mOwn[2]) return '';
		const topSite = `${mTop[1]}//${registrableDomain(mTop[2], publicSuffix)}`;
		const ownSite = `${mOwn[1]}//${registrableDomain(mOwn[2], publicSuffix)}`;
		return topSite === ownSite ? '' : `^${topSite}`;
	}
	const top = new URL(topOrigin);
	const own = new URL(origin);
	// one host and scheme is one site without asking the suffix list
	if (top.protocol === own.protocol && top.hostname === own.hostname) return '';
	const site = siteOf(top, publicSuffix);
	return site === siteOf(own, publicSuffix) ? '' : `^${site}`;
}

/**
 * The partition of a credentialless frame's documents (`<iframe
 * credentialless>`, and every frame under one): Chrome keys their storage,
 * cookies and network state by a nonce of the top-level document, so the
 * credentialless frames under one top-level document share a partition no
 * other context has, gone with that document. Its site part is the top's
 * site, then `!` and the nonce, which no site has.
 */
export function credentiallessPartition(
	topOrigin: string,
	nonce: string,
	publicSuffix: PublicSuffix,
): string {
	return `^${siteOf(topOrigin, publicSuffix)}!${nonce}`;
}

/** a cookie partition key (partitionSite) of a credentialless frame's partition */
export function ephemeralKey(key: string | undefined): boolean {
	return key !== undefined && key.includes('!');
}

/** the top-level site a partition names, or null for a first-party one */
export function partitionSite(partition: string): string | null {
	return partition.startsWith('^') ? partition.slice(1) : null;
}

/**
 * A worker's route kind names its partition (`js:worker:top:<site>`, the
 * site as the codec writes a URL): the worker reads it from its own
 * location before any of the page's script runs, and the service worker
 * from the client's route (its Partitioned cookies). A first-party worker's
 * route is as it always was. A dedicated worker of a context that is not
 * cross-origin isolated natively, in a host's page that is, says so first
 * (`js:worker:n`, src/isolation.ts): the browser may isolate it all the
 * same (WebKit and Firefox isolate every worker of an isolated page), and
 * its client then answers as a worker that is not.
 */
const WORKER_TOP = /^js:(?:worker|workerModule)(?::n)?:top:([^/]*)$/;

/** the route kind of a worker of `type` in `partition` (`unisolated`: its creator is not isolated natively) */
export function workerKind(
	type: string,
	partition: string,
	codec: GenericCodec,
	unisolated = false,
): string {
	const site = partitionSite(partition);
	return `js:${type}${unisolated ? ':n' : ''}${site === null ? '' : `:top:${codec.encode(site)}`}`;
}

/** whether a worker's route kind says its creator is not cross-origin isolated (workerKind) */
export function workerKindUnisolated(kind: string): boolean {
	return /^js:(?:worker|workerModule):n(?::top:|$)/.test(kind);
}

/** the partition a worker's route kind names, '' for none */
export function workerKindPartition(kind: string, codec: GenericCodec): string {
	const match = WORKER_TOP.exec(kind);
	if (!match) return '';
	try {
		const site = codec.decode(match[1]);
		return site ? `^${site}` : '';
	} catch (error) {
		return '';
	}
}

const NESTED = /^html(?::form)?:nested:(.*)$/;

/**
 * What the document that embeds a frame says of itself in the frame's
 * route, when the host's page is cross-origin isolated (src/isolation.ts
 * Embedder): the service worker decides by it whether the frame's document
 * loads there and whether it is isolated
 */
export interface NestedEmbedder {
	/** the embedding document's origin, when it is not the top's */
	origin?: string;
	coep: boolean;
	group: boolean;
	delegates: 'self' | 'any' | 'none';
	origins?: string[];
	/** the frame is a credentialless one (`<iframe credentialless>`) */
	credentialless?: boolean;
	/** the navigation is not the frame's first (see `b` below) */
	later?: boolean;
	/** the embedder is in the cluster a Document-Isolation-Policy of the proxy's isolates (`d`, src/isolation.ts isolationFacts) */
	apart?: boolean;
}

/**
 * A nested document's route marker: the top origin, then a path of flags:
 * `x` when a frame between the document and the top is of another site than
 * the top (its partition then names the top's site whatever its own: see
 * partitionOf), and of the document that embeds it (`embedder`) `c` when it
 * has an embedder policy, `g` when its top-level document made a
 * cross-origin isolated group, `s` or `a` when its `cross-origin-isolated`
 * permission reaches a frame of its own origin, or of any, `l` when the
 * frame is a credentialless one, and `b` when the navigation is not the
 * frame's first: the service worker answers a first one that will not be
 * isolated in an isolated embedder with a document that comes back with
 * `b` (src/server/rewrites.ts), and `d` when the embedder is in the
 * cluster a Document-Isolation-Policy of the proxy's isolates under a host
 * that is not isolated. With the site pool, a second path segment
 * `~` and the sandbox tokens the frame has (without their `allow-`, joined
 * by `.`) when it is sandboxed: a frame of another slot than its parent
 * cannot read its frame element's sandbox (DocumentClient.sandboxFlags).
 * `o`, whatever the host's page, when the top-level document sent COOP
 * `same-origin`: a frame of another origin than it opens its popups
 * without an opener (dom/openerFacts.ts opensWithoutOpener), which the frame
 * cannot ask a top of another slot. A path segment `!` and a nonce when
 * the frame is credentialless, or a frame above it is: its partition is
 * that nonce's (credentiallessPartition). The query, when
 * there is one, is the embedder's origin (empty when it is the top's) and
 * the other origins the permission reaches. Read as an origin, the marker
 * is the top origin either way, and without an embedder it is what it was
 * before there were any.
 */
const ORIGIN_PART_CACHE_MAX = 256;
const ORIGIN_PART_CACHE = new Map<string, string>();

function encodeOriginPart(origin: string): string {
	const hit = ORIGIN_PART_CACHE.get(origin);
	if (hit !== undefined) return hit;
	const encoded = encodeURIComponent(origin);
	if (origin.length <= 256) {
		if (ORIGIN_PART_CACHE.size >= ORIGIN_PART_CACHE_MAX) {
			let drop = Math.max(1, ORIGIN_PART_CACHE_MAX >> 3);
			for (const oldest of ORIGIN_PART_CACHE.keys()) {
				ORIGIN_PART_CACHE.delete(oldest);
				if (--drop === 0) break;
			}
		}
		ORIGIN_PART_CACHE.set(origin, encoded);
	}
	return encoded;
}

export function nestedMark(
	topOrigin: string,
	crossAncestor: boolean,
	embedder?: NestedEmbedder | null,
	sandbox: Iterable<string> | null = null,
	topOpenerSameOrigin = false,
	nonce: string | null = null,
): string {
	const nonced = nonce === null ? '' : `/!${nonce}`;
	let sandboxed = '';
	if (sandbox !== null) {
		const tokens: string[] = [];
		let ti = 0;
		let sorted = true;
		for (const token of sandbox) {
			const t = token.startsWith('allow-') ? token.slice(6) : token;
			if (ti > 0 && t < tokens[ti - 1]) sorted = false;
			tokens.push(t);
			ti++;
		}
		if (ti === 0) {
			sandboxed = '/~';
		} else if (ti === 1) {
			sandboxed = `/~${tokens[0]}`;
		} else {
			if (!sorted) tokens.sort();
			let joined = tokens[0];
			for (let i = 1; i < ti; i++) joined += '.' + tokens[i];
			sandboxed = `/~${joined}`;
		}
	}
	const flags =
		(crossAncestor ? 'x' : '') +
		(topOpenerSameOrigin ? 'o' : '') +
		(embedder?.coep ? 'c' : '') +
		(embedder?.group ? 'g' : '') +
		(embedder?.delegates === 'self'
			? 's'
			: embedder?.delegates === 'any'
				? 'a'
				: '') +
		(embedder?.credentialless ? 'l' : '') +
		(embedder?.later ? 'b' : '') +
		(embedder?.apart ? 'd' : '');
	const ownOrigin =
		embedder?.origin && embedder.origin !== topOrigin ? embedder.origin : '';
	const extra = embedder?.origins;
	let query = '';
	if (!extra || extra.length === 0) {
		if (ownOrigin) query = `?${encodeOriginPart(ownOrigin)}`;
	} else {
		let hasAny = ownOrigin !== '';
		if (!hasAny) {
			for (let i = 0; i < extra.length; i++) {
				if (extra[i]) {
					hasAny = true;
					break;
				}
			}
		}
		if (hasAny) {
			query = `?${encodeOriginPart(ownOrigin)}`;
			for (let i = 0; i < extra.length; i++) {
				query += `&${encodeOriginPart(extra[i])}`;
			}
		}
	}
	return flags || query || sandboxed || nonced
		? `${topOrigin}/${flags}${sandboxed}${nonced}${query}`
		: topOrigin;
}

/** a nested route's marker as nestedMark made it, or null */
export function parseNestedMark(mark: string): {
	top: string;
	crossAncestor: boolean;
	embedder: Required<NestedEmbedder>;
	topOpenerSameOrigin: boolean;
	/** the frame's sandbox tokens, null for a frame without a sandbox or a mark without them */
	sandbox: string[] | null;
	/** the credentialless partition's nonce, null for a frame that is none */
	nonce: string | null;
} | null {
	let top: string;
	let pathname: string;
	let search: string;
	const fastTop = fastCanonicalOrigin(mark);
	if (fastTop !== null) {
		top = fastTop;
		const restStart = fastTop.length;
		const len = mark.length;
		if (restStart >= len) {
			return {
				top: fastTop,
				crossAncestor: false,
				topOpenerSameOrigin: false,
				nonce: null,
				sandbox: null,
				embedder: {
					origin: fastTop,
					coep: false,
					group: false,
					delegates: 'none',
					origins: [],
					credentialless: false,
					later: false,
					apart: false,
				},
			};
		} else {
			const h = mark.indexOf('#', restStart);
			const end = h === -1 ? len : h;
			const q = mark.indexOf('?', restStart);
			if (q === -1 || q >= end) {
				pathname = restStart < end ? mark.slice(restStart, end) : '/';
				search = '';
			} else {
				pathname = restStart < q ? mark.slice(restStart, q) : '/';
				search = mark.slice(q, end);
			}
		}
	} else {
		if (mark.indexOf(':') === -1) return null;
		try {
			const url = new URL(mark);
			top = url.origin;
			pathname = url.pathname;
			search = url.search;
		} catch (error) {
			return null;
		}
	}
	let flags = '';
	let sandboxed: string | undefined;
	let nonce: string | undefined;
	if (pathname.length > 1) {
		const pathLen = pathname.length;
		let segPos = 1;
		let first = true;
		while (segPos <= pathLen) {
			const slash = pathname.indexOf('/', segPos);
			const segEnd = slash === -1 ? pathLen : slash;
			if (first) {
				flags = pathname.slice(segPos, segEnd);
				first = false;
			} else if (segPos < segEnd) {
				const lead = pathname.charCodeAt(segPos);
				if (sandboxed === undefined && lead === 126)
					sandboxed = pathname.slice(segPos, segEnd);
				else if (nonce === undefined && lead === 33)
					nonce = pathname.slice(segPos, segEnd);
			}
			if (slash === -1) break;
			segPos = slash + 1;
		}
	}
	const originOf = (text: string): string | null => {
		if (!text) return null;
		try {
			const decoded =
				text.indexOf('%') === -1 ? text : decodeURIComponent(text);
			const fast = fastCanonicalOrigin(decoded);
			if (fast !== null) return fast;
			if (decoded.indexOf(':') === -1) return null;
			const { origin } = new URL(decoded);
			return origin === 'null' ? null : origin;
		} catch (error) {
			return null;
		}
	};
	let parent = '';
	const origins: string[] = [];
	if (search.length > 1) {
		const sLen = search.length;
		let pos = 1;
		let first = true;
		while (pos <= sLen) {
			const amp = search.indexOf('&', pos);
			const end = amp === -1 ? sLen : amp;
			const item = search.slice(pos, end);
			if (first) {
				parent = item;
				first = false;
			} else if (item) {
				const orig = originOf(item);
				if (orig !== null) origins.push(orig);
			}
			if (amp === -1) break;
			pos = amp + 1;
		}
	}
	let sandbox: string[] | null = null;
	if (sandboxed !== undefined) {
		sandbox = [];
		const sbLen = sandboxed.length;
		let pos = 1;
		while (pos <= sbLen) {
			const dot = sandboxed.indexOf('.', pos);
			const end = dot === -1 ? sbLen : dot;
			if (end > pos) sandbox.push(`allow-${sandboxed.slice(pos, end)}`);
			if (dot === -1) break;
			pos = dot + 1;
		}
	}
	return {
		top,
		crossAncestor: flags.includes('x'),
		topOpenerSameOrigin: flags.includes('o'),
		nonce: nonce ? nonce.slice(1) : null,
		sandbox,
		embedder: {
			origin: originOf(parent) ?? top,
			coep: flags.includes('c'),
			group: flags.includes('g'),
			delegates: flags.includes('a')
				? 'any'
				: flags.includes('s')
					? 'self'
					: 'none',
			origins,
			credentialless: flags.includes('l'),
			later: flags.includes('b'),
			apart: flags.includes('d'),
		},
	};
}

/**
 * The partition a route kind names for a context of `origin`: a nested
 * document's (its top origin is in the kind) or a partitioned worker's; ''
 * for any other (a top-level document, a first-party worker)
 */
export function kindPartition(
	kind: string,
	origin: string,
	publicSuffix: PublicSuffix,
	codec: GenericCodec,
): string {
	const nested = NESTED.exec(kind);
	if (!nested) return workerKindPartition(kind, codec);
	let mark: ReturnType<typeof parseNestedMark>;
	try {
		mark = parseNestedMark(codec.decode(nested[1]));
	} catch (error) {
		return '';
	}
	if (!mark) return '';
	return mark.nonce
		? credentiallessPartition(mark.top, mark.nonce, publicSuffix)
		: partitionOf(origin, mark.top, publicSuffix, mark.crossAncestor);
}
