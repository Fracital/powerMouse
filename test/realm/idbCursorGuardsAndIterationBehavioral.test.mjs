import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w577-beh-'));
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

test('VirtualIDBCursor enforces advance, continue, continuePrimaryKey, and key-cursor guards', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const factory = new mod.VirtualIDBFactory('https://idb-cursor.example');
		const db = await openDb(factory, 'cursor-db', 1, (upgradedDb) => {
			const store = upgradedDb.createObjectStore('items', { keyPath: 'id' });
			store.createIndex('byGroup', 'grp', { unique: false });
		});

		const rw = db.transaction('items', 'readwrite');
		const ws = rw.objectStore('items');
		ws.put({ id: 1, grp: 'a' });
		ws.put({ id: 2, grp: 'a' });
		ws.put({ id: 3, grp: 'b' });
		ws.put({ id: 4, grp: 'b' });
		rw.commit();
		await waitTx(rw);

		const ro = db.transaction('items', 'readonly');
		const store = ro.objectStore('items');
		const idx = store.index('byGroup');

		// store cursor: advance validation, continuePrimaryKey InvalidAccessError, continue DataError
		const sReq = store.openCursor();
		const sCur = await reqPromise(sReq);
		for (const bad of [0, -2, NaN, Infinity]) {
			assert.throws(() => sCur.advance(bad), TypeError);
		}
		assert.throws(
			() => sCur.continuePrimaryKey('a', 1),
			(err) => err.name === 'InvalidAccessError',
		);
		assert.throws(
			() => sCur.continue(1),
			(err) => err.name === 'DataError',
		);

		// advance(2) jumps from id 1 to id 3; re-entrant calls throw InvalidStateError
		sCur.advance(2);
		assert.throws(
			() => sCur.advance(1),
			(err) => err.name === 'InvalidStateError',
		);
		assert.throws(
			() => sCur.continue(),
			(err) => err.name === 'InvalidStateError',
		);
		const afterAdv = await reqPromise(sReq);
		assert.equal(afterAdv.key, 3);

		// index cursor enforces InvalidStateError while iterating on continuePrimaryKey
		const iReq = idx.openCursor();
		const iCur = await reqPromise(iReq);
		iCur.advance(1);
		assert.throws(
			() => iCur.continuePrimaryKey('a', 2),
			(err) => err.name === 'InvalidStateError',
		);
		const afterIdxAdv = await reqPromise(iReq);
		assert.equal(afterIdxAdv.primaryKey, 2);

		// unique index cursor rejects continuePrimaryKey
		const uReq = idx.openCursor(undefined, 'nextunique');
		const uCur = await reqPromise(uReq);
		assert.throws(
			() => uCur.continuePrimaryKey('b', 3),
			(err) => err.name === 'InvalidAccessError',
		);

		// prev key cursor enforces descending DataError and rejects update/delete
		const kReq = idx.openKeyCursor(undefined, 'prev');
		const kCur = await reqPromise(kReq);
		assert.equal(kCur.key, 'b');
		assert.equal(kCur.primaryKey, 4);
		assert.throws(
			() => kCur.update({ id: 4, grp: 'z' }),
			(err) => err.name === 'InvalidStateError',
		);
		assert.throws(
			() => kCur.delete(),
			(err) => err.name === 'InvalidStateError',
		);
		assert.throws(
			() => kCur.continue('b'),
			(err) => err.name === 'DataError',
		);
		assert.throws(
			() => kCur.continuePrimaryKey('b', 4),
			(err) => err.name === 'DataError',
		);

		// advance past end resolves to null
		kCur.advance(10);
		assert.equal(await reqPromise(kReq), null);

		await waitTx(ro);
	} finally {
		await cleanup();
	}
});
