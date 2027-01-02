// The referrer policy of the element that started a navigation in a fresh
// browsing context (src/inject/dom/modules/IFrame.ts): a deferred part
// (./deferred.ts), read only when a frame's navigation goes on in a fresh
// context. Its top level reads no global (./deferredParts.ts).

const isAsciiWs = (c: number): boolean =>
	c === 32 || c === 9 || c === 10 || c === 12 || c === 13;

function hasWordToken(lower: string, token: string): boolean {
	const tlen = token.length;
	const llen = lower.length;
	if (!tlen || llen < tlen) return false;
	let pos = lower.indexOf(token);
	while (pos !== -1) {
		const leftOk = pos === 0 || isAsciiWs(lower.charCodeAt(pos - 1));
		const end = pos + tlen;
		const rightOk = end === llen || isAsciiWs(lower.charCodeAt(end));
		if (leftOk && rightOk) return true;
		pos = lower.indexOf(token, pos + 1);
	}
	return false;
}

const REFERRER_POLICIES: Record<string, ReferrerPolicy> = {
	__proto__: null,
	'no-referrer': 'no-referrer',
	'no-referrer-when-downgrade': 'no-referrer-when-downgrade',
	origin: 'origin',
	'origin-when-cross-origin': 'origin-when-cross-origin',
	'same-origin': 'same-origin',
	'strict-origin': 'strict-origin',
	'strict-origin-when-cross-origin': 'strict-origin-when-cross-origin',
	'unsafe-url': 'unsafe-url',
} as unknown as Record<string, ReferrerPolicy>;

/**
 * The referrer policy the element that started a navigation asks for
 * itself: none at all for `rel=noreferrer` (a link's, a form's), else a
 * link's `referrerpolicy`; '' for the document's own. The hooked getters
 * answer with what the page wrote.
 */
export function sourcePolicy(
	source: Element | null | undefined,
): ReferrerPolicy {
	if (!source) return '';
	try {
		const name = source.nodeName;
		const link = name === 'A' || name === 'AREA';
		// a form's submitter: the form's own rel counts
		const owner = link
			? source
			: ((source as HTMLButtonElement).form ?? source);
		const rel = owner.getAttribute('rel');
		if (rel && rel.length >= 10) {
			if (rel === 'noreferrer' || rel === 'noopener noreferrer')
				return 'no-referrer';
			const lower = rel.toLowerCase();
			if (lower === 'noreferrer' || hasWordToken(lower, 'noreferrer'))
				return 'no-referrer';
		}
		if (link) {
			const attr = source.getAttribute('referrerpolicy');
			if (attr) {
				const matched = REFERRER_POLICIES[attr.toLowerCase()];
				if (matched) return matched;
			}
		}
	} catch (error) {
		// an element of another kind: the document's
	}
	return '';
}
