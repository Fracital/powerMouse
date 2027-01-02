// A cache of the rewriter's output for scripts, in a Cache API store, made
// under a digest of everything the output depends on: the response body's
// bytes (a hit decodes nothing), the URL (the output names it), the script
// type, the config the page gets (helper names, flags) with the codec's
// key, the rewriter's generation (src/version.ts REWRITE_GENERATION, the
// identity of the rewriter that made it), and the partition it was made for
// (the top-level site, the site of the frame or worker that asked, and
// whether the request had credentials, as the HTTP cache is kept): what one
// site's page loaded is never another's, not even as the time a rewrite did
// not take. A worker of another generation drops the whole store when it
// activates (adopt), and keeps it when the generation is the same (a deploy
// that did not touch the rewriter): a revisit after it comes back warm,
// where before every activation dropped it. A document's inline script is
// kept under its digest. A script the page loads is kept under the routed
// URL it was asked for, as the response it was given, with its digest
// (matchServed): a hit is answered with the store's own Response, which is
// what lets Chrome keep the script's compiled code (V8's code cache) for
// the next visit. A URL has one entry: when another partition's load takes
// its place the one that was there moves under its digest, and comes back
// from it without a rewrite. A repeat visit, or the browser fetching the
// same script twice skips the rewrite; anything that would change the
// output misses. It keeps only what the HTTP cache's privacy rules allow
// (see mayKeep), at most LIMIT entries of ENTRY_LIMIT each and TOTAL_LIMIT
// in all (the oldest put go first: eviction by age, not use), and is
// cleared with the HTTP cache. Sizes are counted in characters, which for a
// script is about its bytes. An entry could be 8 MB at most, which kept no
// output of Discord's 13 MB bundle and, since a rewritten script carries
// its text for its functions' sources (src/functionSource.ts), none of a
// script of 4 MB or more; and there could be 300, which Discord's 450 to
// 700 scripts pushed out of each other on every visit.
import { storeName } from '../profile';
import { isQuotaExceededError, registerQuotaReclaimer } from '../storeDB';
import { fieldList } from './fieldList';

const STORE = 'stomp-rewrite-cache';
const ENCODER = new TextEncoder();
const EMPTY_BYTES = new Uint8Array();
// eslint-disable-next-line no-control-regex
const NON_ASCII_RE = /[^\x00-\x7f]/;
const LIMIT = 3000;
const ENTRY_LIMIT = 48 * 1024 * 1024;
const TOTAL_LIMIT = 512 * 1024 * 1024;
const RECENT_EVICT_THRESHOLD = 32 * 1024 * 1024;
const INLINE_KEY_BODY_LIMIT = 128 * 1024;
/** the header an entry's size is kept in */
const SIZE = 'x-stomp-size';
/**
 * The store's own entry (not a rewrite) that records the generation its
 * entries were made under: adopt reads it to decide whether a new worker
 * keeps the store or drops it. Its URL is not a digest (64 hex) and not a
 * routed URL, so no rewrite's entry and no served script is ever under it,
 * and eviction leaves it be.
 */
