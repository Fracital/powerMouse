// A proxied page's own Content-Security-Policy, as Chrome reads it and as
// the proxy hands it to the browser (docs/csp.md).
//
// The browser applies a policy to the proxy's URLs, where every proxied
// origin is one origin: a source that names hosts (`img-src
// cdn.example.com`), a network scheme (`https:`), `*` or 'self' would be
// judged against routed URLs. What the browser can judge as the page wrote
// it is everything else: the local schemes (`data:`, `blob:`,
// `filesystem:`, `mediastream:`) and 'none'. So each fetch directive of the
// page's reaches the browser as the directive it governs, with 'self' (the
// proxy origin: every routed load, and every request of the proxy's own)
// and the page's local schemes: a `data:` image, a `blob:` frame or a
// `fetch('data:,')` is refused, reported and seen by the page exactly as
// natively. The rest of each directive (its hosts) is the proxy's to
// enforce.

/** a policy: its directives as the page wrote them (first of each name) */
export interface Policy {
	/** the policy's text as the page wrote it */
	text: string;
	/** `enforce` (Content-Security-Policy) or `report` (Content-Security-Policy-Report-Only) */
	disposition: 'enforce' | 'report';
	/** where the policy came from: a response header, or a <meta> */
	source: 'header' | 'meta';
	/** directive name (lower case) to its sources */
	directives: Map<string, string[]>;
}

/**
 * The policies a worker judges its own requests by (its fetches,
 * XMLHttpRequests, EventSources, imports and workers, and the WebSockets
 * and WebTransport sessions no service worker sees), as its client is
 * handed them: its script's response's for a worker of a URL, its
 * creator's for a blob: or data: worker, natively (measured, Chrome 157).
 * Each is the page's text, its disposition and the URL 'self' means in it
 * (the creator's, for one inherited); `named` is how a violation names a
 * blob: or data: worker's URL.
 */
export interface WorkerPolicies {
	policies: [text: string, disposition: Policy['disposition'], self: string][];
	named?: 'blob' | 'data';
	/** a blob: worker's: the page's script its bootstrap imports */
	script?: string;
	/**
	 * A blob: worker's: the browser policies its realm inherits from its
	 * document (browserHeaders), whose violations are the inject's own: the
	 * worker reports its requests by the page's policies itself
	 */
	browser?: string[];
}

/** the directives a worker's requests are judged by (WorkerPolicies) */
export const WORKER_REQUEST_DIRECTIVES = [
	'connect-src',
	'script-src-elem',
	'worker-src',
];

/** whether `policy` says anything of a worker's requests (WORKER_REQUEST_DIRECTIVES, or what they fall back to) */
export const governsWorkerRequests = (policy: Policy): boolean =>
	WORKER_REQUEST_DIRECTIVES.some(
		(directive) => governing(policy, directive) !== null,
	);

const WS_RE = /[\t\n\f\r ]+/;

/**
 * The policies of a header value (comma-separated, each one a policy), or
 * of a <meta>'s content (one policy; Chrome splits it on commas too)
 */
function isAsciiWs(c: number): boolean {
	return c === 32 || (c >= 9 && c <= 13);
}

export function parsePolicies(
	value: string | null,
	disposition: Policy['disposition'],
	source: Policy['source'],
): Policy[] {
	if (!value) return [];
	const policies: Policy[] = [];
	let start = 0;
	while (start <= value.length) {
		const comma = value.indexOf(',', start);
		const text = comma === -1 ? value.slice(start) : value.slice(start, comma);
		const directives = new Map<string, string[]>();
		let dStart = 0;
		const textLen = text.length;
		while (dStart < textLen) {
			const semi = text.indexOf(';', dStart);
			const dEnd = semi === -1 ? textLen : semi;
			let i = dStart;
			let j = dEnd;
			let hasNonAscii = false;
			while (i < j && isAsciiWs(text.charCodeAt(i))) i++;
			while (j > i && isAsciiWs(text.charCodeAt(j - 1))) j--;
			if (i < j) {
				let name = '';
				const values: string[] = [];
				let pos = i;
				while (pos < j) {
					const tokStart = pos;
					while (pos < j) {
						const c = text.charCodeAt(pos);
						if (c >= 128) {
							hasNonAscii = true;
							break;
						}
						if (isAsciiWs(c)) break;
						pos++;
					}
					if (hasNonAscii) break;
					const tok = text.slice(tokStart, pos);
					if (!name) name = tok.toLowerCase();
					else values.push(tok);
					while (pos < j) {
						const c = text.charCodeAt(pos);
						if (c >= 128) {
							hasNonAscii = true;
							break;
						}
						if (!isAsciiWs(c)) break;
						pos++;
					}
					if (hasNonAscii) break;
				}
				if (hasNonAscii) {
					const tokens = text.slice(i, j).split(WS_RE);
					name = tokens[0]?.toLowerCase() ?? '';
					if (
						name &&
						!directives.has(name) &&
						!(
							source === 'meta' &&
							(name === 'frame-ancestors' ||
								name === 'report-uri' ||
								name === 'sandbox')
						)
					) {
						directives.set(name, tokens.slice(1));
					}
				} else if (
					name &&
					!directives.has(name) &&
					!(
						source === 'meta' &&
						(name === 'frame-ancestors' ||
							name === 'report-uri' ||
							name === 'sandbox')
					)
				) {
					directives.set(name, values);
				}
			}
			if (semi === -1) break;
			dStart = semi + 1;
		}
		if (directives.size)
			policies.push({ text: text.trim(), disposition, source, directives });
		if (comma === -1) break;
		start = comma + 1;
	}
	return policies;
}

