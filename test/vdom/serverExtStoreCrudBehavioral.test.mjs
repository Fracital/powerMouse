import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadStore() {
	const outDir = join(
		tmpdir(),
		`stomp-ext-store-crud-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'store.mjs');
	await esbuild.build({
		entryPoints: ['src/server/extensions/store.ts'],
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

function installFakeIndexedDB() {
	const prevIDB = globalThis.indexedDB;
	const prevRange = globalThis.IDBKeyRange;
	const stores = new Map();
	const ensure = (name) => {
		if (!stores.has(name)) stores.set(name, new Map());
		return stores.get(name);
	};
	const matches = (key, query) => {
		if (query && query.__bound) {
			return key >= query.lower && key <= query.upper;
		}
		return key === query;
	};
	const makeReq = (value) => {
		const req = { result: value, error: null, onsuccess: null, onerror: null };
		queueMicrotask(() => req.onsuccess?.({ target: req }));
		return req;
	};
	globalThis.IDBKeyRange = {
		bound: (lower, upper) => ({ __bound: true, lower, upper }),
	};
	globalThis.indexedDB = {
		open: () => {
			const db = {
				objectStoreNames: { contains: (n) => stores.has(n) },
				createObjectStore: (n) => {
					ensure(n);
					return {};
				},
				transaction: (names) => {
					const name = Array.isArray(names) ? names[0] : names;
					const data = ensure(name);
					const tx = {
						oncomplete: null,
						onerror: null,
						onabort: null,
						objectStore: () => ({
							get: (k) => makeReq(data.get(k)),
							getAll: (q) => {
								if (q === undefined) return makeReq([...data.values()]);
								const out = [];
								for (const [k, v] of data) {
									if (matches(k, q)) out.push(v);
								}
								return makeReq(out);
							},
							getAllKeys: (q) => {
								if (q === undefined) return makeReq([...data.keys()]);
								const out = [];
								for (const k of data.keys()) {
									if (matches(k, q)) out.push(k);
								}
								return makeReq(out);
							},
							put: (v, k) => {
								data.set(k, v);
								return makeReq(k);
							},
							delete: (q) => {
								for (const k of [...data.keys()]) {
									if (matches(k, q)) data.delete(k);
								}
								return makeReq(undefined);
							},
						}),
					};
					queueMicrotask(() => tx.oncomplete?.({ target: tx }));
					return tx;
				},
			};
			const req = {
				result: db,
				error: null,
				onupgradeneeded: null,
				onsuccess: null,
				onerror: null,
			};
			queueMicrotask(() => {
				req.onupgradeneeded?.({ target: req });
				req.onsuccess?.({ target: req });
			});
			return req;
		},
	};
	return () => {
		if (prevIDB === undefined) delete globalThis.indexedDB;
		else globalThis.indexedDB = prevIDB;
		if (prevRange === undefined) delete globalThis.IDBKeyRange;
		else globalThis.IDBKeyRange = prevRange;
	};
}

test('server extensions store: records, storageAreas (__proto__ guard/apply/forget), and extensionState', async () => {
	const restore = installFakeIndexedDB();
	const { mod, cleanup } = await loadStore();
	try {
		const id = 'a'.repeat(32);
		const otherId = 'b'.repeat(32);

		// records CRUD
		await mod.records.put({ id, enabled: true, manifest: { name: 'Demo' } });
		assert.equal((await mod.records.get(id))?.manifest.name, 'Demo');
		assert.equal((await mod.records.all()).length, 1);
		await mod.records.delete(id);
		assert.equal(await mod.records.get(id), undefined);

		// storageAreas apply, __proto__ own property, remove, clear, forget
		const setObj = { a: 1, b: 2 };
		Object.defineProperty(setObj, '__proto__', {
			value: { polluted: true },
			enumerable: true,
		});
		await mod.storageAreas.apply(id, 'local', setObj, []);
		await mod.storageAreas.apply(otherId, 'local', { keep: true }, []);

		const got = await mod.storageAreas.get(id, 'local');
		assert.equal(got.a, 1);
		assert.equal(got.b, 2);
		assert.equal(Object.prototype.hasOwnProperty.call(got, '__proto__'), true);
		assert.deepEqual(got.__proto__, { polluted: true });
		assert.equal({}.polluted, undefined);

		await mod.storageAreas.apply(id, 'local', { c: 3 }, ['a']);
		const afterRemove = await mod.storageAreas.get(id, 'local');
		assert.equal(afterRemove.a, undefined);
		assert.equal(afterRemove.b, 2);
		assert.equal(afterRemove.c, 3);

		await mod.storageAreas.apply(id, 'local', { fresh: true }, [], true);
		assert.deepEqual(await mod.storageAreas.get(id, 'local'), { fresh: true });

		await mod.storageAreas.forget(id);
		assert.deepEqual(await mod.storageAreas.get(id, 'local'), {});
		assert.deepEqual(await mod.storageAreas.get(otherId, 'local'), {
			keep: true,
		});

		// extensionState get, put, forget
		await mod.extensionState.put(id, 'rules', [1, 2]);
		await mod.extensionState.put(otherId, 'rules', [9]);
		assert.deepEqual(await mod.extensionState.get(id, 'rules'), [1, 2]);
		await mod.extensionState.forget(id);
		assert.equal(await mod.extensionState.get(id, 'rules'), undefined);
		assert.deepEqual(await mod.extensionState.get(otherId, 'rules'), [9]);
	} finally {
		cleanup();
		restore();
	}
});
