import { nativeStoreKey } from '../../../profile';
import {
	LEGACY_FS_CLEAR,
	LEGACY_FS_CLEARED,
	STORAGE_EVENT,
	STORAGE_LANDED,
	StorageChange,
	type LegacyFileSystemClear,
	type StorageLanded,
} from '../../../transport/messages';
import Module from '../../Module';
import LegacyFileSystemModule from '../../modules/LegacyFileSystem';
import ProxyModule, {
	catchRequiredArguments,
	contextThis,
	usePrototype,
} from '../../modules/Proxy';
import { withStack } from '../../nativeErrors';
import { LazyMap } from '../../ownCollections';
import DocumentClient, { addDocumentOpenListener } from '../Client';
import { deferred } from '../deferred';
import type { PresentationIds } from '../presentations';
import { hold, onLeave, othersHold, StampStore } from '../stampHolders';
import type { StorageAccessTaken } from '../storageAccess';
import SyncModule, { beaconInURL, WRITE_BUDGET } from './Sync';
const HAS_OWN = Object.prototype.hasOwnProperty;

const STORAGE_STAMP_NONCE = Math.random().toString(36).slice(2, 8);
// eslint-disable-next-line no-control-regex
const JSON_UNSAFE_RE = /[\x00-\x1f"\\\ud800-\udfff]/;
let storageStampSeq = 0;

function jsonKeyArray(key: string): string {
	for (let i = 0; i < key.length; i++) {
		const c = key.charCodeAt(i);
		if (c < 32 || c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdfff))
			return JSON.stringify([key]);
	}
	return `["${key}"]`;
}

/**
 * Chrome's quota for a store: 5 MiB of key and value lengths, in UTF-16 code
 * units, per origin (measured in Chrome 152: a value of 5242879 characters
 * under a one-character key stores, one more throws, whatever the characters)
 */
const QUOTA = 5 * 1024 * 1024;

const sizeOf = (key: string, value: string) => key.length + value.length;

/** a key's newest operation that the worker may not have yet */
interface Shadowed {
	value: string | null;
	seq: number;
}

/** a store's operations in flight from this bundle's documents */
interface Pending {
	/** the sequence's name to the worker, which applies it in order */
	sender: string;
	/** what settles each operation sent as a beacon, by its number */
	beacons: Map<number, (landed: boolean) => void>;
	values: Map<string, Shadowed>;
	/** the newest clear in flight, before which every other key is gone */
	cleared: number | null;
	/** the number of the next operation; the worker applies them in order */
	seq: number;
	/** the numbers of those in flight */
	inflight: Set<number>;
}

/** the read caches of this bundle's documents, by store (storageFactory) */
const readCaches = new LazyMap<string, unknown>();
/**
 * The operations in flight of this bundle's documents, by store (as
 * readCaches): one sequence for every document of the bundle that writes
 * the store (a page and its about:blank frames), whose order the worker
 * keeps, as one realm's writes are in the order made natively
 */
const pendingStores = new LazyMap<string, Pending>();
/** each sequence by its sender, for the worker's note that one landed */
const sequences = new LazyMap<string, Pending>();
const REALM = Math.random().toString(36).slice(2, 10);
let sequenceCount = 0;
/**
 * How long an operation sent as a beacon waits for the worker's note that it
 * landed before this document counts it as landed: the worker applies one
 * or empties its key (a lost one) well before
 */
const LANDED_WAIT_MS = 15e3;
const nativeSetTimeout = globalThis.setTimeout;
const nativeClearTimeout = globalThis.clearTimeout;
/** a version no stamp has: the copy is read again */
const LEFT = '\0';
/** how long a streamed document's markup waits for its store's first read (primeStore) */
const PRIME_WAIT_MS = 200;
/**
 * a count of what changed this bundle's copies (wrote, changed): a first
 * read asked for before (primeStore) is not taken after one
 */
let storeChanges = 0;
/** this realm leaves the stamps' lists (stampHolders): its copies read again */
const dropCaches = () => {
	for (const cache of readCaches.values())
		(cache as { version: string }).version = LEFT;
};
/** proxy storageArea values attached to StorageEvent instances */
const storageAreas = new WeakMap<object, object>();
/** every proxied Storage instance across frames in this bundle */
const allStorageProxies = new WeakSet<object>();