/** each fetch directive, and the directives it falls back to (CSP3 §6.8.3) */
export const FALLBACK: Record<string, string[]> = {
	'script-src': ['script-src', 'default-src'],
	'style-src': ['style-src', 'default-src'],
	'script-src-elem': ['script-src-elem', 'script-src', 'default-src'],
	'script-src-attr': ['script-src-attr', 'script-src', 'default-src'],
	'style-src-elem': ['style-src-elem', 'style-src', 'default-src'],
	'style-src-attr': ['style-src-attr', 'style-src', 'default-src'],
	'worker-src': ['worker-src', 'child-src', 'script-src', 'default-src'],
	'frame-src': ['frame-src', 'child-src', 'default-src'],
	'fenced-frame-src': [
		'fenced-frame-src',
		'frame-src',
		'child-src',
		'default-src',
	],
	'connect-src': ['connect-src', 'default-src'],
	'img-src': ['img-src', 'default-src'],
	'font-src': ['font-src', 'default-src'],
	'media-src': ['media-src', 'default-src'],
	'object-src': ['object-src', 'default-src'],
	'manifest-src': ['manifest-src', 'default-src'],
};

/**
 * The directives the browser judges loads by that reach it from a page's
 * policy (see the top of this file). Scripts and styles are not among them:
 * the proxy's shell and its rewritten inline scripts would be judged too.
 */
export const BROWSER_DIRECTIVES = [
	'connect-src',
	'img-src',
	'font-src',
	'media-src',
	'object-src',
	'frame-src',
	'fenced-frame-src',
	'worker-src',
	'manifest-src',
];

/**
 * The directives whose hosts the service worker applies to a document's
 * requests (src/server/contentPolicies.ts): those the browser judges loads
 * by, but frames (a navigation the parent's inject judges, which knows the
 * frame's embedder). A request one refuses is sent on to REFUSED_URL.
 */
export const WORKER_DIRECTIVES = [
	...BROWSER_DIRECTIVES.filter((directive) => !directive.includes('frame-src')),
	// where the page's list decides by URL alone (./cspJudge.ts hostsApply)
	'script-src-elem',
	'style-src-elem',
];

/**
 * A URL the browser's copy of every page policy refuses for each of
 * BROWSER_DIRECTIVES (it allows only the proxy's origin and local schemes
 * there): where the worker sends a request the page's policy refuses, for
 * the browser to refuse and report. A port no browser connects to: nothing
 * leaves the machine even where no policy refused it after all.
 */
export const REFUSED_URL = 'https://refused.invalid:1/';

/** the directive whose sources decide `effective` in `policy`, or null when none does */
export function governing(
	policy: Policy,
	effective: string,
): { name: string; sources: string[] } | null {
	const chain = FALLBACK[effective];
	if (!chain) {
		const sources = policy.directives.get(effective);
		return sources ? { name: effective, sources } : null;
	}
	for (let i = 0; i < chain.length; i++) {
		const name = chain[i];
		const sources = policy.directives.get(name);
		if (!sources) continue;
		// a worker is no parser's script: a list with 'strict-dynamic' lets
		// every one through, whichever directive it is (measured, Chrome 157:
		// Bing Maps' blob: tile workers under its script-src)
		if (effective === 'worker-src') {
			for (let j = 0; j < sources.length; j++) {
				const source = sources[j];
				if (
					source.length === 16 &&
					(source === "'strict-dynamic'" ||
						source.toLowerCase() === "'strict-dynamic'")
				)
					return null;
			}
		}
		return { name, sources };
	}
	return null;
}

/** the directives whose loads the inject copies to blob: URLs in every document (browserSources) */
export const BLOB_COPIES = [
	'object-src',
	'font-src',
	'img-src',
	'media-src',
	'style-src',
	'script-src',
	'worker-src',
	'connect-src',
];

export const isBlobCopyDirective = (directive: string): boolean =>
	directive === 'object-src' ||
	directive === 'font-src' ||
	directive === 'img-src' ||
	directive === 'media-src' ||
	directive === 'style-src' ||
	directive === 'script-src' ||
	directive === 'worker-src' ||
	directive === 'connect-src';

