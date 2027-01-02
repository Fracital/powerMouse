import {
	FALLBACK,
	governing,
	governsWorkerRequests,
	parsePolicies,
	REFUSED_URL,
	type Policy,
	type WorkerPolicies,
} from '../csp';
import { hostsApply } from '../cspJudge';
import { ancestorAllowed, hopRefusals, sourcesMatch } from '../cspSources';
import { namedRefusal } from '../refusalName';
import { CSP_REPORT } from '../transport/messages';
import { fastCanonicalOrigin } from '../urlShape';
import { collectMetaTags, metaAttr } from './metaScan';
import type { NavigationChain } from './navigationHints';

/**
 * The page's own policies of each document the worker served (src/csp.ts),
 * by the routed URL it served it at and by its client id: the browser
 * applies what of them it can to the proxy's URLs, and what names hosts is
 * applied here, to every request the document makes. A document of the
 * creator's (about:blank, srcdoc) has its creator's policies natively; its
 * requests name that document as their referrer. Kept in memory: a
 * restarted worker forgets them, and the documents' requests then go out as
 * natively without a policy.
 */
interface Served {
	/** the document's real URL: what 'self' means */
	url: URL;
	policies: Policy[];
	/** a worker's (rememberWorkerPolicies) */
	worker?: true;
	/** the destinations its Integrity-Policy blocks (integrityPolicyDestinations) */
	integrity?: string[];
}

const served = new Map<string, Served>();
const KEPT = 512;
const KEPT_EVICT_BATCH = Math.max(1, KEPT >> 3);
const BLOCKED_DEST_KEY = 'blocked-destinations=(';
const WS_CHAR_RE = /\s/;
const isWsAt = (str: string, i: number): boolean => {
	const c = str.charCodeAt(i);
	if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11)
		return true;
	return c >= 127 && WS_CHAR_RE.test(str[i]);
};
const META_CSP_HINT_RE = /content-security-policy/i;
const BODY_TAG_RE = /<body[\s>]/i;
const ignore = () => {};
const FRAME_DIRECTIVES = ['form-action', 'frame-src'];
const FORM_DIRECTIVES = ['form-action'];
const KEYWORD_SOURCE_RE = /^'(?!nonce-|sha)/i;

const withoutHash = (url: string) => {
	const hash = url.indexOf('#');
	return hash === -1 ? url : url.slice(0, hash);
};

function remember(key: string, value: Served) {
	served.delete(key);
	if (served.size >= KEPT) {
		let removed = 0;
		for (const oldest of served.keys()) {
			served.delete(oldest);
			if (++removed >= KEPT_EVICT_BATCH) break;
		}
	}
	served.set(key, value);
}

/** the document served at `routed` (to the client `clientId`), at `url` natively, has the page's `policies` */
export function rememberPolicies(
	routed: string,
	clientId: string | undefined,
	url: URL,
	policies: Policy[],
	integrity?: string[],
) {
	const value: Served = integrity?.length
		? { url, policies, integrity }
		: { url, policies };
	remember(`url ${withoutHash(routed)}`, value);
	if (clientId) remember(`client ${clientId}`, value);
}

/**
 * Whether a policy of the client `clientId` (or of the document at
 * `referrer`) governs one of `directives`, report-only ones too
 */
export function policiesGovern(
	clientId: string | undefined,
	referrer: string | null | undefined,
	directives: readonly string[],
	creatorOf?: (client: string) => string | undefined,
): boolean {
	const known = policiesOf(clientId, referrer, creatorOf);
	if (!known) return false;
	const { policies } = known;
	for (let i = 0; i < policies.length; i++) {
		const policy = policies[i];
		for (let j = 0; j < directives.length; j++) {
			if (governing(policy, directives[j]) !== null) return true;
		}
	}
	return false;
}

/** whether the policies of the client `clientId` are known (a document's, a worker's) */
export const knowsPoliciesOf = (clientId: string): boolean =>
	served.has(`client ${clientId}`);

