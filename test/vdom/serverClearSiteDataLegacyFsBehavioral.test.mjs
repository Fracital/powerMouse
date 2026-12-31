import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadClearSiteData() {
	const outDir = join(
		tmpdir(),
		`stomp-clear-site-data-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'clearSiteData.mjs');
	await esbuild.build({
		entryPoints: ['src/server/clearSiteData.ts'],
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

test('server clearSiteData: cookies/storage dispatch and legacyFileSystemCleared handshake', async () => {
	const prevClients = globalThis.clients;
	const prevIDB = globalThis.indexedDB;
	const prevCaches = globalThis.caches;
	const { mod, cleanup } = await loadClearSiteData();
	try {
		const url = new URL('https://sub.site.example/page');
		const suffix = (host) => {
			const parts = host.split('.');
			return parts.length >= 1 ? parts[parts.length - 1] : null;
		};
		const events = [];
		const cookies = {
			clearSite: async (u, pk) => {
				events.push(['cookies', u.href, pk]);
			},
		};
		const storage = {
			localStorage: {
				drop: async (k) => {
					events.push(['ls.drop', k]);
				},
			},
			sessionStorage: {
				drop: async (k) => {
					events.push(['ss.drop', k]);
				},
			},
		};

		globalThis.indexedDB = { databases: async () => [] };
		globalThis.caches = { keys: async () => [] };

		// Cookies only
		await mod.clearSiteData(
			new Set(['cookies']),
			url,
			'',
			'https://site.example',
			cookies,
			storage,
			suffix,
		);
		assert.deepEqual(events, [['cookies', url.href, 'https://site.example']]);

		// Storage with window answering LEGACY_FS_CLEAR immediately
		events.length = 0;
		const posted = [];
		globalThis.clients = {
			matchAll: async () => [
				{
					postMessage: (msg) => {
						posted.push(msg);
						const clearMsg = Object.values(msg)[0];
						queueMicrotask(() => mod.legacyFileSystemCleared(clearMsg.id));
					},
				},
			],
		};

		await mod.clearSiteData(
			new Set(['storage']),
			url,
			'^https://top.example',
			undefined,
			cookies,
			storage,
			suffix,
		);
		assert.deepEqual(events, [
			['ls.drop', 'https://sub.site.example^https://top.example'],
			['ss.drop', 'https://sub.site.example^https://top.example'],
		]);
		assert.equal(posted.length, 1);

		// When all window.postMessage throw, resolves immediately without hanging
		globalThis.clients = {
			matchAll: async () => [
				{
					postMessage: () => {
						throw new Error('gone');
					},
				},
			],
		};
		await mod.clearSiteData(
			new Set(['*']),
			url,
			'',
			undefined,
			cookies,
			storage,
			suffix,
		);

		assert.doesNotThrow(() => mod.legacyFileSystemCleared(123));
		assert.doesNotThrow(() => mod.legacyFileSystemCleared('unknown-id'));
	} finally {
		cleanup();
		if (prevClients === undefined) delete globalThis.clients;
		else globalThis.clients = prevClients;
		if (prevIDB === undefined) delete globalThis.indexedDB;
		else globalThis.indexedDB = prevIDB;
		if (prevCaches === undefined) delete globalThis.caches;
		else globalThis.caches = prevCaches;
	}
});
