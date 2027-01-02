import { openDB, type IDBPDatabase, type OpenDBCallbacks } from 'idb';
import { storeName } from './profile';

/** True when `error` indicates browser storage quota exhaustion (IDB, Cache API, Web Storage). */
export function isQuotaExceededError(error: unknown): boolean {
	if (!error || typeof error !== 'object') return false;
	const name = String((error as { name?: unknown }).name ?? '');
	const code = (error as { code?: unknown }).code;
	return (
		name === 'QuotaExceededError' ||
		name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
		code === 22 ||
		code === 1014
	);
}

type QuotaReclaimer = () => Promise<void> | void;
const quotaReclaimers = new Set<QuotaReclaimer>();
let reclaimingQuota: Promise<boolean> | null = null;

/**
 * Register a cache evictor to run when an IndexedDB write hits
 * `QuotaExceededError`. Returns an unregister function.
 */
export function registerQuotaReclaimer(fn: QuotaReclaimer): () => void {
	quotaReclaimers.add(fn);
	return () => {
		quotaReclaimers.delete(fn);
	};
}

/**
 * Reclaim disposable origin storage (Cache API caches) under quota pressure.
 * Concurrent callers share one in-flight pass.
 */
export function reclaimStorageQuota(): Promise<boolean> {
	if (reclaimingQuota) return reclaimingQuota;
	reclaimingQuota = (async () => {
		let reclaimed = false;
		if (quotaReclaimers.size > 0) {
			await Promise.allSettled(
				[...quotaReclaimers].map(async (fn) => {
					await fn();
					reclaimed = true;
				}),
			);
		} else if (typeof caches !== 'undefined') {
			for (const base of [
				'stomp-http-cache',
				'stomp-rewrite-cache',
				'fsrc-v1',
			]) {
				try {
					if (await caches.delete(storeName(base))) reclaimed = true;
				} catch {
					// Cache unavailable.
				}
			}
		}
		return reclaimed;
	})().finally(() => {
		reclaimingQuota = null;
	});
	return reclaimingQuota;
}

function isClosingDbError(error: unknown): boolean {
	if (!error) return false;
	const name =
		typeof error === 'object' && error !== null
			? String((error as { name?: unknown }).name ?? '')
			: '';
	const message =
		error instanceof Error
			? error.message
			: typeof error === 'object' && error !== null
				? String((error as { message?: unknown }).message ?? error)
				: String(error);
	if (
		name === 'ConstraintError' ||
		name === 'DataError' ||
		name === 'QuotaExceededError' ||
		name === 'AbortError'
	) {
		return false;
	}
	if (name === 'InvalidStateError') return true;
	return /closing|closed|not open|terminated/i.test(message);
}

function toBinaryKeyBytes(v: unknown): Uint8Array | null {
	if (v instanceof Uint8Array) return v;
	if (v instanceof ArrayBuffer) return new Uint8Array(v);
	if (ArrayBuffer.isView(v)) {
		return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
	}
	return null;
}

function comparePrimitive(a: unknown, b: unknown): number {
	if (a === b) return 0;
	if (typeof a === 'number' && typeof b === 'number') {
		if (Number.isNaN(a) && Number.isNaN(b)) return 0;
		return a < b ? -1 : 1;
	}
	if (a instanceof Date && b instanceof Date) {
		return a.getTime() - b.getTime();
	}
	if (typeof a === 'string' && typeof b === 'string') {
		return a < b ? -1 : 1;
	}
	const ba = toBinaryKeyBytes(a);
	const bb = toBinaryKeyBytes(b);
	if (ba && bb) {
		const len = Math.min(ba.byteLength, bb.byteLength);
		for (let i = 0; i < len; i++) {
			if (ba[i] !== bb[i]) return ba[i] < bb[i] ? -1 : 1;
		}
		return ba.byteLength - bb.byteLength;
	}
	if (Array.isArray(a) && Array.isArray(b)) {
		const len = Math.min(a.length, b.length);
		for (let i = 0; i < len; i++) {
			const cmp = compareIDBKeys(a[i], b[i]);
			if (cmp !== 0) return cmp;
		}
		return a.length - b.length;
	}
	const rank = (v: unknown): number => {
		if (typeof v === 'number') return 0;
		if (v instanceof Date) return 1;
		if (typeof v === 'string') return 2;
		if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return 3;
		if (Array.isArray(v)) return 4;
		return 5;
	};
	const ra = rank(a);
	const rb = rank(b);
	if (ra !== rb) return ra - rb;
	return String(a) < String(b) ? -1 : 1;
}

