import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w576-beh-'));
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

test('VirtualIDBFactory validates versions, handles blocked upgrade/delete, and rolls back aborted upgrades', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const factory = new mod.VirtualIDBFactory('https://idb-vc.example');

		for (const badVersion of [0, -1, 1.5, NaN, Infinity, '2']) {
			assert.throws(() => factory.open('bad', badVersion), TypeError);
		}

		// aborting a newly created DB upgrade removes it from databases()
		await assert.rejects(
			() =>
				openDb(factory, 'abort-new', 1, (_db, tx) => {
					tx.abort();
				}),
			(err) => err.name === 'AbortError',
		);
		assert.deepEqual(await factory.databases(), []);

		// create v2, then verify downgrade throws VersionError
		const db1 = await openDb(factory, 'app', 2, (db) => {
			db.createObjectStore('items', { keyPath: 'id' });
		});
		await assert.rejects(
			() => openDb(factory, 'app', 1),
			(err) => err.name === 'VersionError',
		);

		// upgrade blocked by open connection until close()
		const events = [];
		db1.onversionchange = (ev) => {
			events.push(['vc', ev.oldVersion, ev.newVersion]);
			setTimeout(() => db1.close(), 10);
		};
		const upgradeReq = factory.open('app', 3);
		const db2 = await new Promise((resolve, reject) => {
			upgradeReq.onblocked = (ev) => {
				events.push(['blocked', ev.oldVersion, ev.newVersion]);
			};
			upgradeReq.onupgradeneeded = () => {
				events.push(['upgrade', 2, 3]);
			};
			upgradeReq.onsuccess = () => resolve(upgradeReq.result);
			upgradeReq.onerror = () => reject(upgradeReq.error);
		});
		assert.equal(db2.version, 3);
		assert.deepEqual(events, [
			['vc', 2, 3],
			['blocked', 2, 3],
			['upgrade', 2, 3],
		]);

		// aborting an upgrade on an existing DB restores oldVersion (3)
		db2.close();
		await assert.rejects(
			() =>
				openDb(factory, 'app', 4, (_db, tx) => {
					tx.abort();
				}),
			(err) => err.name === 'AbortError',
		);
		assert.deepEqual(await factory.databases(), [{ name: 'app', version: 3 }]);

		// deleteDatabase blocked by open connection until close()
		const db3 = await openDb(factory, 'app');
		const delEvents = [];
		db3.onversionchange = (ev) => {
			delEvents.push(['vc', ev.oldVersion, ev.newVersion]);
			setTimeout(() => db3.close(), 10);
		};
		const delReq = factory.deleteDatabase('app');
		await new Promise((resolve, reject) => {
			delReq.onblocked = (ev) => {
				delEvents.push(['blocked', ev.oldVersion, ev.newVersion]);
			};
			delReq.onsuccess = () => resolve();
			delReq.onerror = () => reject(delReq.error);
		});
		assert.deepEqual(delEvents, [
			['vc', 3, null],
			['blocked', 3, null],
		]);
		assert.deepEqual(await factory.databases(), []);
	} finally {
		await cleanup();
	}
});
