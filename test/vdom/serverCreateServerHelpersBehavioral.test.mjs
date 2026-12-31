import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

function installMemoryIndexedDB() {
	const dbs = new Map();
	const prev = globalThis.indexedDB;

	function makeRequest(result) {
		const req = {
			result,
			error: null,
			onsuccess: null,
			onerror: null,
			onupgradeneeded: null,
			onblocked: null,
		};
		return req;
	}

	function ensureStore(dbState, name) {
		if (!dbState.stores.has(name)) {
			dbState.stores.set(name, new Map());
		}
		return dbState.stores.get(name);
	}

	function makeDBHandle(name, dbState) {
		const handle = {
			name,
			version: dbState.version,
			objectStoreNames: {
				contains: (storeName) => dbState.stores.has(storeName),
			},
			createObjectStore: (storeName) => {
				ensureStore(dbState, storeName);
				return {};
			},
			close: () => {},
			addEventListener: () => {},
			removeEventListener: () => {},
			transaction: (storeNames) => {
				const names = Array.isArray(storeNames) ? storeNames : [storeNames];
				const tx = {
					oncomplete: null,
					onerror: null,
					onabort: null,
					done: Promise.resolve(),
					objectStore: (storeName) => {
						const map = ensureStore(dbState, storeName);
						return {
							get: (key) => {
								const req = makeRequest(map.get(key));
								queueMicrotask(() => {
									req.onsuccess?.({ target: req });
									tx.oncomplete?.({ target: tx });
								});
								return req;
							},
							put: (value, key) => {
								map.set(key, value);
								const req = makeRequest(key);
								queueMicrotask(() => {
									req.onsuccess?.({ target: req });
									tx.oncomplete?.({ target: tx });
								});
								return req;
							},
							delete: (key) => {
								map.delete(key);
								const req = makeRequest(undefined);
								queueMicrotask(() => {
									req.onsuccess?.({ target: req });
									tx.oncomplete?.({ target: tx });
								});
								return req;
							},
							getAll: () => {
								const req = makeRequest([...map.values()]);
								queueMicrotask(() => {
									req.onsuccess?.({ target: req });
									tx.oncomplete?.({ target: tx });
								});
								return req;
							},
							clear: () => {
								map.clear();
								const req = makeRequest(undefined);
								queueMicrotask(() => {
									req.onsuccess?.({ target: req });
									tx.oncomplete?.({ target: tx });
								});
								return req;
							},
						};
					},
				};
				void names;
				return tx;
			},
		};
		return handle;
	}

	globalThis.indexedDB = {
		open(name, version = 1) {
			const req = makeRequest(undefined);
			queueMicrotask(() => {
				let dbState = dbs.get(name);
				const needsUpgrade = !dbState || dbState.version < version;
				const oldVersion = dbState ? dbState.version : 0;
				if (!dbState) {
					dbState = { version, stores: new Map() };
					dbs.set(name, dbState);
				} else {
					dbState.version = version;
				}
				const handle = makeDBHandle(name, dbState);
				req.result = handle;
				if (needsUpgrade) {
					req.transaction = handle.transaction([]);
					req.onupgradeneeded?.({
						target: req,
						oldVersion,
						newVersion: version,
					});
				}
				req.onsuccess?.({ target: req });
			});
			return req;
		},
	};

	return {
		dbs,
		restore: () => {
			if (prev === undefined) delete globalThis.indexedDB;
			else globalThis.indexedDB = prev;
		},
	};
}

async function loadCreateServer() {
	const outDir = join(
		tmpdir(),
		`stomp-create-server-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'createServer.mjs');
	await esbuild.build({
		entryPoints: ['src/server/createServer.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('server createServer helpers: slotHome, openConfigDB, addressCodec, addressHub, servedSealedCodec, and openDatabasesEarly', async () => {
	const idb = installMemoryIndexedDB();
	const { mod, cleanup } = await loadCreateServer();
	try {
		// slotHome
		assert.equal(mod.slotHome({}), undefined);
		assert.equal(
			mod.slotHome({ sites: { hub: 'https://hub.example' } }),
			'https://hub.example',
		);
		assert.equal(
			mod.slotHome({
				sites: { home: 'https://home.example', hub: 'https://hub.example' },
			}),
			'https://home.example',
		);

		// openConfigDB memoizes the connection and creates consts store
		const db1 = await mod.openConfigDB();
		const db2 = await mod.openConfigDB();
		assert.equal(db1, db2);
		assert.equal(db1.objectStoreNames.contains('consts'), true);

		// openDatabasesEarly runs safely without throwing
		mod.openDatabasesEarly();

		// addressCodec & addressHub when absent
		assert.equal(await mod.addressCodec('/stomp/missing/'), undefined);
		assert.equal(await mod.addressHub('/stomp/missing/'), undefined);
		assert.equal(await mod.servedSealedCodec(), false);

		// Populate valid, invalid-codec, and sealed-codec records
		await db1.put(
			'consts',
			{ codec: 'xor', hub: 'https://hub.example', at: Date.now() },
			'controller:/stomp/abc/',
		);
		await db1.put(
			'consts',
			{ codec: 'not-a-codec', at: Date.now() },
			'controller:/stomp/bad/',
		);
		assert.equal(await mod.addressCodec('/stomp/abc/'), 'xor');
		assert.equal(await mod.addressHub('/stomp/abc/'), 'https://hub.example');
		assert.equal(await mod.addressCodec('/stomp/bad/'), undefined);
		assert.equal(await mod.addressHub('/stomp/bad/'), undefined);

		// servedSealedCodec checks only sealedFromHost codecs ('siv')
		await db1.put('consts', 'aes-key-bytes', 'codecKey:aes');
		assert.equal(await mod.servedSealedCodec(), false);
		await db1.put('consts', 'siv-key-bytes', 'codecKey:siv');
		assert.equal(await mod.servedSealedCodec(), true);
	} finally {
		cleanup();
		idb.restore();
	}
});