export default class StorageModule extends Module<DocumentClient> {
	apply() {
		const client = this.client;
		const pageGlobal = client.global;
		const proxyModule = client.getModule(ProxyModule)!;
		const syncModule = client.getModule(SyncModule)!;

		const instances = new WeakSet();

		let building = true;

		// keyed by the origin and its partition (src/partition.ts). A
		// Storage Access handle's area is `<directory>#<key>`, the site's
		// first-party store (the handle's `area` below); a window's is the
		// directory
		const dirOf = (area: string) => {
			const cut = area.indexOf('#');
			return cut === -1 ? area : area.slice(0, cut);
		};
		const keyOf = (area: string) => {
			const cut = area.indexOf('#');
			return cut === -1 ? client.storageKey : area.slice(cut + 1);
		};
		// this document, so it never hears its own changes
		const sender = `${STORAGE_STAMP_NONCE}${(++storageStampSeq).toString(36)}`;
		const here = () => client.url.toString();

		// Every call below is a synchronous beacon to the worker, and Chrome
		// refuses a document's beacons once 64 KiB of them are in flight,
		// which frees only between tasks. Twitch reads one flag key over a
		// hundred times while it renders: the reads after the quota threw
		// QuotaExceededError (a native read never throws) and its error
		// logger, which reads a flag again, recursed until the stack
		// overflowed. So a document keeps what it read and wrote for as long
		// as a stamp in the proxy origin's own localStorage (unhooked, shared
		// by every document of the proxy origin, taken before the page gets
		// its own below) is unchanged, and every write by any document
		// changes the stamp, as the Cookies module does for the jar.
		interface ReadCache {
			store: string;
			/** a Storage Access handle's area's key */
			key?: string;
			version: string;
			values: Map<string, string | null>;
			keys: string[] | null;
			/**
			 * the origin's size once every write this document made lands, or
			 * more (never less): a write that keeps it under the quota needs
			 * no question to the worker
			 */
			usage: number | null;
			/**
			 * `keys` is every key and `values` has every small one (getSmall):
			 * a key that is in neither is missing
			 */
			whole?: boolean;
		}
		const caches = new Map<string, ReadCache>();
		let stamps: Storage | null = null;
		let nativeGetItem: Storage['getItem'] | undefined;
		let nativeSetItem: Storage['setItem'] | undefined;
		let stampStore: StampStore | null = null;
		try {
			const global = pageGlobal;
			stamps =
				(Reflect.getOwnPropertyDescriptor(global, 'localStorage')?.get?.call(
					global,
				) as Storage | undefined) ?? null;
			nativeGetItem = global.Storage.prototype.getItem;
			nativeSetItem = global.Storage.prototype.setItem;
			if (stamps)
				stampStore = {
					storage: stamps,
					getItem: nativeGetItem,
					setItem: nativeSetItem,
					removeItem: global.Storage.prototype.removeItem,
				};
			onLeave(dropCaches);
		} catch (error) {
			// no storage of its own (an opaque origin): every read goes out
		}
		// a stamp is a key of the proxy origin's own localStorage: named in
		// the profile (src/profile.ts)
		const stampOf = (cache: ReadCache) =>
			`$stomp$${cache.store}:${nativeStoreKey(cache.key ?? client.storageKey, client.profile)}`;
		/** the document's copy of a store, emptied when another document wrote */
		const current = (directory: string): ReadCache | null => {
			const cache = caches.get(directory);
			if (!cache) return null;
			if (!stamps || !nativeGetItem) return frozen ? cache : null;
			let version: string;
			try {
				// on the stamp's list before the copy is filled: a write by
				// another realm from now on stamps (none while it is off the
				// lists: no copy)
				if (stampStore && !hold(stampStore, stampOf(cache))) return null;
				version = Reflect.apply(nativeGetItem, stamps, [stampOf(cache)]) ?? '';
			} catch (error) {
				return null;
			}
			if (version !== cache.version) {
				cache.version = version;
				if (frozen) refresh(directory, cache);
				else {
					cache.values.clear();
					cache.keys = null;
					cache.usage = null;
					cache.whole = false;
				}
			}
			return cache;
		};
		// Where no answer of the bridge can come (Config syncFrozen), a copy
		// is never emptied: it starts as the shell's (Config syncSeed) and is
		// read again asynchronously after a change, as a whole
		const frozen = client.syncFrozen;
		const fillWhole = (
			cache: ReadCache,
			entries: [string, string][],
			version: string,
		) => {
			const len = entries.length;
			const keys = new Array<string>(len);
			const values = new Map<string, string>();
			let usage = 0;
			for (let i = 0; i < len; i++) {
				const entry = entries[i];
				const key = entry[0];
				const value = entry[1];
				keys[i] = key;
				values.set(key, value);
				usage += sizeOf(key, value);
			}
			cache.keys = keys;
			cache.values = values;
			cache.usage = usage;
			cache.whole = true;
			cache.version = version;
		};
		const refresh = (directory: string, cache: ReadCache) => {
			const asked = storeChanges;
			const version = cache.version;
			new Promise<Response>((resolve) =>
				resolve(
					fetch(new URL('getAll', routeOf(directory)), {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: jsonKeyArray(keyOf(directory)),
					}),
				),
			)
				.then((response) => response.json())
				.then(
					// a write or change since may be missing: asked again
					(entries) =>
						asked === storeChanges
							? fillWhole(cache, entries, version)
							: refresh(directory, cache),
					() => {},
				);
		};
		/**
		 * The store changed: every document reads it fresh. The version stays
		 * when no other realm holds a copy (stampHolders): this document's has
		 * the change applied or is emptied, and the realm's other copies of
		 * the store (a Storage Access handle's) are emptied.
		 */
		const stamp = (cache: ReadCache): string | null => {
			try {
				const key = stampOf(cache);
				if (stampStore && !othersHold(stampStore, key)) {
					for (const other of readCaches.values())
						if (other !== cache && (other as ReadCache).store === cache.store)
							(other as ReadCache).version = LEFT;
					return Reflect.apply(nativeGetItem!, stamps, [key]) ?? '';
				}
				const version = `${STORAGE_STAMP_NONCE}:${(++storageStampSeq).toString(36)}`;
				Reflect.apply(nativeSetItem!, stamps, [key, version]);
				return version;
			} catch (error) {
				return null;
			}
		};
		/** this document wrote `key` (every key, for null) and the worker has it */
		const wrote = (
			directory: string,
			key: string | null,
			value: string | null,
		) => {
			storeChanges++;
			const cache = current(directory);
			if (!cache) return;
			const version = stamp(cache);
			if (version === null) {
				cache.values.clear();
				cache.keys = null;
				cache.whole = false;
				return;
			}
			cache.version = version;
			if (key === null) {
				cache.values.clear();
				cache.keys = [];
				return;
			}
			cache.values.set(key, value);
			if (!cache.keys) return;
			const index = cache.keys.indexOf(key);
			if (value === null && index !== -1) cache.keys.splice(index, 1);
			else if (value !== null && index === -1) cache.keys.push(key);
		};
		/**
		 * A change this document has no copy of: read it again. `own` is one of
		 * this document's writes landing, which its size was counted for.
		 */
		const changed = (directory: string, own: boolean) => {
			storeChanges++;
			const cache = caches.get(directory);
			if (!cache) return;
			if (frozen) return refresh(directory, cache);
			cache.values.clear();
			cache.keys = null;
			cache.whole = false;
			if (!own) {
				cache.usage = null;
				return;
			}
			const before = current(directory);
			const version = before && stamp(before);
			if (before && version !== null) before.version = version;
		};

		// A write the synchronous bridge cannot carry is kept here as this
		// document's view of the key and sent to the worker asynchronously.
		// The bridge cannot carry a large value (its beacon is refused over
		// 64 KiB, and the quota is per document while this thread spins, so
		// no number of beacons helps), and it cannot carry a medium one once
		// the beacons this document has in flight are near the quota: Discord
		// writes several medium JSON values in one task, which natively store,
		// and every one after the quota threw QuotaExceededError. While any
		// operation is in flight every later one follows it, numbered, and the
		// worker applies them in that order; each request is sent at once,
		// since one waiting for the answer to the one before was lost when the
		// page unloaded first. Reads of such a key answer from here until the
		// write landed, which is what the page expects of its own writes;
		// other documents see the value once it is stored. A write while no
		// other realm holds a copy of the store goes this way too (unheld):
		// apnews.com made 550 writes in 40 s, each a synchronous round trip
		// of 1.5 to 2.5 ms on the page's thread. The
		// operations of every document of this bundle are one sequence.
		const storeOf = (directory: string) => `${directory}\n${keyOf(directory)}`;
		const pending = {
			get: (directory: string) => pendingStores.get(storeOf(directory)),
		};
		const pendingOf = (directory: string) => {
			let shadow = pending.get(directory);
			if (!shadow) {
				shadow = {
					sender: `${REALM}.${sequenceCount++}`,
					beacons: new Map(),
					values: new Map(),
					cleared: null,
					seq: 0,
					inflight: new Set(),
				};
				pendingStores.set(storeOf(directory), shadow);
				sequences.set(shadow.sender, shadow);
			}
			return shadow;
		};
		const busy = (directory: string) => !!pending.get(directory)?.inflight.size;
		/**
		 * No other realm holds a copy of the store (stampHolders): a write
		 * need not wait for the worker, which applies this realm's writes in
		 * the order made, and whose readers wait for every one it has heard
		 * of. A realm that reads the store from now on is on the list before
		 * it reads, and the next write waits again.
		 */
		const unheld = (directory: string) => {
			const cache = current(directory);
			if (!cache || !stampStore || !orderedURL(directory)) return false;
			try {
				return !othersHold(stampStore, stampOf(cache));
			} catch (error) {
				return false;
			}
		};
		// against the bundle's own document, which a worker controls (an
		// about:blank client's location is about:blank, which resolves
		// nothing); null where that does not resolve it: an <object>'s
		// document runs the bundle at a blob: URL, and the worker never
		// applied a write such a document sent without waiting, so its writes
		// wait for the worker as before
		const orderedURL = (directory: string): URL | null => {
			try {
				return new URL(`${dirOf(directory)}ordered`, location.href);
			} catch (error) {
				return null;
			}
		};
		// where neither resolves (a srcdoc document's location is
		// about:srcdoc, an <object>'s a blob: URL), against the origin, which
		// is the proxy's
		const routeOf = (directory: string) =>
			orderedURL(directory) ??
			new URL(`${dirOf(directory)}ordered`, client.originOf(location));
		// Which operation it is goes in the URL, its arguments in the body:
		// the worker hears of the write when the request arrives, so the next
		// document's reads wait for it however long a large body takes to be
		// read, and a body that never comes is known by its key.
		const encodeUriSafe = (value: string): string => {
			for (let i = 0; i < value.length; i++) {
				const c = value.charCodeAt(i);
				if (
					!(
						(c >= 97 && c <= 122) ||
						(c >= 65 && c <= 90) ||
						(c >= 48 && c <= 57) ||
						c === 45 ||
						c === 95 ||
						c === 46
					)
				) {
					return encodeURIComponent(value);
				}
			}
			return value;
		};
		const isPlainJsonString = (s: string): boolean => {
			const len = s.length;
			if (len >= 64) return !JSON_UNSAFE_RE.test(s);
			for (let i = 0; i < len; i++) {
				const c = s.charCodeAt(i);
				if (c < 32 || c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdfff))
					return false;
			}
			return true;
		};
		const jsonArgs = (args: unknown[]): string => {
			const len = args.length;
			if (len === 0) return '[]';
			const a = args[0];
			if (len === 1 && typeof a === 'string' && isPlainJsonString(a)) {
				return `["${a}"]`;
			}
			const b = args[1];
			if (
				len === 2 &&
				typeof a === 'string' &&
				typeof b === 'string' &&
				isPlainJsonString(a) &&
				isPlainJsonString(b)
			) {
				return `["${a}","${b}"]`;
			}
			return JSON.stringify(args);
		};
		const post = (
			directory: string,
			operation: Record<string, string>,
			args: unknown[],
		) => {
			let query = '';
			for (const name in operation) {
				if (!HAS_OWN.call(operation, name)) continue;
				query += query ? '&' : '?';
				query += `${encodeUriSafe(name)}=${encodeUriSafe(operation[name])}`;
			}
			const url = `${routeOf(directory).href}${query}`;
			return fetch(url, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: jsonArgs(args),
			}).then((response) => {
				if (!response.ok)
					throw new Error(
						`${operation.name}: ${response.status} ${response.statusText}`,
					);
			});
		};
		const later = (
			directory: string,
			name: 'setItem' | 'removeItem' | 'clear',
			args: unknown[],
			key: string | null,
			value: string | null,
		) => {
			const shadow = pendingOf(directory);
			// the copy has it now, and every other document reads the store
			// again, from the worker, which waits for this write: a copy of the
			// whole store would say a key it sets is missing until it lands
			wrote(directory, key, value);
			const seq = shadow.seq++;
			shadow.inflight.add(seq);
			// every operation before the oldest in flight has landed, so a
			// worker that started since waits for none of those
			const base = shadow.inflight.values().next().value ?? seq;
			if (key === null) {
				shadow.cleared = seq;
				for (const entry of shadow.values.values()) {
					entry.value = null;
					entry.seq = seq;
				}
			} else shadow.values.set(key, { value, seq });
			// landed (or lost): from now on every other document reads the
			// worker's, and this one keeps the copy it applied the write to
			// unless the write was lost
			const settle = (landed: boolean) => {
				shadow.inflight.delete(seq);
				if (shadow.cleared === seq) shadow.cleared = null;
				for (const [item, entry] of shadow.values)
					if (entry.seq === seq) shadow.values.delete(item);
				if (!landed) changed(directory, true);
				else {
					const cache = current(directory);
					const version = cache && stamp(cache);
					if (cache && version !== null) cache.version = version;
					else changed(directory, true);
				}
			};
			// the origin and the key as the codec writes a URL: the request is
			// the proxy's own, but its address names them no more than a route
			const operation: Record<string, string> = {
				sender: shadow.sender,
				seq: String(seq),
				base: String(base),
				name,
				origin: client.codec.encode(keyOf(directory)),
			};
			if (key !== null) operation.key = client.codec.encode(key);
			// A beacon with its arguments in its URL, which Chrome sends even
			// when the page unloads in the same task (a fetch is cancelled with
			// its document) and which takes none of the page's beacon quota.
			// It has no answer the page reads: the worker tells the bundle's
			// document when it landed (STORAGE_LANDED). One too long for a URL,
			// or one the browser refuses, is a fetch with a body, as before.
			let query = '';
			for (const name in operation) {
				if (HAS_OWN.call(operation, name)) {
					query +=
						(query ? '&' : '?') +
						encodeUriSafe(name) +
						'=' +
						encodeUriSafe(operation[name]);
				}
			}
			query +=
				(query ? '&' : '?') +
				'args=' +
				encodeURIComponent(client.codec.encode(jsonArgs(args)));
			if (beaconInURL(routeOf(directory).href + query)) {
				const timer = nativeSetTimeout(
					() => shadow.beacons.get(seq)?.(true),
					LANDED_WAIT_MS,
				);
				shadow.beacons.set(seq, (landed) => {
					if (!shadow.beacons.delete(seq)) return;
					nativeClearTimeout(timer);
					settle(landed);
				});
				return;
			}
			post(directory, operation, args).then(
				() => settle(true),
				(error) => {
					console.error(`Stomp: a storage write could not be stored: ${error}`);
					settle(false);
				},
			);
		};

		/**
		 * The first read of a store (getSmall's answer) into its copy, with
		 * what the copy has already (this document's writes, which are current
		 * while the stamp is)
		 */
		const fill = (
			cache: ReadCache,
			[keys, small]: [string[], [string, string][]],
		) => {
			const known = cache.values;
			for (const [item, value] of known) {
				const index = keys.indexOf(item);
				if (value === null && index !== -1) keys.splice(index, 1);
				else if (value !== null && index === -1) keys.push(item);
			}
			for (const [item, value] of small)
				if (!known.has(item)) known.set(item, value);
			cache.keys = keys;
			cache.whole = true;
		};

		/** `value` of `key` as this document sees it; undefined: ask the worker */
		const shadowed = (directory: string, key: string) => {
			const shadow = pending.get(directory);
			const entry = shadow?.values.get(key);
			if (entry) return entry.value;
			if (shadow && shadow.cleared !== null) return null;
			return undefined;
		};

		// One answer of the bridge rides in cookies, of which Chrome keeps
		// about 180 per host: a value of about 700 KiB or more never arrived
		// whole and the read spun to its limit. The worker answers a part at a
		// time, each with the value's tag, so the parts are of one value.
		const readItem = (directory: string, key: string): string | null => {
			for (let attempt = 0; ; attempt++) {
				const parts: string[] = [];
				let tag: string | undefined;
				let length = 0;
				let have = 0;
				let torn = false;
				do {
					const part: {
						part: string;
						length: number;
						tag: string;
					} | null = syncModule.jsonAPI(
						`${dirOf(directory)}getItemPart`,
						keyOf(directory),
						key,
						have,
					);
					if (part === null && tag === undefined) return null;
					if (
						part === null ||
						(tag !== undefined && (part.tag !== tag || part.length !== length))
					) {
						torn = true;
						break;
					}
					tag = part.tag;
					length = part.length;
					parts.push(part.part);
					have += part.part.length;
					if (!part.part.length && have < length) {
						torn = true;
						break;
					}
				} while (have < length);
				if (!torn) {
					let out = parts[0];
					for (let i = 1; i < parts.length; i++) out += parts[i];
					return out;
				}
				// another document wrote between two parts: read it again, and
				// after a few tries in one answer, which a value that fits takes
				if (attempt >= 4)
					return syncModule.jsonAPI(
						`${dirOf(directory)}getItem`,
						keyOf(directory),
						key,
					);
			}
		};

		/**
		 * What the store would come to with `key` set to `value` (null: not
		 * known), or null when that is over the quota
		 */
		const sizeAfter = (
			directory: string,
			key: string,
			value: string,
		): { usage: number | null } | null => {
			const size = sizeOf(key, value);
			if (size > QUOTA) return null;
			const cache = current(directory);
			if (cache && cache.usage !== null && cache.usage + size <= QUOTA)
				return { usage: cache.usage + size };
			// near the quota (or not known yet): exactly, from the worker's sizes
			// and the operations it may not have yet
			const shadow = pending.get(directory);
			const reqKeys: string[] = [key];
			const shadowValues = shadow?.values;
			if (shadowValues) {
				for (const item of shadowValues.keys()) {
					if (item !== key) reqKeys.push(item);
				}
			}
			let usage: [total: number, sizes: number[]];
			try {
				usage = syncModule.jsonAPI(
					`${dirOf(directory)}getUsage`,
					keyOf(directory),
					reqKeys,
				);
			} catch (error) {
				// the bridge cannot ask now; a write the page made natively
				// would not fail for that
				return { usage: null };
			}
			const [total, sizes] = usage;
			let after = 0;
			if (!(shadow && shadow.cleared !== null)) {
				let replaced = 0;
				for (let i = 0; i < sizes.length; i++) replaced += sizes[i];
				after = total - replaced;
			}
			if (shadowValues) {
				for (const [item, entry] of shadowValues) {
					if (item !== key && entry.value !== null) {
						after += sizeOf(item, entry.value);
					}
				}
			}
			after += size;
			return after > QUOTA ? null : { usage: after };
		};
		const counted = (directory: string, usage: number | null) => {
			const cache = current(directory);
			if (cache) cache.usage = usage;
		};
		/** the size `key` takes now, as far as this document knows */
		const knownSize = (directory: string, key: string) => {
			const value =
				shadowed(directory, key) ?? caches.get(directory)?.values.get(key);
			return value === undefined
				? undefined
				: value === null
					? 0
					: sizeOf(key, value);
		};

		const storageKeys = (directory: string): string[] => {
			const shadow = pending.get(directory);
			if (shadow && shadow.cleared !== null) {
				const out: string[] = [];
				for (const [key, entry] of shadow.values)
					if (entry.value !== null) out.push(key);
				return out;
			}
			const cache = current(directory);
			const keys: string[] =
				cache?.keys?.slice() ??
				syncModule.jsonAPI(`${dirOf(directory)}getKeys`, keyOf(directory));
			if (cache && !cache.keys) cache.keys = keys.slice();
			if (!shadow?.values.size) return keys;
			const values = shadow.values;
			const merged: string[] = [];
			const seen = new Set<string>();
			for (let i = 0; i < keys.length; i++) {
				const key = keys[i];
				const entry = values.get(key);
				if (entry !== undefined) {
					if (entry.value === null) continue;
					seen.add(key);
				}
				merged.push(key);
			}
			for (const [key, entry] of values) {
				if (entry.value !== null && !seen.has(key)) merged.push(key);
			}
			return merged;
		};

		const realm = pageGlobal;
		// the QuotaExceededError interface where the browser has it (its
		// `quota` and `requested` are null for a store), taken before the page
		// runs; else the DOMException of that name it replaced
		const QuotaExceeded = (
			realm as unknown as {
				QuotaExceededError?: new (message: string) => Error;
			}
		).QuotaExceededError;
		class StorageProxy {
			#directory: string;
			constructor(directory: string) {
				if (!building) {
					throw new TypeError(`Illegal constructor`);
				}

				this.#directory = directory;
			}
			clear(): void {
				const directory = this.#directory;
				const args = [keyOf(directory), sender, here()];
				if (
					busy(directory) ||
					!syncModule.tryJsonAPI(
						WRITE_BUDGET,
						`${dirOf(directory)}clear`,
						...args,
					)
				)
					later(directory, 'clear', args, null, null);
				else wrote(directory, null, null);
				counted(directory, 0);
			}
			getItem(...args: [unknown]): string | null {
				catchRequiredArguments(args.length, 1, 'Storage', 'getItem');

				const key = String(args[0]);

				const shadow = shadowed(this.#directory, key);
				if (shadow !== undefined) return shadow;

				const cache = current(this.#directory);
				if (cache && !cache.whole) {
					// The first read of the store takes every key and small value,
					// with what the copy has already (this document's writes, which
					// are current while the stamp is): a store written before it
					// was read (YouTube's availability check, a setItem and a
					// removeItem of one key) was never whole, and every read of
					// another key was a round trip of its own
					fill(
						cache,
						syncModule.jsonAPI(
							`${dirOf(this.#directory)}getSmall`,
							keyOf(this.#directory),
						),
					);
				}
				if (cache) {
					const cached = cache.values.get(key);
					if (cached !== undefined) return cached;
				}
				if (cache?.whole && !cache.keys!.includes(key)) return null;

				const result = readItem(this.#directory, key);
				cache?.values.set(key, result);

				return result;
			}
			key(...args: [unknown]): string | null {
				catchRequiredArguments(args.length, 1, 'Storage', 'key');

				// an unsigned long, as WebIDL converts it: 2 ** 32 is 0 again, -1
				// is past the end
				const index = +(args[0] as number) >>> 0;

				const result = storageKeys(this.#directory);

				return index >= result.length ? null : result[index];
			}
			get length(): number {
				return storageKeys(this.#directory).length;
			}
			removeItem(...args: [unknown]): void {
				catchRequiredArguments(args.length, 1, 'Storage', 'removeItem');

				const directory = this.#directory;
				const item = String(args[0]);
				const before = current(directory)?.usage ?? null;
				const old = knownSize(directory, item);
				const call = [keyOf(directory), item, sender, here()];

				if (
					busy(directory) ||
					unheld(directory) ||
					!syncModule.tryJsonAPI(
						WRITE_BUDGET,
						`${dirOf(directory)}removeItem`,
						...call,
					)
				)
					later(directory, 'removeItem', call, item, null);
				else wrote(directory, item, null);
				if (before !== null && old !== undefined)
					counted(directory, before - old);
			}
			setItem(...args: [unknown, unknown]): void {
				catchRequiredArguments(args.length, 2, 'Storage', 'setItem');

				const directory = this.#directory;
				const item = String(args[0]);
				const value = String(args[1]);

				const after = sizeAfter(directory, item, value);
				if (after === null) {
					const message = `Failed to execute 'setItem' on 'Storage': Setting the value of '${item}' exceeded the quota.`;
					throw withStack(
						typeof QuotaExceeded === 'function'
							? new QuotaExceeded(message)
							: new realm.DOMException(message, 'QuotaExceededError'),
					);
				}

				const call = [keyOf(directory), item, value, sender, here()];
				if (
					busy(directory) ||
					unheld(directory) ||
					// far over what the budget lets through, so not even encoded
					value.length > WRITE_BUDGET ||
					!syncModule.tryJsonAPI(
						WRITE_BUDGET,
						`${dirOf(directory)}setItem`,
						...call,
					)
				)
					later(directory, 'setItem', call, item, value);
				else wrote(directory, item, value);
				counted(directory, after.usage);
			}
		}

		const globalStorageProxy = proxyModule.standInClass(
			StorageProxy,
			pageGlobal.Storage,
			true,
		);

		const natives = new WeakMap<object, StorageProxy>();

		proxyModule.bindNatives(globalStorageProxy.prototype, natives);
		proxyModule.mirrorClass(pageGlobal.Storage, globalStorageProxy, instances);

		function isStorageKey(
			target: StorageProxy,
			prop: string | symbol,
		): prop is string {
			if (typeof prop === 'symbol') {
				return false;
			}

			const stack: object[] = [target];

			while (true) {
				const object = stack.pop();

				if (!object) {
					return true;
				}

				if (Reflect.getOwnPropertyDescriptor(object, prop)) {
					return false;
				}

				const prototype = Reflect.getPrototypeOf(object);

				if (prototype) {
					stack.push(prototype);
				}
			}
		}

		const storageFactory = (directory: string, store: string, key?: string) => {
			// one copy for every document of this bundle that reads the same
			// store (a page and the about:blank frames it writes ads into):
			// each frame's first reads, and its reads after a change, were
			// round trips of its own
			const id = `${directory}\n${keyOf(directory)}`;
			let cache = readCaches.get(id) as ReadCache | undefined;
			if (!cache)
				readCaches.set(
					id,
					(cache = {
						store,
						key,
						version: '',
						values: new Map(),
						keys: null,
						usage: null,
					}),
				);
			caches.set(directory, cache);
			if (frozen && !cache.whole) {
				const seed = client.syncSeed;
				let version = '';
				try {
					version =
						Reflect.apply(nativeGetItem!, stamps, [stampOf(cache)]) ?? '';
				} catch (error) {
					// no stamps: none changes
				}
				const entries =
					seed?.key === keyOf(directory)
						? seed[store === 'localStorage' ? 'local' : 'session']
						: undefined;
				fillWhole(cache, entries ?? [], version);
				if (!entries) refresh(directory, cache);
			}
			const storage = new StorageProxy(directory);
			const proxy = new Proxy(storage, {
				get: (target, prop, receiver) => {
					if (!isStorageKey(target, prop)) {
						return Reflect.get(target, prop, receiver);
					}

					return usePrototype(storage, StorageProxy.prototype, (storage) => {
						const item = storage.getItem(prop);

						return item === null ? undefined : item;
					});
				},
				set: (target, prop, value) => {
					if (!isStorageKey(target, prop)) {
						return Reflect.set(target, prop, value);
					}

					return usePrototype(storage, StorageProxy.prototype, (storage) => {
						storage.setItem(prop, value);
						return true;
					});
				},
				getOwnPropertyDescriptor: (target, prop) => {
					if (!isStorageKey(target, prop)) {
						return Reflect.getOwnPropertyDescriptor(target, prop);
					}

					return usePrototype(storage, StorageProxy.prototype, (storage) => {
						const value = storage.getItem(prop);

						if (value === null) return undefined;

						return {
							value,
							writable: true,
							enumerable: true,
							configurable: true,
						};
					});
				},
				deleteProperty: (target, prop) => {
					if (!isStorageKey(target, prop)) {
						return Reflect.deleteProperty(target, prop);
					}

					return usePrototype(storage, StorageProxy.prototype, (storage) => {
						storage.removeItem(prop);

						return true;
					});
				},
				has: (target, prop) => {
					if (!isStorageKey(target, prop)) {
						return Reflect.has(target, prop);
					}

					return storageKeys(directory).includes(prop);
				},
				ownKeys: (target) => {
					const ownKeys = Reflect.ownKeys(target);
					const keys = storageKeys(directory);
					if (!keys.length) return ownKeys;
					if (!ownKeys.length) return keys;

					// almost EXACTLY how ownKeys works on Storage instances
					const seen = new Set<string | symbol>(ownKeys);
					const out = ownKeys.slice();
					for (let i = 0; i < keys.length; i++) {
						const k = keys[i];
						if (!seen.has(k)) {
							seen.add(k);
							out.push(k);
						}
					}
					return out;
				},
			});

			instances.add(storage);
			instances.add(proxy);
			allStorageProxies.add(proxy);
			natives.set(proxy, storage);

			return proxy;
		};

		const localStorage = storageFactory(
			`${client.directory}localStorage/`,
			'localStorage',
		);
		// A streamed document's first read of its localStorage, asked for
		// as its markup is (Client.loadHTMLStream), not through the bridge:
		// its head's scripts run while the worker is busy with the body, and
		// a read spun until the worker was free (CNN's head, 100 ms of
		// document.cookie reads). The copy is on the stamp's list and its
		// version read before the worker reads the store, so a write the
		// answer may lack changes the stamp, and the answer is not taken
		// then, nor after any write or change this bundle saw meanwhile. The
		// markup waits for it, PRIME_WAIT_MS at most.
		client.primeStore = () => {
			const directory = `${client.directory}localStorage/`;
			const cache = current(directory);
			if (!cache || cache.whole) return;
			const { version } = cache;
			const seen = storeChanges;
			return new Promise<void>((resolve) => {
				const done = () => {
					nativeClearTimeout(timer);
					resolve();
				};
				const timer = nativeSetTimeout(done, PRIME_WAIT_MS);
				fetch(new URL(`${dirOf(directory)}getSmall`, location.href), {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: jsonKeyArray(keyOf(directory)),
				})
					.then((response) => (response.ok ? response.json() : null))
					.then((answer) => {
						if (
							answer &&
							storeChanges === seen &&
							current(directory) === cache &&
							cache.version === version &&
							!cache.whole
						)
							fill(cache, answer);
					})
					.catch(() => {})
					.finally(done);
			});
		};
		const sessionStorage = storageFactory(
			`${client.directory}sessionStorage/`,
			'sessionStorage',
		);

		building = false;

		// a Storage Access handle's members (../storageAccess.ts): the
		// site's first-party storage, as natively, never the proxy origin's.
		// StorageAccessHandle has no interface object: its prototype is
		// reached through a handle only, and the hook below patches it before
		// the page has the first.
		const areas = new Map<string, object>();
		const own = (object: object, name: string) =>
			Reflect.getOwnPropertyDescriptor(object, name)?.get;
		const document = pageGlobal.Document.prototype as {
			requestStorageAccess?: Function;
		};
		if (document.requestStorageAccess) {
			const manager = pageGlobal.StorageManager?.prototype;
			const taken: StorageAccessTaken = {
				area: (store, key) => {
					const directory = `${client.directory}${store}/#${key}`;
					let area = areas.get(directory);
					if (!area) {
						building = true;
						areas.set(
							directory,
							(area = storageFactory(directory, store, key)),
						);
						building = false;
					}
					return area;
				},
				stores: {
					indexedDB: own(pageGlobal, 'indexedDB'),
					caches: own(pageGlobal, 'caches'),
					locks: own(pageGlobal.Navigator.prototype, 'locks'),
				},
				navigator: pageGlobal.navigator,
				storage: pageGlobal.navigator.storage,
				estimate: manager?.estimate,
				getDirectory: manager?.getDirectory,
				createObjectURL: pageGlobal.URL.createObjectURL,
				revokeObjectURL: pageGlobal.URL.revokeObjectURL,
				BroadcastChannel: pageGlobal.BroadcastChannel,
				SharedWorker: pageGlobal.SharedWorker,
			};
			document.requestStorageAccess = proxyModule.wrapFunction(
				document.requestStorageAccess,
				async (target, that, args) => {
					const handle = await Reflect.apply(target, that, args);
					// a top-level document's request resolves with nothing (a
					// frame of another slot reaches no proxied parent: its
					// route's mark says it is framed)
					return (client.proxiedTop === pageGlobal && !client.slotMark) ||
						!handle
						? undefined
						: deferred('storageAccessHandle')(client, taken, handle);
				},
			);
		}

		// PresentationRequest.reconnect(id) joins only a presentation the
		// site's documents were handed (../presentations.ts)
		const presentations = (
			pageGlobal as { PresentationRequest?: { prototype: any } }
		).PresentationRequest?.prototype;
		if (presentations) {
			let part: PresentationIds | undefined;
			const ids = () => {
				try {
					return (part ??= deferred('presentationIds')(client, {
						stamps: stamps!,
						getItem: nativeGetItem!,
						setItem: nativeSetItem!,
					}));
				} catch (error) {
					return undefined;
				}
			};
			const learn = <T>(connection: T): T =>
				ids()?.learn(connection) ?? connection;
			presentations.start = proxyModule.wrapFunction(
				presentations.start,
				async (target, that, args) =>
					learn(await Reflect.apply(target, that, args)),
			);
			presentations.reconnect = proxyModule.wrapFunction(
				presentations.reconnect,
				async (target, that, args) =>
					learn(
						await Reflect.apply(
							target,
							that,
							args.length && !ids()?.known(String(args[0])) ? [''] : args,
						),
					),
			);
			const available = (
				pageGlobal as {
					PresentationConnectionAvailableEvent?: { prototype: object };
				}
			).PresentationConnectionAvailableEvent?.prototype;
			const connection = available && own(available, 'connection');
			if (connection)
				Reflect.defineProperty(available, 'connection', {
					...Reflect.getOwnPropertyDescriptor(available, 'connection'),
					get: proxyModule.wrapFunction(connection, (target, that, args) =>
						learn(Reflect.apply(target, that, args)),
					),
				});
		}

		// A storage event the browser fires is about the proxy origin's own
		// storage (the read stamps above, the Cookies module's, a same-origin
		// host's), never the page's, whose events are the ones dispatched
		// below: those are dropped before any page listener. document.open()
		// drops every listener on the window, so it is registered again after
		// each open.
		const global = pageGlobal;
		const addListener = global.addEventListener;
		const stopImmediate = global.Event.prototype.stopImmediatePropagation;
		const dropBrowserEvents = () =>
			Reflect.apply(addListener, global, [
				'storage',
				(event: Event) => {
					if (event.isTrusted) Reflect.apply(stopImmediate, event, []);
				},
				true,
			]);
		dropBrowserEvents();
		addDocumentOpenListener(global, dropBrowserEvents);

		// Hook StorageEvent so proxied Storage objects are accepted in
		// new StorageEvent(type, { storageArea }) and initStorageEvent(...)
		// and returned from StorageEvent.prototype.storageArea.
		const NativeStorageEvent = pageGlobal.StorageEvent;
		if (NativeStorageEvent) {
			const storageEventProto = NativeStorageEvent.prototype;
			const storageAreaDesc = Reflect.getOwnPropertyDescriptor(
				storageEventProto,
				'storageArea',
			);
			if (storageAreaDesc?.get)
				Reflect.defineProperty(storageEventProto, 'storageArea', {
					...storageAreaDesc,
					get: proxyModule.wrapFunction(
						storageAreaDesc.get,
						(target, that, args) => {
							const nativeVal = Reflect.apply(target, that, args);
							return storageAreas.get(that) ?? nativeVal;
						},
					),
				});
			if (typeof storageEventProto.initStorageEvent === 'function')
				storageEventProto.initStorageEvent = proxyModule.wrapFunction(
					storageEventProto.initStorageEvent,
					(target, that, args) => {
						const area = args[7];
						if (
							args.length >= 8 &&
							typeof area === 'object' &&
							area !== null &&
							allStorageProxies.has(area)
						) {
							const result = Reflect.apply(target, that, [
								...args.slice(0, 7),
								null,
								...args.slice(8),
							]);
							storageAreas.set(that, area);
							return result;
						}
						const result = Reflect.apply(target, that, args);
						storageAreas.delete(that);
						return result;
					},
				);
			pageGlobal.StorageEvent = proxyModule.wrapFunction(
				NativeStorageEvent,
				(target, _that, args, newTarget) => {
					const init = args[1];
					if (typeof init === 'object' && init !== null) {
						const area = (init as { storageArea?: unknown }).storageArea;
						if (
							typeof area === 'object' &&
							area !== null &&
							allStorageProxies.has(area)
						) {
							const event = Reflect.construct(
								target,
								[
									args[0],
									Object.create(init, {
										storageArea: {
											value: null,
											enumerable: true,
											configurable: true,
										},
									}),
								],
								newTarget,
							);
							storageAreas.set(event, area);
							return event;
						}
					}
					return Reflect.construct(target, args, newTarget);
				},
				true,
			);
		}

		// changes made by the other documents of this origin arrive from the
		// service worker; storageArea is attached through storageAreas above
		client.onServiceWorkerMessage((data) => {
			// Clear-Site-Data "storage": the legacy file system's directory of
			// the key, which the worker cannot reach (any window drops it)
			const drop = (data as Record<string, LegacyFileSystemClear> | null)?.[
				LEGACY_FS_CLEAR
			];
			if (drop && typeof drop.key === 'string')
				return client
					.getModule(LegacyFileSystemModule)
					?.drop(drop.key, () =>
						client.postToWorker({ [LEGACY_FS_CLEARED]: drop.id }),
					);
			// one of this bundle's beacons of an ordered operation landed
			const landed = (data as Record<string, StorageLanded> | null)?.[
				STORAGE_LANDED
			];
			if (landed)
				return sequences.get(String(landed.sender))?.beacons.get(landed.seq)?.(
					!landed.lost,
				);
			const change = (data as Record<string, StorageChange> | null)?.[
				STORAGE_EVENT
			];
			if (
				!change ||
				change.sender === sender ||
				change.origin !== client.storageKey
			)
				return;
			// the writer changed the stamp already; this is for a writer whose
			// stamp this document could not see
			changed(`${client.directory}${change.store}/`, false);
			if (change.quiet || change.store !== 'localStorage') return;
			const event = new NativeStorageEvent('storage', {
				key: change.key,
				oldValue: change.oldValue,
				newValue: change.newValue,
				url: change.url ?? here(),
			});
			storageAreas.set(event, localStorage);
			pageGlobal.dispatchEvent(event);
		});

		// constructor becomes equivalent to constructor() when building = false
		pageGlobal.Storage = <{ new (): StorageProxy }>globalStorageProxy;

		Reflect.defineProperty(pageGlobal, 'localStorage', {
			get: proxyModule.wrapFunction(
				Reflect.getOwnPropertyDescriptor(pageGlobal, 'localStorage')!.get!,
				(target, that) => {
					if (contextThis(that, pageGlobal) !== pageGlobal) {
						throw new TypeError('Illegal invocation');
					}
					// a removed frame's window has no storage (null), as natively
					if (pageGlobal.closed) return null;

					return localStorage;
				},
			),
			enumerable: true,
			configurable: true,
		});

		Reflect.defineProperty(pageGlobal, 'sessionStorage', {
			get: proxyModule.wrapFunction(
				Reflect.getOwnPropertyDescriptor(pageGlobal, 'sessionStorage')!.get!,
				(target, that) => {
					if (contextThis(that, pageGlobal) !== pageGlobal) {
						throw new TypeError('Illegal invocation');
					}
					// a removed frame's window has no storage (null), as natively
					if (pageGlobal.closed) return null;

					return sessionStorage;
				},
			),
			enumerable: true,
			configurable: true,
		});
	}
}
