import type { IDBPDatabase } from 'idb';
import type GenericCodec from '../Codecs';
import { encodedDoubleJsonLengthPrefix } from '../encodeCookie';
import { nativeStoreKey, profileOfName, realmProfile } from '../profile';
import { openStoreDB } from '../storeDB';
import {
	RouteContext,
	STORAGE_EVENT,
	STORAGE_LANDED,
	StorageChange,
	StorageLanded,
} from '../transport/messages';
import Router, { json, jsonAPI } from './Router';
import { windowURL } from './windowURLs';

declare const clients: Clients | undefined;

const ignore = () => {};
const ZERO_USAGE = Promise.resolve(0);
const STORAGE_TAG_NONCE = Math.random().toString(36).slice(2);
let storageTagSeq = 0;
const WINDOW_CLIENTS_OPTIONS: ClientQueryOptions = {
	type: 'window',
	includeUncontrolled: true,
};

/**
 * tell the windows about a change; each document decides if it cares. A
 * window whose document is of another origin than the store's key names is
 * not told (windowURL)
 */
async function broadcast(change: StorageChange) {
	if (typeof clients === 'undefined') return;
	const windows = await clients.matchAll(WINDOW_CLIENTS_OPTIONS);
	for (const client of windows) {
		const origin = windowURL(client.url)?.origin;
		if (origin && origin !== 'null' && !change.origin.startsWith(origin))
			continue;
		try {
			client.postMessage({ [STORAGE_EVENT]: change });
		} catch (error) {
			// the document navigated away or closed
		}
	}
}

/**
 * tell the document that sent an ordered operation it is done (applied, or
 * lost, which a reader sees as the key gone): a document in the
 * back/forward cache is not among the clients, and is not woken
 */
async function landed(clientId: string | undefined, note: StorageLanded) {
	if (typeof clients === 'undefined' || !clientId) return;
	try {
		(await clients.get(clientId))?.postMessage({ [STORAGE_LANDED]: note });
	} catch (error) {
		// the document is gone
	}
}

interface ItemEntry {
	item: string;
	value: string;
	origin: string;
	key: string;
	/** changes with every write, so a value read in parts is one value */
	tag?: string;
}

/** what an entry counts against the quota, as Chrome counts it */
const sizeOf = (item: string, value: string) => item.length + value.length;

/**
 * The most of a value one synchronous read answers, as the bridge encodes it.
 * The answer rides in cookies of 4000 characters, and Chrome keeps about 180
 * cookies per host: a value of about 700 KiB never arrived whole, so a larger
 * one is read in parts.
 */
const PART_BYTES = 256 * 1024;
/** the largest value a store's first read takes with the rest (getSmall) */
const SMALL_VALUE = 2048;
/** and the most of them, in characters, about 20 of the bridge's cookies */
const SMALL_TOTAL = 48 * 1024;

/**
 * how long an operation a document sent asynchronously waits for the one
 * before it: one that never arrives (its request failed) must not hold the
 * document's later writes forever
 */
const ORDER_WAIT_MS = 10e3;

/**
 * How long any other call of an origin waits for the asynchronous operations
 * of that origin the worker heard of: a page reloaded right after a write
 * reads it, as natively, however long its body takes to arrive (the worker
 * hears of an operation from its URL, before its body: a 2 MiB value took
 * long enough on a slow runner that the reloaded page read without it). A
 * synchronous read must answer well inside the bridge's 10 s limit, so one
 * still out after this counts as lost (see `lose`).
 */
const SETTLE_WAIT_MS = 6e3;
/** after that, how long an operation already being applied is waited for */
const APPLY_WAIT_MS = 2e3;

type OrderedName = 'setItem' | 'removeItem' | 'clear';
function isOrderedStorageName(name: string): boolean {
	return name === 'setItem' || name === 'removeItem' || name === 'clear';
}

/**
 * how long a document's place in its asynchronous operations is kept after
 * the last of them is done: the oldest one it names as in flight can be one
 * that landed already, because it learns of that only when its main thread
 * runs the answer, which a busy page does seconds later
 */