/**
 * The worker `clientId` (a dedicated, shared or emulated service worker of
 * a URL), whose script answered at `url`, has the policies of that response
 * (`policies`, none included), never its creator's, natively (measured,
 * Chrome 157): its requests are judged by them, and a blob: worker it makes
 * inherits them
 */
export function rememberWorkerPolicies(
	clientId: string,
	url: URL,
	policies: Policy[],
) {
	remember(`client ${clientId}`, { url, policies, worker: true });
}

/** the members of a report of a worker's (src/inject/worker/Client.ts deliverReport) */
const isWorkerReportMember = (key: string): boolean => {
	switch (key.length) {
		case 8:
			return key === 'referrer';
		case 11:
			return (
				key === 'disposition' ||
				key === 'blocked-uri' ||
				key === 'line-number' ||
				key === 'source-file' ||
				key === 'status-code'
			);
		case 12:
			return key === 'document-uri';
		case 13:
			return key === 'column-number' || key === 'script-sample';
		case 15:
			return key === 'original-policy';
		case 18:
			return key === 'violated-directive';
		case 19:
			return key === 'effective-directive';
		default:
			return false;
	}
};

/**
 * Whether `text` is a report the worker `clientId` could send to `endpoint`
 * (src/inject/worker/Client.ts deliverReport, WORKER_REPORT_LOAD): a
 * `{"csp-report": {...}}` of Chrome's members, of strings and numbers, whose
 * original-policy is one of the worker's own policies (a blob: worker's are
 * its creator's) that names that endpoint in its report-uri. Such a request
 * goes as a report load; a page's script in the worker could make one only
 * of what a violation of its policy sends there natively.
 */
export function workerReportAllowed(
	clientId: string,
	endpoint: URL,
	text: string,
	creatorOf?: (client: string) => string | undefined,
): boolean {
	const known = policiesOf(clientId, null, creatorOf);
	if (!known?.worker || !known.policies.length) return false;
	let report: unknown;
	try {
		report = JSON.parse(text);
	} catch (error) {
		return false;
	}
	if (typeof report !== 'object' || report === null) return false;
	const reportRecord = report as Record<string, unknown>;
	const members = reportRecord['csp-report'];
	if (typeof members !== 'object' || members === null || Array.isArray(members))
		return false;
	for (const key in reportRecord) {
		if (
			Object.prototype.hasOwnProperty.call(reportRecord, key) &&
			key !== 'csp-report'
		)
			return false;
	}
	const memberRecord = members as Record<string, unknown>;
	for (const key in memberRecord) {
		if (!Object.prototype.hasOwnProperty.call(memberRecord, key)) continue;
		const value = memberRecord[key];
		if (
			!isWorkerReportMember(key) ||
			(typeof value !== 'string' && typeof value !== 'number')
		)
			return false;
	}
	const target = withoutHash(endpoint.href);
	const policyText = memberRecord['original-policy'];
	const { policies } = known;
	for (let i = 0; i < policies.length; i++) {
		const policy = policies[i];
		if (policy.text !== policyText) continue;
		const uris = policy.directives.get('report-uri');
		if (!uris) continue;
		for (let j = 0; j < uris.length; j++) {
			try {
				if (withoutHash(new URL(uris[j], known.url).href) === target)
					return true;
			} catch (error) {
				// invalid URI in report-uri
			}
		}
	}
	return false;
}

/**
 * The policies of the client, or of the document at `referrer` (an
 * about:blank or srcdoc document's creator). A blob: worker has its
 * creator's (`creatorOf`, which knows only blob: workers), as a worker of
 * a URL has its own
 */
