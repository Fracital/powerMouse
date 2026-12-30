import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule() {
	const result = await build({
		entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('IDB createObjectStore and getAllRecords read dictionary getters once synchronously', async () => {
	const { VirtualIDBFactory } = await loadModule();
	const factory = new VirtualIDBFactory('https://example.com');

	let keyPathReads = 0;
	let storeCountReads = 0;
	let indexCountReads = 0;

	const db = await new Promise((resolve, reject) => {
		const req = factory.open('single-read-db', 1);
		req.onupgradeneeded = () => {
			const database = req.result;
			const store = database.createObjectStore('items', {
				get keyPath() {
					keyPathReads += 1;
					return 'id';
				},
			});
			store.createIndex('byVal', 'val');
			store.put({ id: 1, val: 'a' });
			store.put({ id: 2, val: 'b' });
			store.put({ id: 3, val: 'c' });
		};
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});

	assert.equal(keyPathReads, 1);

	const tx = db.transaction('items', 'readonly');
	const store = tx.objectStore('items');
	const storeReq = store.getAllRecords({
		get count() {
			storeCountReads += 1;
			return 2;
		},
	});
	assert.equal(storeCountReads, 1);

	const idx = store.index('byVal');
	const idxReq = idx.getAllRecords({
		get count() {
			indexCountReads += 1;
			return 1;
		},
	});
	assert.equal(indexCountReads, 1);

	const [storeRows, idxRows] = await Promise.all([
		new Promise((resolve, reject) => {
			storeReq.onsuccess = () => resolve(storeReq.result);
			storeReq.onerror = () => reject(storeReq.error);
		}),
		new Promise((resolve, reject) => {
			idxReq.onsuccess = () => resolve(idxReq.result);
			idxReq.onerror = () => reject(idxReq.error);
		}),
	]);

	assert.equal(storeCountReads, 1);
	assert.equal(indexCountReads, 1);
	assert.equal(storeRows.length, 2);
	assert.equal(idxRows.length, 1);
	db.close();
});
