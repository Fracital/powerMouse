import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadIdb() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w346-beh-'));
	const out = path.join(dir, 'idb.mjs');
	await build({
		entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const idb = await import(pathToFileURL(out).href);
	return {
		idb,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

function reqPromise(req) {
	return new Promise((resolve, reject) => {
		req.addEventListener('success', () => resolve(req.result));
		req.addEventListener('error', () => reject(req.error));
	});
}

test('VirtualIDBFactory cmp, databases, deleteDatabase, and schema guards', async () => {
	const { idb, cleanup } = await loadIdb();
	try {
		const factory = new idb.VirtualIDBFactory('https://schema.example');
		assert.equal(factory.cmp(1, 2), -1);
		assert.equal(factory.cmp(2, 2), 0);
		assert.equal(factory.cmp('a', new Date(0)), 1);
		assert.throws(
			() => factory.cmp(Number.NaN, 1),
			(err) => err.name === 'DataError',
		);

		const openReq = factory.open('appdb', 1);
		openReq.addEventListener('upgradeneeded', () => {
			const db = openReq.result;
			const store = db.createObjectStore('items', { keyPath: 'id' });
			assert.throws(
				() => db.createObjectStore('items'),
				(err) => err.name === 'ConstraintError',
			);
			assert.throws(
				() => db.deleteObjectStore('missing'),
				(err) => err.name === 'NotFoundError',
			);
			store.createIndex('byGroup', 'group');
			assert.throws(
				() => store.deleteIndex('missing'),
				(err) => err.name === 'NotFoundError',
			);
		});
		const db = await reqPromise(openReq);
		assert.throws(
			() => db.createObjectStore('late'),
			(err) => err.name === 'InvalidStateError',
		);

		const list = await factory.databases();
		assert.equal(list.length, 1);
		assert.equal(list[0].name, 'appdb');
		assert.equal(list[0].version, 1);

		db.close();
		const delReq = factory.deleteDatabase('appdb');
		const delVer = await new Promise((resolve) => {
			delReq.addEventListener('success', (ev) =>
				resolve([ev.oldVersion, ev.newVersion]),
			);
		});
		assert.deepEqual(delVer, [1, null]);
		assert.equal((await factory.databases()).length, 0);
	} finally {
		await cleanup();
	}
});

test('VirtualIDBIndex get, getKey, getAll, getAllKeys, and count with range', async () => {
	const { idb, cleanup } = await loadIdb();
	try {
		const factory = new idb.VirtualIDBFactory('https://idx.example');
		const openReq = factory.open('idxdb', 1);
		openReq.addEventListener('upgradeneeded', () => {
			const db = openReq.result;
			const store = db.createObjectStore('rows', { keyPath: 'id' });
			store.createIndex('byScore', 'score');
			store.put({ id: 'a', score: 10 });
			store.put({ id: 'b', score: 20 });
			store.put({ id: 'c', score: 20 });
			store.put({ id: 'd', score: 30 });
		});
		const db = await reqPromise(openReq);

		const tx = db.transaction('rows', 'readonly');
		const idx = tx.objectStore('rows').index('byScore');
		const range = idb.VirtualIDBKeyRange.bound(20, 30);

		const [one, oneKey, all, allKeys, count] = await Promise.all([
			reqPromise(idx.get(20)),
			reqPromise(idx.getKey(20)),
			reqPromise(idx.getAll(range, 2)),
			reqPromise(idx.getAllKeys(range)),
			reqPromise(idx.count(range)),
		]);

		assert.deepEqual(one, { id: 'b', score: 20 });
		assert.equal(oneKey, 'b');
		assert.equal(all.length, 2);
		assert.deepEqual(allKeys, ['b', 'c', 'd']);
		assert.equal(count, 3);
		db.close();
	} finally {
		await cleanup();
	}
});