function compareIDBKeys(a: unknown, b: unknown): number {
	return comparePrimitive(a, b);
}

function encodeByteView(view: Uint8Array): string {
	const len = view.length;
	if (len === 0) return 'b:';
	let out = `b:${view[0]}`;
	for (let i = 1; i < len; i++) out += `,${view[i]}`;
	return out;
}

function encodeKey(key: unknown): string {
	if (typeof key === 'string') return `s:${key}`;
	if (typeof key === 'number') return `n:${key}`;
	if (key instanceof Date) return `d:${key.getTime()}`;
	if (Array.isArray(key)) {
		const len = key.length;
		if (len === 0) return 'a:[]';
		let out = `a:[${encodeKey(key[0])}`;
		for (let i = 1; i < len; i++) out += `,${encodeKey(key[i])}`;
		return `${out}]`;
	}
	if (key instanceof ArrayBuffer) {
		return encodeByteView(new Uint8Array(key));
	}
	if (ArrayBuffer.isView(key)) {
		return encodeByteView(
			new Uint8Array(key.buffer, key.byteOffset, key.byteLength),
		);
	}
	return `o:${String(key)}`;
}

function readKeyPath(
	value: unknown,
	keyPath: string | string[] | null | undefined,
): unknown {
	if (!keyPath) return undefined;
	if (Array.isArray(keyPath)) {
		return keyPath.map((part) => readKeyPath(value, part));
	}
	if (keyPath.indexOf('.') === -1) {
		if (value === null || value === undefined || typeof value !== 'object') {
			return undefined;
		}
		return (value as Record<string, unknown>)[keyPath];
	}
	const parts = keyPath.split('.');
	let cur: unknown = value;
	for (const part of parts) {
		if (cur === null || cur === undefined || typeof cur !== 'object') {
			return undefined;
		}
		cur = (cur as Record<string, unknown>)[part];
	}
	return cur;
}

function matchKeyRange(key: unknown, query?: unknown): boolean {
	if (query === undefined || query === null) return true;
	if (
		typeof query === 'object' &&
		!(query instanceof Date) &&
		!Array.isArray(query)
	) {
		const range = query as {
			lower?: unknown;
			upper?: unknown;
			lowerOpen?: boolean;
			upperOpen?: boolean;
			includes?: (k: unknown) => boolean;
		};
		if (
			'lower' in range ||
			'upper' in range ||
			'lowerOpen' in range ||
			'upperOpen' in range
		) {
			if (range.lower !== undefined) {
				const cmp = compareIDBKeys(key, range.lower);
				if (range.lowerOpen ? cmp <= 0 : cmp < 0) return false;
			}
			if (range.upper !== undefined) {
				const cmp = compareIDBKeys(key, range.upper);
				if (range.upperOpen ? cmp >= 0 : cmp > 0) return false;
			}
			return true;
		}
		if (typeof range.includes === 'function') {
			return range.includes(key);
		}
	}
	return compareIDBKeys(key, query) === 0;
}

function makeDOMStringList(names: string[]): DOMStringList {
	const list = names.slice() as unknown as DOMStringList & string[];
	Object.defineProperty(list, 'contains', {
		value: (name: string) => names.includes(name),
		enumerable: false,
	});
	Object.defineProperty(list, 'item', {
		value: (index: number) => names[index] ?? null,
		enumerable: false,
	});
	return list;
}

interface MemIndexDef {
	keyPath: string | string[];
	multiEntry: boolean;
	unique: boolean;
}

interface MemStoreState {
	keyPath: string | string[] | null;
	autoIncrement: boolean;
	nextId: number;
	records: Map<string, { key: unknown; value: unknown }>;
	indexes: Map<string, MemIndexDef>;
}