function policiesOf(
	clientId: string | undefined,
	referrer: string | null | undefined,
	creatorOf?: (client: string) => string | undefined,
): Served | null {
	if (!served.size) return null;
	if (clientId) {
		const known = served.get(`client ${clientId}`);
		if (known) return known;
		// (a blob: worker of a blob: worker: its creator's creator's)
		let creator = creatorOf?.(clientId);
		for (let depth = 0; creator && depth < 8; depth++) {
			const inherited = served.get(`client ${creator}`);
			if (inherited) return { ...inherited, worker: true };
			creator = creatorOf?.(creator);
		}
	}
	if (referrer) {
		const known = served.get(`url ${withoutHash(referrer)}`);
		if (known) {
			if (clientId) remember(`client ${clientId}`, known);
			return known;
		}
	}
	return null;
}

/**
 * The destinations a document's Integrity-Policy header blocks without
 * integrity metadata: its blocked-destinations, of those Chrome 157 knows
 * (script). The browser would apply it to STomp's own scripts and to the
 * page's, whose metadata the worker checks itself (src/sri.ts), so it never
 * gets the header (filterHeaders) and the worker applies it
 * (integrityRefuses).
 */
export function integrityPolicyDestinations(header: string | null): string[] {
	if (!header) return [];
	let searchFrom = 0;
	let start: number;
	for (;;) {
		const at = header.indexOf(BLOCKED_DEST_KEY, searchFrom);
		if (at === -1) return [];
		let p = at - 1;
		while (p >= 0 && isWsAt(header, p)) p--;
		if (p < 0 || header.charCodeAt(p) === 44) {
			start = at + BLOCKED_DEST_KEY.length;
			break;
		}
		searchFrom = at + BLOCKED_DEST_KEY.length;
	}
	const close = header.indexOf(')', start);
	if (close === -1) return [];
	while (start < close && isWsAt(header, start)) start++;
	let end = close;
	while (end > start && isWsAt(header, end - 1)) end--;
	if (start >= end) return [];
	const destinations: string[] = [];
	let pos = start;
	for (;;) {
		const idx = header.indexOf('script', pos);
		if (idx === -1 || idx + 6 > end) break;
		const beforeOk = idx === start || isWsAt(header, idx - 1);
		const tokEnd = idx + 6;
		const afterOk = tokEnd === end || isWsAt(header, tokEnd);
		if (beforeOk && afterOk) destinations.push('script');
		pos = tokEnd;
	}
	return destinations;
}

/**
 * Whether the Integrity-Policy of the document that makes a request of
 * `destination` refuses it, as Chrome does: one with no integrity metadata,
 * or that is not a CORS request (measured: a same-origin script with a
 * matching integrity and no crossorigin attribute is blocked)
 */
export function integrityRefuses(
	clientId: string | undefined,
	referrer: string | null | undefined,
	destination: string,
	mode: RequestMode,
	integrity: boolean,
	creatorOf?: (client: string) => string | undefined,
): boolean {
	const document = policiesOf(clientId, referrer, creatorOf);
	if (!document?.integrity?.includes(destination)) return false;
	return !integrity || (mode !== 'cors' && mode !== 'same-origin');
}

/** a response's policies, enforced and report-only */
export function responsePolicies(headers: Headers): Policy[] {
	const enforce = headers.get('content-security-policy');
	const report = headers.get('content-security-policy-report-only');
	if (!enforce && !report) return [];
	if (!report) return parsePolicies(enforce, 'enforce', 'header');
	if (!enforce) return parsePolicies(report, 'report', 'header');
	return [
		...parsePolicies(enforce, 'enforce', 'header'),
		...parsePolicies(report, 'report', 'header'),
	];
}

/**
 * The policies a worker whose script answered at `url` with `headers`
 * judges its own connections by (src/csp.ts WorkerPolicies), or null for
 * none that governs them: its response's, natively (a blob: or data:
 * worker inherits its creator's, which the inject hands it)
 */
export function workerPolicies(
	headers: Headers,
	url: URL,
): WorkerPolicies | null {
	const list = responsePolicies(headers);
	let policies: WorkerPolicies['policies'] | null = null;
	let href = '';
	for (let i = 0; i < list.length; i++) {
		const policy = list[i];
		if (!governsWorkerRequests(policy)) continue;
		if (!policies) {
			policies = [];
			href = url.href;
		}
		policies.push([policy.text, policy.disposition, href]);
	}
	return policies ? { policies } : null;
}

