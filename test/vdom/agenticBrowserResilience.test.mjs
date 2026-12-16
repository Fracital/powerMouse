import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'../..',
);

let tmpDir = '';

function createFakeIDBEnvironment() {
	const dbRecords = new Map();
	let openCount = 0;
	let failTransactionsRemaining = 0;
	let failOpenError = null;
	const openListeners = [];

	class FakeDOMStringList extends Array {
		contains(name) {
			return this.includes(name);
		}
		item(index) {
			return this[index] ?? null;
		}
	}

	class FakeIDBIndex {
		get() {}
		getKey() {}
		getAll() {}
		getAllKeys() {}
		count() {}
	}
	class FakeIDBCursor {
		advance() {}
		continue() {}
		continuePrimaryKey() {}
	}
	class FakeIDBRequest {
		constructor(executor) {
			this.result = undefined;
			this.error = null;
			this.onsuccess = null;
			this.onerror = null;
			this.onupgradeneeded = null;
			this.onblocked = null;
			this.transaction = null;
			this._listeners = new Map();
			queueMicrotask(() => executor(this));
		}
		addEventListener(type, fn) {
			let set = this._listeners.get(type);
			if (!set) {
				set = new Set();
				this._listeners.set(type, set);
			}
			set.add(fn);
		}
		removeEventListener(type, fn) {
			this._listeners.get(type)?.delete(fn);
		}
		_emit(type, ev = { type }) {
			const prop = this[`on${type}`];
			if (typeof prop === 'function') prop.call(this, ev);
			for (const fn of this._listeners.get(type) ?? []) {
				fn.call(this, ev);
			}
		}
	}

	function makeRequest(executor) {
		return new FakeIDBRequest(executor);
	}

	class FakeIDBObjectStore {
		constructor(db, name) {
			this._db = db;
			this._name = name;
			this._store = db._stores.get(name);
		}
		createIndex(name, keyPath) {
			this._store.indexes.set(name, { keyPath });
			return { name, keyPath };
		}
		index(indexName) {
			const idx = this._store.indexes.get(indexName);
			if (!idx) throw new Error(`Missing index ${indexName}`);
			return {
				getAll: (query) =>
					makeRequest((req) => {
						const out = [];
						for (const val of this._store.data.values()) {
							const v = val?.[idx.keyPath];
							if (query === undefined || v === query) out.push(val);
						}
						req.result = out;
						req._emit('success');
					}),
			};
		}
		get(key) {
			return makeRequest((req) => {
				req.result = this._store.data.get(key);
				req._emit('success');
			});
		}
		getAll() {
			return makeRequest((req) => {
				req.result = Array.from(this._store.data.values());
				req._emit('success');
			});
		}
		getAllKeys() {
			return makeRequest((req) => {
				req.result = Array.from(this._store.data.keys());
				req._emit('success');
			});
		}
		put(val, explicitKey) {
			return makeRequest((req) => {
				const k =
					explicitKey !== undefined
						? explicitKey
						: this._store.keyPath
							? val?.[this._store.keyPath]
							: undefined;
				this._store.data.set(k, val);
				req.result = k;
				req._emit('success');
			});
		}
		delete(key) {
			return makeRequest((req) => {
				this._store.data.delete(key);
				req.result = undefined;
				req._emit('success');
			});
		}
		clear() {
			return makeRequest((req) => {
				this._store.data.clear();
				req.result = undefined;
				req._emit('success');
			});
		}
	}

	class FakeIDBTransaction {
		constructor(db, storeNames, mode) {
			this.db = db;
			this.mode = mode;
			this.objectStoreNames = new FakeDOMStringList(
				...(Array.isArray(storeNames) ? storeNames : [storeNames]),
			);
			this._listeners = new Map();
			this.oncomplete = null;
			this.onerror = null;
			this.onabort = null;
			this._scheduled = false;
			this._scheduleComplete();
		}
		_scheduleComplete() {
			if (this._scheduled) return;
			this._scheduled = true;
			setTimeout(() => this._emit('complete'), 5);
		}
		objectStore(name) {
			return new FakeIDBObjectStore(this.db, name);
		}
		abort() {
			this._emit('abort');
		}
		addEventListener(type, fn) {
			let set = this._listeners.get(type);
			if (!set) {
				set = new Set();
				this._listeners.set(type, set);
			}
			set.add(fn);
		}
		removeEventListener(type, fn) {
			this._listeners.get(type)?.delete(fn);
		}
		_emit(type, ev = { type }) {
			const prop = this[`on${type}`];
			if (typeof prop === 'function') prop.call(this, ev);
			for (const fn of this._listeners.get(type) ?? []) {
				fn.call(this, ev);
			}
		}
	}

	class FakeIDBDatabase {
		constructor(name, version, stores) {
			this.name = name;
			this.version = version;
			this._stores = stores;
			this.closed = false;
			this.onclose = null;
			this.onversionchange = null;
			this._listeners = new Map();
		}
		get objectStoreNames() {
			return new FakeDOMStringList(...Array.from(this._stores.keys()));
		}
		createObjectStore(name, opts = {}) {
			if (!this._stores.has(name)) {
				this._stores.set(name, {
					keyPath: opts.keyPath ?? null,
					data: new Map(),
					indexes: new Map(),
				});
			}
			return new FakeIDBObjectStore(this, name);
		}
		deleteObjectStore(name) {
			this._stores.delete(name);
		}
		transaction(storeNames, mode = 'readonly') {
			if (this.closed || failTransactionsRemaining > 0) {
				if (failTransactionsRemaining > 0) failTransactionsRemaining--;
				const err = new Error(
					"Failed to execute 'transaction' on 'IDBDatabase': The database connection is closing.",
				);
				err.name = 'InvalidStateError';
				throw err;
			}
			return new FakeIDBTransaction(this, storeNames, mode);
		}
		close() {
			this.closed = true;
			this._emit('close');
		}
		addEventListener(type, fn) {
			let set = this._listeners.get(type);
			if (!set) {
				set = new Set();
				this._listeners.set(type, set);
			}
			set.add(fn);
		}
		removeEventListener(type, fn) {
			this._listeners.get(type)?.delete(fn);
		}
		_emit(type, ev = { type }) {
			const prop = this[`on${type}`];
			if (typeof prop === 'function') prop.call(this, ev);
			for (const fn of this._listeners.get(type) ?? []) {
				fn.call(this, ev);
			}
		}
	}

	const indexedDB = {
		open(name, version = 1) {
			openCount++;
			openListeners.push({ name, version });
			return makeRequest((req) => {
				if (failOpenError) {
					req.error = failOpenError;
					req._emit('error');
					return;
				}
				let state = dbRecords.get(name);
				const isNew = !state;
				if (!state) {
					state = { version, stores: new Map() };
					dbRecords.set(name, state);
				}
				const db = new FakeIDBDatabase(name, state.version, state.stores);
				req.result = db;
				if (isNew) {
					const tx = new FakeIDBTransaction(db, [], 'versionchange');
					req.transaction = tx;
					req._emit('upgradeneeded', { oldVersion: 0, newVersion: version });
					req.transaction = null;
				}
				req._emit('success');
			});
		},
	};

	return {
		indexedDB,
		FakeIDBDatabase,
		FakeIDBTransaction,
		FakeIDBObjectStore,
		FakeIDBIndex,
		FakeIDBCursor,
		FakeIDBRequest,
		getOpenCount: () => openCount,
		setFailTransactions: (count) => {
			failTransactionsRemaining = count;
		},
		setFailOpenError: (err) => {
			failOpenError = err;
		},
	};
}