async function createMemoryDB<T>(
	dbName: string,
	version: number,
	callbacks: OpenDBCallbacks<T>,
): Promise<IDBPDatabase<T>> {
	const stores = new Map<string, MemStoreState>();
	const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();

	const getStore = (storeNameArg: string): MemStoreState => {
		const s = stores.get(storeNameArg);
		if (!s) {
			throw new DOMException(
				`Failed to execute operation on 'IDBDatabase': One of the specified object stores ('${storeNameArg}') was not found.`,
				'NotFoundError',
			);
		}
		return s;
	};

	const sortedEntries = (store: MemStoreState) => {
		const sz = store.records.size;
		if (sz === 0) return [];
		if (sz === 1) return [store.records.values().next().value!];
		const arr = new Array<{ key: unknown; value: unknown }>(sz);
		let i = 0;
		let sorted = true;
		for (const rec of store.records.values()) {
			if (i > 0 && compareIDBKeys(rec.key, arr[i - 1].key) < 0) sorted = false;
			arr[i++] = rec;
		}
		if (!sorted) arr.sort((a, b) => compareIDBKeys(a.key, b.key));
		return arr;
	};

	const putRecord = (
		store: MemStoreState,
		value: unknown,
		explicitKey?: unknown,
		noOverwrite = false,
	): unknown => {
		let key = explicitKey;
		if (key === undefined && store.keyPath !== null) {
			key = readKeyPath(value, store.keyPath);
		}
		if (key === undefined && store.autoIncrement) {
			key = store.nextId++;
			if (
				typeof store.keyPath === 'string' &&
				value !== null &&
				typeof value === 'object'
			) {
				(value as Record<string, unknown>)[store.keyPath] = key;
			}
		}
		if (key === undefined) {
			throw new DOMException('No key provided for store', 'DataError');
		}
		const encoded = encodeKey(key);
		if (noOverwrite && store.records.has(encoded)) {
			throw new DOMException('Key already exists', 'ConstraintError');
		}
		store.records.set(encoded, { key, value });
		return key;
	};

	const getIndexMatches = (
		store: MemStoreState,
		indexName: string,
		query?: unknown,
	): Array<{ key: unknown; value: unknown }> => {
		const idx = store.indexes.get(indexName);
		if (!idx) {
			throw new DOMException(
				`The specified index '${indexName}' was not found.`,
				'NotFoundError',
			);
		}
		const out: Array<{ key: unknown; value: unknown; idxKey: unknown }> = [];
		for (const entry of store.records.values()) {
			const idxKey = readKeyPath(entry.value, idx.keyPath);
			if (idxKey === undefined || idxKey === null) continue;
			if (idx.multiEntry && Array.isArray(idxKey)) {
				for (const item of idxKey) {
					if (matchKeyRange(item, query)) {
						out.push({ key: entry.key, value: entry.value, idxKey: item });
						break;
					}
				}
			} else if (matchKeyRange(idxKey, query)) {
				out.push({ key: entry.key, value: entry.value, idxKey });
			}
		}
		if (out.length > 1) {
			let sorted = true;
			for (let i = 1; i < out.length; i++) {
				const prev = out[i - 1];
				const curr = out[i];
				const cmp = compareIDBKeys(curr.idxKey, prev.idxKey);
				if (cmp < 0 || (cmp === 0 && compareIDBKeys(curr.key, prev.key) < 0)) {
					sorted = false;
					break;
				}
			}
			if (!sorted) {
				out.sort((a, b) => {
					const cmp = compareIDBKeys(a.idxKey, b.idxKey);
					return cmp !== 0 ? cmp : compareIDBKeys(a.key, b.key);
				});
			}
		}
		return out;
	};

	const sliceCount = <E>(arr: E[], count?: number): E[] =>
		count !== undefined && count >= 0 ? arr.slice(0, count) : arr;

	const makeObjectStoreHandle = (storeNameArg: string): Record<string, any> => {
		const s = getStore(storeNameArg);
		const storeApi: Record<string, any> = {
			get name() {
				return storeNameArg;
			},
			get keyPath() {
				return s.keyPath;
			},
			get autoIncrement() {
				return s.autoIncrement;
			},
			get indexNames() {
				const sz = s.indexes.size;
				if (sz === 0) return makeDOMStringList([]);
				const out: string[] = new Array(sz);
				let i = 0;
				for (const k of s.indexes.keys()) out[i++] = k;
				return makeDOMStringList(out);
			},
			createIndex(
				name: string,
				keyPath: string | string[],
				options?: IDBIndexParameters,
			) {
				s.indexes.set(name, {
					keyPath,
					multiEntry: Boolean(options?.multiEntry),
					unique: Boolean(options?.unique),
				});
				return storeApi.index(name);
			},
			deleteIndex(name: string) {
				s.indexes.delete(name);
			},
			index(indexName: string) {
				if (!s.indexes.has(indexName)) {
					throw new DOMException(
						`Index '${indexName}' not found.`,
						'NotFoundError',
					);
				}
				return {
					get name() {
						return indexName;
					},
					async get(query: unknown) {
						return getIndexMatches(s, indexName, query)[0]?.value;
					},
					async getKey(query: unknown) {
						return getIndexMatches(s, indexName, query)[0]?.key;
					},
					async getAll(query?: unknown, count?: number) {
						return sliceCount(
							getIndexMatches(s, indexName, query).map((e) => e.value),
							count,
						);
					},
					async getAllKeys(query?: unknown, count?: number) {
						return sliceCount(
							getIndexMatches(s, indexName, query).map((e) => e.key),
							count,
						);
					},
					async count(query?: unknown) {
						return getIndexMatches(s, indexName, query).length;
					},
				};
			},
			async get(query: unknown) {
				for (const entry of sortedEntries(s)) {
					if (matchKeyRange(entry.key, query)) return entry.value;
				}
				return undefined;
			},
			async getKey(query: unknown) {
				for (const entry of sortedEntries(s)) {
					if (matchKeyRange(entry.key, query)) return entry.key;
				}
				return undefined;
			},
			async getAll(query?: unknown, count?: number) {
				if (count === 0) return [];
				const limit = count !== undefined && count > 0 ? count : Infinity;
				const entries = sortedEntries(s);
				const out: unknown[] = [];
				for (let i = 0; i < entries.length; i++) {
					const e = entries[i];
					if (matchKeyRange(e.key, query)) {
						out.push(e.value);
						if (out.length >= limit) break;
					}
				}
				return out;
			},
			async getAllKeys(query?: unknown, count?: number) {
				if (count === 0) return [];
				const limit = count !== undefined && count > 0 ? count : Infinity;
				const entries = sortedEntries(s);
				const out: unknown[] = [];
				for (let i = 0; i < entries.length; i++) {
					const e = entries[i];
					if (matchKeyRange(e.key, query)) {
						out.push(e.key);
						if (out.length >= limit) break;
					}
				}
				return out;
			},
			async count(query?: unknown) {
				let n = 0;
				for (const entry of s.records.values()) {
					if (matchKeyRange(entry.key, query)) n++;
				}
				return n;
			},
			async put(value: unknown, key?: unknown) {
				return putRecord(s, value, key, false);
			},
			async add(value: unknown, key?: unknown) {
				return putRecord(s, value, key, true);
			},
			async delete(query: unknown) {
				for (const [k, entry] of s.records.entries()) {
					if (matchKeyRange(entry.key, query)) {
						s.records.delete(k);
					}
				}
			},
			async clear() {
				s.records.clear();
			},
		};
		return storeApi;
	};

	const memDb: Record<string, any> = {
		get name() {
			return dbName;
		},
		get version() {
			return version;
		},
		get objectStoreNames() {
			const sz = stores.size;
			if (sz === 0) return makeDOMStringList([]);
			const out: string[] = new Array(sz);
			let i = 0;
			for (const k of stores.keys()) out[i++] = k;
			return makeDOMStringList(out);
		},
		createObjectStore(name: string, options?: IDBObjectStoreParameters) {
			stores.set(name, {
				keyPath: options?.keyPath ?? null,
				autoIncrement: Boolean(options?.autoIncrement),
				nextId: 1,
				records: new Map(),
				indexes: new Map(),
			});
			return makeObjectStoreHandle(name);
		},
		deleteObjectStore(name: string) {
			stores.delete(name);
		},
		transaction(
			storeNames: string | Iterable<string>,
			mode: IDBTransactionMode = 'readonly',
		) {
			const names =
				typeof storeNames === 'string' ? [storeNames] : Array.from(storeNames);
			return {
				mode,
				objectStoreNames: makeDOMStringList(names),
				db: memDb,
				store: names.length === 1 ? makeObjectStoreHandle(names[0]) : undefined,
				objectStore(name: string) {
					return makeObjectStoreHandle(name);
				},
				done: Promise.resolve(),
				abort() {},
				commit() {},
			};
		},
		async get(storeNameArg: string, query: unknown) {
			return makeObjectStoreHandle(storeNameArg).get(query);
		},
		async getKey(storeNameArg: string, query: unknown) {
			return makeObjectStoreHandle(storeNameArg).getKey(query);
		},
		async getAll(storeNameArg: string, query?: unknown, count?: number) {
			return makeObjectStoreHandle(storeNameArg).getAll(query, count);
		},
		async getAllKeys(storeNameArg: string, query?: unknown, count?: number) {
			return makeObjectStoreHandle(storeNameArg).getAllKeys(query, count);
		},
		async count(storeNameArg: string, query?: unknown) {
			return makeObjectStoreHandle(storeNameArg).count(query);
		},
		async put(storeNameArg: string, value: unknown, key?: unknown) {
			return makeObjectStoreHandle(storeNameArg).put(value, key);
		},
		async add(storeNameArg: string, value: unknown, key?: unknown) {
			return makeObjectStoreHandle(storeNameArg).add(value, key);
		},
		async delete(storeNameArg: string, query: unknown) {
			return makeObjectStoreHandle(storeNameArg).delete(query);
		},
		async clear(storeNameArg: string) {
			return makeObjectStoreHandle(storeNameArg).clear();
		},
		async getFromIndex(
			storeNameArg: string,
			indexName: string,
			query: unknown,
		) {
			return makeObjectStoreHandle(storeNameArg).index(indexName).get(query);
		},
		async getKeyFromIndex(
			storeNameArg: string,
			indexName: string,
			query: unknown,
		) {
			return makeObjectStoreHandle(storeNameArg).index(indexName).getKey(query);
		},
		async getAllFromIndex(
			storeNameArg: string,
			indexName: string,
			query?: unknown,
			count?: number,
		) {
			return makeObjectStoreHandle(storeNameArg)
				.index(indexName)
				.getAll(query, count);
		},
		async getAllKeysFromIndex(
			storeNameArg: string,
			indexName: string,
			query?: unknown,
			count?: number,
		) {
			return makeObjectStoreHandle(storeNameArg)
				.index(indexName)
				.getAllKeys(query, count);
		},
		async countFromIndex(
			storeNameArg: string,
			indexName: string,
			query?: unknown,
		) {
			return makeObjectStoreHandle(storeNameArg).index(indexName).count(query);
		},
		close() {},
		addEventListener(
			type: string,
			listener: EventListenerOrEventListenerObject,
		) {
			let set = listeners.get(type);
			if (!set) {
				set = new Set();
				listeners.set(type, set);
			}
			set.add(listener);
		},
		removeEventListener(
			type: string,
			listener: EventListenerOrEventListenerObject,
		) {
			listeners.get(type)?.delete(listener);
		},
	};

	if (callbacks.upgrade) {
		const upgradeTx = memDb.transaction([], 'versionchange');
		const fakeEvent = {
			oldVersion: 0,
			newVersion: version,
			type: 'upgradeneeded',
		} as unknown as IDBVersionChangeEvent;
		await callbacks.upgrade(
			memDb as unknown as IDBPDatabase<T>,
			0,
			version,
			upgradeTx,
			fakeEvent,
		);
	}

	return memDb as unknown as IDBPDatabase<T>;
}

