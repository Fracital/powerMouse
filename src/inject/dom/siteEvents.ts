// The site pool's code a document runs only once something has happened
// (docs/site-pool.md): a frame of another slot navigates, a violation is
// reported, a frame gets an allow attribute, a message asks this window to
// navigate. A deferred part of the document bundle (./deferredParts.ts):
// never before the page's first script, so its top level reads no global.
// The hooks that call these stay in the bundle, and decide there whether a
// call is the pool's at all, so a document that never meets another slot
// never evaluates the parts.
import { namedRefusal } from '../../refusalName';
import type { NavigationHintMessage } from '../../transport/messages';
import { fastCanonicalOrigin } from '../../urlShape';
import { routedPrefix, unrouteURL } from '../modules/Unroute';
import type DocumentClient from './Client';
import type { AcrossNavigation } from './Client';
import { deferred } from './deferred';
import type { Pool } from './pool';
import { siteWindows } from './siteWindows';

const REFUSED_HOST_RE = /^[a-z]+:\/\/[^/]*\.refused\.invalid[:/]/;
const WS_RE = /\s+/;

/** what the NavigationHint module tells the worker with (NavigationHintModule.hint) */
type Hint = (
	url: string,
	allow?: string,
	csp?: NavigationHintMessage['csp'],
) => void;

/**
 * A frame whose parent is a document of another slot, which it cannot
 * reach (NavigationHint judgeFrame). The parent's frame-src, as the
 * document that navigated the frame told the worker (ScriptFacts.framed),
 * judges the navigation here: a refused one is cancelled and goes to a URL
 * whose host names the refused URL (namedRefusal), which the parent's
 * browser frame-src refuses, and the parent's inject reads back (the parent
 * gets Chrome's event). A report-only refusal is not reported: the parent's
 * inject would have to dispatch it.
 */
export function judgeAcross(
	client: DocumentClient,
	event: Event,
	destination: string,
	send: Hint,
): boolean | null {
	const navigate = event as Event & { navigationType?: string };
	if (navigate.navigationType === 'traverse') return null;
	const framed = siteWindows().framedOf(client);
	if (!framed) return null;
	const real = unrouteURL(client, destination);
	if (
		!real ||
		!(real.startsWith('https:') || real.startsWith('http:')) ||
		(real.includes('.refused.invalid') && REFUSED_HOST_RE.test(real))
	)
		return null;
	let url: URL;
	try {
		url = new URL(real);
	} catch (error) {
		return null;
	}
	// (as the parent judges a src it sets: paths compared)
	const refused = framed.policies.some(
		([directive, sources, disposition, self]) => {
			if (directive !== 'frame-src' || disposition !== 'enforce') return false;
			try {
				// (the source matching is a part of its own: ../../cspSources.ts)
				return !deferred('sourcesMatch')(sources, url, new URL(self));
			} catch (error) {
				return false;
			}
		},
	);
	if (refused && navigate.cancelable) {
		event.preventDefault();
		event.stopImmediatePropagation();
		const refusal = namedRefusal(url.href);
		const location = client.global.location;
		if (navigate.navigationType === 'replace') location.replace(refusal);
		else location.assign(refusal);
		return true;
	}
	send(destination, undefined, {
		policies: framed.policies,
		ancestors: client.ancestorOrigins(),
		parent: true,
	});
	return false;
}

/**
 * A frame of another slot asked this window to navigate (DocumentClient
 * navigateAcross) in an envelope with the hub's token: carried out
 * (DocumentClient.acceptAcross, the Sandbox module's) when `source` is a
 * frame somewhere under this window, by the browser's own `parent`
 * (readable on a window of any origin)
 */
export function receiveAcross(
	client: DocumentClient,
	source: unknown,
	request: AcrossNavigation,
) {
	try {
		const sw = siteWindows();
		let context = source;
		for (let depth = 0; depth < 64 && context; depth++) {
			const parent = sw.nativeParentOf(context);
			if (parent === context) return;
			if (parent === client.global) {
				// (a deferred part: Pool is the bundle's, so its index is
				// written here, and checked against it)
				client.pool[7 satisfies Pool.AcceptAcross]?.(request);
				return;
			}
			context = parent;
		}
	} catch (error) {
		// a window that went away
	}
}