/** the schemes whose URLs name no host: the browser judges their sources as written */
export const LOCAL = /^(data|blob|filesystem|mediastream):$/i;
export function isLocalScheme(value: string): boolean {
	const len = value.length;
	if (len === 0 || value.charCodeAt(len - 1) !== 58) return false;
	switch (len) {
		case 5: {
			const c0 = value.charCodeAt(0) | 32;
			if (c0 === 100) {
				return (
					(value.charCodeAt(1) | 32) === 97 &&
					(value.charCodeAt(2) | 32) === 116 &&
					(value.charCodeAt(3) | 32) === 97
				);
			}
			if (c0 === 98) {
				return (
					(value.charCodeAt(1) | 32) === 108 &&
					(value.charCodeAt(2) | 32) === 111 &&
					(value.charCodeAt(3) | 32) === 98
				);
			}
			return false;
		}
		case 11:
			return (
				value === 'filesystem:' ||
				(value.charCodeAt(10) === 58 &&
					(value.charCodeAt(0) | 32) === 102 &&
					value.toLowerCase() === 'filesystem:')
			);
		case 12:
			return (
				value === 'mediastream:' ||
				(value.charCodeAt(11) === 58 &&
					(value.charCodeAt(0) | 32) === 109 &&
					value.toLowerCase() === 'mediastream:')
			);
		default:
			return false;
	}
}
export const SCHEME = /^[a-z][a-z0-9+.-]*:$/i;
export function isScheme(value: string): boolean {
	const len = value.length;
	if (len < 2 || value.charCodeAt(len - 1) !== 58) return false;
	const c0 = value.charCodeAt(0) | 32;
	if (c0 < 97 || c0 > 122) return false;
	for (let i = 1; i < len - 1; i++) {
		const c = value.charCodeAt(i);
		if (
			(c >= 97 && c <= 122) ||
			(c >= 65 && c <= 90) ||
			(c >= 48 && c <= 57) ||
			c === 43 ||
			c === 46 ||
			c === 45
		)
			continue;
		return false;
	}
	return true;
}
export const NETWORK = /^(https?|wss?):$/i;
export function isNetworkScheme(value: string): boolean {
	const len = value.length;
	if (len < 3 || len > 6 || value.charCodeAt(len - 1) !== 58) return false;
	const c0 = value.charCodeAt(0) | 32;
	if (len === 3) {
		return c0 === 119 && (value.charCodeAt(1) | 32) === 115;
	}
	if (len === 4) {
		return (
			c0 === 119 &&
			(value.charCodeAt(1) | 32) === 115 &&
			(value.charCodeAt(2) | 32) === 115
		);
	}
	if (len === 5) {
		return (
			c0 === 104 &&
			(value.charCodeAt(1) | 32) === 116 &&
			(value.charCodeAt(2) | 32) === 116 &&
			(value.charCodeAt(3) | 32) === 112
		);
	}
	return (
		c0 === 104 &&
		(value.charCodeAt(1) | 32) === 116 &&
		(value.charCodeAt(2) | 32) === 116 &&
		(value.charCodeAt(3) | 32) === 112 &&
		(value.charCodeAt(4) | 32) === 115
	);
}

/**
 * The sources the browser gets for a fetch directive whose page sources
 * are `sources`: 'self' (every routed load is the proxy origin's, and the
 * proxy enforces their hosts) and the local schemes (and any other
 * non-network scheme) the page allows, as written
 */
export function browserSources(
	sources: string[],
	directive?: string,
): string[] {
	const kept = ["'self'"];
	// the inject's copies of the page's loads are blob: URLs (an object's,
	// which no worker sees): the browser lets them through wherever the page
	// lets any load through, and the inject refuses the page's own blob:
	// loads that its policy refuses
	const mayAddBlob = directive !== undefined && isBlobCopyDirective(directive);
	let addBlob = false;
	for (let i = 0; i < sources.length; i++) {
		const lower = sources[i].toLowerCase();
		if (mayAddBlob && !addBlob && lower !== "'none'" && !isLocalScheme(lower))
			addBlob = true;
		if (isScheme(lower) && !isNetworkScheme(lower) && !kept.includes(lower))
			kept.push(lower);
	}
	if (addBlob) {
		const at = kept.indexOf('blob:');
		if (at === -1) kept.splice(1, 0, 'blob:');
		else if (at > 1) {
			kept.splice(at, 1);
			kept.splice(1, 0, 'blob:');
		}
	}
	return kept;
}

/**
 * The directives of a document's own navigations that reach the browser
 * as the fetch directives do ('self' and the page's other schemes; no
 * fallback): a <base> and a form submission the page's policy refuses are
 * sent to a refusal URL (DocumentClient.refusalURL), or a form's redirect
 * to REFUSED_URL by the worker, which the browser refuses and reports as
 * natively (a javascript: or mailto: action, which names no host, the
 * browser judges by itself)
 */