/** the directive a request of `destination` is judged by (CSP3 §6.8.1) */
export function directiveOf(destination: string): string | null {
	switch (destination) {
		case '':
		case 'empty':
		case 'json':
		case 'webidentity':
			return 'connect-src';
		case 'audio':
		case 'track':
		case 'video':
			return 'media-src';
		case 'font':
			return 'font-src';
		case 'image':
			return 'img-src';
		case 'manifest':
			return 'manifest-src';
		case 'object':
		case 'embed':
			return 'object-src';
		case 'frame':
		case 'iframe':
			return 'frame-src';
		case 'fencedframe':
			return 'fenced-frame-src';
		case 'script':
		case 'xslt':
		case 'audioworklet':
		case 'paintworklet':
			return 'script-src-elem';
		case 'serviceworker':
		case 'sharedworker':
		case 'worker':
			return 'worker-src';
		case 'style':
			return 'style-src-elem';
		default:
			return null;
	}
}

const EMPTY_POLICIES: Policy[] = [];

/**
 * The policies of the document or worker that makes a request of
 * `destination` for `url` that refuse it, enforced and report-only (empty
 * for none, or for a client the worker knows no policy of), and whether
 * the client is a worker. A module worker's static imports (a worker
 * destination in `cors` mode, from the worker itself) are judged by its
 * creator's policies, as natively: the worker's own are not yet in force
 * while its module graph loads (measured, Chrome 157).
 */
export function refusingPolicies(
	clientId: string | undefined,
	referrer: string | null | undefined,
	destination: string,
	url: URL,
	redirected = false,
	mode?: RequestMode,
	creatorOf?: (client: string) => string | undefined,
	ownerOf?: (client: string) => string | undefined,
): { policies: Policy[]; worker: boolean } {
	const directive = directiveOf(destination);
	if (!directive || !FALLBACK[directive])
		return { policies: EMPTY_POLICIES, worker: false };
	let document = policiesOf(clientId, referrer, creatorOf);
	const worker = !!document?.worker;
	if (
		worker &&
		mode === 'cors' &&
		(destination === 'worker' || destination === 'sharedworker') &&
		clientId
	) {
		const creator = ownerOf?.(clientId);
		document = creator ? policiesOf(creator, null, creatorOf) : null;
	}
	if (!document) return { policies: EMPTY_POLICIES, worker };
	const isCode =
		directive === 'script-src-elem' ||
		directive === 'script-src-attr' ||
		directive === 'style-src-elem' ||
		directive === 'style-src-attr' ||
		directive === 'script-src';
	const list = document.policies;
	let policies: Policy[] | null = null;
	for (let i = 0; i < list.length; i++) {
		const policy = list[i];
		const governed = governing(policy, directive);
		if (
			governed !== null &&
			// a script or style list that decides by the element too is the
			// browser's and the inject's (src/cspJudge.ts hostsApply)
			(!isCode || hostsApply(governed.sources)) &&
			!sourcesMatch(governed.sources, url, document.url, redirected)
		) {
			if (!policies) policies = [];
			policies.push(policy);
		}
	}
	return { policies: policies ?? EMPTY_POLICIES, worker };
}

/**
 * The policies of `markup`'s `<meta http-equiv="Content-Security-Policy">`
 * elements in its head, as the browser applies them when it parses them
 */
