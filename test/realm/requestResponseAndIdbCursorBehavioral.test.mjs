import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w336-beh-'));
	const wpOut = path.join(dir, 'wp.mjs');
	const idbOut = path.join(dir, 'idb.mjs');
	await Promise.all([
		build({
			entryPoints: ['src/realm/mdnWebPlatform.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: wpOut,
			logLevel: 'silent',
		}),
		build({
			entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: idbOut,
			logLevel: 'silent',
		}),
	]);
	const [wp, idb] = await Promise.all([
		import(pathToFileURL(wpOut).href),
		import(pathToFileURL(idbOut).href),
	]);
	return {
		wp,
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

test('VirtualResponse.redirect/error and VirtualRequest method/header normalization', async () => {
	const { wp, cleanup } = await loadModules();
	try {
		const errRes = wp.VirtualResponse.error();
		assert.equal(errRes.type, 'error');
		assert.equal(errRes.status, 0);
		assert.equal(errRes.ok, false);

		const redir = wp.VirtualResponse.redirect('https://example.com/next', 307);
		assert.equal(redir.status, 307);
		assert.equal(redir.headers.get('location'), 'https://example.com/next');

		assert.throws(
			() => wp.VirtualResponse.redirect('https://example.com/bad', 200),
			RangeError,
		);

		const req = new wp.VirtualRequest('https://example.com/submit', {
			method: 'post',
			headers: { 'X-Custom': '1' },
			body: 'abc',
		});
		assert.equal(req.method, 'POST');
		assert.equal(req.headers.get('x-custom'), '1');
		const derived = new wp.VirtualRequest(req, { method: 'put' });
		assert.equal(derived.method, 'PUT');
		assert.equal(derived.headers.get('x-custom'), '1');
		assert.equal((await req.arrayBuffer()).byteLength, 3);
	} finally {
		await cleanup();
	}
});

test('VirtualIDBCursor supports prev/nextunique, advance bounds, and continue DataError', async () => {
	const { idb, cleanup } = await loadModules();
	try {
		const factory = new idb.VirtualIDBFactory('https://app.example');
		const openReq = factory.open('curdb', 1);
		openReq.addEventListener('upgradeneeded', () => {
			const db = openReq.result;
			const store = db.createObjectStore('rows', { keyPath: 'id' });
			store.createIndex('byCat', 'cat');
			store.put({ id: 1, cat: 'a' });
			store.put({ id: 2, cat: 'a' });
			store.put({ id: 3, cat: 'b' });
			store.put({ id: 4, cat: 'c' });
		});
		const db = await reqPromise(openReq);
		const tx = db.transaction('rows', 'readonly');
		const store = tx.objectStore('rows');
		const idx = store.index('byCat');

		// nextunique yields one row per index key
		const uniqueKeys = [];
		await new Promise((resolve) => {
			const req = idx.openCursor(undefined, 'nextunique');
			req.addEventListener('success', () => {
				const cur = req.result;
				if (!cur) return resolve();
				uniqueKeys.push([cur.key, cur.primaryKey]);
				cur.continue();
			});
		});
		assert.deepEqual(uniqueKeys, [
			['a', 1],
			['b', 3],
			['c', 4],
		]);

		// prev traverses backwards
		const prevIds = [];
		await new Promise((resolve) => {
			const req = store.openCursor(undefined, 'prev');
			req.addEventListener('success', () => {
				const cur = req.result;
				if (!cur) return resolve();
				prevIds.push(cur.key);
				cur.continue();
			});
		});
		assert.deepEqual(prevIds, [4, 3, 2, 1]);

		// advance(0) / advance(NaN) throw TypeError; continue(<= current) throws DataError
		const cur = await reqPromise(store.openCursor());
		assert.throws(() => cur.advance(0), TypeError);
		assert.throws(() => cur.advance(NaN), TypeError);
		assert.throws(
			() => cur.continue(1),
			(err) => err && err.name === 'DataError',
		);
		const reqAdv = cur.request;
		cur.advance(2.9);
		const jumped = await reqPromise(reqAdv);
		assert.equal(jumped.key, 3);
		db.close();
	} finally {
		await cleanup();
	}
});