/**
 * What the browser names on the origin of a slot of the pool other than
 * this document's (a frame's hop to its slot, the referrer a document of
 * another slot sent), read on this document's own origin: the routes are
 * the same on every slot. `slot`: whether the URL was on a slot's origin
 * (or the hub's), which the page never reads. (The ContentSecurity
 * module's violation reports.)
 */
export function onOwnSlot(
	client: DocumentClient,
	value: string,
): { value: string; slot: boolean } {
	const sites = client.sites;
	if (!sites || value.indexOf('://') === -1) return { value, slot: false };
	let origin: string;
	const fast = fastCanonicalOrigin(value);
	if (fast !== null) {
		origin = fast;
	} else {
		try {
			origin = new URL(value).origin;
		} catch (error) {
			return { value, slot: false };
		}
	}
	const prefix = routedPrefix(client);
	const schemeEnd = prefix.indexOf('://');
	const slash = prefix.indexOf('/', schemeEnd + 3);
	const own = slash === -1 ? prefix : prefix.slice(0, slash);
	if (origin === own || origin === sites.hub) return { value, slot: true };
	if (!sites.origins?.includes(origin)) return { value, slot: false };
	return { value: `${own}${value.slice(origin.length)}`, slot: true };
}

/**
 * The allow attribute the browser reads for a frame whose document may be
 * another slot's (another origin to the browser, so an allowlist of
 * `'src'`, `'self'` or the frame's real origin would name none of it):
 * every feature the page's attribute names, delegated to any origin, but a
 * feature it gives nobody. The frame's documents are served with the policy
 * the page's attribute gives their real origin (src/server/clientHints.ts
 * browserPolicy), as without a pool, where the browser sees every frame as
 * of its parent's origin. (The DOMAttributes module, for a frame that has
 * an allow attribute.)
 */
const isAsciiWs = (c: number): boolean =>
	c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;

function slotContainerPolicySlow(allow: string): string {
	let out = '';
	const len = allow.length;
	let pos = 0;
	while (pos <= len) {
		let semi = allow.indexOf(';', pos);
		if (semi === -1) semi = len;
		let s = pos;
		let e = semi;
		let nonAscii = false;
		while (s < e) {
			const c = allow.charCodeAt(s);
			if (c > 127) {
				nonAscii = true;
				break;
			}
			if (!isAsciiWs(c)) break;
			s++;
		}
		while (e > s && !nonAscii) {
			const c = allow.charCodeAt(e - 1);
			if (c > 127) {
				nonAscii = true;
				break;
			}
			if (!isAsciiWs(c)) break;
			e--;
		}
		pos = semi + 1;
		if (s >= e) continue;
		if (nonAscii) {
			const parts = allow.slice(s, e).trim().split(WS_RE);
			const feature = parts[0];
			if (!feature) continue;
			let none = parts.length > 1;
			for (let i = 1; i < parts.length; i++) {
				const part = parts[i];
				if (
					part.length !== 6 ||
					part.charCodeAt(0) !== 39 ||
					(part !== "'none'" &&
						!(
							(part.charCodeAt(1) | 32) === 110 &&
							(part.charCodeAt(2) | 32) === 111 &&
							(part.charCodeAt(3) | 32) === 110 &&
							(part.charCodeAt(4) | 32) === 101 &&
							part.charCodeAt(5) === 39
						))
				) {
					none = false;
					break;
				}
			}
			const item = `${feature} ${none ? "'none'" : '*'}`;
			out = out ? `${out}; ${item}` : item;
			continue;
		}
		let fEnd = s;
		let hasNonAsciiInner = false;
		while (fEnd < e) {
			const c = allow.charCodeAt(fEnd);
			if (c > 127) {
				hasNonAsciiInner = true;
				break;
			}
			if (isAsciiWs(c)) break;
			fEnd++;
		}
		if (hasNonAsciiInner) {
			const parts = allow.slice(s, e).split(WS_RE);
			const feature = parts[0];
			if (!feature) continue;
			let none = parts.length > 1;
			for (let i = 1; i < parts.length; i++) {
				const part = parts[i];
				if (
					part.length !== 6 ||
					part.charCodeAt(0) !== 39 ||
					(part !== "'none'" &&
						!(
							(part.charCodeAt(1) | 32) === 110 &&
							(part.charCodeAt(2) | 32) === 111 &&
							(part.charCodeAt(3) | 32) === 110 &&
							(part.charCodeAt(4) | 32) === 101 &&
							part.charCodeAt(5) === 39
						))
				) {
					none = false;
					break;
				}
			}
			const item = `${feature} ${none ? "'none'" : '*'}`;
			out = out ? `${out}; ${item}` : item;
			continue;
		}
		const feature = allow.slice(s, fEnd);
		let p = fEnd;
		let sawPart = false;
		let none = true;
		while (p < e) {
			while (p < e) {
				const c = allow.charCodeAt(p);
				if (c > 127) {
					hasNonAsciiInner = true;
					break;
				}
				if (!isAsciiWs(c)) break;
				p++;
			}
			if (hasNonAsciiInner || p >= e) break;
			sawPart = true;
			let pEnd = p;
			while (pEnd < e) {
				const c = allow.charCodeAt(pEnd);
				if (c > 127) {
					hasNonAsciiInner = true;
					break;
				}
				if (isAsciiWs(c)) break;
				pEnd++;
			}
			if (hasNonAsciiInner) break;
			if (
				pEnd - p !== 6 ||
				allow.charCodeAt(p) !== 39 ||
				(allow.charCodeAt(p + 1) | 32) !== 110 ||
				(allow.charCodeAt(p + 2) | 32) !== 111 ||
				(allow.charCodeAt(p + 3) | 32) !== 110 ||
				(allow.charCodeAt(p + 4) | 32) !== 101 ||
				allow.charCodeAt(p + 5) !== 39
			) {
				none = false;
				break;
			}
			p = pEnd;
		}
		if (hasNonAsciiInner) {
			const parts = allow.slice(s, e).split(WS_RE);
			none = parts.length > 1;
			for (let i = 1; i < parts.length; i++) {
				const part = parts[i];
				if (
					part.length !== 6 ||
					part.charCodeAt(0) !== 39 ||
					(part !== "'none'" &&
						!(
							(part.charCodeAt(1) | 32) === 110 &&
							(part.charCodeAt(2) | 32) === 111 &&
							(part.charCodeAt(3) | 32) === 110 &&
							(part.charCodeAt(4) | 32) === 101 &&
							part.charCodeAt(5) === 39
						))
				) {
					none = false;
					break;
				}
			}
		} else if (!sawPart) {
			none = false;
		}
		const item = `${feature} ${none ? "'none'" : '*'}`;
		out = out ? `${out}; ${item}` : item;
	}
	return out;
}