describe('Agentic browser resilience: IDB self-healing, CacheStorage, BroadcastChannel, and controller ID fallbacks', () => {
	before(async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-resilience-'));
		await esbuild.build({
			entryPoints: {
				storeDB: path.join(REPO_ROOT, 'src/storeDB.ts'),
				jarServer: path.join(REPO_ROOT, 'src/transport/jarServer.ts'),
				echCache: path.join(REPO_ROOT, 'src/transport/echCache.ts'),
				cache: path.join(REPO_ROOT, 'src/server/cache.ts'),
				rewriteCache: path.join(REPO_ROOT, 'src/server/rewriteCache.ts'),
				fetchEvents: path.join(
					REPO_ROOT,
					'src/server/extensions/fetchEvents.ts',
				),
				webRequest: path.join(REPO_ROOT, 'src/server/extensions/webRequest.ts'),
				extensions: path.join(REPO_ROOT, 'src/controller/extensions.ts'),
				id: path.join(REPO_ROOT, 'src/controller/id.ts'),
			},
			outdir: tmpDir,
			bundle: true,
			format: 'esm',
			platform: 'browser',
			target: 'es2022',
			outExtension: { '.js': '.mjs' },
		});
	});

	after(() => {
		if (tmpDir) {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test('openStoreDB provides working in-memory IDBPDatabase fallback when indexedDB is unavailable or fails', async () => {
		const prevIDB = globalThis.indexedDB;
		try {
			Object.defineProperty(globalThis, 'indexedDB', {
				value: undefined,
				configurable: true,
			});
			const { openStoreDB } = await import(
				pathToFileURL(path.join(tmpDir, 'storeDB.mjs')).href
			);

			const db = await openStoreDB('resilience-mem-test', 1, {
				upgrade(upgradeDb) {
					const store = upgradeDb.createObjectStore('items', { keyPath: 'id' });
					store.createIndex('domain', 'domain');
				},
			});

			await db.put('items', { id: 'a', domain: 'github.com', val: 1 });
			await db.put('items', { id: 'b', domain: 'github.com', val: 2 });
			await db.put('items', { id: 'c', domain: 'example.com', val: 3 });

			assert.equal((await db.get('items', 'a')).val, 1);
			const byDomain = await db.getAllFromIndex(
				'items',
				'domain',
				'github.com',
			);
			assert.equal(byDomain.length, 2);

			const tx = db.transaction('items', 'readwrite');
			await tx
				.objectStore('items')
				.put({ id: 'd', domain: 'openai.com', val: 4 });
			await tx.done;
			assert.equal((await db.get('items', 'd')).val, 4);

			await db.delete('items', 'b');
			assert.equal(await db.get('items', 'b'), undefined);
			await db.clear('items');
			assert.equal((await db.getAll('items')).length, 0);
		} finally {
			if (prevIDB === undefined) {
				delete globalThis.indexedDB;
			} else {
				Object.defineProperty(globalThis, 'indexedDB', {
					value: prevIDB,
					configurable: true,
				});
			}
		}
	});

	test('openStoreDB self-heals on InvalidStateError ("The database connection is closing") for both async methods and transaction()', async () => {
		const env = createFakeIDBEnvironment();
		const saved = {
			indexedDB: Object.getOwnPropertyDescriptor(globalThis, 'indexedDB'),
			IDBDatabase: Object.getOwnPropertyDescriptor(globalThis, 'IDBDatabase'),
			IDBTransaction: Object.getOwnPropertyDescriptor(
				globalThis,
				'IDBTransaction',
			),
			IDBObjectStore: Object.getOwnPropertyDescriptor(
				globalThis,
				'IDBObjectStore',
			),
			IDBIndex: Object.getOwnPropertyDescriptor(globalThis, 'IDBIndex'),
			IDBCursor: Object.getOwnPropertyDescriptor(globalThis, 'IDBCursor'),
			IDBRequest: Object.getOwnPropertyDescriptor(globalThis, 'IDBRequest'),
		};

		try {
			Object.defineProperty(globalThis, 'indexedDB', {
				value: env.indexedDB,
				configurable: true,
			});
			Object.defineProperty(globalThis, 'IDBDatabase', {
				value: env.FakeIDBDatabase,
				configurable: true,
			});
			Object.defineProperty(globalThis, 'IDBTransaction', {
				value: env.FakeIDBTransaction,
				configurable: true,
			});
			Object.defineProperty(globalThis, 'IDBObjectStore', {
				value: env.FakeIDBObjectStore,
				configurable: true,
			});
			Object.defineProperty(globalThis, 'IDBIndex', {
				value: env.FakeIDBIndex,
				configurable: true,
			});
			Object.defineProperty(globalThis, 'IDBCursor', {
				value: env.FakeIDBCursor,
				configurable: true,
			});
			Object.defineProperty(globalThis, 'IDBRequest', {
				value: env.FakeIDBRequest,
				configurable: true,
			});

			const { openStoreDB } = await import(
				`${pathToFileURL(path.join(tmpDir, 'storeDB.mjs')).href}?t=heal`
			);

			const db = await openStoreDB('resilience-heal-test', 1, {
				upgrade(upgradeDb) {
					upgradeDb.createObjectStore('consts');
				},
			});

			const opensBefore = env.getOpenCount();
			// Trigger InvalidStateError on the next transaction() call (both async db.put and direct db.transaction).
			env.setFailTransactions(1);
			await db.put('consts', 'value-1', 'key-1');
			assert.equal(await db.get('consts', 'key-1'), 'value-1');
			assert.ok(env.getOpenCount() > opensBefore);

			const opensBeforeTx = env.getOpenCount();
			env.setFailTransactions(1);
			const tx = db.transaction('consts', 'readwrite');
			const store = tx.objectStore('consts');
			await store.put('value-2', 'key-2');
			await tx.done;
			assert.equal(await db.get('consts', 'key-2'), 'value-2');
			assert.ok(env.getOpenCount() > opensBeforeTx);
		} finally {
			for (const [key, desc] of Object.entries(saved)) {
				if (desc) {
					Object.defineProperty(globalThis, key, desc);
				} else {
					delete globalThis[key];
				}
			}
		}
	});

	test('jarServer and echCache recover from closing IDB connections and missing indexedDB', async () => {
		const env = createFakeIDBEnvironment();
		const savedIDB = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
		try {
			Object.defineProperty(globalThis, 'indexedDB', {
				value: env.indexedDB,
				configurable: true,
			});

			// Seed permissions store using a pre-open so keptDatabase works, then fail next tx.
			const { serveJar } = await import(
				`${pathToFileURL(path.join(tmpDir, 'jarServer.mjs')).href}?t=1`
			);
			const { echCache } = await import(
				`${pathToFileURL(path.join(tmpDir, 'echCache.mjs')).href}?t=1`
			);

			const mc = new MessageChannel();
			const replies = [];
			mc.port1.onmessage = (ev) => replies.push(ev.data);
			mc.port1.start();
			serveJar(mc.port2);

			try {
				// Force InvalidStateError on first transaction for kept permissions store ('states'): jarServer should reopen & succeed!
				env.setFailTransactions(1);
				mc.port1.postMessage({
					jar: 1,
					op: 'put',
					args: ['states', { allow: true }, 'https://github.com'],
				});
				await new Promise((r) => setTimeout(r, 40));
				mc.port1.postMessage({
					jar: 2,
					op: 'get',
					args: ['states', 'https://github.com'],
				});
				await new Promise((r) => setTimeout(r, 40));

				assert.equal(replies[0].jar, 1);
				assert.equal(replies[0].error, undefined);
				assert.equal(replies[1].jar, 2);
				assert.deepEqual(replies[1].result, { allow: true });
			} finally {
				mc.port1.close();
				mc.port2.close();
			}

			// echCache recovers cleanly when transaction throws closing error.
			const cache = echCache();
			env.setFailTransactions(1);
			assert.deepEqual(await cache.load(), []);
			assert.deepEqual(await cache.load(), []);
		} finally {
			if (savedIDB) {
				Object.defineProperty(globalThis, 'indexedDB', savedIDB);
			} else {
				delete globalThis.indexedDB;
			}
		}
	});

	test('HttpCache and RewriteCache never pin rejected Promise<Cache> and fall back safely when caches is unavailable', async () => {
		const prevCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
		try {
			// 1. caches undefined: no crashes, reads miss, writes no-op.
			Object.defineProperty(globalThis, 'caches', {
				value: undefined,
				configurable: true,
			});
			const { HttpCache } = await import(
				`${pathToFileURL(path.join(tmpDir, 'cache.mjs')).href}?t=1`
			);
			const { RewriteCache } = await import(
				`${pathToFileURL(path.join(tmpDir, 'rewriteCache.mjs')).href}?t=1`
			);

			const httpCache = new HttpCache();
			assert.equal(
				await httpCache.match('https://github.com/a', new Headers()),
				null,
			);
			await httpCache.put(
				'https://github.com/a',
				new Headers(),
				new Response('ok', { status: 200 }),
				null,
			);
			await httpCache.clear();

			const rewriteCache = new RewriteCache();
			assert.equal(await rewriteCache.isEmpty(), false);
			assert.equal(await rewriteCache.match('k1'), null);
			assert.equal(await rewriteCache.adopt('gen-1'), false);
			await rewriteCache.put('k1', 'console.log(1)');
			await rewriteCache.clear();

			// 2. caches.open rejects once then succeeds on retry (must not pin rejection).
			let openCalls = 0;
			const fakeStore = new Map();
			const fakeCache = {
				async match(req) {
					const k = typeof req === 'string' ? req : req.url;
					return fakeStore.get(k);
				},
				async put(req, res) {
					const k = typeof req === 'string' ? req : req.url;
					fakeStore.set(k, res);
				},
				async delete(req) {
					const k = typeof req === 'string' ? req : req.url;
					return fakeStore.delete(k);
				},
				async keys() {
					return Array.from(fakeStore.keys(), (u) => new Request(u));
				},
			};
			Object.defineProperty(globalThis, 'caches', {
				value: {
					async open() {
						openCalls++;
						if (openCalls === 1) {
							throw new Error('Transient CacheStorage failure');
						}
						return fakeCache;
					},
					async delete() {
						fakeStore.clear();
						return true;
					},
				},
				configurable: true,
			});

			const http2 = new HttpCache();
			assert.equal(
				await http2.match('https://github.com/b', new Headers()),
				null,
			);
			assert.equal(openCalls, 1);
			// Second call must retry caches.open instead of reusing rejected promise.
			await http2.put(
				'https://github.com/b',
				new Headers(),
				new Response('body', {
					status: 200,
					headers: { 'cache-control': 'max-age=60', 'content-length': '4' },
				}),
				new Blob(['body']),
			);
			assert.equal(openCalls, 2);
		} finally {
			if (prevCaches) {
				Object.defineProperty(globalThis, 'caches', prevCaches);
			} else {
				delete globalThis.caches;
			}
		}
	});

	test('BroadcastChannel unavailable/throwing never breaks ExtensionHub, FetchEvents, or WebRequests', async () => {
		const prevBC = Object.getOwnPropertyDescriptor(
			globalThis,
			'BroadcastChannel',
		);
		const prevIDB = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
		try {
			Object.defineProperty(globalThis, 'indexedDB', {
				value: undefined,
				configurable: true,
			});
			Object.defineProperty(globalThis, 'BroadcastChannel', {
				value: function ThrowingBroadcastChannel() {
					const err = new Error('BroadcastChannel blocked in opaque origin');
					err.name = 'SecurityError';
					throw err;
				},
				configurable: true,
			});

			const { ExtensionHub } = await import(
				`${pathToFileURL(path.join(tmpDir, 'extensions.mjs')).href}?t=1`
			);
			const { fetchEvents } = await import(
				`${pathToFileURL(path.join(tmpDir, 'fetchEvents.mjs')).href}?t=1`
			);
			const { webRequests } = await import(
				`${pathToFileURL(path.join(tmpDir, 'webRequest.mjs')).href}?t=1`
			);

			const hub = new ExtensionHub({
				scope: () => '/stomp/',
				channel: () => '/stomp/abc/',
				sandbox: '',
				container: () => ({ append() {} }),
				notify: () => {},
				route: async (u) => u,
				command: async (cmd) => {
					if (cmd.op === 'list') {
						return [
							{
								id: 'ext-1',
								name: 'Test Ext',
								version: '1.0',
								manifestVersion: 3,
								type: 'extension',
								enabled: true,
								pinned: false,
								updatedAt: 1,
								background: 'none',
								manifest: {},
							},
						];
					}
					return null;
				},
			});
			await hub.start();

			await fetchEvents.register('ctx-1', '/stomp/abc/', 'ext-1', true);
			const feRes = await fetchEvents.dispatch(
				'/stomp/abc/',
				'ext-1',
				{
					url: 'https://github.com/',
					method: 'GET',
					headers: [],
					mode: 'navigate',
					credentials: 'include',
					destination: 'document',
					referrer: '',
					referrerPolicy: 'strict-origin-when-cross-origin',
					redirect: 'follow',
				},
				'c1',
				'c2',
			);
			assert.equal(feRes, null);

			await webRequests.register(
				'ctx-wr',
				'/stomp/abc/',
				'ext-1',
				[{ event: 'onBeforeRequest', urls: ['<all_urls>'], blocking: true }],
				true,
			);
			const wrRes = await webRequests.dispatch(
				'/stomp/abc/',
				'onBeforeRequest',
				{
					requestId: 'r1',
					url: 'https://github.com/',
					method: 'GET',
					type: 'main_frame',
					tabId: 1,
					frameId: 0,
					parentFrameId: -1,
					timeStamp: Date.now(),
				},
				() => true,
			);
			assert.equal(wrRes, null);
		} finally {
			if (prevBC) {
				Object.defineProperty(globalThis, 'BroadcastChannel', prevBC);
			} else {
				delete globalThis.BroadcastChannel;
			}
			if (prevIDB) {
				Object.defineProperty(globalThis, 'indexedDB', prevIDB);
			} else {
				delete globalThis.indexedDB;
			}
		}
	});

	test('controller id helpers gracefully fall back when localStorage, sessionStorage, Web Locks, and AbortSignal.timeout are blocked or missing', async () => {
		const saved = {
			localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'),
			sessionStorage: Object.getOwnPropertyDescriptor(
				globalThis,
				'sessionStorage',
			),
			navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
		};
		const prevTimeout = AbortSignal.timeout;

		try {
			const throwingStorage = {
				getItem() {
					const err = new Error('Access denied');
					err.name = 'SecurityError';
					throw err;
				},
				setItem() {
					const err = new Error('Access denied');
					err.name = 'SecurityError';
					throw err;
				},
				removeItem() {
					const err = new Error('Access denied');
					err.name = 'SecurityError';
					throw err;
				},
			};
			Object.defineProperty(globalThis, 'localStorage', {
				value: throwingStorage,
				configurable: true,
			});
			Object.defineProperty(globalThis, 'sessionStorage', {
				value: throwingStorage,
				configurable: true,
			});
			Object.defineProperty(globalThis, 'navigator', {
				value: {
					locks: {
						request() {
							// Simulate missing AbortSignal.timeout + stalled lock resolved only by signal/timeout.
							return new Promise(() => {});
						},
					},
				},
				configurable: true,
			});
			delete AbortSignal.timeout;

			const {
				keptControllerId,
				fingerprintSeed,
				keptHelperNames,
				forgetControllerIds,
			} = await import(
				`${pathToFileURL(path.join(tmpDir, 'id.mjs')).href}?t=1`
			);

			const id = await keptControllerId();
			assert.match(id, /^[A-Za-z0-9_-]{8}$/);
			const seed = fingerprintSeed();
			assert.equal(typeof seed, 'number');
			const names = keptHelperNames(['$taken']);
			assert.ok(names.access.startsWith('$'));
			assert.ok(names.globalProxy.startsWith('$'));
			assert.ok(names.globalName.startsWith('$'));
			await forgetControllerIds();
		} finally {
			AbortSignal.timeout = prevTimeout;
			for (const [key, desc] of Object.entries(saved)) {
				if (desc) {
					Object.defineProperty(globalThis, key, desc);
				} else {
					delete globalThis[key];
				}
			}
		}
	});
});
