import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule(entry, name) {
	const outDir = join(
		tmpdir(),
		`stomp-${name}-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, `${name}.mjs`);
	await esbuild.build({
		entryPoints: [entry],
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

test('server extensions webstore: isStoreURL, managementInfo, and storeCall', async () => {
	const prevSelf = globalThis.self;
	globalThis.self = {
		location: new URL('https://proxy.test/sw.js'),
		clients: {
			get: async (id) => {
				if (id === 'store')
					return { id, type: 'window', url: 'https://proxy.test/s/store' };
				if (id === 'other')
					return { id, type: 'window', url: 'https://proxy.test/s/other' };
				return undefined;
			},
		},
	};
	const { mod, cleanup } = await loadModule(
		'src/server/extensions/webstore.ts',
		'webstore',
	);
	try {
		assert.equal(mod.STORE_HOST, 'chromewebstore.google.com');
		assert.equal(
			mod.isStoreURL('https://chromewebstore.google.com/detail/abc'),
			true,
		);
		assert.equal(
			mod.isStoreURL('http://chromewebstore.google.com/detail/abc'),
			false,
		);
		assert.equal(mod.isStoreURL('https://evil.example/'), false);
		assert.equal(mod.isStoreURL('not-a-url'), false);

		const id = 'a'.repeat(32);
		const info = mod.managementInfo({
			record: {
				id,
				enabled: false,
				policy: true,
				source: 'webstore',
				manifest: { version_name: '1.0-beta', offline_enabled: true },
			},
			manifest: {
				name: 'Test Ext',
				short_name: 'Test',
				description: 'Desc',
				version: '1.0',
				options_page: '/options.html',
				icons: { 48: '48.png', 16: '16.png' },
			},
			granted: new Set([
				'tabs',
				'<all_urls>',
				'storage',
				'https://a.example/*',
			]),
			theme: false,
		});
		assert.equal(info.id, id);
		assert.equal(info.installType, 'admin');
		assert.equal(info.mayDisable, false);
		assert.equal(info.mayEnable, false);
		assert.equal(info.disabledReason, 'unknown');
		assert.equal(info.versionName, '1.0-beta');
		assert.equal(info.offlineEnabled, true);
		assert.equal(info.optionsUrl, `chrome-extension://${id}/options.html`);
		assert.deepEqual(info.permissions, ['storage', 'tabs']);
		assert.deepEqual(info.hostPermissions, [
			'<all_urls>',
			'https://a.example/*',
		]);
		assert.deepEqual(
			info.icons.map((i) => i.size),
			[16, 48],
		);

		const realURL = (routed) =>
			routed.endsWith('/store')
				? 'https://chromewebstore.google.com/detail/abc'
				: 'https://other.example/';
		const registry = {
			sweepThemes: async () => {},
			get: () => undefined,
		};

		const refused = await mod.storeCall(
			registry,
			'/stomp/d1/',
			'other',
			realURL,
			'webstorePrivate',
			'getBrowserLogin',
			[],
		);
		assert.equal(refused.status, 403);

		const login = await mod.storeCall(
			registry,
			'/stomp/d1/',
			'store',
			realURL,
			'webstorePrivate',
			'getBrowserLogin',
			[],
		);
		assert.equal(login.status, 200);
		assert.deepEqual(login.body, { value: { login: '' } });

		const mv2 = await mod.storeCall(
			registry,
			'/stomp/d1/',
			'store',
			realURL,
			'webstorePrivate',
			'getMV2DeprecationStatus',
			[],
		);
		assert.deepEqual(mv2.body, { value: 'hard_disable' });

		const badId = await mod.storeCall(
			registry,
			'/stomp/d1/',
			'store',
			realURL,
			'webstorePrivate',
			'getExtensionStatus',
			['bad'],
		);
		assert.equal(badId.body.error, 'Invalid id');
	} finally {
		globalThis.self = prevSelf;
		cleanup();
	}
});

test('server extensions pipeline: inactive ExtensionPipeline short-circuits', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/extensions/pipeline.ts',
		'pipeline',
	);
	try {
		const pipeline = new mod.ExtensionPipeline({}, '/stomp/d1/');
		assert.equal(pipeline.active, false);
		assert.equal(pipeline.logs, false);
		assert.equal(
			pipeline.request({
				url: 'https://site.example/',
				method: 'GET',
				destination: 'document',
				navigation: true,
				top: true,
				initiator: null,
				site: 'none',
			}),
			null,
		);
	} finally {
		cleanup();
	}
});
