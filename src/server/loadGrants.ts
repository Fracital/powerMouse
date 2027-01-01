/**
 * Load grants: what lets the inject copy a page's load for a document no
 * service worker controls (an about:blank frame or popup, whose own
 * requests never reach this worker). The copy is a fetch from the nearest
 * controlled document, which the worker must judge as the load it stands
 * for (an image of another origin is read whole, where a page's own fetch
 * of it is refused). A header any realm can write cannot say so: the
 * inject announces each such request beforehand on a MessagePort its client
 * opened before any of the page's script ran (LOAD_CHANNEL), under a token
 * it made, and the request carries the token (LOAD_HEADER).
 *
 * A grant is for one request: the client that announced it, the URL and
 * the load it named, taken once, gone after GRANT_TTL_MS. A request whose
 * token names no such grant is the page's own, judged by its real mode.
 * The worker takes one channel per client for as long as it lives; what it
 * keeps is bounded (CHANNELS_KEPT, GRANTS_KEPT, GRANTS_PER_CLIENT).
 *
 * The first channel a client opens is its inject's when this worker served
 * the client's document: the bundle opens it before any of the page's
 * script runs. A worker that restarted has no channels and served none of
 * the documents it finds, and a channel any realm of such a client offers
 * first is not known to be the inject's. So that client is challenged: the
 * worker sends it a nonce (SW_REVIVE, `load`), and takes the channel that
 * comes back with it. Every listener of the client hears the nonce, in the
 * order they were added, and the inject added its own before the page ran:
 * its answer is posted first, and messages of one client arrive in order.
 * A token from a client without a channel challenges it the same way; the
 * inject then tells its last few announcements again.
 */
import { SW_REVIVE } from '../transport/messages';
import { fastHttpStripHash } from '../urlShape';
import { isInlineToken } from './inline';

/** how long an announced load waits for its request */
export const GRANT_TTL_MS = 30_000;
/** how long a request waits for its announcement (the two travel apart) */
export const GRANT_WAIT_MS = 1_000;
/** announcements kept in all, and for one client: the oldest go first */
export const GRANTS_KEPT = 2048;
export const GRANTS_PER_CLIENT = 512;
/** the longest URL an announcement may name */
const URL_MAX = 16_384;
/** channels kept: past it, those of clients that are gone are closed */
export const CHANNELS_KEPT = 512;
/** tokens remembered as taken, so that a replay is answered at once */
const SPENT_KEPT = 1024;
const LOAD = /^(?:\^|\^?[a-z]+(?: [a-z-]+)?)$/;

interface Grant {
	client: string;
	url: string;
	load: string;
	expires: number;
}

const channels = new Map<string, MessagePort>();
const grants = new Map<string, Grant>();
const perClient = new Map<string, number>();
const spent = new Set<string>();
const waiting = new Map<string, (grant: Grant | null) => void>();
/** the clients whose documents this worker served, oldest first out */
const served = new Set<string>();
/** how many served clients are remembered */
const SERVED_KEPT = 4096;
/** clients challenged to open their channel again: the nonce, and when; oldest first out */
const challenges = new Map<string, { nonce: string; at: number }>();
/** how long a challenge stands before another may be sent */
const CHALLENGE_MS = 5_000;
const MATCH_WINDOWS = { type: 'window' } as const;
const ignore = () => {};
let sweeping = false;

/** fast path for canonical http/https URLs with no fragment normalization needed */
function fastHttpStripHash(url: string): string | null {
	const len = url.length;
	let start: number;
	if (len > 8 && url.startsWith('https://')) start = 8;
	else if (len > 7 && url.startsWith('http://')) start = 7;
	else return null;
	let i = start;
	let lastDot = start - 1;
	while (i < len) {
		const c = url.charCodeAt(i);
		if (c === 47) break;
		if (c === 46) {
			if (i === lastDot + 1) return null;
			lastDot = i;
		} else if (!(
			(c >= 97 && c <= 122) ||
			(c >= 48 && c <= 57) ||
			(c === 45 && i !== lastDot + 1)
		))
			return null;
		if (
			c === 45 &&
			i === lastDot + 4 &&
			url.charCodeAt(i - 3) === 120 &&
			url.charCodeAt(i - 2) === 110 &&
			url.charCodeAt(i - 1) === 45
		)
			return null;
		i++;
	}
	if (
		i === start ||
		i === len ||
		url.charCodeAt(i - 1) === 46 ||
		url.charCodeAt(i - 1) === 45
	)
		return null;
	let hash = -1;
	for (let j = i; j < len; j++) {
		const c = url.charCodeAt(j);
		if (c === 35) {
			hash = j;
			break;
		}
		if (
			c <= 32 ||
			c >= 127 ||
			c === 34 ||
			c === 39 ||
			c === 60 ||
			c === 62 ||
			c === 92 ||
			c === 96 ||
			c === 123 ||
			c === 125
		)
			return null;
		if (c === 46 && url.charCodeAt(j - 1) === 47) {
			const next = j + 1 < len ? url.charCodeAt(j + 1) : 0;
			if (next === 0 || next === 47 || next === 63 || next === 35) return null;
			if (next === 46) {
				const after = j + 2 < len ? url.charCodeAt(j + 2) : 0;
				if (after === 0 || after === 47 || after === 63 || after === 35)
					return null;
			}
		}
	}
	return hash === -1 ? url : url.slice(0, hash);
}