const TURNS_KEPT_MS = 5 * 60e3;

interface Turns {
	next: number;
	waiting: Map<number, () => void>;
	/** operations of the document that arrived and are not done */
	active: number;
	/** when the last of them was done, while none is left */
	idle: number | null;
}

/** an asynchronous operation the worker heard of and has not finished */
interface Heard {
	origin: string;
	name: OrderedName;
	/** the key it writes, or null for a clear */
	key: string | null;
	/** its turn came and its body arrived: it is being applied */
	started: boolean;
	/** given up on: its key was emptied */
	lost: boolean;
	finished: Promise<void>;
}

async function waitAtMost(
	promise: Promise<unknown>,
	ms: number,
): Promise<void> {
	const settled = promise.catch(ignore);
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			settled,
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, Math.max(0, ms));
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

export default class Storage {
	private db: IDBPDatabase;
	private store: string;
	/** each origin's total size, counted once and kept with every write */
	private usage = new Map<string, Promise<number>>();
	/** the next operation of each document that writes asynchronously */
	private turns = new Map<string, Turns>();
	/** the asynchronous operations the worker heard of and has not finished */
	private heard = new Set<Heard>();
	constructor(db: IDBPDatabase, store: string) {
		this.db = db;
		this.store = store;
	}
	private resolveKey(origin: string, item: string) {
		return `${origin}/${item}`;
	}
	private total(origin: string): Promise<number> {
		const existing = this.usage.get(origin);
		if (existing) return existing;
		const pending = this.db
			.getAllFromIndex(this.store, 'origin', IDBKeyRange.only(origin))
			.then((entries: ItemEntry[]) =>
				entries.reduce((sum, { item, value }) => sum + sizeOf(item, value), 0),
			);
		// a failed count is counted again next time
		pending.catch(() => {
			if (this.usage.get(origin) === pending) this.usage.delete(origin);
		});
		this.usage.set(origin, pending);
		return pending;
	}
	private count(origin: string, delta: number) {
		const total = this.usage.get(origin);
		if (!total) return;
		const next = total.then((sum) => sum + delta);
		next.catch(() => {
			if (this.usage.get(origin) === next) this.usage.delete(origin);
		});
		this.usage.set(origin, next);
	}
	/**
	 * The origin's size and that of each of `items` (0 for a missing one): a
	 * document decides with them whether a write is over the quota, which it
	 * must do before setItem returns.
	 */
	async getUsage(
		origin: string,
		items: string[],
	): Promise<[total: number, sizes: number[]]> {
		const total = await this.total(origin);
		const sizes: number[] = [];
		for (const item of items) {
			const value = await this.getItem(origin, item);
			sizes.push(value === undefined ? 0 : sizeOf(item, value));
		}
		return [total, sizes];
	}
	/**
	 * A part of a value from `offset`, as much as one synchronous answer
	 * carries, with the value's length and tag, or null when there is none.
	 * A reader asks again from where the part ended until it has `length`
	 * characters of one tag.
	 */
	async getItemPart(
		origin: string,
		item: string,
		offset: number,
	): Promise<{ part: string; length: number; tag: string } | null> {
		const data: ItemEntry | undefined = await this.db.getFromIndex(
			this.store,
			'key',
			this.resolveKey(origin, item),
		);
		if (!data) return null;
		let end = encodedDoubleJsonLengthPrefix(data.value, offset, PART_BYTES);
		if (end <= offset && offset < data.value.length) end = offset + 1;
		return {
			part: data.value.slice(offset, end),
			length: data.value.length,
			tag: data.tag ?? '',
		};
	}
	/**
	 * One of a document's asynchronous operations, applied in the order the
	 * document made them: its requests are sent at once (a write queued behind
	 * the answer to the one before was lost when the page unloaded first), so
	 * they can arrive and be read in any order. Which operation it is comes in
	 * its URL (the document's `sender`, the operation's `seq`, `base`, `name`,
	 * and `origin` and `key` as `codec` writes a URL) and its arguments in its
	 * body: every other call of
	 * the origin waits for it from the moment its request arrives, not from
	 * when its body has been read, and one whose body never comes is known by
	 * its key. `base` is the oldest the document has in flight: every one
	 * before it landed, so a worker that started since waits for none of
	 * those. A beacon (which survives the page's unload, and whose URL takes
	 * none of the page's beacon quota) has its arguments in its URL too
	 * (`args`, as `codec` writes them), and no answer the page reads: the
	 * document that sent it is told when it is applied (STORAGE_LANDED).
	 */
	async ordered(
		request: Request,
		codec: GenericCodec,
		context?: RouteContext,
	): Promise<Response> {
		const raw = request.url;
		const hash = raw.indexOf('#');
		const q = raw.indexOf('?');
		const qs =
			q === -1 || (hash !== -1 && hash < q)
				? ''
				: hash === -1
					? raw.slice(q + 1)
					: raw.slice(q + 1, hash);
		let sender: string | null = null;
		let seqStr: string | null = null;
		let baseStr: string | null = null;
		let nameRaw: string | null = null;
		let originRaw: string | null = null;
		let keyRaw: string | null = null;
		let argsRaw: string | null = null;
		if (qs) {
			if (qs.includes('%') || qs.includes('+')) {
				const params = new URLSearchParams(qs);
				sender = params.get('sender');
				seqStr = params.get('seq');
				baseStr = params.get('base');
				nameRaw = params.get('name');
				originRaw = params.get('origin');
				keyRaw = params.get('key');
				argsRaw = params.get('args');
			} else {
				let start = 0;
				while (start <= qs.length) {
					let amp = qs.indexOf('&', start);
					if (amp === -1) amp = qs.length;
					const eq = qs.indexOf('=', start);
					if (eq !== -1 && eq < amp) {
						const k = qs.slice(start, eq);
						if (k === 'sender' && sender === null) {
							sender = qs.slice(eq + 1, amp);
						} else if (k === 'seq' && seqStr === null) {
							seqStr = qs.slice(eq + 1, amp);
						} else if (k === 'base' && baseStr === null) {
							baseStr = qs.slice(eq + 1, amp);
						} else if (k === 'name' && nameRaw === null) {
							nameRaw = qs.slice(eq + 1, amp);
						} else if (k === 'origin' && originRaw === null) {
							originRaw = qs.slice(eq + 1, amp);
						} else if (k === 'key' && keyRaw === null) {
							keyRaw = qs.slice(eq + 1, amp);
						} else if (k === 'args' && argsRaw === null) {
							argsRaw = qs.slice(eq + 1, amp);
						}
					}
					if (amp === qs.length) break;
					start = amp + 1;
				}
			}
		}
		const name = nameRaw ?? '';
		const seq = Number(seqStr);
		const base = Number(baseStr);
		const sealed = (value: string | null): string | null | undefined => {
			if (value === null) return null;
			try {
				return codec.decode(value);
			} catch {
				return undefined;
			}
		};
		const originVal = sealed(originRaw);
		const keyVal = sealed(keyRaw);
		const inURL = sealed(argsRaw);
		const origin = originVal || null;
		if (
			sender === null ||
			originVal === undefined ||
			origin === null ||
			keyVal === undefined ||
			inURL === undefined ||
			!isOrderedStorageName(name) ||
			!Number.isInteger(seq) ||
			!Number.isInteger(base) ||
			(name !== 'clear' && keyVal === null)
		)
			return json(400, 'not an ordered storage operation');
		const key = keyVal;
		// read from now on, while the operation waits for its turn
		const body = (
			inURL === null
				? request.json()
				: Promise.resolve().then(() => JSON.parse(inURL))
		) as Promise<unknown[]>;
		body.catch(ignore);
		const op = {
			origin,
			name: name as OrderedName,
			key: name === 'clear' ? null : key,
			started: false,
			lost: false,
		} as Heard;
		op.finished = this.inTurn(sender, seq, base, op, body);
		this.heard.add(op);
		const forget = () => this.heard.delete(op);
		op.finished.then(forget, forget);
		const to = context?.requestClientId || context?.clientId;
		try {
			await op.finished;
			landed(to, { sender, seq, lost: op.lost });
			return json(200, null);
		} catch (error) {
			landed(to, { sender, seq, lost: true });
			return json(500, String(error));
		}
	}
	/**
	 * Every asynchronous operation of `origin` the worker heard of is done,
	 * or counts as lost. A reader must answer, and must not answer with a
	 * value that a write it knows of replaced, so the key of an operation
	 * still out after the wait is emptied rather than read as current; the
	 * operation is still applied if its body comes later.
	 */
	async settled(origin: string): Promise<void> {
		if (!this.heard.size) return;
		const deadline = performance.now() + SETTLE_WAIT_MS;
		const out = () => {
			const res: Heard[] = [];
			for (const op of this.heard)
				if (op.origin === origin && !op.lost) res.push(op);
			return res;
		};
		for (
			let ops = out();
			ops.length && performance.now() < deadline;
			ops = out()
		)
			await waitAtMost(
				Promise.allSettled(ops.map((op) => op.finished)),
				deadline - performance.now(),
			);
		// decided once: one that arrives from now on is waited for by the
		// calls after this one
		const late = out();
		if (!late.length) return;
		const lost: Promise<void>[] = [];
		const applying: Promise<void>[] = [];
		for (let i = 0; i < late.length; i++) {
			const op = late[i];
			if (!op.started) {
				lost.push(this.lose(op, `not applied within ${SETTLE_WAIT_MS} ms`));
			} else {
				applying.push(op.finished);
			}
		}
		if (lost.length) await Promise.all(lost);
		// one being applied now is in the store in a moment
		if (applying.length)
			await waitAtMost(Promise.allSettled(applying), APPLY_WAIT_MS);
	}
	/**
	 * An operation that will not be applied in time, or ever: its key (every
	 * key, for a clear) is emptied, so no document reads the value it
	 * replaced as if it were current, and the loss is logged
	 */
	private async lose(op: Heard, why: string) {
		if (op.lost) return;
		op.lost = true;
		console.error(
			`Stomp: a ${this.store} ${op.name} of ${op.origin}${
				op.key === null ? '' : ` (key ${JSON.stringify(op.key)})`
			} was lost, ${why}; the key reads as absent`,
		);
		if (op.key === null) await this.clear(op.origin);
		else await this.removeItem(op.origin, op.key);
	}
	private async inTurn(
		sender: string,
		seq: number,
		base: number,
		op: Heard,
		body: Promise<unknown[]>,
	): Promise<void> {
		const now = performance.now();
		for (const [other, turns] of this.turns)
			if (turns.idle !== null && now - turns.idle > TURNS_KEPT_MS)
				this.turns.delete(other);
		let turns = this.turns.get(sender);
		if (!turns) {
			turns = { next: base, waiting: new Map(), active: 0, idle: null };
			this.turns.set(sender, turns);
		}
		const own = turns;
		own.next = Math.max(own.next, base);
		for (const [waitingSeq, wake] of own.waiting) {
			if (waitingSeq <= own.next) {
				own.waiting.delete(waitingSeq);
				wake();
			}
		}
		own.active++;
		own.idle = null;
		try {
			if (seq > own.next)
				await new Promise<void>((resolve) => {
					const timer = setTimeout(() => {
						own.waiting.delete(seq);
						resolve();
					}, ORDER_WAIT_MS);
					own.waiting.set(seq, () => {
						clearTimeout(timer);
						resolve();
					});
				});
			let args: unknown[];
			try {
				args = await body;
				if (!Array.isArray(args)) {
					throw new TypeError('Expected array of storage arguments');
				}
			} catch (error) {
				// the document's request ended without a valid body
				await this.lose(op, `its body did not arrive (${error})`);
				throw error;
			}
			op.started = true;
			await (this[op.name] as (...args: unknown[]) => Promise<void>)(...args);
		} finally {
			own.next = Math.max(own.next, seq + 1);
			for (const [waitingSeq, wake] of own.waiting) {
				if (waitingSeq <= own.next) {
					own.waiting.delete(waitingSeq);
					wake();
				}
			}
			// kept when none is left: Discord writes again before its page has
			// seen the last write land, from a base behind what was applied,
			// and a document started afresh waited 10 s for a write it had,
			// while every read waited 3 s for that one
			if (!--own.active) own.idle = performance.now();
		}
	}
	async getItem(origin: string, item: string): Promise<string | undefined> {
		const data: ItemEntry | undefined = await this.db.getFromIndex(
			this.store,
			'key',
			this.resolveKey(origin, item),
		);

		if (data) {
			return data.value;
		} else {
			return undefined;
		}
	}
	async setItem(
		origin: string,
		item: string,
		value: string,
		sender?: string,
		url?: string,
	): Promise<void> {
		const oldValue = (await this.getItem(origin, item)) ?? null;
		await this.total(origin);
		await this.db.put(this.store, {
			item,
			value,
			origin,
			key: this.resolveKey(origin, item),
			tag: `${STORAGE_TAG_NONCE}:${(++storageTagSeq).toString(36)}`,
		} as ItemEntry);
		this.count(
			origin,
			sizeOf(item, value) - (oldValue === null ? 0 : sizeOf(item, oldValue)),
		);
		if (oldValue !== value)
			broadcast({
				store: this.store,
				origin,
				key: item,
				oldValue,
				newValue: value,
				sender,
				url,
			}).catch(ignore);
	}
	async removeItem(
		origin: string,
		item: string,
		sender?: string,
		url?: string,
	): Promise<void> {
		const oldValue = (await this.getItem(origin, item)) ?? null;
		await this.db.delete(this.store, this.resolveKey(origin, item));
		if (oldValue !== null) this.count(origin, -sizeOf(item, oldValue));
		if (oldValue !== null)
			broadcast({
				store: this.store,
				origin,
				key: item,
				oldValue,
				newValue: null,
				sender,
				url,
			}).catch(ignore);
	}
	/**
	 * Every key of `origin`'s store, in getKeys' order, and the small values
	 * with their keys: a document's first read takes them all at once (an
	 * ad library reads dozens of keys, most of them missing, and each read
	 * was a synchronous round trip). Values over SMALL_VALUE, or past
	 * SMALL_TOTAL, are read on their own.
	 */
	async getSmall(origin: string): Promise<[string[], [string, string][]]> {
		const entries: ItemEntry[] = await this.db.getAllFromIndex(
			this.store,
			'origin',
			IDBKeyRange.only(origin),
		);
		let room = SMALL_TOTAL;
		const keys: string[] = new Array(entries.length);
		const small: [string, string][] = [];
		for (let i = 0; i < entries.length; i++) {
			const { item, value } = entries[i];
			keys[i] = item;
			if (
				value.length <= SMALL_VALUE &&
				(room -= item.length + value.length) > 0
			)
				small.push([item, value]);
		}
		return [keys, small];
	}
	/**
	 * Every key of `origin`'s store with its value, in getKeys' order: what a
	 * document reads where the synchronous bridge cannot answer it
	 * (./syncFrozen.ts), once with its shell and again after a change
	 */
	async getAll(origin: string): Promise<[string, string][]> {
		await this.settled(origin);
		const entries: ItemEntry[] = await this.db.getAllFromIndex(
			this.store,
			'origin',
			IDBKeyRange.only(origin),
		);
		const out = new Array<[string, string]>(entries.length);
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i];
			out[i] = [entry.item, entry.value];
		}
		return out;
	}
	async getKeys(origin: string): Promise<string[]> {
		const entries: ItemEntry[] = await this.db.getAllFromIndex(
			this.store,
			'origin',
			IDBKeyRange.only(origin),
		);
		const out = new Array<string>(entries.length);
		for (let i = 0; i < entries.length; i++) {
			out[i] = entries[i].item;
		}
		return out;
	}
	private async deleteKeys(origin: string, keys: string[]) {
		if (!keys.length) return;
		if (typeof this.db.transaction === 'function') {
			const tx = this.db.transaction(this.store, 'readwrite');
			for (const key of keys) tx.store.delete(this.resolveKey(origin, key));
			await tx.done;
		} else {
			await Promise.all(
				keys.map((key) =>
					this.db.delete(this.store, this.resolveKey(origin, key)),
				),
			);
		}
	}
	/**
	 * Forget what `origin` (a storage key) keeps, with no storage event
	 * (Clear-Site-Data). Its documents are told before the answer that
	 * dropped it reaches any, so none reads what it kept of the store.
	 */
	async drop(origin: string): Promise<void> {
		const keys = await this.getKeys(origin);
		await this.deleteKeys(origin, keys);
		this.usage.set(origin, ZERO_USAGE);
		if (keys.length)
			await broadcast({
				store: this.store,
				origin,
				key: null,
				oldValue: null,
				newValue: null,
				quiet: true,
			});
	}
	async clear(origin: string, sender?: string, url?: string): Promise<void> {
		const keys = await this.getKeys(origin);
		await this.deleteKeys(origin, keys);
		this.usage.set(origin, ZERO_USAGE);
		if (keys.length)
			broadcast({
				store: this.store,
				origin,
				key: null,
				oldValue: null,
				newValue: null,
				sender,
				url,
			}).catch(ignore);
	}
}

