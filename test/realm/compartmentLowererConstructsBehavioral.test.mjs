import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadLowerer() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w377-beh-'));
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

test('lowerCompartmentScript handles functions, classes, async/await, and try/catch', async () => {
	const { mod, cleanup } = await loadLowerer();
	try {
		mod.clearCompartmentLowerCache();
		const samples = [
			'function add(a, b) { return a + b; } add(2, 3);',
			'class Box { constructor(v) { this.v = v; } } new Box(7).v;',
			'async function f() { return await Promise.resolve(9); } f();',
			'try { throw new Error("e"); } catch (err) { err.message; }',
		];
		for (const src of samples) {
			const res = mod.lowerCompartmentScript(src);
			assert.equal(typeof res.code, 'string');
			assert.ok(res.code.length > 0);
		}
		assert.equal(mod.getCompartmentLowerCacheSize(), samples.length);
	} finally {
		await cleanup();
	}
});

test('rewriteTypeofDocumentAll ignores comments and template literal text', async () => {
	const { mod, cleanup } = await loadLowerer();
	try {
		const comment = '// typeof document.all\nvar x = 1;';
		assert.equal(mod.rewriteTypeofDocumentAll(comment), comment);

		const tpl = 'const s = `typeof document.all`;';
		assert.equal(mod.rewriteTypeofDocumentAll(tpl), tpl);

		const live = 'if (typeof document.all === "undefined") {}';
		assert.notEqual(mod.rewriteTypeofDocumentAll(live), live);
	} finally {
		await cleanup();
	}
});
