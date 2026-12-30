import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadIdb() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w390-beh-'));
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

test('createOriginWebPlatformAPIs wires and isolates all origin APIs', async () => {
	const { mod, cleanup } = await loadIdb();
	try {
		const idbRegistry = new mod.IDBOriginRegistry();
		const cacheRegistry = new mod.CacheOriginRegistry();
		const lockRegistry = new mod.LockOriginRegistry();
		const sharedWorkerRegistry = new mod.SharedWorkerRegistry();

		const a = mod.createOriginWebPlatformAPIs({
			url: 'https://origin-a.example/app',
			idbRegistry,
			cacheRegistry,
			lockRegistry,
			sharedWorkerRegistry,
			initialPermissions: { geolocation: 'granted' },
		});
		const b = mod.createOriginWebPlatformAPIs({
			url: 'https://origin-b.example/app',
			idbRegistry,
			cacheRegistry,
			lockRegistry,
			sharedWorkerRegistry,
		});

		assert.equal(a.origin, 'https://origin-a.example');
		assert.equal(b.origin, 'https://origin-b.example');

		// caches isolated
		await a.caches.open('shared-name');
		assert.equal(await a.caches.has('shared-name'), true);
		assert.equal(await b.caches.has('shared-name'), false);

		// cookieStore isolated
		await a.cookieStore.set('k', 'v');
		assert.equal((await a.cookieStore.get('k')).value, 'v');
		assert.equal(await b.cookieStore.get('k'), null);

		// permissions initialized per origin
		assert.equal(
			(await a.permissions.query({ name: 'geolocation' })).state,
			'granted',
		);
		assert.notEqual(
			(await b.permissions.query({ name: 'geolocation' })).state,
			'granted',
		);

		// navigation initialized to origin URL
		assert.equal(a.navigation.currentEntry.url, 'https://origin-a.example/app');
		assert.equal(b.navigation.currentEntry.url, 'https://origin-b.example/app');

		// lock manager scoped per origin
		const locked = await a.locks.request('res', async (lock) => lock.name);
		assert.equal(locked, 'res');
	} finally {
		await cleanup();
	}
});