/** the two stores a scope's controllers share */
export interface StorageHosts {
	localStorage: Storage;
	sessionStorage: Storage;
}

let storageDB: Promise<IDBPDatabase> | undefined;

/** the storage partitions' database, opened once for every scope (and from the worker's start: openDatabasesEarly) */
export function openStorageDB(): Promise<IDBPDatabase> {
	if (!storageDB) {
		const pending = openStoreDB('stompStorage', 1, {
			upgrade: (db: IDBPDatabase) => {
				for (const name of ['localStorage', 'sessionStorage']) {
					const storage = db.createObjectStore(name, {
						keyPath: 'key',
					});

					storage.createIndex('origin', 'origin');
					storage.createIndex('key', 'key');
				}
			},
			blocking(_currentVersion, blockedVersion) {
				if (blockedVersion === null && storageDB === pending)
					storageDB = undefined;
			},
			terminated() {
				if (storageDB === pending) storageDB = undefined;
			},
		});
		pending.catch(() => {
			if (storageDB === pending) storageDB = undefined;
		});
		storageDB = pending;
	}
	return storageDB;
}

/**
 * The storage partitions, opened once per scope (createServer shares them
 * between the controllers of a scope). sessionStorage is wiped on open: the
 * worker's lifetime stands in for the session.
 */