export const NAVIGATION_DIRECTIVES = ['base-uri', 'form-action'];

/**
 * The site pool (docs/site-pool.md): the directives whose navigations the
 * worker of one slot sends on to another slot's origin, a 307 to the same
 * route there (a frame of a site another slot shows, a form submitted to
 * one). The browser judges that hop against its copy of the policy, where
 * another slot's origin is not 'self', so these directives get the pool's
 * origins too wherever the page's sources let a URL through at all: the
 * parent's inject and the worker have judged the navigation's real URL by
 * the page's policy before (a refused one goes to a refusal URL, on no
 * slot's origin), and the hop only carries an allowed one to its slot.
 */
function isSlotDirective(name: string): boolean {
	return (
		name === 'frame-src' ||
		name === 'fenced-frame-src' ||
		name === 'form-action'
	);
}

/**
 * The policy the browser applies for `policy` (its text), or null when it
 * has nothing the browser can apply. Each directive the browser judges
 * loads by is written out for itself (a page's default-src or child-src
 * would otherwise reach directives the proxy relies on), the rest are left
 * out: report-uri and report-to (the browser would post the proxy's URLs),
 * and what the proxy applies another way. `slots`: the site pool's origins
 * when the document is shown from one (SLOT_DIRECTIVES). `matches`: the
 * source matching of src/cspSources.ts, handed in so this file does not
 * import it (the document bundle has it as a deferred part).
 */
export function browserPolicy(
	policy: Policy,
	matches: SourcesMatch,
	self?: URL,
	slots: readonly string[] = [],
): string | null {
	const directives: string[] = [];
	// the pool's other slots, for a directive that lets URLs through (SLOT_DIRECTIVES)
	const withSlots = (name: string, sources: string[], browser: string[]) => {
		if (isSlotDirective(name) && namesURLs(sources))
			for (const slot of slots) if (!browser.includes(slot)) browser.push(slot);
		return browser;
	};
	for (const effective of BROWSER_DIRECTIVES) {
		const governed = governing(policy, effective);
		if (governed) {
			const srcs = withSlots(
				effective,
				governed.sources,
				browserSources(governed.sources, effective),
			);
			let srcStr = srcs.length ? srcs[0] : '';
			for (let i = 1; i < srcs.length; i++) srcStr += ' ' + srcs[i];
			directives.push(`${effective} ${srcStr}`);
		}
	}
	// The browser never enforces the page's script-src, style-src or Trusted
	// Types: every proxied document runs STomp's own inject scripts and its
	// inline bootstrap, and STomp's rewriter and hooks make code from strings
	// and write HTML and script sinks; a browser policy that governs those
	// cannot be told to spare STomp's own code from the page's (a nonce or
	// hash on the real injected element does not hold on the live proxy
	// origin, and a Trusted Types policy refuses STomp's Function and
	// outerHTML). The inject enforces the page's script, style and Trusted
	// Types against the page's code alone (docs/csp.md).
	for (const name of NAVIGATION_DIRECTIVES) {
		const sources = policy.directives.get(name);
		if (!sources) continue;
		// (one that allows nothing is the browser's as written: it refuses
		// the proxy's own URLs too, and its <base> or form with them)
		const none = sources.every(
			(source) =>
				source.length === 6 &&
				(source === "'none'" ||
					(source.charCodeAt(0) === 39 &&
						source.charCodeAt(5) === 39 &&
						(source.charCodeAt(1) === 110 || source.charCodeAt(1) === 78) &&
						(source.charCodeAt(2) === 111 || source.charCodeAt(2) === 79) &&
						(source.charCodeAt(3) === 110 || source.charCodeAt(3) === 78) &&
						(source.charCodeAt(4) === 101 || source.charCodeAt(4) === 69))),
		);
		// but for a report-only form-action, whose refusal the inject reports
		// once, as natively (src/inject/dom/modules/NavigationHint.ts): the
		// browser's copy refused the form's route three times over, and
		// reported each, so the browser gets the route's 'self' and the
		// pool's slots (an action of javascript: or mailto:, which names no
		// host, it still refuses and reports itself)
		const reportedForm =
			name === 'form-action' && policy.disposition === 'report';
		if (none && !reportedForm) {
			directives.push(`${name} 'none'`);
			continue;
		}
		const browser = withSlots(name, sources, browserSources(sources));
		if (none)
			for (const slot of slots) if (!browser.includes(slot)) browser.push(slot);
		// A page's own <base href> keeps its real URL for a moment while the
		// inject routes it to the proxy origin (src/inject/dom/modules/DOMAttributes.ts),
		// and the browser judges that transient write against base-uri. Its
		// proxied route is the proxy origin ('self'), but the transient real-origin
		// value is not, so the browser would spuriously refuse and report the
		// page's own base. Where the page's base-uri allows the document's own
		// origin, give the browser that origin as a host source too, so it
		// accepts the transient as natively it accepts the base. A refused base's
		// href is a refused.invalid refusal URL (refusalURL), which the real
		// origin never matches, so refused bases are still refused and reported.
		if (
			name === 'base-uri' &&
			self &&
			self.origin !== 'null' &&
			matches(sources, new URL(self.origin), self)
		)
			browser.push(self.origin);
		let browserStr = browser.length ? browser[0] : '';
		for (let i = 1; i < browser.length; i++) browserStr += ' ' + browser[i];
		directives.push(`${name} ${browserStr}`);
	}
	if (directives.length === 0) return null;
	let out = directives[0];
	for (let i = 1; i < directives.length; i++) out += '; ' + directives[i];
	return out;
}

