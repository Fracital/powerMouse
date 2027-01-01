import type { MixedContentNotice } from '../mixedContent';
import { MIXED_CONTENT_NOTICE } from '../transport/messages';

declare const clients: Clients | undefined;

/**
 * The documents whose policy upgrades insecure requests (a CSP header or
 * meta with upgrade-insecure-requests, or a parent's), by the routed URL
 * the worker served them at and by their client id once known. The
 * browser never sees the page's policy (the worker strips it), so its
 * requests are upgraded here. Kept in memory: a restarted worker forgets
 * it, and the page's requests then go out as written.
 */
const upgradingUrls = new Set<string>();
const upgradingClients = new Set<string>();
const KEPT = 512;
const WINDOW_QUERY: ClientQueryOptions = { type: 'window' };

const withoutHash = (url: string) => {
	const hash = url.indexOf('#');
	return hash === -1 ? url : url.slice(0, hash);
};

function remember(set: Set<string>, key: string) {
	set.delete(key);
	if (set.size >= KEPT) {
		let removed = 0;
		const target = Math.max(1, KEPT >> 3);
		for (const oldest of set.values()) {
			set.delete(oldest);
			if (++removed >= target) break;
		}
	}
	set.add(key);
}

/**
 * The document served at `routed` (to the client `clientId`) upgrades its
 * insecure requests; `enabled = false` forgets an earlier document's entry
 * at the same URL and client.
 */
export function rememberUpgradeInsecure(
	routed: string,
	clientId?: string,
	enabled = true,
) {
	const url = withoutHash(routed);
	if (enabled) {
		remember(upgradingUrls, url);
		if (clientId) remember(upgradingClients, clientId);
	} else {
		upgradingUrls.delete(url);
		if (clientId) upgradingClients.delete(clientId);
	}
}

/** whether the client, or the document at one of `routed` (its URL, its referrer), upgrades insecure requests */
export function upgradesInsecure(
	clientId: string | undefined,
	...routed: (string | null | undefined)[]
): boolean {
	if (clientId && upgradingClients.size && upgradingClients.has(clientId))
		return true;
	if (!upgradingUrls.size) return false;
	for (let i = 0; i < routed.length; i++) {
		const url = routed[i];
		if (url && upgradingUrls.has(withoutHash(url))) {
			if (clientId) remember(upgradingClients, clientId);
			return true;
		}
	}
	return false;
}

/**
 * Hand the page the console notices Chrome would have printed: to the
 * client that made the request, or for a navigation (which has none yet)
 * to the window at its referrer, the parent that asked for it. Never
 * awaited by the request.
 */
export async function postNotices(
	notices: MixedContentNotice[],
	clientId: string | undefined,
	referrer: string | null,
) {
	if (!notices.length || typeof clients === 'undefined') return;
	try {
		let client: Client | undefined;
		if (clientId) client = await clients.get(clientId);
		else if (referrer) {
			const target = withoutHash(referrer);
			const list = await clients.matchAll(WINDOW_QUERY);
			for (let i = 0; i < list.length; i++) {
				if (withoutHash(list[i].url) === target) {
					client = list[i];
					break;
				}
			}
		}
		client?.postMessage({ [MIXED_CONTENT_NOTICE]: notices });
	} catch (error) {
		// the client went away: nobody to tell
	}
}