export async function openStorage(): Promise<StorageHosts> {
	const db = await openStorageDB();

	await db.clear('sessionStorage').catch(ignore);

	return {
		localStorage: new Storage(db, 'localStorage'),
		sessionStorage: new Storage(db, 'sessionStorage'),
	};
}

/**
 * Clear every virtualized store of a site on the proxy origin (the "Forget me
 * when I close this site" shield, once its last tab closes): the service
 * worker's localStorage and sessionStorage (keyed by the raw storage key), and
 * the page's own IndexedDB databases and Cache Storage caches, which live on
 * the proxy origin natively, each suffixed `@<storageKey>` (IndexedDB.ts,
 * Partition.ts). A storage key is the origin for a site's own first-party
 * store, or `origin^top` where the site is embedded under another; both are
 * cleared, STomp's own caches (the HTTP cache, the blocker) and other sites'
 * are not. The cookie jar is cleared separately (src/server/Cookies.ts).
 */
export async function forgetSiteStorage(
	origin: string,
	hosts: StorageHosts,
): Promise<void> {
	await hosts.localStorage.clear(origin).catch(ignore);
	await hosts.sessionStorage.clear(origin).catch(ignore);
	// a native name is this site's when its `@<storageKey>` suffix is the
	// origin (first-party) or begins `origin^` (this site under another),
	// in this worker's profile (src/profile.ts: the key's end)
	const profile = realmProfile();
	const nativeSuffix = `@${nativeStoreKey(origin, profile)}`;
	const partMark = `@${origin}^`;
	const mine = (name: string): boolean =>
		profileOfName(name) === profile &&
		(name.endsWith(nativeSuffix) || name.includes(partMark));
	try {
		const databases = (await indexedDB.databases?.()) ?? [];
		await Promise.all(
			databases.map((info) => {
				if (!info.name || !mine(info.name)) return undefined;
				return new Promise<void>((resolve) => {
					const request = indexedDB.deleteDatabase(info.name!);
					request.onsuccess =
						request.onerror =
						request.onblocked =
							() => resolve();
				});
			}),
		);
	} catch (error) {
		// indexedDB.databases() is not available, or storage is blocked
	}
	try {
		const keys = await caches.keys();
		await Promise.all(
			keys.map((key) => (mine(key) ? caches.delete(key) : null)),
		);
	} catch (error) {
		// Cache Storage is not available, or storage is blocked
	}
}