export function metaPolicies(markup: string): Policy[] {
	const body = markup.search(BODY_TAG_RE);
	const head = body === -1 ? markup : markup.slice(0, body);
	if (!META_CSP_HINT_RE.test(head)) return [];
	const policies: Policy[] = [];
	for (const tag of collectMetaTags(head, true)) {
		if (!META_CSP_HINT_RE.test(tag)) continue;
		const equiv = metaAttr(tag, 'http-equiv');
		if (equiv === null || equiv.length < 23) continue;
		if (equiv !== 'content-security-policy') {
			let s = 0;
			let e = equiv.length;
			while (
				s < e &&
				(equiv.charCodeAt(s) === 32 ||
					(equiv.charCodeAt(s) >= 9 && equiv.charCodeAt(s) <= 13))
			)
				s++;
			while (
				e > s &&
				(equiv.charCodeAt(e - 1) === 32 ||
					(equiv.charCodeAt(e - 1) >= 9 && equiv.charCodeAt(e - 1) <= 13))
			)
				e--;
			if (
				(s < e && equiv.charCodeAt(s) > 127) ||
				(e > s && equiv.charCodeAt(e - 1) > 127)
			) {
				if (equiv.slice(s, e).trim().toLowerCase() !== 'content-security-policy')
					continue;
			} else if (
				e - s !== 23 ||
				(equiv.charCodeAt(s) | 32) !== 99 ||
				(equiv.charCodeAt(s + 1) | 32) !== 111 ||
				(equiv.charCodeAt(s + 2) | 32) !== 110 ||
				(equiv.charCodeAt(s + 3) | 32) !== 116 ||
				(equiv.charCodeAt(s + 4) | 32) !== 101 ||
				(equiv.charCodeAt(s + 5) | 32) !== 110 ||
				(equiv.charCodeAt(s + 6) | 32) !== 116 ||
				equiv.charCodeAt(s + 7) !== 45 ||
				(equiv.charCodeAt(s + 8) | 32) !== 115 ||
				(equiv.charCodeAt(s + 9) | 32) !== 101 ||
				(equiv.charCodeAt(s + 10) | 32) !== 99 ||
				(equiv.charCodeAt(s + 11) | 32) !== 117 ||
				(equiv.charCodeAt(s + 12) | 32) !== 114 ||
				(equiv.charCodeAt(s + 13) | 32) !== 105 ||
				(equiv.charCodeAt(s + 14) | 32) !== 116 ||
				(equiv.charCodeAt(s + 15) | 32) !== 121 ||
				equiv.charCodeAt(s + 16) !== 45 ||
				(equiv.charCodeAt(s + 17) | 32) !== 112 ||
				(equiv.charCodeAt(s + 18) | 32) !== 111 ||
				(equiv.charCodeAt(s + 19) | 32) !== 108 ||
				(equiv.charCodeAt(s + 20) | 32) !== 105 ||
				(equiv.charCodeAt(s + 21) | 32) !== 99 ||
				(equiv.charCodeAt(s + 22) | 32) !== 121
			) {
				continue;
			}
		}
		const value = metaAttr(tag, 'content');
		if (value !== null)
			for (const policy of parsePolicies(
				decodeEntities(value),
				'enforce',
				'meta',
			))
				policies.push(policy);
	}
	return policies;
}

