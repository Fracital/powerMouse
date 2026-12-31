import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadStorage() {
	const outDir = join(
		tmpdir(),
		`stomp-storage-forget-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'storage.mjs');
	await esbuild.build({
		entryPoints: ['src/server/Storage.ts'],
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

test('server Storage: forgetSiteStorage and clearStorageKey isolate origins and partitions', async () => {
	const prevIDB = globalThis.indexedDB;
	const prevCaches = globalThis.caches;
	const deletedDBs = [];
	const deletedCaches = [];
	const origin = 'https://site.example';
	const other = 'https://other.example';

	globalThis.indexedDB = {
		databases: async () => [
			{ name: `app@${origin}` },
			{ name: `app@${origin}^${other}` },
			{ name: `app@${other}` },
		],
		deleteDatabase: (name) => {
			deletedDBs.push(name);
			const req = { onsuccess: null, onerror: null, onblocked: null };
			queueMicrotask(() => req.onsuccess?.());
			return req;
		},
	};
	globalThis.caches = {
		keys: async () => [`v1@${origin}`, `v1@${origin}^${other}`, `v1@${other}`],
		delete: async (name) => {
			deletedCaches.push(name);
			return true;
		},
	};

	const { mod, cleanup } = await loadStorage();
	try {
		const calls = [];
		const hosts = {
			localStorage: {
				clear: async (o) => {
					calls.push(['ls.clear', o]);
					throw new Error('ignore me');
				},
				drop: async (k) => calls.push(['ls.drop', k]),
			},
			sessionStorage: {
				clear: async (o) => calls.push(['ss.clear', o]),
				drop: async (k) => calls.push(['ss.drop', k]),
			},
		};

		await mod.forgetSiteStorage(origin, hosts);
		assert.deepEqual(calls, [
			['ls.clear', origin],
			['ss.clear', origin],
		]);
		assert.deepEqual(deletedDBs.sort(), [
			`app@${origin}`,
			`app@${origin}^${other}`,
		]);
		assert.deepEqual(deletedCaches.sort(), [
			`v1@${origin}`,
			`v1@${origin}^${other}`,
		]);

		calls.length = 0;
		deletedDBs.length = 0;
		deletedCaches.length = 0;

		await mod.clearStorageKey(origin, hosts);
		assert.deepEqual(calls, [
			['ls.drop', origin],
			['ss.drop', origin],
		]);
		assert.deepEqual(deletedDBs, [`app@${origin}`]);
		assert.deepEqual(deletedCaches, [`v1@${origin}`]);
	} finally {
		cleanup();
		if (prevIDB === undefined) delete globalThis.indexedDB;
		else globalThis.indexedDB = prevIDB;
		if (prevCaches === undefined) delete globalThis.caches;
		else globalThis.caches = prevCaches;
	}
});