/** a URL as two requests for it compare: absolute, without its fragment */
function comparable(url: string): string | null {
	const fast = fastHttpStripHash(url);
	if (fast !== null) return fast;
	try {
		const parsed = new URL(url);
		parsed.hash = '';
		return parsed.href;
	} catch (error) {
		return null;
	}
}

function forget(token: string, known?: Grant) {
	const grant = known ?? grants.get(token);
	if (!grant) return;
	grants.delete(token);
	const count = (perClient.get(grant.client) ?? 1) - 1;
	if (count > 0) perClient.set(grant.client, count);
	else perClient.delete(grant.client);
}

function spend(token: string) {
	spent.add(token);
	if (spent.size > SPENT_KEPT) {
		const oldest = spent.values().next().value;
		if (oldest !== undefined) spent.delete(oldest);
	}
}

function announce(client: string, data: unknown) {
	const message = data as Partial<Record<string, unknown>> | null;
	if (
		!message ||
		typeof message !== 'object' ||
		typeof message.token !== 'string' ||
		!isInlineToken(message.token) ||
		typeof message.url !== 'string' ||
		message.url.length > URL_MAX ||
		typeof message.load !== 'string' ||
		!LOAD.test(message.load)
	)
		return;
	const { token } = message;
	// a token is announced once: a second announcement cannot replace it,
	// nor bring a taken one back
	if (grants.has(token) || spent.has(token)) return;
	const url = comparable(message.url);
	if (url === null) return;
	const now = performance.now();
	const grant: Grant = {
		client,
		url,
		load: message.load,
		expires: now + GRANT_TTL_MS,
	};
	// its request is here already
	const waiter = waiting.get(token);
	if (waiter) {
		waiting.delete(token);
		waiter(grant);
		return;
	}
	for (const [kept, entry] of grants) {
		if (entry.expires > now) break;
		forget(kept, entry);
	}
	if ((perClient.get(client) ?? 0) >= GRANTS_PER_CLIENT)
		for (const [kept, entry] of grants)
			if (entry.client === client) {
				forget(kept, entry);
				break;
			}
	if (grants.size >= GRANTS_KEPT) {
		const first = grants.entries().next().value;
		if (first) forget(first[0], first[1]);
	}
	grants.set(token, grant);
	perClient.set(client, (perClient.get(client) ?? 0) + 1);
}

/**
 * This worker is answering the navigation that makes `client`'s document:
 * the first channel that client opens is its inject's.
 */
export function servedLoadClient(client: string | undefined) {
	if (!client) return;
	served.add(client);
	if (served.size > SERVED_KEPT) {
		const oldest = served.values().next().value;
		if (oldest !== undefined) served.delete(oldest);
	}
}

/**
 * A client's load channel, for as long as this worker lives: the first it
 * opens when this worker served its document (its inject opens it before
 * any of its page's script runs), else the first that comes with the nonce
 * the worker challenged the client with (`answer`); an offer without it
 * is what starts the challenge. Whether it was taken.
 */