/** the character references an attribute value of a policy may hold */
function decodeEntities(value: string): string {
	let amp = value.indexOf('&');
	if (amp === -1) return value;
	let out = '';
	let last = 0;
	while (amp !== -1) {
		const semi = value.indexOf(';', amp + 1);
		if (semi === -1) break;
		const rStart = amp + 1;
		const rLen = semi - rStart;
		let rep: string | null = null;
		if (rLen >= 2) {
			const c0 = value.charCodeAt(rStart);
			if (c0 === 35) {
				let cp = 0;
				let i = rStart + 1;
				const c1 = value.charCodeAt(i);
				let valid = true;
				let overflow = false;
				if (c1 === 120 || c1 === 88) {
					i++;
					if (i >= semi) valid = false;
					for (; valid && i < semi; i++) {
						const c = value.charCodeAt(i);
						let d: number;
						if (c >= 48 && c <= 57) d = c - 48;
						else if ((c | 32) >= 97 && (c | 32) <= 102) d = (c | 32) - 87;
						else {
							valid = false;
							break;
						}
						if (!overflow) {
							cp = cp * 16 + d;
							if (cp > 0x10ffff) overflow = true;
						}
					}
				} else {
					for (; i < semi; i++) {
						const c = value.charCodeAt(i);
						if (c < 48 || c > 57) {
							valid = false;
							break;
						}
						if (!overflow) {
							cp = cp * 10 + (c - 48);
							if (cp > 0x10ffff) overflow = true;
						}
					}
				}
				if (valid) {
					rep =
						!overflow &&
						cp > 0 &&
						cp <= 0x10ffff &&
						(cp < 0xd800 || cp > 0xdfff)
							? String.fromCodePoint(cp)
							: '\uFFFD';
				}
			} else if (rLen === 2) {
				const l0 = c0 | 32;
				const l1 = value.charCodeAt(rStart + 1) | 32;
				if (l0 === 108 && l1 === 116) rep = '<';
				else if (l0 === 103 && l1 === 116) rep = '>';
			} else if (rLen === 3) {
				if (
					(c0 | 32) === 97 &&
					(value.charCodeAt(rStart + 1) | 32) === 109 &&
					(value.charCodeAt(rStart + 2) | 32) === 112
				) {
					rep = '&';
				}
			} else if (rLen === 4) {
				const l0 = c0 | 32;
				const l1 = value.charCodeAt(rStart + 1) | 32;
				const l2 = value.charCodeAt(rStart + 2) | 32;
				const l3 = value.charCodeAt(rStart + 3) | 32;
				if (l0 === 113 && l1 === 117 && l2 === 111 && l3 === 116) rep = '"';
				else if (l0 === 97 && l1 === 112 && l2 === 111 && l3 === 115) rep = "'";
			}
		}
		if (rep !== null) {
			out += value.slice(last, amp) + rep;
			last = semi + 1;
			amp = value.indexOf('&', last);
		} else {
			amp = value.indexOf('&', amp + 1);
		}
	}
	return last === 0 ? value : out + value.slice(last);
}

declare const clients: Clients | undefined;

/**
 * Tell the document that made a request of `directive` for `url` that a
 * report-only policy of its refuses it, which the browser would have
 * reported (the inject does: src/inject/dom/modules/ContentSecurity.ts).
 * Never awaited by the request.
 */
export async function postReport(
	clientId: string | undefined,
	directive: string,
	url: URL,
	/** a navigation's later hop: what the report names, how often, whether the policy is the client's parent's */
	hop?: [string, number, boolean],
) {
	if (!clientId || typeof clients === 'undefined') return;
	try {
		(await clients.get(clientId))?.postMessage({
			[CSP_REPORT]: hop
				? [directive, url.href, hop[0], hop[1], hop[2]]
				: [directive, url.href],
		});
	} catch (error) {
		// the client went away: nobody to tell
	}
}

/**
 * Where a later hop of a navigation to `url` goes instead when a policy
 * of its chain refuses it (a form's form-action; a frame's parent's
 * frame-src, for a `frame`'s navigation), or null when it may go on. The
 * browser reports a form's refused hop by the chain's first URL, so any
 * refused URL does; a frame's by the URL it refused, which the host of the
 * one returned names. A report-only policy's refusal is told to the
 * document whose policy it is, unless `report` is false (a hop asked about
 * before it is requested, which is judged again when it is).
 */
export function hopRefusal(
	chain: NavigationChain,
	url: URL,
	frame: boolean,
	/** the real URL the navigation began at */
	first: string,
	report = true,
): string | null {
	for (const directive of frame ? FRAME_DIRECTIVES : FORM_DIRECTIVES) {
		const policies = chain.policies;
		let toReport: NavigationChain['policies'] | null = null;
		for (let i = 0; i < policies.length; i++) {
			const entry = policies[i];
			const policy = entry.policy;
			if (!hopRefusals([policy], directive, url).length) continue;
			if (policy[2] === 'enforce')
				return directive === 'form-action'
					? REFUSED_URL
					: namedRefusal(url.href);
			if (report) {
				if (toReport === null) toReport = [];
				toReport.push(entry);
			}
		}
		if (toReport === null) continue;
		for (let i = 0; i < toReport.length; i++) {
			const { policy, client, parent } = toReport[i];
			let blocked = withoutHash(url.href);
			try {
				if (
					directive === 'frame-src' &&
					(fastCanonicalOrigin(policy[3]) ?? new URL(policy[3]).origin) !==
						url.origin
				)
					blocked = url.origin;
			} catch (error) {
				// no such document URL: the whole URL
			}
			// (a form's report names the chain's first URL)
			postReport(client, directive, url, [
				directive === 'form-action' ? withoutHash(first) : blocked,
				directive === 'frame-src' ? 2 : 1,
				parent,
			]).catch(ignore);
		}
	}
	return null;
}