/** the Trusted Types directives (browserPolicy) */
const TRUSTED_TYPES = ['require-trusted-types-for', 'trusted-types'];

/**
 * How the page's `policies` require Trusted Types of a sink: `enforce`
 * where one enforced policy does, `report` where only report-only ones
 * do, else null
 */
export function trustedTypesRequired(
	policies: Policy[],
): Policy['disposition'] | null {
	let found: Policy['disposition'] | null = null;
	for (const policy of policies)
		if (
			policy.directives
				.get('require-trusted-types-for')
				?.some(
					(source) =>
						source.length === 8 &&
						(source === "'script'" || source.toLowerCase() === "'script'"),
				)
		) {
			if (policy.disposition === 'enforce') return 'enforce';
			found = 'report';
		}
	return found;
}

/**
 * The directives the browser judges scripts and styles by, each written
 * out for itself; script-src stands for what only it decides of them
 * (eval, WebAssembly compilation), as the page wrote it
 */
export const CODE_DIRECTIVES = [
	'script-src-elem',
	'script-src-attr',
	'style-src-elem',
	'style-src-attr',
	'script-src',
];

/** whether `sources` names anything by its URL ('self', a host, a network scheme, `*`) */
function namesURLs(sources: string[]): boolean {
	for (let i = 0; i < sources.length; i++) {
		const source = sources[i];
		if (source === "'self'" || source === '*') return true;
		const len = source.length;
		if (len === 0) return true;
		if (source.charCodeAt(0) === 39) {
			if (len === 6 && source.toLowerCase() === "'self'") return true;
			continue;
		}
		if (isNetworkScheme(source) || !isScheme(source)) return true;
	}
	return false;
}

/** whether any of `policies` governs scripts or styles (the inject enforces those against the page's code) */
export function enforcesCode(policies: Policy[]): boolean {
	return policies.some((policy) =>
		CODE_DIRECTIVES.some((directive) => governing(policy, directive) !== null),
	);
}

/** the letters of a refused URL's host (./refusalName.ts namedRefusal) */
export const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
/** what ends such a host */
export const NAMED_REFUSAL = '.u.refused.invalid';

let utf8Decoder: TextDecoder | null = null;

/** the URL a host of namedRefusal's (./refusalName.ts) names, or null for another host */
export function refusalNamed(host: string): string | null {
	if (!host.endsWith(NAMED_REFUSAL)) return null;
	const end = host.length - NAMED_REFUSAL.length;
	const bytes = new Uint8Array((end * 5) >>> 3);
	let out = 0;
	let bits = 0;
	let value = 0;
	for (let i = 0; i < end; i++) {
		if (host.charCodeAt(i) === 46) continue;
		const index = BASE32.indexOf(host[i]);
		if (index === -1) return null;
		value = (value << 5) | index;
		bits += 5;
		if (bits >= 8) {
			bytes[out++] = (value >>> (bits - 8)) & 255;
			bits -= 8;
		}
	}
	try {
		return new URL(
			(utf8Decoder ??= new TextDecoder()).decode(bytes.subarray(0, out)),
		).href;
	} catch (error) {
		return null;
	}
}

/**
 * A policy of a document's that judges the later hops of a navigation it
 * started (a form's form-action, a frame's parent's frame-src), as the
 * worker is told it (NavigationHintMessage `csp`): the directive, its
 * sources, the disposition, and the real URL of the document whose policy
 * it is ('self')
 */
export type HopPolicy = [string, string[], Policy['disposition'], string];

/** src/cspSources.ts sourcesMatch's shape */
export type SourcesMatch = (
	sources: string[],
	url: URL,
	self: URL,
	redirected?: boolean,
) => boolean;

/**
 * `text` (a browser policy) with a mark of its own: an unused scheme
 * source in its first directive, which matches nothing and makes the text
 * one the inject can name the page's policy by when the browser reports it
 * (two page policies can come out the same for the browser)
 */
