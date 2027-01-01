import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMod() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/mdnIndexedDbAndWorkers.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

function requestPromise(req) {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

test('VirtualIDBFactory validates versions, reports VersionError, fires versionchange/blocked, and isolates databases()', async () => {
	const { VirtualIDBFactory, IDBOriginRegistry } = await loadMod();

	const registry = new IDBOriginRegistry();
	const idbA = new VirtualIDBFactory('https://a.test', registry);
	const idbB = new VirtualIDBFactory('https://b.test', registry);

	for (const bad of [0, -1, 1.5, NaN, Infinity]) {
		assert.throws(() => idbA.open('db', bad), TypeError);
	}

	const db1 = await requestPromise(idbA.open('app', 2));
	assert.equal(db1.version, 2);
	assert.deepEqual(await idbA.databases(), [{ name: 'app', version: 2 }]);
	assert.deepEqual(await idbB.databases(), []);

	await assert.rejects(
		() => requestPromise(idbA.open('app', 1)),
		(err) => err && err.name === 'VersionError',
	);

	let versionChangeSeen = null;
	let blockedSeen = null;
	db1.onversionchange = (ev) => {
		versionChangeSeen = [ev.oldVersion, ev.newVersion];
	};
	const upgradeReq = idbA.open('app', 3);
	upgradeReq.onblocked = (ev) => {
		blockedSeen = [ev.oldVersion, ev.newVersion];
		db1.close();
	};
	const db2 = await requestPromise(upgradeReq);
	assert.deepEqual(versionChangeSeen, [2, 3]);
	assert.deepEqual(blockedSeen, [2, 3]);
	assert.equal(db2.version, 3);
	db2.close();
});

test('VirtualCache guards non-GET and 206 put, supports ignoreSearch, keys, and delete', async () => {
	const { VirtualCacheStorage } = await loadMod();

	const storage = new VirtualCacheStorage('https://example.test');
	const cache = await storage.open('v1');

	await assert.rejects(
		() =>
			cache.put(
				new Request('https://example.test/p', { method: 'POST', body: 'x' }),
				new Response('ok'),
			),
		TypeError,
	);
	await assert.rejects(
		() =>
			cache.put(
				'https://example.test/part',
				new Response('ok', { status: 206 }),
			),
		TypeError,
	);

	await cache.put('https://example.test/item?v=1', new Response('body-1'));
	assert.equal(await cache.match('https://example.test/item?v=2'), undefined);
	const hit = await cache.match('https://example.test/item?v=2', {
		ignoreSearch: true,
	});
	assert.equal(await hit.text(), 'body-1');
	assert.equal((await cache.keys()).length, 1);
	assert.equal(await cache.delete('https://example.test/item?v=1'), true);
	assert.equal(await cache.delete('https://example.test/item?v=1'), false);
});

test('VirtualLockManager validates arguments and reports held/pending in query()', async () => {
	const { VirtualLockManager } = await loadMod();

	const locks = new VirtualLockManager('https://example.test', {
		clientId: 'tab-1',
	});

	await assert.rejects(() => locks.request('r', 'not-a-fn'), TypeError);
	await assert.rejects(
		() => locks.request('-reserved', () => {}),
		(err) => err && err.name === 'NotSupportedError',
	);
	await assert.rejects(
		() => locks.request('r', { mode: 'bogus' }, () => {}),
		TypeError,
	);

	let releaseFirst;
	const holdFirst = new Promise((r) => {
		releaseFirst = r;
	});
	const p1 = locks.request('res', async () => {
		await holdFirst;
		return 'first';
	});
	const p2 = locks.request('res', { mode: 'shared' }, () => 'second');

	const snap = await locks.query();
	assert.equal(snap.held.length, 1);
	assert.equal(snap.held[0].name, 'res');
	assert.equal(snap.held[0].mode, 'exclusive');
	assert.equal(snap.held[0].clientId, 'tab-1');
	assert.equal(snap.pending.length, 1);
	assert.equal(snap.pending[0].mode, 'shared');

	releaseFirst();
	assert.deepEqual(await Promise.all([p1, p2]), ['first', 'second']);
	const after = await locks.query();
	assert.equal(after.held.length, 0);
	assert.equal(after.pending.length, 0);
});
