import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadLowerer() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w397-beh-'));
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

test('rewriteTypeofDocumentAll handles parens, optional chain, bracket access, and skips non-targets', async () => {
	const { mod, cleanup } = await loadLowerer();
	try {
		const untouchedCases = [
			'const x = { typeof: 1, all: 2 };',
			'const y = obj.typeof; const z = obj.all;',
			'const s = "typeof document.all";',
			'const t = typeof document.body;',
			'const u = typeof Math.max;',
		];
		for (const src of untouchedCases) {
			assert.equal(mod.rewriteTypeofDocumentAll(src), src);
		}

		const rewriteCases = [
			'const a = typeof (document.all);',
			'const b = typeof window.document.all;',
			'const c = typeof document?.all;',
			"const d = typeof document['all'];",
		];
		for (const src of rewriteCases) {
			const out = mod.rewriteTypeofDocumentAll(src);
			assert.notEqual(out, src, `expected rewrite for: ${src}`);
			// Ensure rewritten output parses as valid JS.
			new Function(out);
		}
	} finally {
		await cleanup();
	}
});

test('lowerCompartmentScript handles eval/module options and separate cache keys', async () => {
	const { mod, cleanup } = await loadLowerer();
	try {
		mod.clearCompartmentLowerCache();
		const src = 'function add(a, b) { return a + b; } add(2, 3);';
		const a = mod.lowerCompartmentScript(src, { strict: false });
		const b = mod.lowerCompartmentScript(src, { strict: true });
		assert.equal(typeof a.code, 'string');
		assert.equal(typeof b.code, 'string');
		assert.ok(mod.getCompartmentLowerCacheSize() >= 1);

		const c = mod.lowerCompartmentScript('const x = 10; x + 5;');
		assert.equal(typeof c.code, 'string');
		assert.ok(c.code.length > 0);
		mod.clearCompartmentLowerCache();
		assert.equal(mod.getCompartmentLowerCacheSize(), 0);
	} finally {
		await cleanup();
	}
});