export function markedPolicy(text: string, mark: string): string {
	// (in a directive of 'none' the mark would void it, and Chrome says so:
	// one of sources takes it where there is one)
	let pos = 0;
	const len = text.length;
	let firstEnd = -1;
	while (true) {
		const sep = text.indexOf('; ', pos);
		const end = sep === -1 ? len : sep;
		if (firstEnd === -1) firstEnd = end;
		if (!text.endsWith(" 'none'", end)) {
			return `${text.slice(0, end)} ${mark}:${text.slice(end)}`;
		}
		if (sep === -1) break;
		pos = sep + 2;
	}
	return `${text.slice(0, firstEnd)} ${mark}:${text.slice(firstEnd)}`;
}

/**
 * A policy the browser applies (its marked text, empty when it gets
 * nothing of it), the page's text it stands for, and its disposition
 */
export type PolicyText = [string, string, Policy['disposition']];

/**
 * Whether the browser refuses a URL of `scheme` (`data:`) for
 * `directive` under any of `texts` (browser policies, each refusing or
 * reporting it)
 */
export function browserRefuses(
	texts: string[],
	directive: string,
	scheme: string,
): boolean {
	return texts.some((text) =>
		parsePolicies(text, 'enforce', 'header').some((policy) => {
			const governed = governing(policy, directive);
			return governed !== null && !governed.sources.includes(scheme);
		}),
	);
}

/**
 * The page's policies of a response's `headers` as the browser gets them:
 * the header values (null for none), and each browser policy's text with
 * the page's text it stands for. `mark`: a prefix the policies' marks
 * share (markedPolicy), unique to the document. `self`: the document's real
 * URL (what the policies' 'self' means), for base-uri (browserPolicy).
 * `slots`: the site pool's origins, when the document is shown from one
 * (browserPolicy). `matches`: as browserPolicy's.
 */
export function browserHeaders(
	headers: Headers,
	mark: string,
	matches: SourcesMatch,
	self?: URL,
	slots?: readonly string[],
): {
	enforce: string | null;
	report: string | null;
	texts: PolicyText[];
} {
	const texts: PolicyText[] = [];
	const enforce: string[] = [];
	const report: string[] = [];
	const sandboxes: string[] = [];
	for (const policy of parsePolicies(
		headers.get('content-security-policy'),
		'enforce',
		'header',
	)) {
		const text = browserPolicy(policy, matches, self, slots);
		// a policy the browser gets nothing of is the inject's all the same
		if (text === null) {
			texts.push(['', policy.text, 'enforce']);
		} else {
			const marked = markedPolicy(text, `${mark}${texts.length}`);
			texts.push([marked, policy.text, 'enforce']);
			enforce.push(marked);
		}
		const tokens = policy.directives.get('sandbox');
		if (tokens) {
			let tokStr = tokens.length ? tokens[0] : '';
			for (let i = 1; i < tokens.length; i++) tokStr += ' ' + tokens[i];
			sandboxes.push(`sandbox ${realSandbox(tokStr)}`);
		}
	}
	for (const policy of parsePolicies(
		headers.get('content-security-policy-report-only'),
		'report',
		'header',
	)) {
		const text = browserPolicy(policy, matches, self, slots);
		if (text === null) {
			texts.push(['', policy.text, 'report']);
			continue;
		}
		const marked = markedPolicy(text, `${mark}${texts.length}`);
		texts.push([marked, policy.text, 'report']);
		report.push(marked);
	}
	// A policy's sandbox reaches the browser as a frame's attribute does
	// (realSandbox): what it can enforce while the worker still serves the
	// document and the inject runs in it (modal dialogs, forms, popups,
	// downloads, pointer lock...), each as a policy of its own, which the
	// browser never reports against. The inject emulates the rest
	// (DocumentClient.sandboxFlags).
	for (const sandbox of sandboxes) enforce.push(sandbox);
	let enforceOut: string | null = null;
	if (enforce.length) {
		enforceOut = enforce[0];
		for (let i = 1; i < enforce.length; i++) enforceOut += ', ' + enforce[i];
	}
	let reportOut: string | null = null;
	if (report.length) {
		reportOut = report[0];
		for (let i = 1; i < report.length; i++) reportOut += ', ' + report[i];
	}
	return {
		enforce: enforceOut,
		report: reportOut,
		texts,
	};
}

/**
 * The sandbox flags of `policies`' `sandbox` directives (lower case), each
 * narrowing the others, or null when none has one. Only an enforced header
 * policy sandboxes its document: Chrome ignores the directive in a meta and
 * in a report-only policy.
 */
export function policySandbox(policies: Policy[]): Set<string> | null {
	let flags: Set<string> | null = null;
	for (const policy of policies) {
		if (policy.disposition !== 'enforce' || policy.source !== 'header')
			continue;
		const tokens = policy.directives.get('sandbox');
		if (!tokens) continue;
		const own = new Set<string>();
		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i];
			if (token) own.add(token.toLowerCase());
		}
		if (flags === null) {
			flags = own;
		} else {
			for (const token of flags) {
				if (!own.has(token)) flags.delete(token);
			}
			if (flags.size === 0) return flags;
		}
	}
	return flags;
}