/** a source the way two lists are compared: a keyword in lower case */
const sourceToken = (source: string) =>
	source.charCodeAt(0) === 39 && KEYWORD_SOURCE_RE.test(source)
		? source.toLowerCase()
		: source;

/**
 * CSP Embedded Enforcement: what a frame's document whose response has
 * `headers` makes of the policy its frame's csp attribute requires of it
 * (`required`), its parent being of the origin `parent`, as Chrome decides
 * (measured, Chrome 157): `apply` when its Allow-CSP-From is `*` or that
 * origin (the policy is enforced on it), `accept` when one of its own
 * enforced header policies is as strict for each of the required policy's
 * directives (each of that policy's sources is one of the required
 * directive's, or it allows none), else `refuse` (the browser's error page).
 * A report-only or meta policy counts for nothing.
 */
export function embeddingVerdict(
	headers: Headers,
	required: string,
	parent: string | undefined,
): 'apply' | 'accept' | 'refuse' {
	const allow = headers.get('allow-csp-from')?.trim();
	if (allow === '*' || (allow !== undefined && allow === parent))
		return 'apply';
	const [wanted] = parsePolicies(required, 'enforce', 'header');
	if (!wanted) return 'accept';
	const own = parsePolicies(
		headers.get('content-security-policy'),
		'enforce',
		'header',
	);
	const none = (sources: string[]) =>
		sources.every((source) => sourceToken(source) === "'none'");
	for (const [directive, sources] of wanted.directives) {
		const len = sources.length;
		const s0 = len >= 1 ? sourceToken(sources[0]) : '';
		const s1 = len >= 2 ? sourceToken(sources[1]) : '';
		const allowed = len >= 3 ? new Set(sources.map(sourceToken)) : null;
		const strict = own.some((policy) => {
			const governed = governing(policy, directive);
			if (!governed) return false;
			if (none(governed.sources)) return true;
			if (none(sources)) return false;
			if (allowed)
				return governed.sources.every((source) =>
					allowed.has(sourceToken(source)),
				);
			if (len === 0) return false;
			if (len === 1)
				return governed.sources.every((source) => sourceToken(source) === s0);
			return governed.sources.every((source) => {
				const t = sourceToken(source);
				return t === s0 || t === s1;
			});
		});
		if (!strict) return 'refuse';
	}
	return 'accept';
}

/**
 * Whether a document's response `headers` (it is at `url`) refuse one of
 * its real `ancestors`' origins: the enforced frame-ancestors, or, when no
 * enforced policy of the headers has one, X-Frame-Options as HTML's "check
 * a navigation response's adherence" reads it (Chrome's too, measured: a
 * list of more than one value refuses when it names a known one, DENY
 * refuses, SAMEORIGIN judges every ancestor, anything else lets it in)
 */
const FRAME_ANCESTORS_RE = /frame-ancestors/i;

