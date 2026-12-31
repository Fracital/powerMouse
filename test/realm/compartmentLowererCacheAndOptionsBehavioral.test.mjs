import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w556-beh-'));
	const out = path.join(dir, 'lowerer.mjs');
	await build({
		entryPoints: ['src/realm/compartmentLowerer.ts'],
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

test('compartmentLowerer cache tracks entries, isolates allowSloppy keys, and hydrates safely', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		await mod.hydratePersistentLowerCache();
		mod.clearCompartmentLowerCache();
		assert.equal(mod.getCompartmentLowerCacheSize(), 0);

		const src = 'var a = 1; a + 2;';
		const rNull = mod.lowerCompartmentScript(src, null);
		assert.equal(mod.getCompartmentLowerCacheSize(), 1);

		const rStrict = mod.lowerCompartmentScript(src, { allowSloppy: false });
		assert.equal(rStrict, rNull);
		assert.equal(mod.getCompartmentLowerCacheSize(), 1);

		// allowSloppy: true uses a distinct cache key.
		const rSloppy = mod.lowerCompartmentScript(src, { allowSloppy: true });
		assert.equal(mod.getCompartmentLowerCacheSize(), 2);
		assert.notEqual(rSloppy, rStrict);

		// Repeating strict moves it to MRU and returns the same cached object.
		assert.equal(
			mod.lowerCompartmentScript(src, { allowSloppy: false }),
			rStrict,
		);
		assert.equal(mod.getCompartmentLowerCacheSize(), 2);

		mod.clearCompartmentLowerCache();
		assert.equal(mod.getCompartmentLowerCacheSize(), 0);

		// Second script caches cleanly after clear.
		mod.lowerCompartmentScript('var b = 3; b;');
		assert.equal(mod.getCompartmentLowerCacheSize(), 1);
	} finally {
		await cleanup();
	}
});
