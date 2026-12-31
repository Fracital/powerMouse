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
		`stomp-cs-wm-test-${process.pid}-${Date.now()}`,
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
	const ensure = (name) => {
		if (!buckets.has(name)) buckets.set(name, new Map());
		return buckets.get(name);
	};
	globalThis.caches = {
		open: async (name) => {
			const store = ensure(name);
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

test('server extensions contentScripts: sharedInjection and worldModuleResponse', async () => {
	const fake = installFakeCaches();
	const { mod, cleanup } = await loadContentScripts();
	try {
		const id = 'a'.repeat(32);
		const injRoute = `https://proxy.test/stomp/d1/extcs/${id}/x/xab.js`;
		const injPath = `/extcs/${id}/x/xab.js`;
		const rewriteJS = (src) => `/*rw*/${src}`;

		// Missing ?source -> 404
		const missingSrc = await mod.contentScriptResponse(
			{},
			new Request(`${injRoute}?shared`),
			injPath,
			rewriteJS,
			async () => 'https://site.example',
		);
		assert.equal(missingSrc.status, 404);

		// Seed ?source in the script cache for this extension
		const seedCache = await globalThis.caches.open([...fake.buckets.keys()][0]);
		await seedCache.put(
			mod.injectionSource(injRoute),
			new Response(
				JSON.stringify({
					code: 'window.chrome.runtime.id;',
					url: `chrome-extension://${id}/inj.js`,
				}),
			),
		);

		const sharedRes = await mod.contentScriptResponse(
			{},
			new Request(`${injRoute}?shared`),
			injPath,
			rewriteJS,
			async () => 'https://site.example',
		);
		assert.equal(sharedRes.status, 200);
		const sharedText = await sharedRes.text();
		assert.equal(
			sharedText.includes('function(chrome,browser,$result,$eval)'),
			true,
		);
		assert.equal(sharedText.includes('window.chrome'), false);
		assert.equal(sharedText.includes('/*rw*/chrome.runtime.id;'), true);

		// worldModuleResponse: null origin -> 404
		const modPath = `/extcs/${id}/2/m/lib/util.js`;
		const modUrl = `https://proxy.test/stomp/d1${modPath}`;
		const registry = {
			ready: async () => {},
			get: (extId) =>
				extId === id
					? {
							record: { id, generation: 2, files: ['lib/util.js'] },
						}
					: undefined,
			accessible: (_l, file, origin) =>
				file === 'lib/util.js' && origin === 'https://allowed.example',
			source: async () => 'export const answer = 42;',
		};

		const noOrigin = await mod.contentScriptResponse(
			registry,
			new Request(modUrl),
			modPath,
			rewriteJS,
			async () => null,
		);
		assert.equal(noOrigin.status, 404);

		// Disallowed origin -> 404
		const denied = await mod.contentScriptResponse(
			registry,
			new Request(modUrl),
			modPath,
			rewriteJS,
			async () => 'https://denied.example',
		);
		assert.equal(denied.status, 404);

		// Allowed origin -> 200 worldModule, cached per origin
		const ok = await mod.contentScriptResponse(
			registry,
			new Request(modUrl),
			modPath,
			rewriteJS,
			async () => 'https://allowed.example',
		);
		assert.equal(ok.status, 200);
		const okText = await ok.text();
		assert.equal(okText.includes('answer'), true);

		// Cached hit for allowed origin skips registry
		const cached = await mod.contentScriptResponse(
			{
				ready: async () => {
					throw new Error('should not hit registry');
				},
			},
			new Request(modUrl),
			modPath,
			rewriteJS,
			async () => 'https://allowed.example',
		);
		assert.equal(cached.status, 200);
		assert.equal(await cached.text(), okText);

		// Denied origin still gets 404 even after allowed origin was cached
		const deniedAfter = await mod.contentScriptResponse(
			registry,
			new Request(modUrl),
			modPath,
			rewriteJS,
			async () => 'https://denied.example',
		);
		assert.equal(deniedAfter.status, 404);
	} finally {
		cleanup();
		fake.restore();
	}
});
