import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadIdb() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w348-beh-'));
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

test('VirtualIDBIndex multiEntry and compound keyPath lookups', async () => {
	const { idb, cleanup } = await loadIdb();
	try {
		const factory = new idb.VirtualIDBFactory('https://multi.example');
		const openReq = factory.open('multidb', 1);
		openReq.addEventListener('upgradeneeded', () => {
			const db = openReq.result;
			const store = db.createObjectStore('docs', { keyPath: 'id' });
			store.createIndex('byTag', 'tags', { multiEntry: true });
			store.createIndex('byPair', ['tenant', 'slug']);
			assert.throws(
				() => store.createIndex('bad', ['a', 'b'], { multiEntry: true }),
				(err) => err.name === 'InvalidAccessError',
			);
			store.put({ id: 1, tenant: 't1', slug: 'a', tags: ['js', 'web'] });
			store.put({ id: 2, tenant: 't1', slug: 'b', tags: ['rust', 'js'] });
			store.put({ id: 3, tenant: 't2', slug: 'a', tags: ['web', 'web'] });
		});
		const db = await reqPromise(openReq);

		const tx = db.transaction('docs', 'readonly');
		const byTag = tx.objectStore('docs').index('byTag');
		const byPair = tx.objectStore('docs').index('byPair');

		const [jsKeys, webKeys, pairVal, missingPair] = await Promise.all([
			reqPromise(byTag.getAllKeys('js')),
			reqPromise(byTag.getAllKeys('web')),
			reqPromise(byPair.get(['t2', 'a'])),
			reqPromise(byPair.get(['t9', 'z'])),
		]);

		assert.deepEqual(jsKeys, [1, 2]);
		assert.deepEqual(webKeys, [1, 3]);
		assert.equal(pairVal.id, 3);
		assert.equal(missingPair, undefined);
		db.close();
	} finally {
		await cleanup();
	}
});

test('VirtualIDBTransaction abort rolls back writes and restores previous snapshot', async () => {
	const { idb, cleanup } = await loadIdb();
	try {
		const factory = new idb.VirtualIDBFactory('https://rb.example');
		const openReq = factory.open('rbdb', 1);
		openReq.addEventListener('upgradeneeded', () => {
			const db = openReq.result;
			const store = db.createObjectStore('kv', { keyPath: 'k' });
			store.put({ k: 'a', v: 1 });
		});
		const db = await reqPromise(openReq);

		const tx1 = db.transaction('kv', 'readwrite');
		const aborted = new Promise((resolve) =>
			tx1.addEventListener('abort', () => resolve(true)),
		);
		const s1 = tx1.objectStore('kv');
		s1.put({ k: 'a', v: 999 });
		s1.put({ k: 'b', v: 2 });
		tx1.abort();
		assert.equal(await aborted, true);

		const tx2 = db.transaction('kv', 'readonly');
		const all = await reqPromise(tx2.objectStore('kv').getAll());
		assert.deepEqual(all, [{ k: 'a', v: 1 }]);
		db.close();
	} finally {
		await cleanup();
	}
});

test('VirtualIDBObjectStore versionchange abort rolls back schema creation', async () => {
	const { idb, cleanup } = await loadIdb();
	try {
		const factory = new idb.VirtualIDBFactory('https://vcrb.example');
		const open1 = factory.open('vcrbdb', 1);
		open1.addEventListener('upgradeneeded', () => {
			open1.result.createObjectStore('s1');
		});
		const db1 = await reqPromise(open1);
		db1.close();

		const open2 = factory.open('vcrbdb', 2);
		open2.addEventListener('upgradeneeded', (ev) => {
			open2.result.createObjectStore('s2');
			ev.target.transaction.abort();
		});
		const err = await reqPromise(open2).then(
			() => null,
			(e) => e,
		);
		assert.equal(err?.name, 'AbortError');

		const list = await factory.databases();
		assert.equal(list.length, 1);
		assert.equal(list[0].version, 1);

		const open3 = factory.open('vcrbdb');
		const db3 = await reqPromise(open3);
		assert.equal(db3.version, 1);
		assert.equal(db3.objectStoreNames.contains('s1'), true);
		assert.equal(db3.objectStoreNames.contains('s2'), false);
		db3.close();
	} finally {
		await cleanup();
	}
});
