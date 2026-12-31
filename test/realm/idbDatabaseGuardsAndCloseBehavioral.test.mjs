import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w571-beh-'));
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
			req.onupgradeneeded = (ev) => onUpgrade(req.result, req.transaction, ev);
		}
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

test('VirtualIDBDatabase enforces schema, transaction, and close guards', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const factory = new mod.VirtualIDBFactory('https://idb-guards.example');
		const errors = [];

		const db = await openDb(factory, 'guards-db', 1, (upgradedDb) => {
			upgradedDb.createObjectStore('items', { keyPath: 'id' });

			// duplicate store name
			try {
				upgradedDb.createObjectStore('items');
			} catch (err) {
				errors.push(['dup', err.name]);
			}

			// empty array keyPath
			try {
				upgradedDb.createObjectStore('bad-empty', { keyPath: [] });
			} catch (err) {
				errors.push(['empty-kp', err.name]);
			}

			// autoIncrement with empty or array keyPath
			try {
				upgradedDb.createObjectStore('bad-ai-str', {
					keyPath: '',
					autoIncrement: true,
				});
			} catch (err) {
				errors.push(['ai-empty', err.name]);
			}
			try {
				upgradedDb.createObjectStore('bad-ai-arr', {
					keyPath: ['id'],
					autoIncrement: true,
				});
			} catch (err) {
				errors.push(['ai-arr', err.name]);
			}

			// deleteObjectStore missing store
			try {
				upgradedDb.deleteObjectStore('nope');
			} catch (err) {
				errors.push(['del-missing', err.name]);
			}

			// transaction() during versionchange
			try {
				upgradedDb.transaction('items', 'readonly');
			} catch (err) {
				errors.push(['tx-during-vc', err.name]);
			}
		});

		assert.deepEqual(errors, [
			['dup', 'ConstraintError'],
			['empty-kp', 'SyntaxError'],
			['ai-empty', 'InvalidAccessError'],
			['ai-arr', 'InvalidAccessError'],
			['del-missing', 'NotFoundError'],
			['tx-during-vc', 'InvalidStateError'],
		]);

		assert.equal(db.name, 'guards-db');
		assert.equal(db.version, 1);
		assert.deepEqual([...db.objectStoreNames], ['items']);

		// create/delete outside versionchange
		assert.throws(
			() => db.createObjectStore('late'),
			(err) => err.name === 'InvalidStateError',
		);
		assert.throws(
			() => db.deleteObjectStore('items'),
			(err) => err.name === 'InvalidStateError',
		);

		// transaction validation
		assert.throws(() => db.transaction('items', 'versionchange'), TypeError);
		assert.throws(
			() => db.transaction([]),
			(err) => err.name === 'InvalidAccessError',
		);
		assert.throws(
			() => db.transaction('missing'),
			(err) => err.name === 'NotFoundError',
		);

		// close is idempotent and blocks subsequent transactions
		assert.equal(db._isClosed, false);
		db.close();
		db.close();
		assert.equal(db._isClosed, true);
		assert.throws(
			() => db.transaction('items', 'readonly'),
			(err) => err.name === 'InvalidStateError',
		);
	} finally {
		await cleanup();
	}
});
