import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadStoreDB() {
	const outDir = join(
		tmpdir(),
		`stomp-storedb-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'storeDB.mjs');
	await esbuild.build({
		entryPoints: ['src/storeDB.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('storeDB: isQuotaExceededError matches name and legacy code variants', async () => {
	const { mod, cleanup } = await loadStoreDB();
	try {
		assert.equal(mod.isQuotaExceededError(null), false);
		assert.equal(mod.isQuotaExceededError(undefined), false);
		assert.equal(mod.isQuotaExceededError('QuotaExceededError'), false);
		assert.equal(mod.isQuotaExceededError({ name: 'AbortError' }), false);
		assert.equal(
			mod.isQuotaExceededError({ name: 'QuotaExceededError' }),
			true,
		);
		assert.equal(
			mod.isQuotaExceededError({ name: 'NS_ERROR_DOM_QUOTA_REACHED' }),
			true,
		);
		assert.equal(mod.isQuotaExceededError({ code: 22 }), true);
		assert.equal(mod.isQuotaExceededError({ code: 1014 }), true);
		assert.equal(mod.isQuotaExceededError({ code: 999 }), false);
	} finally {
		cleanup();
	}
});

test('storeDB: reclaimStorageQuota shares concurrent passes, runs reclaimers, and falls back to caches', async () => {
	const { mod, cleanup } = await loadStoreDB();
	const hadCaches = 'caches' in globalThis;
	const origCaches = globalThis.caches;
	try {
		let callsA = 0;
		let callsB = 0;
		let resolveA;
		const unregA = mod.registerQuotaReclaimer(async () => {
			callsA++;
			await new Promise((r) => {
				resolveA = r;
			});
		});
		const unregB = mod.registerQuotaReclaimer(async () => {
			callsB++;
			throw new Error('reclaimer boom');
		});

		const p1 = mod.reclaimStorageQuota();
		const p2 = mod.reclaimStorageQuota();
		assert.equal(p1, p2);
		resolveA();
		assert.equal(await p1, true);
		assert.equal(callsA, 1);
		assert.equal(callsB, 1);

		unregA();
		unregB();

		// With no reclaimers, falls back to deleting known Cache API stores.
		const deleted = [];
		globalThis.caches = {
			async delete(name) {
				deleted.push(name);
				if (name.includes('http-cache')) throw new Error('locked');
				return name.includes('rewrite-cache');
			},
		};
		assert.equal(await mod.reclaimStorageQuota(), true);
		assert.equal(deleted.length, 3);
		assert.ok(deleted.some((n) => n.includes('stomp-http-cache')));
		assert.ok(deleted.some((n) => n.includes('stomp-rewrite-cache')));
		assert.ok(deleted.some((n) => n.includes('fsrc-v1')));
	} finally {
		if (hadCaches) globalThis.caches = origCaches;
		else delete globalThis.caches;
		cleanup();
	}
});

test('storeDB: openStoreDB falls back to in-memory database when indexedDB is unavailable', async () => {
	const { mod, cleanup } = await loadStoreDB();
	const hadIdb = 'indexedDB' in globalThis;
	const origIdb = globalThis.indexedDB;
	delete globalThis.indexedDB;
	try {
		const db = await mod.openStoreDB('test-mem-db', 1, {
			upgrade(upDb) {
				const s = upDb.createObjectStore('items', {
					keyPath: 'id',
					autoIncrement: true,
				});
				s.createIndex('byGroup', 'group');
			},
		});

		assert.equal(db.objectStoreNames.contains('items'), true);
		assert.equal(db.objectStoreNames.contains('missing'), false);
		assert.equal(db.objectStoreNames.item(0), 'items');
		assert.equal(db.objectStoreNames.item(5), null);

		const id1 = await db.put('items', { group: 'a', label: 'first' });
		const id2 = await db.put('items', { group: 'b', label: 'second' });
		await db.put('items', { id: 10, group: 'a', label: 'tenth' });

		assert.equal((await db.get('items', id1))?.label, 'first');
		assert.equal((await db.get('items', id2))?.label, 'second');
		assert.equal(await db.count('items'), 3);

		const ranged = await db.getAllKeys('items', {
			lower: 1,
			upper: 10,
			lowerOpen: false,
			upperOpen: true,
		});
		assert.deepEqual(ranged, [id1, id2]);

		const customRange = await db.getAll('items', {
			includes: (k) => k === 10,
		});
		assert.equal(customRange.length, 1);
		assert.equal(customRange[0].label, 'tenth');

		await db.delete('items', id2);
		assert.equal(await db.get('items', id2), undefined);
		assert.equal(await db.count('items'), 2);

		const tx = db.transaction('items', 'readwrite');
		const groupA = await tx.store.index('byGroup').getAll('a');
		assert.equal(groupA.length, 2);
		await tx.done;

		await db.clear('items');
		assert.equal(await db.count('items'), 0);
		db.close();
	} finally {
		if (hadIdb) globalThis.indexedDB = origIdb;
		cleanup();
	}
});
