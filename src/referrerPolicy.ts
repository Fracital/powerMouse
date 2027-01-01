/** the policy a request gets when neither its document nor its initiator set one */
export const DEFAULT_REFERRER_POLICY = 'strict-origin-when-cross-origin';

function fullReferer(source: URL): string {
	if (!source.username && !source.password) {
		const href = source.href;
		const hash = href.indexOf('#');
		return hash === -1 ? href : href.slice(0, hash);
	}
	const stripped = new URL(source);
	stripped.hash = '';
	stripped.username = '';
	stripped.password = '';
	return stripped.toString();
}

/**
 * The Referer a browser sends from `source` to `target` under `policy`
 * (Referrer Policy, "determine request's referrer"), for the real origins.
 * Null means no header. The same value is the `document.referrer` of the
 * document a navigation creates. The service worker applies it to every
 * request and the inject to a nested document whose initiator the worker
 * could not see: every proxied page shares the proxy origin, so the
 * browser's own reduction is wrong for the real ones.
 */
export function refererFor(
	source: URL,
	target: URL,
	policy: string,
): string | null {
	if (policy === 'no-referrer') return null;
	// a document whose URL is not http(s) (about:blank, data:, an inline
	// document's stand-in) has no referrer to send: the spec's "strip url"
	const sourceProtocol = source.protocol;
	if (sourceProtocol !== 'http:' && sourceProtocol !== 'https:') return null;
	switch (policy) {
		case 'unsafe-url':
			return fullReferer(source);
		case 'origin':
			return `${source.origin}/`;
		case 'same-origin':
			return source.origin === target.origin ? fullReferer(source) : null;
		case 'strict-origin':
			return sourceProtocol === 'https:' && target.protocol !== 'https:'
				? null
				: `${source.origin}/`;
		case 'no-referrer-when-downgrade':
			return sourceProtocol === 'https:' && target.protocol !== 'https:'
				? null
				: fullReferer(source);
		case 'origin-when-cross-origin': {
			const sourceOrigin = source.origin;
			return sourceOrigin === target.origin
				? fullReferer(source)
				: `${sourceOrigin}/`;
		}
		default: {
			// strict-origin-when-cross-origin
			const sourceOrigin = source.origin;
			if (sourceOrigin === target.origin) return fullReferer(source);
			return sourceProtocol === 'https:' && target.protocol !== 'https:'
				? null
				: `${sourceOrigin}/`;
		}
	}
}

/**
 * What the service worker tells a document's shell about its referrer:
 * the value it computed (empty for none), or, when the browser sent only
 * the proxy origin and the initiator is unknown to the worker, the policy
 * the inject applies to the parent document it can see.
 */
export type ReferrerInfo = { referrer: string } | { policy: string };
