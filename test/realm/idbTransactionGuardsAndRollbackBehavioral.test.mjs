import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w572-beh-'));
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

function waitTx(tx, eventName) {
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

test('VirtualIDBTransaction enforces scope/state guards, durability, and commit/abort rollback', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const factory = new mod.VirtualIDBFactory('https://idb-tx.example');
		const db = await openDb(factory, 'tx-db', 1, (upgradedDb) => {
			upgradedDb.createObjectStore('a', { keyPath: 'id' });
			upgradedDb.createObjectStore('b', { keyPath: 'id' });
		});

		// durability and scope guards
		const tx1 = db.transaction(['a'], 'readwrite', { durability: 'strict' });
		assert.equal(tx1.durability, 'strict');
		assert.equal(tx1.mode, 'readwrite');
		assert.deepEqual([...tx1.objectStoreNames], ['a']);
		assert.throws(
			() => tx1.objectStore('b'),
			(err) => err.name === 'NotFoundError',
		);

		const s1 = tx1.objectStore('a');
		s1.put({ id: 1, val: 'committed' });
		tx1.commit();

		// committing rejects new objectStore lookups and duplicate commit()
		assert.throws(
			() => tx1.objectStore('a'),
			(err) => err.name === 'InvalidStateError',
		);
		assert.throws(
			() => tx1.commit(),
			(err) => err.name === 'InvalidStateError',
		);
		await waitTx(tx1, 'complete');

		// finished rejects abort()
		assert.throws(
			() => tx1.abort(),
			(err) => err.name === 'InvalidStateError',
		);

		// abort with pending request rejects it with AbortError and rolls back
		const tx2 = db.transaction(['a'], 'readwrite');
		const s2 = tx2.objectStore('a');
		const putReq = s2.put({ id: 2, val: 'rolled-back' });
		const putOutcome = reqPromise(putReq).catch((err) => err);
		tx2.abort();
		assert.throws(
			() => tx2.abort(),
			(err) => err.name === 'InvalidStateError',
		);
		assert.throws(
			() => tx2.objectStore('a'),
			(err) => err.name === 'InvalidStateError',
		);
		await waitTx(tx2, 'abort');
		assert.equal(tx2.error?.name, 'AbortError');
		const errFromPut = await putOutcome;
		assert.equal(errFromPut.name, 'AbortError');

		// verify id 2 was not persisted
		const txRead = db.transaction(['a'], 'readonly');
		const readVal = await reqPromise(txRead.objectStore('a').get(2));
		assert.equal(readVal, undefined);
		const keptVal = await reqPromise(txRead.objectStore('a').get(1));
		assert.deepEqual(keptVal, { id: 1, val: 'committed' });
		await waitTx(txRead, 'complete');
	} finally {
		await cleanup();
	}
});

test('VirtualIDBTransaction error preventDefault keeps transaction alive', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const factory = new mod.VirtualIDBFactory('https://idb-tx-err.example');
		const db = await openDb(factory, 'tx-err-db', 1, (upgradedDb) => {
			upgradedDb.createObjectStore('items', { keyPath: 'id' });
		});

		// seed id 1
		const seed = db.transaction(['items'], 'readwrite');
		seed.objectStore('items').add({ id: 1, val: 'first' });
		seed.commit();
		await waitTx(seed, 'complete');

		// duplicate add fails with ConstraintError; preventDefault keeps tx alive
		const tx = db.transaction(['items'], 'readwrite');
		let aborted = false;
		tx.addEventListener('abort', () => {
			aborted = true;
		});
		tx.addEventListener('error', (ev) => {
			ev.preventDefault();
		});
		const dupReq = tx.objectStore('items').add({ id: 1, val: 'dup' });
		const dupErr = await reqPromise(dupReq).catch((err) => err);
		assert.equal(dupErr.name, 'ConstraintError');
		assert.equal(tx.error?.name, 'ConstraintError');

		tx.objectStore('items').put({ id: 2, val: 'survived' });
		tx.commit();
		await waitTx(tx, 'complete');
		assert.equal(aborted, false);

		const verify = db.transaction(['items'], 'readonly');
		const row2 = await reqPromise(verify.objectStore('items').get(2));
		assert.deepEqual(row2, { id: 2, val: 'survived' });
		await waitTx(verify, 'complete');
	} finally {
		await cleanup();
	}
});
