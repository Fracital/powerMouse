import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadLowerer() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w376-beh-'));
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

test('compartmentLowerer lowers scripts, manages cache size, and clears cache', async () => {
	const { mod, cleanup } = await loadLowerer();
	try {
		mod.clearCompartmentLowerCache();
		assert.equal(mod.getCompartmentLowerCacheSize(), 0);

		const lowered = mod.lowerCompartmentScript('var x = 1 + 2; x;');
		assert.equal(typeof lowered.code, 'string');
		assert.ok(lowered.code.length > 0);
		assert.equal(mod.getCompartmentLowerCacheSize(), 1);

		// repeated call hits cache without growing size
		const loweredAgain = mod.lowerCompartmentScript('var x = 1 + 2; x;');
		assert.equal(loweredAgain.code, lowered.code);
		assert.equal(mod.getCompartmentLowerCacheSize(), 1);

		mod.clearCompartmentLowerCache();
		assert.equal(mod.getCompartmentLowerCacheSize(), 0);
	} finally {
		await cleanup();
	}
});

test('rewriteTypeofDocumentAll rewrites typeof document.all safely', async () => {
	const { mod, cleanup } = await loadLowerer();
	try {
		const untouched = 'const s = "typeof document.all";';
		assert.equal(mod.rewriteTypeofDocumentAll(untouched), untouched);

		const rewritten = mod.rewriteTypeofDocumentAll(
			'var t = typeof document.all;',
		);
		assert.equal(typeof rewritten, 'string');
		assert.notEqual(rewritten, 'var t = typeof document.all;');
	} finally {
		await cleanup();
	}
});
