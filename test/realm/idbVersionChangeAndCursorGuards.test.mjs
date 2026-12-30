import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModule() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-idb-cursor-guards-'));
	const outfile = path.join(dir, 'mod.mjs');
	await build({
		entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(outfile).href);
	return { mod, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

function waitForRequest(req) {
	return new Promise((resolve, reject) => {
		req.addEventListener('success', () => resolve(req.result));
		req.addEventListener('error', () => reject(req.error));
	});
}

test('VirtualIDBVersionChangeEvent reads init.newVersion once', async () => {
	const { mod, cleanup } = await loadModule();
	try {
		let newVersionReads = 0;
		const ev = new mod.VirtualIDBVersionChangeEvent('upgradeneeded', {
			oldVersion: 1,
			get newVersion() {
				newVersionReads += 1;
				return 2;
			},
		});
		assert.equal(newVersionReads, 1);
		assert.equal(ev.oldVersion, 1);
		assert.equal(ev.newVersion, 2);

		let undefReads = 0;
		const evNull = new mod.VirtualIDBVersionChangeEvent('versionchange', {
			oldVersion: 2,
			get newVersion() {
				undefReads += 1;
				return undefined;
			},
		});
		assert.equal(undefReads, 1);
		assert.equal(evNull.newVersion, null);
	} finally {
		await cleanup();
	}
});

test('VirtualIDBCursor.continuePrimaryKey enforces source, direction, and order', async () => {
	const { mod, cleanup } = await loadModule();
	try {
		const factory = new mod.VirtualIDBFactory('https://example.com');
		const openReq = factory.open('db', 1);
		openReq.addEventListener('upgradeneeded', () => {
			const db = openReq.result;
			const store = db.createObjectStore('items', { keyPath: 'id' });
			store.createIndex('byGroup', 'group');
			store.put({ id: 1, group: 'a' });
			store.put({ id: 2, group: 'a' });
			store.put({ id: 3, group: 'b' });
		});
		const db = await waitForRequest(openReq);

		const tx = db.transaction('items', 'readonly');
		const store = tx.objectStore('items');
		const idx = store.index('byGroup');

		// ObjectStore cursor must throw InvalidAccessError
		const storeCursor = await waitForRequest(store.openCursor());
		assert.throws(
			() => storeCursor.continuePrimaryKey(2, 2),
			(err) => err && err.name === 'InvalidAccessError',
		);

		// Unique index cursor must throw InvalidAccessError
		const uniqueCursor = await waitForRequest(
			idx.openCursor(undefined, 'nextunique'),
		);
		assert.throws(
			() => uniqueCursor.continuePrimaryKey('a', 2),
			(err) => err && err.name === 'InvalidAccessError',
		);

		// Going backwards on a 'next' index cursor must throw DataError
		const idxCursor = await waitForRequest(idx.openCursor(undefined, 'next'));
		assert.equal(idxCursor.key, 'a');
		assert.equal(idxCursor.primaryKey, 1);
		assert.throws(
			() => idxCursor.continuePrimaryKey('a', 1),
			(err) => err && err.name === 'DataError',
		);

		// Valid forward jump succeeds
		const req = idxCursor.request;
		idxCursor.continuePrimaryKey('a', 2);
		const next = await waitForRequest(req);
		assert.equal(next.key, 'a');
		assert.equal(next.primaryKey, 2);

		db.close();
	} finally {
		await cleanup();
	}
});
