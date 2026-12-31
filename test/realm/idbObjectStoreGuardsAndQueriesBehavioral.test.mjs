import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w574-beh-'));
	const out = path.join(dir, 'idb.mjs');
	await build({
		entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

function openDb(factory, name, version, onUpgrade) {
	return new Promise((resolve, reject) => {
		const req = factory.open(name, version);
		if (onUpgrade) {
			req.onupgradeneeded = () => onUpgrade(req.result, req.transaction);
		}
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

function waitTx(tx, eventName = 'complete') {
	return new Promise((resolve) => {
		tx.addEventListener(eventName, (ev) => resolve(ev));
	});
}

function reqPromise(req) {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

test('VirtualIDBObjectStore enforces createIndex, readonly, and missing-key guards', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const factory = new mod.VirtualIDBFactory('https://idb-store.example');
		const upgradeErrors = [];

		const db = await openDb(factory, 'store-db', 1, (upgradedDb) => {
			const store = upgradedDb.createObjectStore('composite', {
				keyPath: ['tenant', 'id'],
			});

			// keyPath returns defensive copy for array keyPath
			const kp = store.keyPath;
			kp.push('mutated');
			assert.deepEqual(store.keyPath, ['tenant', 'id']);

			store.createIndex('byTenant', 'tenant', { unique: false });
			assert.deepEqual([...store.indexNames], ['byTenant']);

			try {
				store.createIndex('byTenant', 'tenant');
			} catch (err) {
				upgradeErrors.push(['dup-idx', err.name]);
			}
			try {
				store.createIndex('emptyIdx', []);
			} catch (err) {
				upgradeErrors.push(['empty-kp', err.name]);
			}
			try {
				store.createIndex('badMulti', ['a', 'b'], { multiEntry: true });
			} catch (err) {
				upgradeErrors.push(['multi-arr', err.name]);
			}
		});

		assert.deepEqual(upgradeErrors, [
			['dup-idx', 'ConstraintError'],
			['empty-kp', 'SyntaxError'],
			['multi-arr', 'InvalidAccessError'],
		]);

		const ro = db.transaction('composite', 'readonly');
		const roStore = ro.objectStore('composite');
		assert.throws(
			() => roStore.createIndex('late', 'tenant'),
			(err) => err.name === 'InvalidStateError',
		);
		assert.throws(
			() => roStore.add({ tenant: 't1', id: 1 }),
			(err) => err.name === 'ReadOnlyError',
		);
		assert.throws(
			() => roStore.put({ tenant: 't1', id: 1 }),
			(err) => err.name === 'ReadOnlyError',
		);
		assert.throws(
			() => roStore.delete(['t1', 1]),
			(err) => err.name === 'ReadOnlyError',
		);
		assert.throws(
			() => roStore.clear(),
			(err) => err.name === 'ReadOnlyError',
		);
		assert.throws(
			() => roStore.get(undefined),
			(err) => err.name === 'DataError',
		);
		assert.throws(
			() => roStore.getKey(undefined),
			(err) => err.name === 'DataError',
		);
		await waitTx(ro);

		const rw = db.transaction('composite', 'readwrite');
		const rwStore = rw.objectStore('composite');
		assert.throws(
			() => rwStore.delete(undefined),
			(err) => err.name === 'DataError',
		);
		rwStore.put({ tenant: 'a', id: 1, v: 10 });
		rwStore.put({ tenant: 'a', id: 2, v: 20 });
		rwStore.put({ tenant: 'b', id: 1, v: 30 });
		rw.commit();
		await waitTx(rw);

		const q = db.transaction('composite', 'readonly');
		const qs = q.objectStore('composite');
		const countAll = await reqPromise(qs.count());
		assert.equal(countAll, 3);
		const limitedVals = await reqPromise(qs.getAll(undefined, 2));
		assert.equal(limitedVals.length, 2);
		const limitedKeys = await reqPromise(qs.getAllKeys(undefined, 2));
		assert.deepEqual(limitedKeys, [
			['a', 1],
			['a', 2],
		]);
		const prevRecs = await reqPromise(
			qs.getAllRecords({ count: 2, direction: 'prev' }),
		);
		assert.deepEqual(
			prevRecs.map((r) => r.key),
			[
				['b', 1],
				['a', 2],
			],
		);
		await waitTx(q);
	} finally {
		await cleanup();
	}
});
