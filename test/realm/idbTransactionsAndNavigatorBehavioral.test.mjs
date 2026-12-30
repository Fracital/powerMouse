import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-idb-nav-beh-'));
	const idbOut = path.join(dir, 'idb.mjs');
	const wpOut = path.join(dir, 'wp.mjs');
	await Promise.all([
		build({
			entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: idbOut,
			logLevel: 'silent',
		}),
		build({
			entryPoints: ['src/realm/mdnWebPlatform.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: wpOut,
			logLevel: 'silent',
		}),
	]);
	const [idb, wp] = await Promise.all([
		import(pathToFileURL(idbOut).href),
		import(pathToFileURL(wpOut).href),
	]);
	return {
		idb,
		wp,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

function reqPromise(req) {
	return new Promise((resolve, reject) => {
		req.addEventListener('success', () => resolve(req.result));
		req.addEventListener('error', () => reject(req.error));
	});
}

test('IDB objectStore CRUD, unique index ConstraintError, and abort rollback', async () => {
	const { idb, cleanup } = await loadModules();
	try {
		const factory = new idb.VirtualIDBFactory('https://app.example');
		const openReq = factory.open('txdb', 1);
		openReq.addEventListener('upgradeneeded', () => {
			const db = openReq.result;
			assert.throws(
				() => db.createObjectStore('bad', { keyPath: [] }),
				(err) => err && err.name === 'SyntaxError',
			);
			const store = db.createObjectStore('users', {
				keyPath: 'id',
				autoIncrement: true,
			});
			store.createIndex('byEmail', 'email', { unique: true });
		});
		const db = await reqPromise(openReq);

		// Commit initial rows
		const tx1 = db.transaction('users', 'readwrite');
		const tx1Done = new Promise((resolve) =>
			tx1.addEventListener('complete', resolve),
		);
		const s1 = tx1.objectStore('users');
		const k1 = await reqPromise(s1.add({ email: 'a@example.com', name: 'A' }));
		const k2 = await reqPromise(s1.add({ email: 'b@example.com', name: 'B' }));
		assert.equal(k1, 1);
		assert.equal(k2, 2);
		await tx1Done;

		// Unique index violation in aborted tx must roll back prior put/delete
		const tx2 = db.transaction('users', 'readwrite');
		const tx2Abort = new Promise((resolve) =>
			tx2.addEventListener('abort', resolve),
		);
		const s2 = tx2.objectStore('users');
		await reqPromise(s2.put({ id: 1, email: 'a@example.com', name: 'A2' }));
		let sawConstraint = false;
		await reqPromise(s2.add({ email: 'b@example.com', name: 'Dup' })).catch(
			(err) => {
				sawConstraint = err && err.name === 'ConstraintError';
			},
		);
		assert.equal(sawConstraint, true);
		await tx2Abort;

		// Original data intact after abort rollback
		const tx3 = db.transaction('users', 'readonly');
		const tx3Done = new Promise((resolve) =>
			tx3.addEventListener('complete', resolve),
		);
		const s3 = tx3.objectStore('users');
		const rec1 = await reqPromise(s3.get(1));
		assert.equal(rec1.name, 'A');
		const byEmail = await reqPromise(s3.index('byEmail').get('b@example.com'));
		assert.equal(byEmail.id, 2);
		assert.throws(
			() => s3.delete(2),
			(err) => err && err.name === 'ReadOnlyError',
		);
		await tx3Done;

		// Delete succeeds in a readwrite transaction
		const tx4 = db.transaction('users', 'readwrite');
		const tx4Done = new Promise((resolve) =>
			tx4.addEventListener('complete', resolve),
		);
		const s4 = tx4.objectStore('users');
		await reqPromise(s4.delete(2));
		assert.equal(await reqPromise(s4.get(2)), undefined);
		await tx4Done;
		db.close();
	} finally {
		await cleanup();
	}
});

test('VirtualPerformance mark/measure/clear and VirtualNavigator properties', async () => {
	const { wp, cleanup } = await loadModules();
	try {
		let tick = 100;
		const perf = new wp.VirtualPerformance({
			timeOrigin: 1000,
			now: () => (tick += 25),
		});
		const m1 = perf.mark('start');
		const m2 = perf.mark('end');
		assert.ok(m2.startTime > m1.startTime);
		const meas = perf.measure('span', 'start', 'end');
		assert.equal(meas.duration, m2.startTime - m1.startTime);
		assert.equal(perf.getEntriesByType('mark').length, 2);
		assert.equal(perf.getEntriesByName('span', 'measure').length, 1);
		perf.clearMarks('start');
		assert.equal(perf.getEntriesByType('mark').length, 1);
		perf.clearMeasures();
		assert.equal(perf.getEntriesByType('measure').length, 0);

		const nav = new wp.VirtualNavigator({
			language: 'fr-FR',
			languages: ['fr-FR', 'en-US'],
			hardwareConcurrency: 8,
			maxTouchPoints: 5,
		});
		assert.equal(nav.language, 'fr-FR');
		assert.deepEqual(nav.languages, ['fr-FR', 'en-US']);
		assert.equal(nav.hardwareConcurrency, 8);
		assert.equal(nav.maxTouchPoints, 5);
	} finally {
		await cleanup();
	}
});