/** the tokens of a sandbox value, as the browser parses them (ASCII case-insensitive) */
export function sandboxTokens(value: string): Set<string> {
	const tokens = new Set<string>();
	if (!value) return tokens;
	const len = value.length;
	let pos = 0;
	while (pos < len) {
		while (pos < len) {
			const c = value.charCodeAt(pos);
			if (c >= 128) {
				tokens.clear();
				for (const token of value.split(WS_RE)) {
					if (token) tokens.add(token.toLowerCase());
				}
				return tokens;
			}
			if (!isAsciiWs(c)) break;
			pos++;
		}
		if (pos >= len) break;
		const tokStart = pos;
		let hasUpper = false;
		while (pos < len) {
			const c = value.charCodeAt(pos);
			if (c >= 128) {
				tokens.clear();
				for (const token of value.split(WS_RE)) {
					if (token) tokens.add(token.toLowerCase());
				}
				return tokens;
			}
			if (isAsciiWs(c)) break;
			if (c >= 65 && c <= 90) hasUpper = true;
			pos++;
		}
		const rawToken = value.slice(tokStart, pos);
		tokens.add(hasUpper ? rawToken.toLowerCase() : rawToken);
	}
	return tokens;
}

/** the flags the browser's sandbox always has, so the worker serves the document and the inject runs */
const NEEDED_TEXT = 'allow-same-origin allow-scripts';

/**
 * The sandbox the browser applies for a page's `value` (a frame's
 * attribute, a policy's directive): the page's flags but the top
 * navigation ones (the inject enforces those itself, src/inject/dom/sandbox.ts),
 * with allow-same-origin and allow-scripts
 */
export function realSandbox(value: string): string {
	if (!value) return NEEDED_TEXT;
	const len = value.length;
	let first = '';
	let seen: Set<string> | undefined;
	let out = '';
	let pos = 0;
	while (pos < len) {
		while (pos < len) {
			const c = value.charCodeAt(pos);
			if (c >= 128) return realSandboxSlow(value);
			if (!isAsciiWs(c)) break;
			pos++;
		}
		if (pos >= len) break;
		const tokStart = pos;
		let hasUpper = false;
		while (pos < len) {
			const c = value.charCodeAt(pos);
			if (c >= 128) return realSandboxSlow(value);
			if (isAsciiWs(c)) break;
			if (c >= 65 && c <= 90) hasUpper = true;
			pos++;
		}
		const rawToken = value.slice(tokStart, pos);
		const token = hasUpper ? rawToken.toLowerCase() : rawToken;
		if (
			token === 'allow-top-navigation' ||
			token === 'allow-top-navigation-by-user-activation' ||
			token === 'allow-top-navigation-to-custom-protocols' ||
			token === 'allow-same-origin' ||
			token === 'allow-scripts'
		)
			continue;
		if (!first) {
			first = token;
			out = token + ' ';
			continue;
		}
		if (token === first) continue;
		if (seen) {
			if (seen.has(token)) continue;
		} else {
			seen = new Set<string>();
			seen.add(first);
		}
		seen.add(token);
		out += token + ' ';
	}
	return out ? out + NEEDED_TEXT : NEEDED_TEXT;
}

function realSandboxSlow(value: string): string {
	const parts = value.split(WS_RE);
	let first = '';
	let seen: Set<string> | undefined;
	let out = '';
	for (let i = 0; i < parts.length; i++) {
		const raw = parts[i];
		if (!raw) continue;
		const token = raw.toLowerCase();
		if (
			token === 'allow-top-navigation' ||
			token === 'allow-top-navigation-by-user-activation' ||
			token === 'allow-top-navigation-to-custom-protocols' ||
			token === 'allow-same-origin' ||
			token === 'allow-scripts'
		)
			continue;
		if (!first) {
			first = token;
			out = token + ' ';
			continue;
		}
		if (token === first) continue;
		if (seen) {
			if (seen.has(token)) continue;
		} else {
			seen = new Set<string>();
			seen.add(first);
		}
		seen.add(token);
		out += token + ' ';
	}
	return out ? out + NEEDED_TEXT : NEEDED_TEXT;
}

const B64URL =
	'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** a prefix for the marks of one document's policies (markedPolicy): a scheme name no page uses */
export function policyMark(): string {
	const bytes = new Uint8Array(4);
	crypto.getRandomValues(bytes);
	let mark = 'p';
	for (let i = 0; i < 4; i++) mark += bytes[i].toString(36);
	return `${mark}-`;
}

/** a nonce for the proxy's own scripts in one document (ScriptFacts.nonce) */
export function policyNonce(): string {
	const bytes = new Uint8Array(18);
	crypto.getRandomValues(bytes);
	let nonce = '';
	for (let i = 0; i < 18; i += 3) {
		const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
		nonce +=
			B64URL[n >>> 18] +
			B64URL[(n >>> 12) & 63] +
			B64URL[(n >>> 6) & 63] +
			B64URL[n & 63];
	}
	return nonce;
}

