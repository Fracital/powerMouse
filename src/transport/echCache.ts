// Where epoxy's `ech_dns` answers (a name's ECH config list from its HTTPS
// record, or that it has none) are kept across a reload and between tabs:
// IndexedDB of the host's origin (`stomp-ech`), handed to EpoxyTransport as
// its `ech_cache` (deploy/epoxy, epoxy-transport 0060). Each answer is kept
// by the network partition that asked and the name, as Chrome 157's host
// cache keeps it (a name asked again for each top-level site and for a frame
// cross-site to its top), until its TTL ran out, and never past that: epoxy
// gives each entry the time it goes stale, a stale one is never given back,
// and it is deleted the next time the store is read. Without this every
// reload asked the DoH server again for the first site's record before its
// TLS handshake, a round trip through the relay.
//
// Chrome empties its host cache when the network changes; so does this
// store (`online`, a `navigator.connection` change). A transport whose
// module takes no `ech_cache` (another build, another transport) ignores it.

import { closeOnDelete, storeName } from '../profile';

/** what epoxy-transport's EchCache keeps (its EchCacheEntry) */
export interface EchCacheEntry {
	key: string;
	ech: Uint8Array | null;
	until: number;
	/** the HTTPS record's answer as it came (httpsAnswer: Http3Transport's h3 from the record), when epoxy kept it */
	answer?: ArrayBuffer | null;
}

/** what epoxy-transport's `ech_cache` option takes */
export interface EchCache {
	load(): Promise<EchCacheEntry[]>;
	put(entry: EchCacheEntry): void;
}

const DB = 'stomp-ech';
const STORE = 'answers';
/** the most kept, the ones that go stale soonest dropped past it (Chrome's host cache keeps 1000) */
export const ECH_KEPT = 1000;

let opened: Promise<IDBDatabase | null> | null = null;
function db(): Promise<IDBDatabase | null> {
	if (typeof indexedDB === 'undefined') return Promise.resolve(null);
	if (opened) return opened;
	let failed = false;
	const promise = new Promise<IDBDatabase | null>((resolve) => {
		try {
			const request = indexedDB.open(storeName(DB), 1);
			request.onupgradeneeded = () => request.result.createObjectStore(STORE);
			request.onsuccess = () => {
				closeOnDelete(request.result, reset);
				resolve(request.result);
			};
			request.onerror = () => {
				reset();
				resolve(null);
			};
			request.onblocked = () => {
				reset();
				resolve(null);
			};
		} catch {
			failed = true;
			resolve(null);
		}
	});
	function reset() {
		if (opened === promise) opened = null;
	}
	if (!failed) opened = promise;
	return promise;
}

/** settles when `request` does (undefined on an error) */
const settled = <T>(request: IDBRequest<T>): Promise<T | undefined> =>
	new Promise((resolve) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => resolve(undefined);
	});

/** what is kept and fresh; the stale entries, and the soonest past ECH_KEPT, are deleted */
async function load(): Promise<EchCacheEntry[]> {
	const database = await db();
	if (!database) return [];
	try {
		const store = database.transaction(STORE, 'readwrite').objectStore(STORE);
		const [keys, values] = await Promise.all([
			settled(store.getAllKeys()),
			settled(store.getAll()),
		]);
		if (!keys || !values) return [];
		const now = Date.now();
		const fresh: EchCacheEntry[] = [];
		for (let at = 0; at < keys.length; at++) {
			const key = keys[at];
			const value = values[at] as {
				ech?: unknown;
				until?: unknown;
				answer?: unknown;
			};
			const ech = value?.ech;
			if (
				typeof key !== 'string' ||
				typeof value?.until !== 'number' ||
				!(ech === null || ech instanceof Uint8Array) ||
				value.until <= now
			) {
				store.delete(key);
				continue;
			}
			const answer = value.answer;
			fresh.push(
				answer === null || answer instanceof ArrayBuffer
					? { key, ech, until: value.until, answer }
					: { key, ech, until: value.until },
			);
		}
		if (fresh.length > ECH_KEPT) {
			let sorted = true;
			let prev = fresh[0].until;
			for (let i = 1; i < fresh.length; i++) {
				const cur = fresh[i].until;
				if (cur > prev) {
					sorted = false;
					break;
				}
				prev = cur;
			}
			if (!sorted) fresh.sort((a, b) => b.until - a.until);
			for (let i = ECH_KEPT; i < fresh.length; i++) store.delete(fresh[i].key);
			fresh.length = ECH_KEPT;
		}
		return fresh;
	} catch {
		opened = null;
		return [];
	}
}

/** batch window (ms) for coalescing IndexedDB put transactions */
const PUT_FLUSH_MS = 50;
let pendingPuts = new Map<
	string,
	{ ech: Uint8Array | null; until: number; answer?: ArrayBuffer | null }
>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function flushPuts() {
	flushTimer = null;
	if (!pendingPuts.size) return;
	const batch = pendingPuts;
	pendingPuts = new Map();
	void db().then((database) => {
		if (!database) return;
		try {
			const store = database.transaction(STORE, 'readwrite').objectStore(STORE);
			const now = Date.now();
			for (const [key, val] of batch) {
				if (val.until > now) store.put(val, key);
			}
		} catch {
			opened = null;
			// not kept: the next realm asks again
		}
	});
}

const ECH_EVICT_BATCH = Math.max(1, ECH_KEPT >> 3);

function put({ key, ech, until, answer }: EchCacheEntry) {
	if (!(until > Date.now())) return;
	pendingPuts.delete(key);
	if (pendingPuts.size >= ECH_KEPT) {
		let evicted = 0;
		for (const oldest of pendingPuts.keys()) {
			pendingPuts.delete(oldest);
			if (++evicted >= ECH_EVICT_BATCH) break;
		}
	}
	const copiedEch = ech ? new Uint8Array(ech) : null;
	// (a copy: epoxy keeps its own)
	const record =
		answer === undefined
			? { ech: copiedEch, until }
			: { ech: copiedEch, until, answer: answer ? answer.slice(0) : null };
	pendingPuts.set(key, record);
	if (flushTimer === null) {
		flushTimer = setTimeout(flushPuts, PUT_FLUSH_MS);
	}
}

/** every kept answer forgotten (the network changed) */
function clear() {
	pendingPuts.clear();
	if (flushTimer !== null) {
		clearTimeout(flushTimer);
		flushTimer = null;
	}
	void db().then((database) => {
		try {
			database?.transaction(STORE, 'readwrite').objectStore(STORE).clear();
		} catch {
			opened = null;
			// nothing kept to clear
		}
	});
}

let watching = false;
const ECH_CACHE: EchCache = { load, put };

/** this realm's store, for EpoxyTransport's `ech_cache` */
export function echCache(): EchCache {
	if (!watching) {
		watching = true;
		globalThis.addEventListener?.('online', clear);
		(
			globalThis.navigator as Navigator & { connection?: EventTarget }
		)?.connection?.addEventListener?.('change', clear);
	}
	return ECH_CACHE;
}

/**
 * The descriptor's options with `ech_cache` added to the first, when it
 * asks for `ech_dns` and names no cache of its own (a descriptor crosses to
 * the transport worker as data, so the store is added where the transport
 * is made)
 */
export function withEchCache(options: unknown[]): unknown[] {
	const own = options[0] as
		{ ech_dns?: unknown; ech_cache?: unknown } | undefined;
	if (typeof own?.ech_dns !== 'string' || own.ech_cache !== undefined)
		return options;
	if (typeof indexedDB === 'undefined') return options;
	const out = options.slice();
	out[0] = { ...own, ech_cache: echCache() };
	return out;
}
