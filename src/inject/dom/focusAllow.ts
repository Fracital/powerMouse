/**
 * A frame's real allow for focus-without-user-activation. Chrome 158 turns
 * the feature off in a frame under any sandbox, and in every frame below
 * it, unless the frame's own allow names it (no sandbox token lifts it, nor
 * any header). Every proxied document is under the controller's sandbox,
 * so a frame of a proxied page that natively has the feature has it only
 * when its real allow names it. What the page wrote (or that it wrote none)
 * stays in the marker, and the browser is given the page's directives with
 * the feature's decided as natively for the frame's document (measured on
 * 158):
 * - no directive for it: on, unless the page's sandbox is on the frame
 * - the first directive for it decides (its name is case-sensitive; an
 *   upper-case one is no feature, and warns)
 * - no allowlist is `'src'`; `*` and `'src'` match any document, an opaque
 *   one too (data:, a sandbox without allow-same-origin); `'self'` the
 *   parent's origin; an origin itself; `'none'` with others is nothing
 * - a frame's document is of its src's origin, of the parent's for a
 *   srcdoc, about:blank, javascript: or none, opaque for data: and under a
 *   sandbox without allow-same-origin
 * The parent's own policy is the browser's to apply (the real allow cannot
 * give more than the real parent has), and a document the worker serves
 * gets the Permissions-Policy header the container policy makes of the
 * page's allow on top (src/server/clientHints.ts).
 */

import { fastCanonicalOrigin } from '../../urlShape';

export const FOCUS_FEATURE = 'focus-without-user-activation';

// Chrome splits an allow attribute's directives on ASCII whitespace
const SPACE = /[\t\n\f\r ]+/;

const isAllowWs = (c: number): boolean =>
	c === 32 || c === 9 || c === 10 || c === 13 || c === 12;

/** the allowlist of the first directive of `allow` naming the feature, or null */
function focusAllowlist(allow: string): string[] | null {
	if (!allow.includes(FOCUS_FEATURE)) return null;
	const featLen = FOCUS_FEATURE.length;
	const len = allow.length;
	let start = 0;
	for (;;) {
		const semi = allow.indexOf(';', start);
		const end = semi === -1 ? len : semi;
		let s = start;
		while (s < end && isAllowWs(allow.charCodeAt(s))) s++;
		if (
			end - s >= featLen &&
			allow.indexOf(FOCUS_FEATURE, s) === s &&
			(end - s === featLen || isAllowWs(allow.charCodeAt(s + featLen)))
		) {
			const tokens: string[] = [];
			let i = s + featLen;
			while (i < end) {
				while (i < end && isAllowWs(allow.charCodeAt(i))) i++;
				if (i >= end) break;
				let tEnd = allow.indexOf(' ', i);
				if (tEnd === -1 || tEnd > end) tEnd = end;
				for (let j = i; j < tEnd; j++) {
					if (isAllowWs(allow.charCodeAt(j))) {
						tEnd = j;
						break;
					}
				}
				tokens.push(allow.slice(i, tEnd));
				i = tEnd;
			}
			return tokens;
		}
		if (semi === -1) break;
		start = semi + 1;
	}
	return null;
}

/**
 * Whether Chrome takes `token` for no origin and warns of it (`Unrecognized
 * origin`): kept as it is, the browser warns as natively and it matches no
 * document. A token it would take for an origin is dropped, as it names a
 * document of the page's world, never the proxy's (a wildcard, a blob:
 * URL and an IPv6 host are none to Chrome 158's allow attribute, measured)
 */
function unrecognized(token: string): boolean {
	const lower = token.toLowerCase();
	if (
		token === '*' ||
		lower === "'self'" ||
		lower === "'src'" ||
		lower === "'none'"
	)
		return false;
	if (token.includes('*') || token.includes('[') || lower.startsWith('blob:'))
		return true;
	if (fastCanonicalOrigin(token) !== null) return false;
	try {
		return new URL(token).origin === 'null';
	} catch (error) {
		return true;
	}
}

