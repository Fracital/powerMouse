// The real origin of a client whose own URL names none: each blob: URL a
// proxied document minted, as the service worker verified it (the minting
// document's routed URL, decoded), and each inline document the worker
// served (`inline:<token>/...`, whose route names the document's referrer,
// not the document). A blob: worker's or an inline document's requests are
// judged by this origin.
//
// An entry outlives revocation: pages revoke right after `new Worker()`,
// and the worker's requests come later, which would then be judged as
// their target's own again (with its SameSite=Strict cookies). A blob:
// URL's entry goes when the document that minted it is gone (its dedicated
// workers went with it), an inline document's after a day, checked at most
// once a minute, and the oldest go first past KEPT.
//
// Entries are kept in IndexedDB too: Chrome stops an idle service worker,
// which empties its memory, while the blob: workers and inline documents
// live on. Their requests would then come from a client of no known origin,
// which the same-origin policy has to judge as an opaque one (every CORS
// request of a blob: worker to its own site refused).
import type { IDBPDatabase } from 'idb';
import { openStoreDB } from '../storeDB';

declare const self: ServiceWorkerGlobalScope;

const KEPT = 1024;
const PRUNE_EVERY_MS = 60000;
/** how long an inline document's entry is kept (it has no minter to outlive) */
const INLINE_KEPT_MS = 24 * 60 * 60 * 1000;
const MATCH_ALL_OPTIONS: ClientQueryOptions = {
	includeUncontrolled: true,
	type: 'all',
};
const ignore = () => {};
interface Entry {
	origin: string;
	/** the client that minted a blob: URL; '' for an inline document */
	minter: string;
	at: number;
	/**
	 * the minter's top-level site when it is in a partition (src/partition.ts):
	 * a blob: worker's or an inline document's Partitioned cookies are that
	 * site's
	 */
	top?: string;
}
const origins = new Map<string, Entry>();
let pruned = 0;
let pruning = false;

const stripHash = (url: string) => {
	const hash = url.indexOf('#');
	return hash === -1 ? url : url.slice(0, hash);
};

function insertMemory(key: string, entry: Entry) {
	if (origins.size) origins.delete(key);
	origins.set(key, entry);
	if (origins.size > KEPT) {
		let drop = Math.max(1, KEPT >> 3);
		for (const old of origins.keys()) {
			origins.delete(old);
			if (--drop === 0) break;
		}
	}
}

let database: Promise<IDBPDatabase> | null = null;
function store(): Promise<IDBPDatabase> {
	if (!database) {
		const pending = openStoreDB('stompClientOrigins', 1, {
			upgrade(db) {
				db.createObjectStore('origins');
			},
		}).catch((err) => {
			if (database === pending) database = null;
			throw err;
		});
		database = pending;
	}
	return database;
}

async function prune() {
	if (pruning) return;
	pruning = true;
	try {
		const now = (pruned = Date.now());
		const live = new Set<string>();
		try {
			const list = await self.clients.matchAll(MATCH_ALL_OPTIONS);
			for (const client of list) live.add(client.id);
		} catch (error) {
			return;
		}
		const gone = ({ minter, at }: Entry) =>
			minter ? !live.has(minter) : now - at > INLINE_KEPT_MS;
		for (const [url, entry] of origins) if (gone(entry)) origins.delete(url);
		try {
			const db = await store();
			const tx = db.transaction('origins', 'readwrite');
			tx.done.catch(ignore);
			let cursor = await tx.store.openCursor();
			let count = 0;
			while (cursor) {
				if (gone(cursor.value as Entry)) await cursor.delete();
				else count++;
				cursor = await cursor.continue();
			}
			await tx.done;
			if (count > KEPT) {
				const keys = await db.getAllKeys('origins', null, count - KEPT);
				const delTx = db.transaction('origins', 'readwrite');
				delTx.done.catch(ignore);
				for (const key of keys) delTx.store.delete(key);
				await delTx.done;
			}
		} catch (error) {
			// no store: memory only
		}
	} finally {
		pruning = false;
	}
}

function record(url: string, entry: Entry) {
	insertMemory(url, entry);
	store()
		.then((db) => db.put('origins', entry, url))
		.catch(ignore);
	if (!pruning && entry.at - pruned > PRUNE_EVERY_MS) void prune();
}

/** record a blob: URL minted by the client `minter`, of real origin `origin` (in the partition of top-level site `top`) */
export function recordBlobOrigin(
	url: string,
	origin: string,
	minter: string,
	top: string | null = null,
) {
	const entry: Entry = { origin, minter, at: Date.now() };
	if (top) entry.top = top;
	record(stripHash(url), entry);
}

/** record the URL an inline document is served at, of real origin `origin` (in the partition of top-level site `top`) */
export function recordInlineOrigin(
	url: string,
	origin: string,
	top: string | null = null,
) {
	const entry: Entry = { origin, minter: '', at: Date.now() };
	if (top) entry.top = top;
	record(stripHash(url), entry);
}

/** what is known of a client URL, from memory, else from the store */
async function entryOf(url: string): Promise<Entry | undefined> {
	// a client's URL may carry a fragment the blob: URL did not
	const key = stripHash(url);
	let entry = origins.get(key);
	if (!entry)
		try {
			entry = (await (await store()).get('origins', key)) as Entry | undefined;
			if (entry) insertMemory(key, entry);
		} catch (error) {
			// no store: unknown
		}
	return entry;
}

/** the client that minted a blob: URL, when it is known */
export async function knownMinterOf(url: string): Promise<string | null> {
	return (await entryOf(url))?.minter || null;
}

/** the top-level site of a client URL's partition, null for a first-party or unknown one */
export async function knownTopSiteOf(url: string): Promise<string | null> {
	return (await entryOf(url))?.top ?? null;
}

const parsedOrigins = new Map<string, URL | null>();
const MAX_PARSED_ORIGINS = 512;

function parseOriginURL(origin: string): URL | null {
	const cached = parsedOrigins.get(origin);
	if (cached !== undefined) return cached;
	let parsed: URL | null;
	if (origin === 'null') {
		// an opaque origin (a data: document's): a URL whose origin is "null"
		parsed = new URL('data:,');
	} else if (!origin || origin.indexOf(':') === -1) {
		parsed = null;
	} else {
		try {
			parsed = new URL(origin);
		} catch (error) {
			parsed = null;
		}
	}
	if (parsedOrigins.size >= MAX_PARSED_ORIGINS) {
		let drop = Math.max(1, MAX_PARSED_ORIGINS >> 3);
		for (const oldest of parsedOrigins.keys()) {
			parsedOrigins.delete(oldest);
			if (--drop === 0) break;
		}
	}
	parsedOrigins.set(origin, parsed);
	return parsed;
}

/**
 * The real origin of a client URL (a blob: URL, an inline document's
 * route), as a URL, when it is known: from memory, else from the store
 */
export async function knownOriginOf(url: string): Promise<URL | null> {
	const entry = await entryOf(url);
	if (!entry) return null;
	return parseOriginURL(entry.origin);
}