/**
 * Whether code made from a string runs under all of `texts` (browser
 * policies): none refuses (or reports) it. Where one does, the inject makes
 * its own code with a script that carries the document's nonce.
 */
export function browserEvaluates(texts: string[]): boolean {
	return !texts.some((text) =>
		parsePolicies(text, 'enforce', 'header').some((policy) => {
			const governed = governing(policy, 'script-src');
			return (
				governed !== null &&
				!governed.sources.some(
					(source) =>
						source.length === 13 &&
						(source === "'unsafe-eval'" ||
							source.toLowerCase() === "'unsafe-eval'"),
				)
			);
		}),
	);
}

/** what the shell tells the client of its document's script policy (CSP_FACTS) */
export interface ScriptFacts {
	/** the nonce the proxy's own inline scripts carry, when a browser policy names one */
	nonce?: string;
	/**
	 * Whether the shell's scripts that load by URL (the inject bundle, the
	 * rewriter library) carry it too: only where a policy lets no script
	 * through by URL ('strict-dynamic'), since a script's nonce is part of
	 * what V8 keys its compiled code by, and every frame would compile its
	 * own copy of the bundle (measured, frame-cost)
	 */
	loadsByNonce?: boolean;
	/** false when a policy refuses code made from a string (browserEvaluates) */
	evaluates: boolean;
	/**
	 * Whether the page's own policy governs scripts or styles, so the inject
	 * enforces it against the page's code (the browser never gets those
	 * directives, browserPolicy). A hint from the shell; the inject's live
	 * check of pagePolicies() (metas included) is what decides.
	 */
	code?: boolean;
	/**
	 * The name of the inject's own Trusted Types policy. Never set in stage 2:
	 * the inject's own writes carry no trusted value (the browser enforces no
	 * Trusted Types of the page's, so STomp is never judged), so this would
	 * only activate the inject's own policy needlessly (src/inject/trusted.ts).
	 */
	tt?: string;
	/**
	 * Whether the page's own policy has any Trusted Types directive, so the
	 * inject enforces it against the page's own sinks and policy names
	 * (src/inject/modules/TrustedTypes.ts); the live pagePolicies() check
	 * (metas included) is what decides each case.
	 */
	ttActive?: boolean;
	/** how the page's policy requires Trusted Types of a sink (enforce/report), from its require-trusted-types-for */
	rtt?: Policy['disposition'];
	/** a worker's: the policy of that name its bootstrap made (src/inject/trusted.ts) */
	policy?: unknown;
	/**
	 * A top-level document's opener policy (src/coop.ts): its own, as the
	 * page sent it ('' for none), and the one the browser got for its
	 * window ('' or 'same-origin')
	 */
	coop?: [string, string];
	/**
	 * the document's own Document-Isolation-Policy isolates it: an agent
	 * cluster apart from the documents of its origin that none isolates
	 */
	dip?: boolean;
	/**
	 * The site pool: a frame's document, whose parent may be of another
	 * slot's origin, which it cannot reach. What the document that navigated
	 * it told the worker: its parent's frame-src, which judges every
	 * navigation of the frame (NavigationHint judgeFrame), and the real
	 * origins of its ancestors, nearest first (ancestorOrigins)
	 */
	framed?: { policies: HopPolicy[]; ancestors?: string[] };
	/**
	 * The document's report-to endpoints by name (its Reporting-Endpoints,
	 * src/server/reportUploads.ts reportingEndpoints), which the shell gives
	 * the client as `reportTo` (htmlShell.ts reportEndpoints); the client's
	 * own facts never carry them
	 */
	reportTo?: Record<string, string>;
}

/**
 * The script facts of a document whose browser policies are `texts`, whose
 * nonce is `nonce`, and whose own policies (headers' and the head's metas')
 * are `pagePolicies`
 */
export function scriptFacts(
	_texts: string[],
	_nonce: string,
	pagePolicies: Policy[] = [],
): ScriptFacts {
	// the browser enforces no script policy of the page's (browserPolicy), so
	// STomp's own scripts carry no nonce and its code always evaluates; the
	// inject enforces the page's script, style and Trusted Types directives
	// against the page's own code and sinks (dom/Client.ts), where its policy
	// governs them. `tt` is never set: the inject's own writes carry no
	// trusted value (STomp is never judged), so its own policy stays dormant.
	const facts: ScriptFacts = { evaluates: true };
	if (enforcesCode(pagePolicies)) facts.code = true;
	if (
		pagePolicies.some((policy) =>
			TRUSTED_TYPES.some((name) => policy.directives.has(name)),
		)
	) {
		facts.ttActive = true;
		const rtt = trustedTypesRequired(pagePolicies);
		if (rtt) facts.rtt = rtt;
	}
	return facts;
}
