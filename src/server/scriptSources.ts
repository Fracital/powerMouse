// Original source text storage for large external scripts rewritten without an
// inline holder statement. Keeping the 10-14 MB original text out of rewritten
// bundles cuts bundle transfer, V8 lexing, and memory in half while still
// answering Function.prototype.toString() and stack remapping synchronously via
// the service worker's fsrc/ route when a page actually inspects a function.

import { storeName } from '../profile';
import { isQuotaExceededError, registerQuotaReclaimer } from '../storeDB';

/** External scripts at or above this byte size omit the inline source holder. */
export const LAZY_SOURCE_MIN_BYTES = 64 * 1024;

/** Scope-relative route prefix serving original script sources by 9-char key. */
export const SOURCE_ROUTE = 'fsrc/';

const CACHE_NAME = 'fsrc-v1';
const IS_FIREFOX =
	typeof navigator === 'object' && /\bFirefox\//i.test(navigator.userAgent);
const MAX_MEMORY_BYTES = (IS_FIREFOX ? 16 : 64) * 1024 * 1024;
const MAX_CACHE_ENTRIES = 200;
const PRUNE_EVERY = 32;
const isSourceKey = (key: string): boolean => {
	if (key.length !== 9) return false;
	for (let i = 0; i < 9; i++) {
		const c = key.charCodeAt(i);
		if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 122))) return false;
	}
	return true;
};
const SOURCE_RESPONSE_INIT: ResponseInit = {
	headers: {
		'content-type': 'text/plain; charset=utf-8',
		'cache-control': 'no-store',
	},
};
const NOT_FOUND_INIT: ResponseInit = { status: 404 };
const ignore = () => {};
const falseOnError = () => false;

interface Entry {
	blob: Blob;
	size: number;
	text?: string;
	decoding?: Promise<string>;
}

const memory = new Map<string, Entry>();
let memoryBytes = 0;
let sourceCache: Promise<Cache> | undefined;
let writesSincePrune = 0;
let pruning = false;

function evictMemory(keepKey?: string): void {
	while (memoryBytes > MAX_MEMORY_BYTES && memory.size > 1) {
		const oldest = memory.entries().next().value;
		if (!oldest || oldest[0] === keepKey) break;
		memory.delete(oldest[0]);
		memoryBytes -= oldest[1].size;
	}
}

function openSourceCache(): Promise<Cache> {
	if (!sourceCache) {
		const pending = caches.open(storeName(CACHE_NAME)).catch((err) => {
			if (sourceCache === pending) sourceCache = undefined;
			throw err;
		});
		sourceCache = pending;
	}
	return sourceCache;
}

registerQuotaReclaimer(async () => {
	if (typeof caches === 'undefined') return;
	try {
		const cache = await openSourceCache();
		const keys = await cache.keys();
		const drop = keys.slice(0, Math.max(1, Math.ceil(keys.length / 2)));
		await Promise.all(drop.map((req) => cache.delete(req).catch(falseOnError)));
	} catch {
		// Cache unavailable.
	}
});

function cacheURL(key: string): string {
	return `${self.location.origin}/${SOURCE_ROUTE}${key}`;
}

function sourceResponse(blob: Blob): Response {
	return new Response(blob, SOURCE_RESPONSE_INIT);
}

/**
 * Store the original UTF-8 source of a rewritten external script under `key`
 * (synchronous in-memory LRU plus async Cache API persistence for SW restarts).
 */
export function storeScriptSource(key: string, source: Blob): void {
	if (!isSourceKey(key)) return;
	const existing = memory.get(key);
	if (existing) {
		memory.delete(key);
		memoryBytes -= existing.size;
	}
	const size = source.size;
	memory.set(key, { blob: source, size });
	memoryBytes += size;
	evictMemory();
	if (typeof caches === 'undefined') return;
	void openSourceCache()
		.then(async (cache) => {
			try {
				await cache.put(cacheURL(key), sourceResponse(source));
			} catch (error) {
				if (!isQuotaExceededError(error)) return;
				const keys = await cache.keys();
				if (keys.length === 0) return;
				const drop = keys.slice(0, Math.max(1, Math.ceil(keys.length / 2)));
				await Promise.all(
					drop.map((req) => cache.delete(req).catch(falseOnError)),
				);
				await cache.put(cacheURL(key), sourceResponse(source));
			}
			if (++writesSincePrune >= PRUNE_EVERY && !pruning) {
				writesSincePrune = 0;
				pruning = true;
				try {
					const keys = await cache.keys();
					if (keys.length > MAX_CACHE_ENTRIES) {
						const drop = keys.slice(0, keys.length - MAX_CACHE_ENTRIES);
						await Promise.all(
							drop.map((req) => cache.delete(req).catch(falseOnError)),
						);
					}
				} finally {
					pruning = false;
				}
			}
		})
		.catch(ignore);
}

/** Read a single UTF-16 slice (or the full text) of a stored script source. */
export async function matchScriptSourceSlice(
	key: string,
	start?: number,
	end?: number,
): Promise<string | null> {
	if (!isSourceKey(key)) return null;
	let text: string | undefined;
	const entry = memory.get(key);
	if (entry) {
		memory.delete(key);
		memory.set(key, entry);
		if (entry.text === undefined) {
			let pending = entry.decoding;
			if (!pending) {
				const p = entry.blob.text().finally(() => {
					if (entry.decoding === p) entry.decoding = undefined;
				});
				entry.decoding = p;
				pending = p;
			}
			const decoded = await pending;
			if (memory.get(key) === entry && entry.text === undefined) {
				const extra = decoded.length * 2;
				entry.text = decoded;
				entry.size += extra;
				memoryBytes += extra;
				evictMemory(key);
			}
			text = decoded;
		} else {
			text = entry.text;
		}
	} else if (typeof caches !== 'undefined') {
		try {
			const cache = await openSourceCache();
			const hit = await cache.match(cacheURL(key));
			if (hit) text = await hit.text();
		} catch {
			// Cache unavailable.
		}
	}
	if (text === undefined) return null;
	if (typeof start === 'number' && typeof end === 'number') {
		if (
			!Number.isFinite(start) ||
			!Number.isFinite(end) ||
			start < 0 ||
			end > text.length ||
			start > end
		)
			return null;
		return text.slice(start, end);
	}
	return text;
}

/** Answer a synchronous source lookup from memory or Cache API. */
export async function matchScriptSource(key: string): Promise<Response> {
	if (!isSourceKey(key)) return new Response(null, NOT_FOUND_INIT);
	const entry = memory.get(key);
	if (entry) {
		// Refresh LRU order.
		memory.delete(key);
		memory.set(key, entry);
		return sourceResponse(entry.blob);
	}
	if (typeof caches !== 'undefined') {
		try {
			const cache = await openSourceCache();
			const hit = await cache.match(cacheURL(key));
			if (hit) return hit;
		} catch {
			// Cache unavailable.
		}
	}
	return new Response(null, NOT_FOUND_INIT);
}
