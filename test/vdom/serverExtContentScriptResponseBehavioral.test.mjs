import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadContentScripts() {
	const outDir = join(
		tmpdir(),
		`stomp-cs-resp-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'contentScripts.mjs');
	await esbuild.build({
		entryPoints: ['src/server/extensions/contentScripts.ts'],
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

function installFakeCaches() {
	const prev = globalThis.caches;
	const buckets = new Map();
	const getBucket = (name) => {
		if (!buckets.has(name)) buckets.set(name, new Map());
		return buckets.get(name);
	};
	globalThis.caches = {
		open: async (name) => {
			const store = getBucket(name);
			return {
				match: async (url) => store.get(url)?.clone(),
				put: async (url, res) => {
					store.set(url, res);
				},
			};
		},
	};
	return {
		buckets,
		restore: () => {
			if (prev === undefined) delete globalThis.caches;
			else globalThis.caches = prev;
		},
	};
}

test('server extensions contentScripts: contentScriptResponse caching, worlds, shared, and errors', async () => {
	const fakeCaches = installFakeCaches();
	const { mod, cleanup } = await loadContentScripts();
	try {
		const id = 'a'.repeat(32);
		const origin = async () => 'https://site.example';
		const rewriteCalls = [];
		const rewriteJS = (src, url) => {
			rewriteCalls.push({ src, url });
			return `/*rw*/${src}`;
		};

		const loaded = {
			record: { id, generation: 2, enabled: true },
			manifest: { name: 'Demo' },
		};
		const isolatedEntry = {
			key: 'm0',
			world: 'ISOLATED',
			js: ['a.js', 'b.js'],
		};
		const mainEntry = { key: 'm1', world: 'MAIN', js: ['main.js'] };
		const registry = {
			ready: async () => {},
			get: (extId) => (extId === id ? loaded : undefined),
			entriesOf: () => [isolatedEntry, mainEntry],
			source: async (_l, file) =>
				file === 'a.js'
					? 'window.chrome.runtime.id;'
					: file === 'b.js'
						? 'var b = 2;'
						: 'window.chrome.x;',
		};

		// Invalid owner route -> 404
		const bad = await mod.contentScriptResponse(
			registry,
			new Request('https://proxy.test/stomp/d1/extcs/bad'),
			'bad',
			rewriteJS,
			origin,
		);
		assert.equal(bad.status, 404);

		// Missing entry -> 404
		const missing = await mod.contentScriptResponse(
			registry,
			new Request(`https://proxy.test/stomp/d1/extcs/${id}/2/m99.js`),
			`/extcs/${id}/2/m99.js`,
			rewriteJS,
			origin,
		);
		assert.equal(missing.status, 404);
		assert.equal(await missing.text(), '/* no such content script */');

		// ISOLATED entry (non-shared) -> worldDefinition, skips rewriteJS, cached for current generation
		const isoUrl = `https://proxy.test/stomp/d1/extcs/${id}/2/m0.js`;
		const iso = await mod.contentScriptResponse(
			registry,
			new Request(isoUrl),
			`/extcs/${id}/2/m0.js`,
			rewriteJS,
			origin,
		);
		assert.equal(iso.status, 200);
		assert.equal(rewriteCalls.length, 0);
		const isoText = await iso.text();
		assert.equal(isoText.includes('self.__extensionRuntime?.define('), true);
		assert.equal(isoText.includes('/a.js'), true);

		// Second request hits cache
		const cached = await mod.contentScriptResponse(
			{
				ready: async () => {
					throw new Error('should not hit registry');
				},
			},
			new Request(isoUrl),
			`/extcs/${id}/2/m0.js`,
			rewriteJS,
			origin,
		);
		assert.equal(cached.status, 200);
		assert.equal(await cached.text(), isoText);

		// Stale generation is served but not cached
		const staleUrl = `https://proxy.test/stomp/d1/extcs/${id}/1/m0.js`;
		const stale = await mod.contentScriptResponse(
			registry,
			new Request(staleUrl),
			`/extcs/${id}/1/m0.js`,
			rewriteJS,
			origin,
		);
		assert.equal(stale.status, 200);
		for (const bucket of fakeCaches.buckets.values())
			assert.equal(bucket.has(staleUrl), false);

		// ISOLATED with ?shared -> runs isolatedSource then rewriteJS
		const sharedUrl = `https://proxy.test/stomp/d1/extcs/${id}/2/m0.js?shared`;
		const sharedRes = await mod.contentScriptResponse(
			registry,
			new Request(sharedUrl),
			`/extcs/${id}/2/m0.js`,
			rewriteJS,
			origin,
		);
		assert.equal(sharedRes.status, 200);
		assert.equal(rewriteCalls.length, 1);
		assert.equal(rewriteCalls[0].src.includes('window.chrome'), false);
		assert.equal(
			(await sharedRes.text()).includes('function(chrome,browser)'),
			true,
		);

		// MAIN entry -> does NOT run isolatedSource, wraps without chrome param
		const mainUrl = `https://proxy.test/stomp/d1/extcs/${id}/2/m1.js`;
		const mainRes = await mod.contentScriptResponse(
			registry,
			new Request(mainUrl),
			`/extcs/${id}/2/m1.js`,
			rewriteJS,
			origin,
		);
		assert.equal(mainRes.status, 200);
		assert.equal(rewriteCalls.length, 2);
		assert.equal(rewriteCalls[1].src, 'window.chrome.x;');
		assert.equal((await mainRes.text()).includes('function(){'), true);

		// rewriteJS throw -> SyntaxError body inside definition
		const errRes = await mod.contentScriptResponse(
			registry,
			new Request(`https://proxy.test/stomp/d1/extcs/${id}/9/m1.js`),
			`/extcs/${id}/9/m1.js`,
			() => {
				throw new Error('boom');
			},
			origin,
		);
		assert.equal(errRes.status, 200);
		assert.equal(
			(await errRes.text()).includes('throw new SyntaxError('),
			true,
		);
	} finally {
		cleanup();
		fakeCaches.restore();
	}
});