export function openLoadChannel(
	client: string,
	port: MessagePort,
	answer?: unknown,
): boolean {
	if (channels.has(client)) {
		port.close();
		return false;
	}
	if (!served.has(client)) {
		const challenge = challenges.get(client);
		if (
			challenge === undefined ||
			typeof answer !== 'string' ||
			answer !== challenge.nonce
		) {
			port.close();
			ask(client);
			return false;
		}
		challenges.delete(client);
	}
	channels.set(client, port);
	port.onmessage = (event) => {
		if (event.data === null) {
			port.onmessage = null;
			try {
				port.close();
			} catch {
				// channel port already closed
			}
			if (channels.get(client) === port) channels.delete(client);
			return;
		}
		announce(client, event.data);
	};
	// the inject uses a channel it opened again only once it hears this
	try {
		port.postMessage(true);
	} catch {
		port.onmessage = null;
		try {
			port.close();
		} catch {
			// channel port already closed
		}
		if (channels.get(client) === port) channels.delete(client);
		return false;
	}
	if (channels.size > CHANNELS_KEPT && !sweeping) sweepChannels().catch(ignore);
	return true;
}

/** post `message` to the document `client` on its channel; whether it has one */
export function tellLoadClient(client: string, message: unknown): boolean {
	const port = channels.get(client);
	if (!port) return false;
	try {
		port.postMessage(message);
		return true;
	} catch {
		return false;
	}
}

/** close the channels of clients that are gone */
async function sweepChannels() {
	if (sweeping) return;
	sweeping = true;
	try {
		const list = await (
			self as unknown as ServiceWorkerGlobalScope
		).clients.matchAll(MATCH_WINDOWS);
		const alive = new Set<string>();
		for (let i = 0; i < list.length; i++) alive.add(list[i].id);
		for (const [client, port] of channels)
			if (!alive.has(client)) {
				port.onmessage = null;
				try {
					port.close();
				} catch {
					// channel port already closed
				}
				channels.delete(client);
			}
	} finally {
		sweeping = false;
	}
}

const NONCE_ALPHABET =
	'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const NONCE_BYTES = new Uint8Array(22);

/** a nonce: 22 random characters of base64url */
function nonce(): string {
	crypto.getRandomValues(NONCE_BYTES);
	let text = '';
	for (let i = 0; i < NONCE_BYTES.length; i++)
		text += NONCE_ALPHABET[NONCE_BYTES[i] & 63];
	return text;
}

/**
 * Challenge a client that has no channel to open one (this worker
 * restarted under it): one challenge stands at a time, so no offer or
 * request of the page's can replace the nonce the inject is answering.
 * Whether its channel may still come: it was challenged now, or within the
 * time a request waits.
 */
function ask(client: string): boolean {
	const now = performance.now();
	const before = challenges.get(client);
	if (before !== undefined && now - before.at < CHALLENGE_MS)
		return now - before.at < GRANT_WAIT_MS;
	const challenge = { nonce: nonce(), at: now };
	challenges.delete(client);
	challenges.set(client, challenge);
	if (challenges.size > CHANNELS_KEPT) {
		const oldest = challenges.keys().next().value;
		if (oldest !== undefined) challenges.delete(oldest);
	}
	(self as unknown as ServiceWorkerGlobalScope).clients
		.get(client)
		.then((found) =>
			found?.postMessage({ [SW_REVIVE]: { load: challenge.nonce } }),
		)
		.catch(ignore);
	return true;
}

/**
 * The load a request's LOAD_HEADER was granted as, once: null for a value
 * that is no token, a token nothing announced (waited for briefly when its
 * client has a channel or was just challenged for one, since the announcement
 * and the request travel apart), one taken before, one of another client or for another URL, or
 * an expired one.
 */
export async function takeLoadGrant(
	header: string | null,
	client: string | undefined,
	url: string,
): Promise<string | null> {
	if (header === null || !client || !isInlineToken(header)) return null;
	if (spent.has(header)) return null;
	let grant = grants.get(header) ?? null;
	if (grant) forget(header, grant);
	else if ((channels.has(client) || ask(client)) && !waiting.has(header))
		grant = await new Promise<Grant | null>((resolve) => {
			let settled = false;
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				waiting.delete(header);
				resolve(null);
			}, GRANT_WAIT_MS);
			waiting.set(header, (announced) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(announced);
			});
		});
	if (!grant) return null;
	// taken, whoever asked and whatever for
	spend(header);
	const hash = url.indexOf('#');
	const target = hash === -1 ? url : url.slice(0, hash);
	return grant.client === client &&
		(grant.url === target || grant.url === comparable(url)) &&
		grant.expires > performance.now()
		? grant.load
		: null;
}

/** @internal what is kept right now, for the suites and the cost table */
export function loadGrantStats() {
	return {
		channels: channels.size,
		grants: grants.size,
		spent: spent.size,
		waiting: waiting.size,
		served: served.size,
		challenges: challenges.size,
	};
}