/**
 * Clear-Site-Data "storage": what one storage key (an origin, and its
 * partition after it: src/partition.ts) keeps, as Chrome drops it for the
 * response's context (measured: localStorage, sessionStorage, IndexedDB,
 * Cache API and the origin private file system), with no storage event
 */
export async function clearStorageKey(
	key: string,
	hosts: StorageHosts,
): Promise<void> {
	await hosts.localStorage.drop(key).catch(ignore);
	await hosts.sessionStorage.drop(key).catch(ignore);
	// the native names of the key's stores end with `@<key>` (IndexedDB,
	// Partition modules), the key in this worker's profile; a key of the
	// same origin in a partition has more after it
	const native = nativeStoreKey(key, realmProfile());
	const nativeSuffix = `@${native}`;
	const mine = (name: string) => name.endsWith(nativeSuffix);
	try {
		const databases = (await indexedDB.databases?.()) ?? [];
		await Promise.all(
			databases.map((info) =>
				info.name && mine(info.name)
					? new Promise<void>((resolve) => {
							const request = indexedDB.deleteDatabase(info.name!);
							request.onsuccess =
								request.onerror =
								request.onblocked =
									() => resolve();
						})
					: undefined,
			),
		);
	} catch (error) {
		// indexedDB.databases() is not available, or storage is blocked
	}
	try {
		const names = await caches.keys();
		await Promise.all(
			names.map((name) => (mine(name) ? caches.delete(name) : null)),
		);
	} catch (error) {
		// Cache Storage is not available, or storage is blocked
	}
	try {
		// the key's directory under the real root (Partition module)
		const root = await navigator.storage.getDirectory();
		await root.removeEntry(encodeURIComponent(native), { recursive: true });
	} catch (error) {
		// none, or no file system here
	}
}

/** the page-facing routes of a server, over the scope's stores */
export function registerStorage(
	router: Router,
	hosts: StorageHosts,
	codec: GenericCodec,
) {
	const register: [name: string, host: Storage][] = [
		['sessionStorage', hosts.sessionStorage],
		['localStorage', hosts.localStorage],
	];

	for (const [name, host] of register) {
		for (const api of [
			'getItem',
			'getItemPart',
			'getUsage',
			'setItem',
			'removeItem',
			'getKeys',
			'getSmall',
			'getAll',
			'clear',
			'ordered',
		]) {
			const call = host[api as keyof Storage] as (
				...args: unknown[]
			) => Promise<unknown>;
			router.routes.set(
				new RegExp(`^\\/${name}\\/${api}$`),
				api === 'ordered'
					? (request, _url, context) => host.ordered(request, codec, context)
					: jsonAPI(async (origin: string, ...args: unknown[]) => {
							await host.settled(origin);
							return call.call(host, origin, ...args);
						}),
			);
		}
	}
}