const GENERATION = '__generation';
const KEY_PREFIX = 'https://rewrite-cache.invalid/';
const MARKER_URL = KEY_PREFIX + GENERATION;
const HEX_LUT: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX_LUT[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;
const ignore = () => {};
const returnUndefined = () => undefined;
const RESOLVED = Promise.resolve();
const RESOLVED_NULL: Promise<null> = Promise.resolve(null);
/** the header a served entry (matchServed) keeps the key of its output in */
const DIGEST = 'x-stomp-digest';
/** the header a served entry keeps a digest of the partition it was made for in */
const PARTITION = 'x-stomp-partition';

export type RewriteCacheOutcome = 'hit' | 'miss' | 'skip';

export class RewriteCache {
	#store?: Promise<Cache | null>;
	constructor() {
		registerQuotaReclaimer(() => this.#evictHalf());
	}
	#open(): Promise<Cache | null> {
		if (typeof caches === 'undefined') return RESOLVED_NULL;
		if (this.#store) return this.#store;
		const pending = caches.open(storeName(STORE)).catch(() => {
			if (this.#store === pending) this.#store = undefined;
			return null;
		});
		this.#store = pending;
		return pending;
	}
	#request(key: string) {
		return new Request(KEY_PREFIX + key);
	}
	/** puts not finished yet, by key: a match for one of them waits for it */
	#pending = new Map<string, Promise<void>>();
	/** memoized SHA-256 digests of partition strings for putServed() */
	#partitionKeys = new Map<string, Promise<string>>();
	/**
	 * the digest the output for `body` (its bytes as they came) is kept
	 * under, given everything else it depends on. Small bodies (<= 128 KiB)
	 * use a single SHA-256 digest to avoid a second SubtleCrypto microtask
	 * hop; larger bodies digest `body` separately so it is never copied.
	 */
	async key(parts: string[], body: Uint8Array<ArrayBuffer>): Promise<string> {
		let joined = parts.length ? parts[0] : '';
		for (let i = 1; i < parts.length; i++) joined += `\u0000${parts[i]}`;
		const jLen = joined.length;
		const ascii = jLen <= 4096 && !NON_ASCII_RE.test(joined);
		let bytes: Uint8Array<ArrayBuffer>;
		if (body.byteLength <= INLINE_KEY_BODY_LIMIT) {
			if (ascii) {
				bytes = new Uint8Array(jLen + 1 + body.byteLength);
				for (let i = 0; i < jLen; i++) bytes[i] = joined.charCodeAt(i);
				bytes[jLen] = 0;
				bytes.set(body, jLen + 1);
			} else {
				const head = ENCODER.encode(`${joined}\u0000`);
				bytes = new Uint8Array(head.length + body.byteLength);
				bytes.set(head);
				bytes.set(body, head.length);
			}
		} else {
			const bodyDigest = new Uint8Array(
				await crypto.subtle.digest('SHA-256', body),
			);
			if (ascii) {
				bytes = new Uint8Array(jLen + 1 + bodyDigest.length);
				for (let i = 0; i < jLen; i++) bytes[i] = joined.charCodeAt(i);
				bytes[jLen] = 0;
				bytes.set(bodyDigest, jLen + 1);
			} else {
				const head = ENCODER.encode(`${joined}\u0000`);
				bytes = new Uint8Array(head.length + bodyDigest.length);
				bytes.set(head);
				bytes.set(bodyDigest, head.length);
			}
		}
		const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
		let hex = '';
		for (let i = 0; i < digest.length; i++) hex += HEX_LUT[digest[i]];
		return hex;
	}
	/** true when the store has no cached script entries yet (at most __generation) */
	async isEmpty(): Promise<boolean> {
		if (this.#pending.size > 0 || this.#recent.size > 0) return false;
		if (this.#index)
			return (
				this.#index.size === 0 ||
				(this.#index.size === 1 && this.#index.has(MARKER_URL))
			);
		if (this.#keys)
			return (
				this.#keys.size === 0 ||
				(this.#keys.size === 1 && this.#keys.has(MARKER_URL))
			);
		try {
			const store = await this.#open();
			if (!store) return false;
			const keys = await this.#loadKeys(store);
			return keys.size === 0 || (keys.size === 1 && keys.has(MARKER_URL));
		} catch {
			return false;
		}
	}
	/**
	 * The output kept under `key`, as the store's Blob: it goes to the page
	 * as it is, never decoded into a string here
	 */
	async match(key: string): Promise<Blob | null> {
		try {
			const pending = this.#pending.get(key);
			if (pending) await pending;
			const url = KEY_PREFIX + key;
			if (this.#absent(url)) return null;
			const store = await this.#open();
			if (!store) return null;
			const response = await store.match(url);
			return response ? await response.blob() : null;
		} catch (error) {
			return null;
		}
	}
	/** keep `output` (its text, or a Blob of its bytes) under `key`; the caller need not wait (a match does) */
	put(key: string, output: string | Blob): Promise<void> {
		const size = typeof output === 'string' ? output.length : output.size;
		return this.#track(key, () =>
			this.#put(
				this.#request(key),
				new Response(output, {
					headers: {
						'content-type': 'text/plain',
						[SIZE]: String(size),
					},
				}),
				size,
			),
		);
	}
	/**
	 * The response kept under `url` (a routed script's URL) for the output
	 * made under `key`: the store's own Response, given to the page as it
	 * is. Chrome keeps V8's code cache with a Cache API entry, and only for
	 * a response a worker answers straight from the store under the URL
	 * the page asked for (not one made from its body, nor one kept under
	 * another URL): a returning visit then compiles nothing it compiled
	 * before. Null when there is none, or it was made for other input (the
	 * partition is part of the key: another site's load never matches).
	 */
	async matchServed(url: string, key: string): Promise<Response | null> {
		try {
			const pending = this.#pending.get(url);
			if (pending) await pending;
			if (this.#absent(url)) return null;
			const store = await this.#open();
			if (!store) return null;
			const response = await store.match(url);
			return response?.headers.get(DIGEST) === key ? response : null;
		} catch (error) {
			return null;
		}
	}
	/**
	 * Keep the response the page was given for `url` (`body`, `init`), made
	 * under `key` for `partition`, for matchServed; the caller need not wait.
	 * The entry another partition's load left under `url` moves under its
	 * own key first (match finds it there), and this output's copy under its
	 * key, if it was there, goes: one copy of each. `init.headers` becomes
	 * the entry's own (the store's fields are set on it).
	 */
	putServed(
		url: string,
		key: string,
		partition: string,
		body: BodyInit,
		size: number,
		init: { status: number; statusText: string; headers: Headers },
	): Promise<void> {
		return this.#track(url, async () => {
			if (size > ENTRY_LIMIT) return;
			// the entry names its partition by a digest: the response goes to
			// the page as it is, and need not say a site in so many words
			let madePromise = this.#partitionKeys.get(partition);
			if (madePromise) {
				this.#partitionKeys.delete(partition);
				this.#partitionKeys.set(partition, madePromise);
			} else {
				const next = this.key([partition], EMPTY_BYTES).catch((err) => {
					if (this.#partitionKeys.get(partition) === next) {
						this.#partitionKeys.delete(partition);
					}
					throw err;
				});
				if (this.#partitionKeys.size >= 256) {
					let drop = 32;
					for (const oldest of this.#partitionKeys.keys()) {
						this.#partitionKeys.delete(oldest);
						if (--drop === 0) break;
					}
				}
				this.#partitionKeys.set(partition, next);
				madePromise = next;
			}
			const made = await madePromise;
			// (set on the caller's Headers, which it made for this entry
			// alone: a copy of it was one more Headers for every script kept)
			const { headers } = init;
			headers.set(DIGEST, key);
			headers.set(PARTITION, made);
			headers.set(SIZE, String(size));
			try {
				const store = await this.#open();
				const old =
					!store || this.#absent(url) ? undefined : await store.match(url);
				const oldKey = old?.headers.get(DIGEST);
				if (
					old &&
					oldKey &&
					oldKey !== key &&
					old.headers.get(PARTITION) !== made
				) {
					const kept = await old.blob();
					await this.#put(
						this.#request(oldKey),
						new Response(kept, {
							headers: {
								'content-type': 'text/plain',
								[SIZE]: String(kept.size),
							},
						}),
						kept.size,
					);
				}
			} catch (error) {
				// not moved: that partition rewrites it again
			}
			await this.#put(
				new Request(url),
				new Response(body, {
					status: init.status,
					statusText: init.statusText,
					headers: fieldList(headers),
				}),
				size,
			);
			await this.#delete(KEY_PREFIX + key);
		});
	}
	#track(id: string, put: () => Promise<void>): Promise<void> {
		// a put that fails keeps nothing, and is nobody's error
		const done: Promise<void> = RESOLVED.then(put)
			.catch(ignore)
			.then(() => {
				if (this.#pending.get(id) === done) this.#pending.delete(id);
			});
		this.#pending.set(id, done);
		return done;
	}
	/**
	 * Each entry's size by its URL, oldest first, read from the store once
	 * (as it lists them, in the order they were put) and kept here after:
	 * listing every key on every put grew with the store
	 */
	#loading?: Promise<Map<string, number>>;
	/** the index once it is read (#loadSizes), else undefined */
	#index?: Map<string, number>;
	/**
	 * Whether the store surely has nothing under `url`: by the index of what
	 * this instance put and found there, read once, so that a miss (every
	 * script of a first visit) is not a round trip to the store, on the
	 * load's path, before its rewrite. Until the keys are read (their first
	 * reading starts here) the store is asked. An entry another instance put
	 * since is a miss here: rewritten again, the same output.
	 */
	#keys: Set<string> | undefined;
	#keysLoading?: Promise<Set<string>>;
	/** entries written before #loadSizes completes, merged when it finishes */
	#recent = new Map<string, number>();
	#recentBytes = 0;
	#evicting?: Promise<void>;
	#epoch = 0;
	#absent(url: string): boolean {
		if (!this.#index) {
			if (this.#recent.has(url)) return false;
			if (!this.#keys) {
				if (!this.#keysLoading)
					void this.#open()
						.then((store) => (store ? this.#loadKeys(store) : undefined))
						.catch(ignore);
				return false;
			}
			if (this.#keys.has(url)) return false;
			if (url.startsWith(KEY_PREFIX)) return true;
			if (url.indexOf(':') === -1) return false;
			try {
				const href = new URL(url).href;
				return !this.#keys.has(href) && !this.#recent.has(href);
			} catch (error) {
				return false;
			}
		}
		if (this.#index.has(url)) return false;
		if (url.startsWith(KEY_PREFIX)) return true;
		if (url.indexOf(':') === -1) return false;
		// (the index has the URL as the store's Request serialized it)
		try {
			return !this.#index.has(new URL(url).href);
		} catch (error) {
			return false;
		}
	}
	#loadKeys(store: Cache): Promise<Set<string>> {
		if (this.#keys) return Promise.resolve(this.#keys);
		if (this.#keysLoading) return this.#keysLoading;
		const epoch = this.#epoch;
		return (this.#keysLoading = (async () => {
			const keys = await store.keys();
			const set = new Set<string>();
			for (let i = 0; i < keys.length; i++) set.add(keys[i].url);
			for (const url of this.#recent.keys()) set.add(url);
			if (this.#epoch === epoch && !this.#index) {
				this.#keys = set;
			}
			return set;
		})().catch((error) => {
			if (this.#epoch === epoch) this.#keysLoading = undefined;
			throw error;
		}));
	}
	#loadSizes(store: Cache): Promise<Map<string, number>> {
		if (this.#index) return Promise.resolve(this.#index);
		if (this.#loading) return this.#loading;
		const epoch = this.#epoch;
		return (this.#loading = (async () => {
			const keys = await store.keys();
			const sizes: number[] = new Array(keys.length).fill(0);
			let cursor = 0;
			const workers = Array.from(
				{ length: Math.min(32, keys.length) },
				async () => {
					while (cursor < keys.length) {
						const idx = cursor++;
						const response = await store
							.match(keys[idx])
							.catch(returnUndefined);
						const raw = Number(response?.headers.get(SIZE));
						sizes[idx] = Number.isFinite(raw) && raw > 0 ? raw : 0;
					}
				},
			);
			await Promise.all(workers);
			const entries = new Map<string, number>();
			let total = 0;
			for (let i = 0; i < keys.length; i++) {
				entries.set(keys[i].url, sizes[i]);
				total += sizes[i];
			}
			for (const [url, size] of this.#recent) {
				total = Math.max(0, total - (entries.get(url) ?? 0));
				entries.delete(url);
				entries.set(url, size);
				total += size;
			}
			if (this.#epoch === epoch) {
				this.#recent.clear();
				this.#recentBytes = 0;
				this.#total = total;
				this.#index = entries;
				this.#keys = undefined;
				this.#keysLoading = undefined;
			}
			return entries;
		})().catch((error) => {
			if (this.#epoch === epoch) this.#loading = undefined;
			throw error;
		}));
	}
	#total = 0;
	#scheduleEvict(store: Cache, keepUrl?: string): void {
		if (this.#evicting) return;
		const epoch = this.#epoch;
		this.#evicting = (async () => {
			try {
				const sizes = this.#index ?? (await this.#loadSizes(store));
				if (this.#epoch !== epoch) return;
				for (const [url, kept] of sizes) {
					if (this.#epoch !== epoch) return;
					if (sizes.size <= LIMIT && this.#total <= TOTAL_LIMIT) break;
					if (url === keepUrl || url === MARKER_URL) continue;
					sizes.delete(url);
					this.#keys?.delete(url);
					this.#total = Math.max(0, this.#total - kept);
					await store.delete(url).catch(ignore);
				}
			} catch {
				// background eviction never throws unhandled rejections
			} finally {
				if (this.#epoch === epoch) this.#evicting = undefined;
			}
		})();
	}
	async #put(request: Request, response: Response, size: number) {
		if (!Number.isFinite(size) || size < 0 || size > ENTRY_LIMIT) return;
		const epoch = this.#epoch;
		try {
			const store = await this.#open();
			if (!store || this.#epoch !== epoch) return;
			try {
				await store.put(request, response);
			} catch (putError) {
				if (this.#epoch === epoch && isQuotaExceededError(putError)) {
					await this.#evictHalf(store);
				}
				return;
			}
			if (this.#epoch !== epoch) return;
			if (this.#index) {
				// put again, it is the newest
				this.#total = Math.max(
					0,
					this.#total - (this.#index.get(request.url) ?? 0),
				);
				this.#index.delete(request.url);
				this.#index.set(request.url, size);
				this.#total += size;
			} else {
				this.#keys?.add(request.url);
				const prev = this.#recent.get(request.url);
				if (prev !== undefined) {
					this.#recentBytes = Math.max(0, this.#recentBytes - prev);
					this.#recent.delete(request.url);
				}
				this.#recent.set(request.url, size);
				this.#recentBytes += size;
			}
			if (
				(this.#keys?.size ?? 0) > LIMIT ||
				this.#recentBytes >= RECENT_EVICT_THRESHOLD ||
				(this.#index !== undefined &&
					(this.#index.size > LIMIT || this.#total > TOTAL_LIMIT))
			) {
				this.#scheduleEvict(store, request.url);
			}
		} catch (error) {
			// a full or unavailable store: the output is simply not kept
		}
	}
	async #evictHalf(
		existingStore?: Cache,
		existingSizes?: Map<string, number>,
	): Promise<void> {
		const epoch = this.#epoch;
		try {
			const store = existingStore ?? (await this.#open());
			if (!store || this.#epoch !== epoch) return;
			const sizes = existingSizes ?? (await this.#loadSizes(store));
			if (this.#epoch !== epoch) return;
			const toDrop = Math.max(1, Math.ceil(sizes.size / 2));
			let dropped = 0;
			for (const [url, kept] of sizes) {
				if (this.#epoch !== epoch) return;
				if (dropped >= toDrop) break;
				if (url === MARKER_URL) continue;
				sizes.delete(url);
				this.#keys?.delete(url);
				this.#total = Math.max(0, this.#total - kept);
				await store.delete(url).catch(ignore);
				dropped++;
			}
		} catch {
			// Ignore eviction errors under quota pressure.
		}
	}
	async #delete(url: string) {
		const epoch = this.#epoch;
		try {
			const store = await this.#open();
			if (!store || this.#epoch !== epoch) return;
			if (this.#index) {
				const kept = this.#index.get(url);
				if (kept === undefined) return;
				this.#total = Math.max(0, this.#total - kept);
				this.#index.delete(url);
				this.#keys?.delete(url);
				await store.delete(url);
				return;
			}
			const recentSize = this.#recent.get(url);
			if (recentSize !== undefined) {
				this.#recentBytes = Math.max(0, this.#recentBytes - recentSize);
				this.#recent.delete(url);
			} else if (this.#keys && !this.#keys.has(url)) {
				return;
			}
			this.#keys?.delete(url);
			await store.delete(url);
		} catch (error) {
			// an unavailable store: nothing to delete
		}
	}
	/**
	 * Keep the store only when it was made under `generation` (the rewriter's
	 * identity: src/version.ts REWRITE_GENERATION), called by a newly
	 * activated worker. A worker of the same generation (a deploy that did not
	 * touch the rewriter) keeps every entry, so its revisits come back warm; a
	 * worker of another generation drops the whole store, as all of it is the
	 * last rewriter's output and none could be served under the new key
	 * anyway. The generation is recorded in an entry of the store's own
	 * (GENERATION), which eviction leaves be, so it outlasts the worker that
	 * wrote it. Returns whether the store was kept.
	 */
	async adopt(generation: string): Promise<boolean> {
		try {
			const marker = this.#request(GENERATION);
			const store = await this.#open();
			if (!store) return false;
			const held = await store.match(marker);
			if (held && (await held.text()) === generation) return true;
			await this.clear();
			const fresh = await this.#open();
			if (!fresh) return false;
			await fresh.put(
				marker,
				new Response(generation, {
					headers: { 'content-type': 'text/plain', [SIZE]: '0' },
				}),
			);
			return false;
		} catch (error) {
			// an unavailable store: nothing kept, the next rewrite makes it again
			return false;
		}
	}
	async clear(): Promise<void> {
		this.#epoch++;
		this.#store = undefined;
		this.#keysLoading = undefined;
		this.#loading = undefined;
		this.#index = undefined;
		this.#keys = undefined;
		this.#recent.clear();
		this.#recentBytes = 0;
		this.#total = 0;
		this.#evicting = undefined;
		if (typeof caches !== 'undefined') {
			await caches.delete(storeName(STORE)).catch(ignore);
		}
	}
}
