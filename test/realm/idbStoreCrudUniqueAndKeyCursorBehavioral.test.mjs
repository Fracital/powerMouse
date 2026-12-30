import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadIdb() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w347-beh-'));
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

test('VirtualIDBObjectStore autoIncrement, add ConstraintError, put update, delete, and clear', async () => {
	const { idb, cleanup } = await loadIdb();
	try {
		const factory = new idb.VirtualIDBFactory('https://crud.example');
		const openReq = factory.open('cruddb', 1);
		openReq.addEventListener('upgradeneeded', () => {
			const db = openReq.result;
			db.createObjectStore('notes', { keyPath: 'id', autoIncrement: true });
		});
		const db = await reqPromise(openReq);

		const tx1 = db.transaction('notes', 'readwrite');
		const s1 = tx1.objectStore('notes');
		const add1 = s1.add({ text: 'one' });
		const add2 = s1.add({ text: 'two' });
		const dupReq = s1.add({ id: 1, text: 'dup' });
		dupReq.addEventListener('error', (ev) => ev.preventDefault());
		const putReq = s1.put({ id: 1, text: 'updated' });
		const getReq = s1.get(1);
		const delReq = s1.delete(2);
		const countAfterDel = s1.count();
		const clearReq = s1.clear();
		const countAfterClear = s1.count();

		const [k1, k2, dupErr, , updated, , c1, , c2] = await Promise.all([
			reqPromise(add1),
			reqPromise(add2),
			new Promise((resolve) =>
				dupReq.addEventListener('error', () => resolve(dupReq.error)),
			),
			reqPromise(putReq),
			reqPromise(getReq),
			reqPromise(delReq),
			reqPromise(countAfterDel),
			reqPromise(clearReq),
			reqPromise(countAfterClear),
		]);

		assert.equal(k1, 1);
		assert.equal(k2, 2);
		assert.equal(dupErr.name, 'ConstraintError');
		assert.deepEqual(updated, { id: 1, text: 'updated' });
		assert.equal(c1, 1);
		assert.equal(c2, 0);
		db.close();
	} finally {
		await cleanup();
	}
});

test('VirtualIDBIndex unique ConstraintError and openKeyCursor traversal', async () => {
	const { idb, cleanup } = await loadIdb();
	try {
		const factory = new idb.VirtualIDBFactory('https://uniq.example');
		const openReq = factory.open('uniqdb', 1);
		openReq.addEventListener('upgradeneeded', () => {
			const db = openReq.result;
			const store = db.createObjectStore('users', { keyPath: 'id' });
			store.createIndex('byEmail', 'email', { unique: true });
		});
		const db = await reqPromise(openReq);

		const tx = db.transaction('users', 'readwrite');
		const store = tx.objectStore('users');
		const add1 = store.add({ id: 1, email: 'a@example.com' });
		const add2 = store.add({ id: 2, email: 'b@example.com' });
		const dupReq = store.add({ id: 3, email: 'a@example.com' });
		dupReq.addEventListener('error', (ev) => ev.preventDefault());

		const uniqErr = await Promise.all([
			reqPromise(add1),
			reqPromise(add2),
			new Promise((resolve) =>
				dupReq.addEventListener('error', () => resolve(dupReq.error)),
			),
		]).then((res) => res[2]);
		assert.equal(uniqErr.name, 'ConstraintError');

		const tx2 = db.transaction('users', 'readonly');
		const idx = tx2.objectStore('users').index('byEmail');
		const keys = [];
		await new Promise((resolve) => {
			const req = idx.openKeyCursor();
			req.addEventListener('success', () => {
				const cur = req.result;
				if (!cur) return resolve();
				keys.push([cur.key, cur.primaryKey, 'value' in cur]);
				cur.continue();
			});
		});
		assert.deepEqual(keys, [
			['a@example.com', 1, false],
			['b@example.com', 2, false],
		]);
		db.close();
	} finally {
		await cleanup();
	}
});
