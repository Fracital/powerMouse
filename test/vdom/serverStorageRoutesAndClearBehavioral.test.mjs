import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadStorageModule() {
	const outDir = join(
		tmpdir(),
		`stomp-storage-routes-test-${process.pid}-${Date.now()}`,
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

test('server Storage: registerStorage wires all 20 routes and clearStorageKey scopes deletions', async () => {
	const prevIDB = globalThis.indexedDB;
	const prevCaches = globalThis.caches;
	const prevNavigator = globalThis.navigator;
	const deletedDbs = [];
	const deletedCaches = [];
	const removedDirs = [];
	globalThis.indexedDB = {
		databases: async () => [
			{ name: 'db1@https://app.example' },
			{ name: 'db2@https://other.example' },
			{ name: 'db3@https://app.example^https://top.example' },
		],
		deleteDatabase(name) {
			deletedDbs.push(name);
			const req = { onsuccess: null, onerror: null, onblocked: null };
			queueMicrotask(() => req.onsuccess?.());
			return req;
		},
	};
	globalThis.caches = {
		keys: async () => ['c1@https://app.example', 'c2@https://other.example'],
		delete: async (name) => {
			deletedCaches.push(name);
			return true;
		},
	};
	Object.defineProperty(globalThis, 'navigator', {
		value: {
			storage: {
				getDirectory: async () => ({
					removeEntry: async (name, opts) => {
						removedDirs.push({ name, opts });
					},
				}),
			},
		},
		configurable: true,
	});

	const { mod, cleanup } = await loadStorageModule();
	try {
		const calls = [];
		const makeHost = (label) => ({
			settled: async (origin) => calls.push(`${label}:settled:${origin}`),
			getItem: async (origin, k) => {
				calls.push(`${label}:getItem:${origin}:${k}`);
				return 'val';
			},
			getItemPart: async () => null,
			getUsage: async () => [0, []],
			setItem: async () => {},
			removeItem: async () => {},
			getKeys: async () => [],
			getSmall: async () => [],
			getAll: async () => ({}),
			clear: async () => {},
			drop: async (key) => calls.push(`${label}:drop:${key}`),
			ordered: async () => new Response('ordered', { status: 200 }),
		});
		const hosts = {
			localStorage: makeHost('local'),
			sessionStorage: makeHost('session'),
		};
		const routes = new Map();
		mod.registerStorage({ routes }, hosts, {
			encode: (s) => s,
			decode: (s) => s,
		});
		assert.equal(routes.size, 20);

		const find = (path) => {
			for (const [re, handler] of routes) {
				if (re.test(path)) return handler;
			}
			return null;
		};
		const getHandler = find('/localStorage/getItem');
		assert.ok(getHandler);
		const res = await getHandler(
			new Request('https://proxy.test/localStorage/getItem', {
				method: 'POST',
				body: JSON.stringify(['https://app.example', 'theme']),
			}),
			new URL('https://proxy.test/localStorage/getItem'),
			{},
		);
		assert.equal(res.status, 200);
		assert.equal(await res.json(), 'val');
		assert.deepEqual(calls, [
			'local:settled:https://app.example',
			'local:getItem:https://app.example:theme',
		]);

		const ordHandler = find('/sessionStorage/ordered');
		assert.ok(ordHandler);
		const ordRes = await ordHandler(
			new Request('https://proxy.test/sessionStorage/ordered'),
			new URL('https://proxy.test/sessionStorage/ordered'),
			{},
		);
		assert.equal(await ordRes.text(), 'ordered');

		calls.length = 0;
		await mod.clearStorageKey('https://app.example', hosts);
		assert.deepEqual(calls, [
			'local:drop:https://app.example',
			'session:drop:https://app.example',
		]);
		assert.deepEqual(deletedDbs, ['db1@https://app.example']);
		assert.deepEqual(deletedCaches, ['c1@https://app.example']);
		assert.deepEqual(removedDirs, [
			{
				name: encodeURIComponent('https://app.example'),
				opts: { recursive: true },
			},
		]);
	} finally {
		globalThis.indexedDB = prevIDB;
		globalThis.caches = prevCaches;
		Object.defineProperty(globalThis, 'navigator', {
			value: prevNavigator,
			configurable: true,
		});
		cleanup();
	}
});
