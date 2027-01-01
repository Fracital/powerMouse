import { CLIENT_ID } from '../transport/messages';

/**
 * Whose a request is, for the host's request log. The controller maps a
 * client id to a frame from what the client's document tells the host (it
 * asks `whoami`), and two kinds of client cannot: a worker has no window to
 * tell the host from, and a document on about:srcdoc has no URL of the
 * proxy's to ask at. So a worker's requests name the document that made it
 * (RequestInfo.owner). The request for a worker's script carries both ids
 * (`resultingClientId`; measured in Chrome 152 and 156 for classic, module
 * and shared workers), and a worker started from a blob: URL, whose script
 * no fetch event sees, is found by that URL, which its creator names when it
 * asks for the worker's transport. A document on about:srcdoc is told its
 * id on its first request and tells the host like any other document.
 * Nothing costs a frame a request: a client is looked up once, when it
 * first makes a request the host hears of. What is known here goes with the
 * worker; the controller keeps what it learned, and says when it asks which
 * of its clients are gone (goneClients), which are then dropped here as well.
 */

/** how many clients, and blob: URLs of workers yet to make a request, are kept (the oldest go first) */
const LIMIT = 2048;
/** the clients seen: a worker's creator, null for a document, or a worker nobody named */
const owners = new Map<string, string | null>();
/** the blob: URL a worker starts from -> the client that made the worker */
const blobWorkers = new Map<string, string>();
/** the clients being looked up */
const pending = new Map<string, Promise<void>>();
/** a blob: worker -> the client that made it (its policies are its creator's, src/server/contentPolicies.ts) */
const blobCreators = new Map<string, string>();
/** the shared workers seen: their requests are no document's (no tab's) */
const sharedWorkers = new Set<string>();
const MATCH_ALL_OPTIONS: ClientQueryOptions = {
	includeUncontrolled: true,
	type: 'all',
};
const ignore = () => {};

function remember<V>(map: Map<string, V>, key: string, value: V) {
	if (!map.has(key) && map.size >= LIMIT) {
		let drop = Math.max(1, LIMIT >> 3);
		for (const old of map.keys()) {
			map.delete(old);
			if (--drop === 0) break;
		}
	}
	map.set(key, value);
}

function rememberSet(set: Set<string>, key: string) {
	if (set.has(key)) return;
	if (set.size >= LIMIT) {
		let drop = Math.max(1, LIMIT >> 3);
		for (const old of set.values()) {
			set.delete(old);
			if (--drop === 0) break;
		}
	}
	set.add(key);
}

function stripHash(url: string): string {
	const hash = url.indexOf('#');
	return hash === -1 ? url : url.slice(0, hash);
}

/**
 * The clients of a fetch event: a document a navigation makes says who it
 * is itself, and a worker's script names the client that made the worker
 */
export function noteRequestClients(
	destination: string,
	clientId: string,
	resultingClientId: string,
) {
	if (!resultingClientId) return;
	const worker = destination === 'worker' || destination === 'sharedworker';
	remember(owners, resultingClientId, worker && clientId ? clientId : null);
	if (destination === 'sharedworker')
		rememberSet(sharedWorkers, resultingClientId);
	else sharedWorkers.delete(resultingClientId);
}

/** `creator` asked for the transport of a worker it starts from the blob: URL `url` */
export function noteBlobWorker(url: string, creator: string) {
	remember(blobWorkers, stripHash(url), creator);
}

/** the document at the end of a worker's creators (a worker may make workers) */
function ownerOf(
	client: string,
	owner: string | null | undefined = owners.get(client),
): string | undefined {
	for (let depth = 0; owner && depth < 8; depth++) {
		const next = owners.get(owner);
		if (!next) break;
		owner = next;
	}
	return owner ?? undefined;
}

async function identify(id: string) {
	let owner: string | null = null;
	try {
		const client = await clients.get(id);
		if (client && client.type !== 'window') {
			if (client.type === 'sharedworker') rememberSet(sharedWorkers, id);
			const key = stripHash(client.url);
			owner = blobWorkers.get(key) ?? null;
			if (owner !== null) {
				blobWorkers.delete(key);
				if (owner && key.startsWith('blob:')) remember(blobCreators, id, owner);
			}
		} else if (client && client.url === 'about:srcdoc')
			client.postMessage({ [CLIENT_ID]: id });
	} catch (error) {
		// the client went away: nobody to name
	}
	if (owner !== null || !owners.has(id)) remember(owners, id, owner);
}

/**
 * Which of the clients `asked` about no longer exist (a controller keeps a
 * frame for each client its pages reported, and asks now and then). They
 * are forgotten here too
 */
export async function goneClients(asked: string[]): Promise<string[]> {
	if (!asked.length) return [];
	let matched: readonly Client[];
	try {
		// every kind, and those this worker does not control (a host's own
		// worker for a page's emulated service worker)
		matched = await clients.matchAll(MATCH_ALL_OPTIONS);
	} catch (error) {
		return [];
	}
	const live = new Set<string>();
	for (const client of matched) live.add(client.id);
	const gone: string[] = [];
	for (let i = 0; i < asked.length; i++) {
		const id = asked[i];
		if (typeof id === 'string' && !live.has(id)) {
			gone.push(id);
			owners.delete(id);
			blobCreators.delete(id);
			sharedWorkers.delete(id);
		}
	}
	return gone;
}

/** the client that made the worker `client` (a worker's script named it), or undefined */
export const creatorOf = (client: string): string | undefined =>
	owners.get(client) ?? undefined;

/**
 * The client that made the blob: worker `client`, once a request of the
 * worker's was looked up (requestOwner); undefined for any other client
 */
export const blobCreatorOf = (client: string): string | undefined =>
	blobCreators.get(client);

/**
 * The document a dedicated worker's requests are of (its tab's), at once
 * for a client seen before; a new one is looked up for its next request.
 * Undefined for a document, or a worker a shared worker made
 */
export function dedicatedOwnerOf(client: string): string | undefined {
	const owner = requestOwner(client);
	if (typeof owner !== 'string') {
		if (owner) owner.catch(ignore);
		return undefined;
	}
	if (!sharedWorkers.size) return owner;
	for (
		let at: string | null | undefined = client, depth = 0;
		at && depth < 8;
		depth++
	) {
		if (sharedWorkers.has(at)) return undefined;
		at = owners.get(at);
	}
	return owner;
}

/**
 * The owner to report with a request of `client`: at once for a client seen
 * before, after one look at a new one
 */
export function requestOwner(
	client: string,
): string | undefined | Promise<string | undefined> {
	const own = owners.get(client);
	if (own !== undefined) return own ? ownerOf(client, own) : undefined;
	if (typeof clients === 'undefined') return undefined;
	let lookup = pending.get(client);
	if (!lookup) {
		const next = identify(client).finally(() => {
			if (pending.get(client) === next) pending.delete(client);
		});
		pending.set(client, next);
		lookup = next;
	}
	return lookup.then(() => ownerOf(client));
}
