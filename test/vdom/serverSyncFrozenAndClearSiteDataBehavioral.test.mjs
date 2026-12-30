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

test('server syncFrozen: knowSyncFrozen, learnSyncFrozen, syncSeed', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/syncFrozen.ts',
		'syncFrozen',
	);
	try {
		assert.equal(mod.syncFrozen(), undefined);
		assert.equal(
			await mod.syncSeed(
				new URL('https://app.example/'),
				'https://app.example',
				false,
				{ get: async () => [] },
				undefined,
			),
			undefined,
		);

		const remembered = [];
		mod.knowSyncFrozen(
			undefined,
			async () => true,
			(v) => remembered.push(v),
		);
		await mod.learnSyncFrozen();
		assert.equal(mod.syncFrozen(), true);
		assert.deepEqual(remembered, [true]);

		let seenCtx;
		const seed = await mod.syncSeed(
			new URL('https://frame.other.example/doc'),
			'https://top.site.example',
			true,
			{
				get: async (_href, ctx) => {
					seenCtx = ctx;
					return [{ name: 'sid', value: '123' }];
				},
			},
			{
				localStorage: { getAll: async () => ({ a: '1' }) },
				sessionStorage: { getAll: async () => ({ b: '2' }) },
			},
		);
		assert.equal(seenCtx.site, 'cross-site');
		assert.equal(seenCtx.partitionKey, 'https://site.example');
		assert.deepEqual(seed.cookies, [{ name: 'sid', value: '123' }]);
		assert.deepEqual(seed.local, { a: '1' });
		assert.deepEqual(seed.session, { b: '2' });
	} finally {
		cleanup();
	}
});

test('server clearSiteData: siteDataTypes, clearSiteData, legacyFileSystemCleared', async () => {
	const prevClients = globalThis.clients;
	const { mod, cleanup } = await loadModule(
		'src/server/clearSiteData.ts',
		'clearSiteData',
	);
	globalThis.clients = {
		matchAll: async () => [
			{
				postMessage(msg) {
					const payload = Object.values(msg)[0];
					if (payload && typeof payload.id === 'string') {
						mod.legacyFileSystemCleared(payload.id);
					}
				},
			},
		],
	};
	try {
		assert.deepEqual(
			[...mod.siteDataTypes('"cookies", storage, "cache", "bad"quote"')],
			['cookies', 'cache'],
		);
		assert.equal(mod.siteDataTypes(null).size, 0);

		const cleared = [];
		const cookies = {
			clearSite: async (url, partitionKey) => {
				cleared.push({ url: url.href, partitionKey });
			},
		};
		const suffix = (host) => {
			const parts = host.split('.');
			return parts.length >= 2 ? parts.slice(-1).join('.') : null;
		};
		await mod.clearSiteData(
			new Set(['cookies', 'storage']),
			new URL('https://app.example/logout'),
			'',
			undefined,
			cookies,
			undefined,
			suffix,
		);
		assert.equal(cleared.length, 1);
		assert.equal(cleared[0].url, 'https://app.example/logout');
	} finally {
		globalThis.clients = prevClients;
		cleanup();
	}
});
