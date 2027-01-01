// The media loads that came through another origin. A video or sound the
// page's own origin redirects to another site is that site's to the page (a
// canvas that draws it is tainted, Web Audio hears silence, it cannot be
// captured), and the element says only its first URL. The mark the inject
// reads for an image (OPAQUE_MARKER, in resource timing) is there once the
// load is over, and a media load is over when the last byte has come, which
// for a stream is never: the inject asks here instead, over the synchronous
// bridge, the first time it has to judge an element that has data.
//
// Only the loads that crossed are kept, by the first routed URL of their
// chain, before their answer goes out: what is not here did not cross. They
// are kept in IndexedDB too, since Chrome stops an idle service worker while
// the element plays on from what it has.
import type { IDBPDatabase } from 'idb';
import { openStoreDB } from '../storeDB';
import { jsonAPI } from './Router';
import type Router from './Router';

const KEPT = 2048;
const KEPT_MS = 7 * 24 * 60 * 60 * 1000;
const PRUNE_EVERY_MS = 10 * 60 * 1000;
const MEDIA_CROSSED_RE = /^\/media\/crossed$/;
const ignore = () => {};

const crossed = new Set<string>();
let prunedAt = performance.now();
let pruning = false;

let database: Promise<IDBPDatabase> | null = null;
function store(): Promise<IDBPDatabase> {
	if (!database) {
		let pending: Promise<IDBPDatabase> | null = null;
		pending = openStoreDB('stompMediaLoads', 1, {
			upgrade(db) {
				db.createObjectStore('crossed');
			},
			blocking() {
				if (pending && database === pending) {
					database = null;
					pending.then((db) => db.close(), ignore);
				}
			},
			terminated() {
				if (pending && database === pending) database = null;
			},
		}).catch((err) => {
			if (pending && database === pending) database = null;
			throw err;
		});
		database = pending;
	}
	return database;
}

const keyOf = (url: string) => {
	const hash = url.indexOf('#');
	return hash === -1 ? url : url.slice(0, hash);
};

function rememberCrossed(key: string) {
	crossed.delete(key);
	if (crossed.size >= KEPT) {
		let removed = 0;
		const target = Math.max(1, KEPT >> 3);
		for (const oldest of crossed.values()) {
			crossed.delete(oldest);
			if (++removed >= target) break;
		}
	}
	crossed.add(key);
}

async function prune() {
	if (pruning) return;
	pruning = true;
	prunedAt = performance.now();
	const now = Date.now();
	try {
		const db = await store();
		const tx = db.transaction('crossed', 'readwrite');
		tx.done.catch(ignore);
		let cursor = await tx.store.openCursor();
		let count = 0;
		while (cursor) {
			const at: unknown = cursor.value;
			if (
				typeof at !== 'number' ||
				!Number.isFinite(at) ||
				now - at > KEPT_MS
			) {
				const key = String(cursor.key);
				await cursor.delete();
				crossed.delete(key);
			} else count++;
			cursor = await cursor.continue();
		}
		if (count > KEPT) {
			const keys = await tx.store.getAllKeys(null, count - KEPT);
			for (const key of keys) {
				crossed.delete(String(key));
				void tx.store.delete(key).catch(ignore);
			}
		}
		await tx.done;
	} catch (error) {
		// no store: memory only
	} finally {
		pruning = false;
	}
}

/** a media load whose chain began at the routed URL `first` came through another origin */
export async function recordCrossedMedia(first: string) {
	const key = keyOf(first);
	if (crossed.has(key)) {
		rememberCrossed(key);
		return;
	}
	rememberCrossed(key);
	const now = Date.now();
	try {
		await (await store()).put('crossed', now, key);
	} catch (error) {
		// no store: memory only
	}
	if (!pruning && performance.now() - prunedAt > PRUNE_EVERY_MS) void prune();
}

/** whether a media load that began at the routed URL `first` came through another origin */
export async function mediaCrossed(first: string): Promise<boolean> {
	const key = keyOf(first);
	if (crossed.has(key)) {
		rememberCrossed(key);
		return true;
	}
	try {
		const at: unknown = await (await store()).get('crossed', key);
		if (
			typeof at !== 'number' ||
			!Number.isFinite(at) ||
			Date.now() - at > KEPT_MS
		)
			return false;
	} catch (error) {
		return false;
	}
	rememberCrossed(key);
	return true;
}

/** the page-facing route: the inject asks by the URL its element has */
export function registerMediaLoads(router: Router) {
	router.routes.set(
		MEDIA_CROSSED_RE,
		jsonAPI((first: string) => mediaCrossed(String(first))),
	);
}
