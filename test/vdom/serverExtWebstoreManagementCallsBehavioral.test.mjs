import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadWebstore() {
	const outDir = join(
		tmpdir(),
		`stomp-ext-webstore-calls-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'webstore.mjs');
	await esbuild.build({
		entryPoints: ['src/server/extensions/webstore.ts'],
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

test('server extensions webstore: storeCall handles management area, unknown area, status, and non-window clients', async () => {
	const prevSelf = globalThis.self;
	const clientsById = new Map([
		[
			'store-win',
			{ id: 'store-win', type: 'window', url: 'https://proxy.test/store' },
		],
		[
			'store-worker',
			{ id: 'store-worker', type: 'worker', url: 'https://proxy.test/store' },
		],
	]);
	globalThis.self = {
		clients: {
			get: async (id) => clientsById.get(id),
		},
	};
	const { mod, cleanup } = await loadWebstore();
	try {
		const idEnabled = 'a'.repeat(32);
		const idDisabled = 'b'.repeat(32);
		const idMissing = 'c'.repeat(32);
		const enabledLoaded = {
			record: {
				id: idEnabled,
				enabled: true,
				source: 'webstore',
				manifest: { name: 'Alpha', version: '1.0' },
			},
			manifest: { name: 'Alpha', version: '1.0' },
			granted: new Set(['tabs']),
			theme: false,
		};
		const disabledLoaded = {
			record: {
				id: idDisabled,
				enabled: false,
				source: 'unpacked',
				manifest: { name: 'Beta', version: '1.0' },
			},
			manifest: { name: 'Beta', version: '1.0' },
			granted: new Set(),
			theme: false,
		};
		const registry = {
			sweepThemes: async () => {},
			list: async () => [{ id: idDisabled }, { id: idEnabled }],
			get: (id) =>
				id === idEnabled
					? enabledLoaded
					: id === idDisabled
						? disabledLoaded
						: undefined,
		};
		const realURL = (routed) =>
			routed.endsWith('/store')
				? 'https://chromewebstore.google.com/detail/xyz'
				: 'https://other.example/';

		// Non-window client rejected with 403
		const nonWin = await mod.storeCall(
			registry,
			'/stomp/d1/',
			'store-worker',
			realURL,
			'management',
			'getAll',
			[],
		);
		assert.equal(nonWin.status, 403);

		// Missing client rejected with 403
		const noClient = await mod.storeCall(
			registry,
			'/stomp/d1/',
			undefined,
			realURL,
			'management',
			'getAll',
			[],
		);
		assert.equal(noClient.status, 403);

		// Unknown area returns StoreError message in body.error
		const badArea = await mod.storeCall(
			registry,
			'/stomp/d1/',
			'store-win',
			realURL,
			'bogusArea',
			'noop',
			[],
		);
		assert.equal(badArea.status, 200);
		assert.equal(badArea.body.error, 'bogusArea is not an area.');

		// management.getAll orders enabled extensions before disabled
		const all = await mod.storeCall(
			registry,
			'/stomp/d1/',
			'store-win',
			realURL,
			'management',
			'getAll',
			[],
		);
		assert.equal(all.status, 200);
		assert.deepEqual(
			all.body.value.map((e) => e.id),
			[idEnabled, idDisabled],
		);

		// management.get returns ExtensionInfo or error for unknown id
		const got = await mod.storeCall(
			registry,
			'/stomp/d1/',
			'store-win',
			realURL,
			'management',
			'get',
			[idEnabled],
		);
		assert.equal(got.body.value.id, idEnabled);

		// webstorePrivate.getExtensionStatus reports installed vs not_installed
		const sEnabled = await mod.storeCall(
			registry,
			'/stomp/d1/',
			'store-win',
			realURL,
			'webstorePrivate',
			'getExtensionStatus',
			[idEnabled, null],
		);
		assert.equal(sEnabled.body.value, 'enabled');
		const sDisabled = await mod.storeCall(
			registry,
			'/stomp/d1/',
			'store-win',
			realURL,
			'webstorePrivate',
			'getExtensionStatus',
			[idDisabled, null],
		);
		assert.equal(sDisabled.body.value, 'disabled');
		const sMissing = await mod.storeCall(
			registry,
			'/stomp/d1/',
			'store-win',
			realURL,
			'webstorePrivate',
			'getExtensionStatus',
			[idMissing, null],
		);
		assert.equal(sMissing.body.value, 'installable');
	} finally {
		cleanup();
		if (prevSelf === undefined) delete globalThis.self;
		else globalThis.self = prevSelf;
	}
});
