import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w575-beh-'));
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

test('VirtualIDBIndex enforces DataError guards and queries multiEntry and compound indexes', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const factory = new mod.VirtualIDBFactory('https://idb-index.example');
		const db = await openDb(factory, 'idx-db', 1, (upgradedDb) => {
			const store = upgradedDb.createObjectStore('docs', { keyPath: 'id' });
			store.createIndex('byTag', 'tags', { multiEntry: true });
			store.createIndex('byPair', ['a', 'b'], { unique: false });
		});

		const rw = db.transaction('docs', 'readwrite');
		const s = rw.objectStore('docs');
		s.put({ id: 1, tags: ['x', 'y'], a: 1, b: 'one' });
		s.put({ id: 2, tags: ['y', 'z'], a: 1, b: 'two' });
		s.put({ id: 3, tags: ['x'], a: 2, b: 'one' });
		rw.commit();
		await waitTx(rw);

		const ro = db.transaction('docs', 'readonly');
		const store = ro.objectStore('docs');
		const byTag = store.index('byTag');
		const byPair = store.index('byPair');

		assert.equal(byTag.multiEntry, true);
		assert.equal(byTag.unique, false);
		assert.deepEqual(byPair.keyPath, ['a', 'b']);

		assert.throws(
			() => byTag.get(undefined),
			(err) => err.name === 'DataError',
		);
		assert.throws(
			() => byTag.getKey(undefined),
			(err) => err.name === 'DataError',
		);

		assert.equal((await reqPromise(byTag.get('z'))).id, 2);
		assert.equal(await reqPromise(byTag.getKey('z')), 2);
		assert.equal(await reqPromise(byTag.get('missing')), undefined);
		assert.equal(await reqPromise(byTag.getKey('missing')), undefined);
		assert.equal(await reqPromise(byTag.count('y')), 2);
		assert.equal(await reqPromise(byTag.count()), 5);

		assert.deepEqual(await reqPromise(byTag.getAllKeys('x')), [1, 3]);
		assert.deepEqual(
			(await reqPromise(byTag.getAll('x', 1))).map((v) => v.id),
			[1],
		);

		const uniqPrev = await reqPromise(
			byTag.getAllRecords({ direction: 'prevunique', count: 2 }),
		);
		assert.deepEqual(
			uniqPrev.map((r) => [r.key, r.primaryKey]),
			[
				['z', 2],
				['y', 1],
			],
		);

		// empty openCursor / openKeyCursor return null
		assert.equal(await reqPromise(byTag.openCursor('nope')), null);
		assert.equal(await reqPromise(byTag.openKeyCursor('nope')), null);

		// openKeyCursor yields key and primaryKey without value
		const kc = await reqPromise(byTag.openKeyCursor('y', 'prev'));
		assert.equal(kc.key, 'y');
		assert.equal(kc.primaryKey, 2);
		assert.equal(kc.value, undefined);

		await waitTx(ro);
	} finally {
		await cleanup();
	}
});
