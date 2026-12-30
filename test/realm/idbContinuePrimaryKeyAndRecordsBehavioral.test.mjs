import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadIdb() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w350-beh-'));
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

test('VirtualIDBCursor.continuePrimaryKey jumps cleanly and enforces InvalidAccessError/DataError', async () => {
	const { idb, cleanup } = await loadIdb();
	try {
		const factory = new idb.VirtualIDBFactory('https://cpk.example');
		const openReq = factory.open('cpkdb', 1);
		openReq.addEventListener('upgradeneeded', () => {
			const db = openReq.result;
			const store = db.createObjectStore('rows', { keyPath: 'id' });
			store.createIndex('byCat', 'cat');
			store.put({ id: 1, cat: 'a' });
			store.put({ id: 2, cat: 'a' });
			store.put({ id: 3, cat: 'a' });
			store.put({ id: 4, cat: 'b' });
			store.put({ id: 5, cat: 'c' });
		});
		const db = await reqPromise(openReq);

		const tx = db.transaction('rows', 'readonly');
		const store = tx.objectStore('rows');
		const idx = store.index('byCat');

		// jump from (a, 1) -> (a, 3) -> (c, 5)
		const visited = [];
		await new Promise((resolve) => {
			const req = idx.openCursor();
			let step = 0;
			req.addEventListener('success', () => {
				const cur = req.result;
				if (!cur) return resolve();
				visited.push([cur.key, cur.primaryKey]);
				if (step === 0) {
					step = 1;
					cur.continuePrimaryKey('a', 3);
				} else if (step === 1) {
					step = 2;
					cur.continuePrimaryKey('c', 5);
				} else {
					cur.continue();
				}
			});
		});
		assert.deepEqual(visited, [
			['a', 1],
			['a', 3],
			['c', 5],
		]);

		// InvalidAccessError on object store cursor
		const storeErr = await new Promise((resolve) => {
			const req = store.openCursor();
			req.addEventListener('success', () => {
				try {
					req.result.continuePrimaryKey(2, 2);
					resolve(null);
				} catch (e) {
					resolve(e.name);
				}
			});
		});
		assert.equal(storeErr, 'InvalidAccessError');

		// DataError when jumping backwards on next cursor
		const backErr = await new Promise((resolve) => {
			const req = idx.openCursor();
			req.addEventListener('success', () => {
				try {
					req.result.continuePrimaryKey('a', 1);
					resolve(null);
				} catch (e) {
					resolve(e.name);
				}
			});
		});
		assert.equal(backErr, 'DataError');
		db.close();
	} finally {
		await cleanup();
	}
});

test('VirtualIDBIndex.getAllRecords respects query, count, and direction', async () => {
	const { idb, cleanup } = await loadIdb();
	try {
		const factory = new idb.VirtualIDBFactory('https://recs.example');
		const openReq = factory.open('recsdb', 1);
		openReq.addEventListener('upgradeneeded', () => {
			const db = openReq.result;
			const store = db.createObjectStore('rows', { keyPath: 'id' });
			store.createIndex('byScore', 'score');
			store.put({ id: 'a', score: 10 });
			store.put({ id: 'b', score: 20 });
			store.put({ id: 'c', score: 30 });
			store.put({ id: 'd', score: 40 });
		});
		const db = await reqPromise(openReq);

		const tx = db.transaction('rows', 'readonly');
		const idx = tx.objectStore('rows').index('byScore');
		const recs = await reqPromise(
			idx.getAllRecords({
				query: idb.VirtualIDBKeyRange.bound(10, 40),
				count: 2,
				direction: 'prev',
			}),
		);
		assert.deepEqual(recs, [
			{ key: 40, primaryKey: 'd', value: { id: 'd', score: 40 } },
			{ key: 30, primaryKey: 'c', value: { id: 'c', score: 30 } },
		]);
		db.close();
	} finally {
		await cleanup();
	}
});
