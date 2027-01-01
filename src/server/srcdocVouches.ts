// The about:srcdoc documents a routed document vouched for (SRCDOC_VOUCH in
// src/transport/messages.ts). A srcdoc document's URL names no origin, and
// under a no-referrer policy its requests carry no Referer: the worker would
// judge them as an opaque origin's. The document's inject makes a token as
// it starts, its nearest routed ancestor vouches for the token (the worker
// binds it to that ancestor's real origin and partition, as it reads them
// from the ancestor's own route), and the document's own client claims it:
// from then on that client is judged as that origin. The binding is kept
// with the other clients whose URL names no origin (blobOrigins), so a
// service worker restart does not lose it.
//
// The two messages come from two clients, in either order, and the frame's
// first requests (what the preload scanner finds while the inject loads)
// can come before both: a request of an about:srcdoc client the worker
// cannot place another way waits a little for its claim.
import { knownOriginOf, knownTopSiteOf, recordBlobOrigin } from './blobOrigins';

export interface Vouched {
	origin: string;
	/** the top-level site of its partition (src/partition.ts), null for first-party */
	top: string | null;
}

/** how long a vouch waits for its claim, or a claim for its vouch */
const PAIR_MS = 10_000;
/** how long a request of an unplaced about:srcdoc client waits for its claim */
const CLAIM_WAIT_MS = 1_500;
/** the clients known to have no binding, oldest first out */
const UNBOUND_KEPT = 256;
/** cap on unpaired vouches and claimants, oldest first out */
const MAX_PENDING = 512;

const vouches = new Map<string, Vouched & { expires: number }>();
const claimants = new Map<string, { client: string; expires: number }>();
/** clients that claimed nothing, or never claimed while a request waited */
const unbound = new Set<string>();
const waiters = new Map<string, Set<(vouched: Vouched | null) => void>>();
/** monotonic counter bumped on every settle so boundClient detects concurrent claims */
let settleEpoch = 0;
/** full real URL of a dialing-mode (just-call-stomp) document, keyed by clientId */
const calledUrls = new Map<string, string>();

const keyOf = (clientId: string) => `srcdoc:${clientId}`;

function sweep(now: number) {
	if (vouches.size) {
		for (const [token, entry] of vouches) {
			if (entry.expires <= now) vouches.delete(token);
			else break;
		}
	}
	if (claimants.size) {
		for (const [token, entry] of claimants) {
			if (entry.expires <= now) claimants.delete(token);
			else break;
		}
	}
}

function settle(clientId: string, vouched: Vouched | null) {
	settleEpoch++;
	if (vouched) {
		unbound.delete(clientId);
		recordBlobOrigin(keyOf(clientId), vouched.origin, clientId, vouched.top);
	} else {
		if (unbound.size >= UNBOUND_KEPT) {
			let drop = Math.max(1, UNBOUND_KEPT >> 3);
			for (const old of unbound.values()) {
				unbound.delete(old);
				if (--drop === 0) break;
			}
		}
		unbound.add(clientId);
	}
	const waiting = waiters.get(clientId);
	if (waiting) {
		waiters.delete(clientId);
		for (const wake of waiting) wake(vouched);
	}
}

/** a routed document of `vouched.origin` vouched for `token` */
export function vouch(token: string, vouched: Vouched) {
	const now = performance.now();
	sweep(now);
	const claimant = claimants.get(token);
	if (claimant) {
		claimants.delete(token);
		settle(claimant.client, vouched);
	} else {
		vouches.delete(token);
		if (vouches.size >= MAX_PENDING) {
			let drop = Math.max(1, MAX_PENDING >> 3);
			for (const old of vouches.keys()) {
				vouches.delete(old);
				if (--drop === 0) break;
			}
		}
		vouches.set(token, { ...vouched, expires: now + PAIR_MS });
	}
}

/**
 * Just call stomp (./called.ts): a blank frame's client called for a
 * document of `origin`, which it shows at the top of its tab (first-party):
 * it is bound as a vouched one is, with no token
 */
export function bindCalled(clientId: string, origin: string, url?: string) {
	if (url) {
		calledUrls.delete(clientId);
		if (calledUrls.size >= 512) {
			let drop = 64;
			for (const old of calledUrls.keys()) {
				calledUrls.delete(old);
				if (--drop === 0) break;
			}
		}
		calledUrls.set(clientId, url);
	}
	settle(clientId, { origin, top: null });
}

/**
 * An about:srcdoc client presented `token`: it is of the origin vouched
 * for it. An empty token says none vouches for it.
 */
export function claim(token: string, clientId: string) {
	if (token === '') {
		settle(clientId, null);
		return;
	}
	const now = performance.now();
	sweep(now);
	const entry = vouches.get(token);
	if (entry) {
		vouches.delete(token);
		settle(clientId, { origin: entry.origin, top: entry.top });
	} else {
		claimants.delete(token);
		if (claimants.size >= MAX_PENDING) {
			let drop = Math.max(1, MAX_PENDING >> 3);
			for (const old of claimants.keys()) {
				claimants.delete(old);
				if (--drop === 0) break;
			}
		}
		claimants.set(token, { client: clientId, expires: now + PAIR_MS });
	}
}

/**
 * What an about:srcdoc client is bound as, null for none. With `wait`, a
 * client that has not claimed yet is waited for a little (once: one that
 * never claims is not waited for again).
 */
export async function boundClient(
	clientId: string,
	wait: boolean,
): Promise<{ client: URL; top: string | null; url?: string } | null> {
	const key = keyOf(clientId);
	for (;;) {
		const before = settleEpoch;
		const client = await knownOriginOf(key);
		if (client) {
			return {
				client,
				top: await knownTopSiteOf(key),
				url: calledUrls.get(clientId),
			};
		}
		if (settleEpoch !== before) continue;
		break;
	}
	if (!wait || unbound.has(clientId)) return null;
	const vouched = await new Promise<Vouched | null>((resolve) => {
		let set = waiters.get(clientId);
		if (!set) waiters.set(clientId, (set = new Set()));
		const wake = (result: Vouched | null) => {
			clearTimeout(timer);
			resolve(result);
		};
		const timer = setTimeout(() => {
			set.delete(wake);
			settle(clientId, null);
			resolve(null);
		}, CLAIM_WAIT_MS);
		set.add(wake);
	});
	if (!vouched) return null;
	try {
		return {
			client: new URL(vouched.origin),
			top: vouched.top,
			url: calledUrls.get(clientId),
		};
	} catch {
		return null;
	}
}
