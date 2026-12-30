import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadIdb() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w349-beh-'));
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

test('VirtualIDBCursor update/delete mutations and ReadOnlyError guards', async () => {
	const { idb, cleanup } = await loadIdb();
	try {
		const factory = new idb.VirtualIDBFactory('https://curmut.example');
		const openReq = factory.open('curmutdb', 1);
		openReq.addEventListener('upgradeneeded', () => {
			const db = openReq.result;
			const store = db.createObjectStore('rows', { keyPath: 'id' });
			store.put({ id: 1, v: 'a' });
			store.put({ id: 2, v: 'b' });
			store.put({ id: 3, v: 'c' });
		});
		const db = await reqPromise(openReq);

		// ReadOnlyError when mutating cursor in readonly tx
		const roTx = db.transaction('rows', 'readonly');
		const roErrs = await new Promise((resolve) => {
			const req = roTx.objectStore('rows').openCursor();
			req.addEventListener('success', () => {
				const cur = req.result;
				const errs = [];
				try {
					cur.update({ id: 1, v: 'bad' });
				} catch (e) {
					errs.push(e.name);
				}
				try {
					cur.delete();
				} catch (e) {
					errs.push(e.name);
				}
				resolve(errs);
			});
		});
		assert.deepEqual(roErrs, ['ReadOnlyError', 'ReadOnlyError']);

		// Readwrite cursor update row 2 and delete row 3
		const rwTx = db.transaction('rows', 'readwrite');
		const rwDone = new Promise((resolve) =>
			rwTx.addEventListener('complete', () => resolve()),
		);
		const req = rwTx.objectStore('rows').openCursor();
		req.addEventListener('success', () => {
			const cur = req.result;
			if (!cur) return;
			if (cur.key === 2) cur.update({ id: 2, v: 'B2' });
			if (cur.key === 3) cur.delete();
			cur.continue();
		});
		await rwDone;

		const verifyTx = db.transaction('rows', 'readonly');
		const all = await reqPromise(verifyTx.objectStore('rows').getAll());
		assert.deepEqual(all, [
			{ id: 1, v: 'a' },
			{ id: 2, v: 'B2' },
		]);
		db.close();
	} finally {
		await cleanup();
	}
});

test('VirtualIDBObjectStore out-of-line keys, range delete, and missing-key DataError', async () => {
	const { idb, cleanup } = await loadIdb();
	try {
		const factory = new idb.VirtualIDBFactory('https://ool.example');
		const openReq = factory.open('ooldb', 1);
		openReq.addEventListener('upgradeneeded', () => {
			const db = openReq.result;
			db.createObjectStore('kv');
		});
		const db = await reqPromise(openReq);

		const tx = db.transaction('kv', 'readwrite');
		const store = tx.objectStore('kv');
		const badReq = store.put('no-key');
		badReq.addEventListener('error', (ev) => ev.preventDefault());
		const p1 = store.put('v1', 1);
		const p2 = store.put('v2', 2);
		const p3 = store.put('v3', 3);
		const p4 = store.put('v4', 4);
		const delRange = store.delete(idb.VirtualIDBKeyRange.bound(2, 3));
		const keysReq = store.getAllKeys();
		const valsReq = store.getAll();

		const [badErr, , , , , , keys, vals] = await Promise.all([
			new Promise((resolve) =>
				badReq.addEventListener('error', () => resolve(badReq.error)),
			),
			reqPromise(p1),
			reqPromise(p2),
			reqPromise(p3),
			reqPromise(p4),
			reqPromise(delRange),
			reqPromise(keysReq),
			reqPromise(valsReq),
		]);
		assert.equal(badErr.name, 'DataError');
		assert.deepEqual(keys, [1, 4]);
		assert.deepEqual(vals, ['v1', 'v4']);
		db.close();
	} finally {
		await cleanup();
	}
});