export function slotContainerPolicy(allow: string): string {
	if (!allow) return '';
	const len = allow.length;
	for (let k = 0; k < len; k++) {
		if (allow.charCodeAt(k) > 127) return slotContainerPolicySlow(allow);
	}
	let out = '';
	let start = 0;
	for (;;) {
		let end = allow.indexOf(';', start);
		if (end === -1) end = len;
		let i = start;
		while (i < end && isAsciiWs(allow.charCodeAt(i))) i++;
		let trimEnd = end;
		while (trimEnd > i && isAsciiWs(allow.charCodeAt(trimEnd - 1))) trimEnd--;
		if (i < trimEnd) {
			let fEnd = i;
			while (fEnd < trimEnd && !isAsciiWs(allow.charCodeAt(fEnd))) fEnd++;
			const feature = allow.slice(i, fEnd);
			let j = fEnd;
			let hasToken = false;
			let none = true;
			while (j < trimEnd) {
				while (j < trimEnd && isAsciiWs(allow.charCodeAt(j))) j++;
				if (j >= trimEnd) break;
				hasToken = true;
				const tStart = j;
				while (j < trimEnd && !isAsciiWs(allow.charCodeAt(j))) j++;
				if (
					j - tStart !== 6 ||
					allow.charCodeAt(tStart) !== 39 ||
					(allow.charCodeAt(tStart + 1) | 32) !== 110 ||
					(allow.charCodeAt(tStart + 2) | 32) !== 111 ||
					(allow.charCodeAt(tStart + 3) | 32) !== 110 ||
					(allow.charCodeAt(tStart + 4) | 32) !== 101 ||
					allow.charCodeAt(tStart + 5) !== 39
				) {
					none = false;
					break;
				}
			}
			if (out) out += '; ';
			out += feature + (hasToken && none ? " 'none'" : ' *');
		}
		if (end === len) break;
		start = end + 1;
	}
	return out;
}
