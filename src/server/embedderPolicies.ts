import type { EmbedderPolicy } from '../isolation';

/**
 * What the service worker remembers of each document's and worker's own
 * Cross-Origin-Embedder-Policy, by the routed URL it served them at and by
 * their client id once known (as insecureRequests.ts keeps a document's
 * upgrade-insecure-requests). The browser never sees the page's policy:
 * every proxied document is served with the proxy's own, so that it loads in
 * an isolated host's page, and what the page's policy would refuse (a
 * no-cors load of another origin without a Cross-Origin-Resource-Policy, a
 * worker's script without a policy) is refused here. Kept in memory: a
 * restarted worker forgets it, and the page's loads then go as they did
 * without a policy.
 */
export interface KeptEmbedderPolicy {
	policy: Exclude<EmbedderPolicy, 'unsafe-none'>;
	/**
	 * the policy is a credentialless frame's, whose document sent none of
	 * its own: its dedicated worker starts without one (measured, Chrome 157)
	 */
	frame?: true;
}

const keptUrls = new Map<string, KeptEmbedderPolicy | null>();
const keptClients = new Map<string, KeptEmbedderPolicy | null>();
const KEPT = 512;

const withoutHash = (url: string) => {
	const hash = url.indexOf('#');
	return hash === -1 ? url : url.slice(0, hash);
};

function remember(
	map: Map<string, KeptEmbedderPolicy | null>,
	key: string,
	value: KeptEmbedderPolicy | null,
) {
	map.delete(key);
	if (map.size >= KEPT) {
		let drop = Math.max(1, KEPT >> 3);
		for (const old of map.keys()) {
			map.delete(old);
			if (--drop === 0) break;
		}
	}
	map.set(key, value);
}

/**
 * The document or worker served at `routed` (to the client `clientId`) has
 * this embedder policy; null says it has none, so an earlier document's at
 * the same URL is forgotten
 */
export function rememberEmbedderPolicy(
	routed: string,
	clientId: string | undefined,
	policy: KeptEmbedderPolicy | null,
) {
	const url = withoutHash(routed);
	if (policy || keptUrls.has(url)) remember(keptUrls, url, policy);
	if (clientId) {
		if (policy) remember(keptClients, clientId, policy);
		else keptClients.delete(clientId);
	}
}

/** the embedder policy of the client, or of the document at one of `routed` (its URL, its referrer) */
export function embedderPolicyOf(
	clientId: string | undefined,
	...routed: (string | null | undefined)[]
): KeptEmbedderPolicy | null {
	if (clientId && keptClients.size) {
		const own = keptClients.get(clientId);
		if (own !== undefined) return own;
	}
	if (!keptUrls.size) return null;
	for (let i = 0; i < routed.length; i++) {
		const url = routed[i];
		if (!url) continue;
		const policy = keptUrls.get(withoutHash(url));
		if (policy !== undefined) {
			if (clientId) remember(keptClients, clientId, policy);
			return policy;
		}
	}
	return null;
}