function isHealingAsyncMethod(method: string): boolean {
	switch (method.length) {
		case 3:
			return method === 'get' || method === 'put' || method === 'add';
		case 5:
			return method === 'count' || method === 'clear';
		case 6:
			return method === 'getKey' || method === 'getAll' || method === 'delete';
		case 10:
			return method === 'getAllKeys';
		case 12:
			return method === 'getFromIndex';
		case 14:
			return method === 'countFromIndex';
		case 15:
			return method === 'getKeyFromIndex' || method === 'getAllFromIndex';
		case 19:
			return method === 'getAllKeysFromIndex';
		default:
			return false;
	}
}

/**
 * Open a database named for the realm's profile (`storeName(base)`),
 * returning a self-healing `IDBPDatabase` wrapper that reopens automatically
 * when the underlying connection is closing/closed/terminated and falls back
 * cleanly to an in-memory `IDBPDatabase` when IndexedDB is unavailable.
 */
export async function openStoreDB<T = unknown>(
	base: string,
	version: number,
	callbacks: OpenDBCallbacks<T> = {},
): Promise<IDBPDatabase<T>> {
	let currentDb: IDBPDatabase<T> | null = null;
	let memoryDb: IDBPDatabase<T> | null = null;
	let reopenPromise: Promise<IDBPDatabase<T>> | null = null;

	const getMemoryDb = async (): Promise<IDBPDatabase<T>> => {
		if (!memoryDb) {
			memoryDb = await createMemoryDB<T>(storeName(base), version, callbacks);
		}
		return memoryDb;
	};

	const openUnderlying = async (): Promise<IDBPDatabase<T>> => {
		if (typeof indexedDB === 'undefined') {
			return getMemoryDb();
		}
		const opened: Promise<IDBPDatabase<T>> = openDB<T>(
			storeName(base),
			version,
			{
				...callbacks,
				blocking(currentVersion, blockedVersion, event) {
					callbacks.blocking?.(currentVersion, blockedVersion, event);
					if (blockedVersion === null) {
						void opened.then(
							(db) => {
								if (currentDb === db) currentDb = null;
								try {
									db.close();
								} catch {
									// Ignore close errors on already-closing connections.
								}
							},
							() => {},
						);
					}
				},
				terminated() {
					currentDb = null;
					callbacks.terminated?.();
				},
			},
		);
		const db = await opened;
		currentDb = db;
		try {
			db.addEventListener?.('close', () => {
				if (currentDb === db) currentDb = null;
			});
		} catch {
			// Ignore if environment does not expose EventTarget on IDBPDatabase.
		}
		return db;
	};

	const reopenDb = async (
		failedDb?: IDBPDatabase<T>,
	): Promise<IDBPDatabase<T>> => {
		if (failedDb && currentDb === failedDb) {
			currentDb = null;
			try {
				failedDb.close();
			} catch {
				// Ignore errors closing an invalidated database handle.
			}
		}
		if (reopenPromise) return reopenPromise;
		reopenPromise = (async () => {
			if (memoryDb) return memoryDb;
			try {
				return await openUnderlying();
			} catch {
				return getMemoryDb();
			} finally {
				reopenPromise = null;
			}
		})();
		return reopenPromise;
	};

	const getActiveDb = async (): Promise<IDBPDatabase<T>> => {
		if (currentDb) return currentDb;
		if (memoryDb) return memoryDb;
		return reopenDb();
	};

	try {
		await openUnderlying();
	} catch {
		await getMemoryDb();
	}

	const invokeWithHealing = async (
		method: string,
		args: unknown[],
	): Promise<unknown> => {
		const db = await getActiveDb();
		try {
			return await (
				db as unknown as Record<string, (...a: unknown[]) => unknown>
			)[method](...args);
		} catch (error) {
			if (
				(method === 'put' || method === 'add') &&
				isQuotaExceededError(error)
			) {
				if (await reclaimStorageQuota()) {
					const activeDb = await getActiveDb();
					return (
						activeDb as unknown as Record<string, (...a: unknown[]) => unknown>
					)[method](...args);
				}
			}
			if (!isClosingDbError(error)) {
				throw error;
			}
			const nextDb = await reopenDb(db);
			return (
				nextDb as unknown as Record<string, (...a: unknown[]) => unknown>
			)[method](...args);
		}
	};

	const createHealingTransaction = (
		storeNames: unknown,
		mode: unknown,
		failedDb?: IDBPDatabase<T>,
	): unknown => {
		const nextDbPromise = reopenDb(failedDb);
		let aborted = false;
		let chain: Promise<unknown> = nextDbPromise;

		const enqueue = <R>(
			fn: (db: IDBPDatabase<T>) => Promise<R> | R,
		): Promise<R> => {
			const next = chain.then(async () => {
				const db = await nextDbPromise;
				if (aborted) {
					throw new DOMException('The transaction was aborted.', 'AbortError');
				}
				return fn(db);
			});
			chain = next.catch(() => {});
			return next;
		};

		const makeStoreProxy = (storeNameArg: string) => ({
			get name() {
				return storeNameArg;
			},
			get: (query: unknown) =>
				enqueue((db) =>
					(
						db as unknown as Record<
							string,
							(...a: unknown[]) => Promise<unknown>
						>
					).get(storeNameArg, query),
				),
			getKey: (query: unknown) =>
				enqueue((db) =>
					(
						db as unknown as Record<
							string,
							(...a: unknown[]) => Promise<unknown>
						>
					).getKey(storeNameArg, query),
				),
			getAll: (query?: unknown, count?: number) =>
				enqueue((db) =>
					(
						db as unknown as Record<
							string,
							(...a: unknown[]) => Promise<unknown>
						>
					).getAll(storeNameArg, query, count),
				),
			getAllKeys: (query?: unknown, count?: number) =>
				enqueue((db) =>
					(
						db as unknown as Record<
							string,
							(...a: unknown[]) => Promise<unknown>
						>
					).getAllKeys(storeNameArg, query, count),
				),
			count: (query?: unknown) =>
				enqueue((db) =>
					(
						db as unknown as Record<
							string,
							(...a: unknown[]) => Promise<unknown>
						>
					).count(storeNameArg, query),
				),
			put: (value: unknown, key?: unknown) =>
				enqueue((db) =>
					(
						db as unknown as Record<
							string,
							(...a: unknown[]) => Promise<unknown>
						>
					).put(storeNameArg, value, key),
				),
			add: (value: unknown, key?: unknown) =>
				enqueue((db) =>
					(
						db as unknown as Record<
							string,
							(...a: unknown[]) => Promise<unknown>
						>
					).add(storeNameArg, value, key),
				),
			delete: (query: unknown) =>
				enqueue((db) =>
					(
						db as unknown as Record<
							string,
							(...a: unknown[]) => Promise<unknown>
						>
					).delete(storeNameArg, query),
				),
			clear: () =>
				enqueue((db) =>
					(
						db as unknown as Record<
							string,
							(...a: unknown[]) => Promise<unknown>
						>
					).clear(storeNameArg),
				),
			index: (indexName: string) => ({
				get name() {
					return indexName;
				},
				get: (query: unknown) =>
					enqueue((db) =>
						(
							db as unknown as Record<
								string,
								(...a: unknown[]) => Promise<unknown>
							>
						).getFromIndex(storeNameArg, indexName, query),
					),
				getKey: (query: unknown) =>
					enqueue((db) =>
						(
							db as unknown as Record<
								string,
								(...a: unknown[]) => Promise<unknown>
							>
						).getKeyFromIndex(storeNameArg, indexName, query),
					),
				getAll: (query?: unknown, count?: number) =>
					enqueue((db) =>
						(
							db as unknown as Record<
								string,
								(...a: unknown[]) => Promise<unknown>
							>
						).getAllFromIndex(storeNameArg, indexName, query, count),
					),
				getAllKeys: (query?: unknown, count?: number) =>
					enqueue((db) =>
						(
							db as unknown as Record<
								string,
								(...a: unknown[]) => Promise<unknown>
							>
						).getAllKeysFromIndex(storeNameArg, indexName, query, count),
					),
				count: (query?: unknown) =>
					enqueue((db) =>
						(
							db as unknown as Record<
								string,
								(...a: unknown[]) => Promise<unknown>
							>
						).countFromIndex(storeNameArg, indexName, query),
					),
			}),
		});

		const firstStore =
			typeof storeNames === 'string'
				? storeNames
				: Array.isArray(storeNames) && storeNames.length === 1
					? String(storeNames[0])
					: undefined;

		return {
			mode: mode ?? 'readonly',
			get done() {
				return chain.then(() => undefined);
			},
			get store() {
				return firstStore ? makeStoreProxy(firstStore) : undefined;
			},
			objectStore: (name: string) => makeStoreProxy(name),
			abort() {
				aborted = true;
			},
			commit() {},
		};
	};

	const target = {} as IDBPDatabase<T>;
	return new Proxy(target, {
		get(_target, prop) {
			if (typeof prop === 'string' && isHealingAsyncMethod(prop)) {
				return (...args: unknown[]) => invokeWithHealing(prop, args);
			}
			if (prop === 'transaction') {
				return (
					storeNames: Parameters<IDBPDatabase<T>['transaction']>[0],
					mode?: Parameters<IDBPDatabase<T>['transaction']>[1],
					options?: Parameters<IDBPDatabase<T>['transaction']>[2],
				) => {
					const db = currentDb ?? memoryDb;
					if (db) {
						try {
							return db.transaction(storeNames, mode, options);
						} catch (error) {
							if (!isClosingDbError(error)) {
								throw error;
							}
							return createHealingTransaction(storeNames, mode, db);
						}
					}
					return createHealingTransaction(storeNames, mode);
				};
			}
			if (prop === 'close') {
				return () => {
					const db = currentDb;
					currentDb = null;
					try {
						db?.close();
					} catch {
						// Ignore close errors.
					}
				};
			}
			const active = currentDb ?? memoryDb;
			if (!active) return undefined;
			const value = Reflect.get(active as object, prop, active);
			return typeof value === 'function' ? value.bind(active) : value;
		},
	});
}