export function refusesAncestors(
	headers: Headers,
	url: URL,
	ancestors: string[],
): boolean {
	const csp = headers.get('content-security-policy');
	const policies =
		csp !== null && FRAME_ANCESTORS_RE.test(csp)
			? parsePolicies(csp, 'enforce', 'header')
			: [];
	let framed = false;
	for (const policy of policies) {
		const sources = policy.directives.get('frame-ancestors');
		if (sources === undefined) continue;
		framed = true;
		if (ancestors.some((origin) => !ancestorAllowed(sources, origin, url)))
			return true;
	}
	if (framed) return false;
	const raw = headers.get('x-frame-options');
	if (raw === null) return false;
	if (!raw.includes(',')) {
		switch (raw) {
			case 'DENY':
			case 'deny':
			case 'Deny':
				return true;
			case 'SAMEORIGIN':
			case 'sameorigin':
			case 'SameOrigin':
				return ancestors.some((o) => o !== url.origin);
			case 'ALLOWALL':
			case 'allowall':
			case 'AllowAll':
				return false;
		}
		if (raw.length < 4) return false;
		let s = 0;
		let e = raw.length;
		let nonAscii = false;
		while (s < e) {
			const c = raw.charCodeAt(s);
			if (c > 127) {
				nonAscii = true;
				break;
			}
			if (c !== 32 && (c < 9 || c > 13)) break;
			s++;
		}
		if (!nonAscii) {
			while (e > s) {
				const c = raw.charCodeAt(e - 1);
				if (c > 127) {
					nonAscii = true;
					break;
				}
				if (c !== 32 && (c < 9 || c > 13)) break;
				e--;
			}
		}
		if (!nonAscii) {
			const span = e - s;
			if (span === 4) {
				return (
					(raw.charCodeAt(s) | 32) === 100 &&
					(raw.charCodeAt(s + 1) | 32) === 101 &&
					(raw.charCodeAt(s + 2) | 32) === 110 &&
					(raw.charCodeAt(s + 3) | 32) === 121
				);
			}
			if (span === 10) {
				return (
					(raw.charCodeAt(s) | 32) === 115 &&
					(raw.charCodeAt(s + 1) | 32) === 97 &&
					(raw.charCodeAt(s + 2) | 32) === 109 &&
					(raw.charCodeAt(s + 3) | 32) === 101 &&
					(raw.charCodeAt(s + 4) | 32) === 111 &&
					(raw.charCodeAt(s + 5) | 32) === 114 &&
					(raw.charCodeAt(s + 6) | 32) === 105 &&
					(raw.charCodeAt(s + 7) | 32) === 103 &&
					(raw.charCodeAt(s + 8) | 32) === 105 &&
					(raw.charCodeAt(s + 9) | 32) === 110 &&
					ancestors.some((o) => o !== url.origin)
				);
			}
			return false;
		}
		const single = raw.trim().toLowerCase();
		if (single === 'deny') return true;
		return single === 'sameorigin' && ancestors.some((o) => o !== url.origin);
	}
	let start = 0;
	let first: string | null = null;
	let multi = false;
	let sawDeny = false;
	let sawSameOrigin = false;
	let sawAllowAll = false;
	const len = raw.length;
	while (start <= len) {
		const comma = raw.indexOf(',', start);
		const end = comma === -1 ? len : comma;
		let s = start;
		let e = end;
		while (s < e) {
			const c = raw.charCodeAt(s);
			if (c === 32 || (c >= 9 && c <= 13)) s++;
			else break;
		}
		while (e > s) {
			const c = raw.charCodeAt(e - 1);
			if (c === 32 || (c >= 9 && c <= 13)) e--;
			else break;
		}
		const val =
			s < e && (raw.charCodeAt(s) >= 128 || raw.charCodeAt(e - 1) >= 128)
				? raw.slice(s, e).trim().toLowerCase()
				: raw.slice(s, e).toLowerCase();
		if (!multi) {
			if (first === null) first = val;
			else if (val !== first) multi = true;
		}
		if (val === 'deny') sawDeny = true;
		else if (val === 'sameorigin') sawSameOrigin = true;
		else if (val === 'allowall') sawAllowAll = true;
		if (multi && (sawDeny || sawSameOrigin || sawAllowAll)) return true;
		if (comma === -1) break;
		start = comma + 1;
	}
	if (multi) return false;
	if (sawDeny) return true;
	return sawSameOrigin && ancestors.some((o) => o !== url.origin);
}
