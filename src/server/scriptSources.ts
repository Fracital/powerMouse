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
const KEY_PATTERN = /^[0-9a-z]{9}$/;

interface Entry {
	blob: Blob;
	size: number;
	text?: string;
}

const memory = new Map<string, Entry>();
let memoryBytes = 0;
let sourceCache: Promise<Cache> | undefined;
let writesSincePrune = 0;
let pruning = false;

function openSourceCache(): Promise<Cache> {
	if (!sourceCache) {
		sourceCache = caches.open(storeName(CACHE_NAME)).catch((err) => {
			sourceCache = undefined;
			throw err;
		});
	}
	return sourceCache;
}

registerQuotaReclaimer(async () => {
	if (typeof caches === 'undefined') return;
	try {
		const cache = await openSourceCache();
		const keys = await cache.keys();
		const drop = keys.slice(0, Math.max(1, Math.ceil(keys.length / 2)));
		await Promise.all(drop.map((req) => cache.delete(req).catch(() => false)));
	} catch {
		// Cache unavailable.
	}
});

function cacheURL(key: string): string {
	return `${self.location.origin}/${SOURCE_ROUTE}${key}`;
}

function sourceResponse(blob: Blob): Response {
	return new Response(blob, {
		headers: {
			'content-type': 'text/plain; charset=utf-8',
			'cache-control': 'no-store',
		},
	});
}

/**
 * Store the original UTF-8 source of a rewritten external script under `key`
 * (synchronous in-memory LRU plus async Cache API persistence for SW restarts).
 */
export function storeScriptSource(key: string, source: Blob): void {
	if (!KEY_PATTERN.test(key)) return;
	const existing = memory.get(key);
	if (existing) {
		memory.delete(key);
		memoryBytes -= existing.size;
	}
	const size = source.size;
	memory.set(key, { blob: source, size });
	memoryBytes += size;
	while (memoryBytes > MAX_MEMORY_BYTES && memory.size > 1) {
		const oldest = memory.keys().next().value;
		if (oldest === undefined) break;
		const gone = memory.get(oldest);
		memory.delete(oldest);
		if (gone) memoryBytes -= gone.size;
	}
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
					drop.map((req) => cache.delete(req).catch(() => false)),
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
						await Promise.all(drop.map((req) => cache.delete(req)));
					}
				} finally {
					pruning = false;
				}
			}
		})
		.catch(() => {});
}

/** Read a single UTF-16 slice (or the full text) of a stored script source. */
export async function matchScriptSourceSlice(
	key: string,
	start?: number,
	end?: number,
): Promise<string | null> {
	if (!KEY_PATTERN.test(key)) return null;
	let text: string | undefined;
	const entry = memory.get(key);
	if (entry) {
		memory.delete(key);
		memory.set(key, entry);
		if (entry.text === undefined) {
			const decoded = await entry.blob.text();
			const extra = decoded.length * 2;
			entry.text = decoded;
			entry.size += extra;
			memoryBytes += extra;
			while (memoryBytes > MAX_MEMORY_BYTES && memory.size > 1) {
				const oldestKey = memory.keys().next().value;
				if (!oldestKey || oldestKey === key) break;
				const oldest = memory.get(oldestKey)!;
				memory.delete(oldestKey);
				memoryBytes -= oldest.size;
			}
		}
		text = entry.text;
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
		if (start < 0 || end > text.length || start > end) return null;
		return text.slice(start, end);
	}
	return text;
}

/** Answer a synchronous source lookup from memory or Cache API. */
export async function matchScriptSource(key: string): Promise<Response> {
	if (!KEY_PATTERN.test(key)) return new Response(null, { status: 404 });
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
	return new Response(null, { status: 404 });
}