/** whether `allowlist` lets a document of origin `target` (null: opaque) under a parent of `self` have the feature */
function matches(
	allowlist: string[],
	target: string | null,
	self: string,
): boolean {
	const len = allowlist.length;
	if (!len) return true;
	for (let i = 0; i < len; i++) {
		const token = allowlist[i];
		const c0 = token.charCodeAt(0);
		if (c0 === 42 && token.length === 1) return true;
		if (c0 === 39) {
			const lower = token.toLowerCase();
			if (lower === "'src'") return true;
			if (target === null || lower === "'none'") return false;
			if (lower === "'self'") {
				if (target === self && self !== 'null') return true;
				continue;
			}
			continue;
		}
		if (target === null) return false;
		if (token.includes('*') || token.includes('[')) continue;
		if (
			(c0 | 32) === 98 &&
			token.length >= 5 &&
			(token.charCodeAt(1) | 32) === 108 &&
			(token.charCodeAt(2) | 32) === 111 &&
			(token.charCodeAt(3) | 32) === 98 &&
			token.charCodeAt(4) === 58
		)
			continue;
		const fast = fastCanonicalOrigin(token);
		if (fast !== null) {
			if (fast === target) return true;
			continue;
		}
		try {
			const origin = new URL(token).origin;
			if (origin !== 'null' && origin === target) return true;
		} catch (error) {
			continue;
		}
	}
	return false;
}

export interface FrameFocus {
	/** the page's sandbox on the frame, null for none */
	sandbox: string | null;
	/** the origin of the frame's document, null for an opaque one */
	target: string | null;
	/** the parent document's origin (the page's) */
	self: string;
	/** a frame of the site pool, whose documents are of other real origins */
	pool: boolean;
	/** the real allow of the page's other directives (`allow` itself when null) */
	base?: string;
	/** the hidden allow (MutationObserver hiddenAllow) */
	hidden: (granted: boolean) => string;
}

/** the real allow of a frame whose page allow is `allow` (null: none) */
export function focusAllow(allow: string | null, frame: FrameFocus): string {
	if (allow === null) return frame.hidden(frame.sandbox === null);
	const base = frame.base ?? allow;
	const allowlist = focusAllowlist(allow);
	if (allowlist === null)
		return frame.sandbox !== null
			? base
			: `${base.trim() ? `${base}; ` : ''}${FOCUS_FEATURE} *`;
	const granted = matches(allowlist, frame.target, frame.self);
	// (a pool's slot policy names no origin at all)
	const kept = frame.pool ? [] : allowlist.filter(unrecognized);
	// `*` lets any document the frame shows have it, as natively; the
	// others the document of the frame's src: `'src'` is its real one
	if (granted) kept.push(frame.pool || allowlist.includes('*') ? '*' : "'src'");
	let keptStr = "'none'";
	if (kept.length) {
		keptStr = kept[0];
		for (let i = 1; i < kept.length; i++) keptStr += ' ' + kept[i];
	}
	const directive = `${FOCUS_FEATURE} ${keptStr}`;
	if (!base) return directive;
	if (base.length < FOCUS_FEATURE.length || base.indexOf(FOCUS_FEATURE) === -1)
		return `${base.trim() ? `${base}; ` : ''}${directive}`;
	const featLen = FOCUS_FEATURE.length;
	let pos = 0;
	const baseLen = base.length;
	while (pos <= baseLen) {
		let semi = base.indexOf(';', pos);
		if (semi === -1) semi = baseLen;
		let s = pos;
		let e = semi;
		let nonAscii = false;
		while (s < e) {
			const c = base.charCodeAt(s);
			if (c > 127) {
				nonAscii = true;
				break;
			}
			if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12 && c !== 11)
				break;
			s++;
		}
		if (nonAscii) {
			const trimmed = base.slice(pos, semi).trim();
			if (
				trimmed.length >= featLen &&
				(trimmed.length === featLen || SPACE.test(trimmed[featLen])) &&
				trimmed.startsWith(FOCUS_FEATURE)
			) {
				return `${base.slice(0, pos)}${pos > 0 ? ' ' : ''}${directive}${base.slice(semi)}`;
			}
		} else {
			while (e > s) {
				const c = base.charCodeAt(e - 1);
				if (c > 127) {
					nonAscii = true;
					break;
				}
				if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12 && c !== 11)
					break;
				e--;
			}
			if (nonAscii) {
				const trimmed = base.slice(s, semi).trim();
				if (
					trimmed.length >= featLen &&
					(trimmed.length === featLen || SPACE.test(trimmed[featLen])) &&
					trimmed.startsWith(FOCUS_FEATURE)
				) {
					return `${base.slice(0, pos)}${pos > 0 ? ' ' : ''}${directive}${base.slice(semi)}`;
				}
			} else if (
				e - s >= featLen &&
				(e - s === featLen || SPACE.test(base[s + featLen])) &&
				base.startsWith(FOCUS_FEATURE, s)
			) {
				return `${base.slice(0, pos)}${pos > 0 ? ' ' : ''}${directive}${base.slice(semi)}`;
			}
		}
		if (semi === baseLen) break;
		pos = semi + 1;
	}
	return `${base.trim() ? `${base}; ` : ''}${directive}`;
}
