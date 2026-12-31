import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w597-beh-'));
	const out = path.join(dir, 'vm.mjs');
	await build({
		entryPoints: ['src/realm/StompVM.ts'],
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

test('StompVM runInContext, runInNewContext, runInThisContext, and Script caching', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(() => new mod.Script(123), TypeError);

		const ctx = mod.createContext({ base: 10 });
		assert.equal(mod.runInContext('base + 5', ctx), 15);
		mod.disposeContext(ctx);

		assert.throws(() => mod.runInContext('1 + 1', {}), TypeError);

		const bcVal = mod.runInNewContext(
			'x * 3 + 1',
			{ x: 7 },
			{ executionMode: 'bytecode', filename: 'bc-test.js' },
		);
		assert.equal(bcVal, 22);

		const s1 = new mod.Script('40 + 2', {
			filename: 'cache-me.js',
			executionMode: 'native',
		});
		const s2 = new mod.Script('40 + 2', {
			filename: 'cache-me.js',
			executionMode: 'native',
		});
		assert.equal(s1.cacheHit, false);
		assert.equal(s2.cacheHit, true);
		assert.equal(s1.contentHash, s2.contentHash);

		assert.equal(mod.runInThisContext('6 * 7'), 42);

		assert.equal(mod.StompVM.Script, mod.Script);
		assert.equal(mod.StompVM.createContext, mod.createContext);
		assert.equal(mod.StompVM.isContext, mod.isContext);
		assert.equal(mod.StompVM.getContextEnvironment, mod.getContextEnvironment);
		assert.equal(mod.StompVM.disposeContext, mod.disposeContext);
		assert.equal(mod.StompVM.runInContext, mod.runInContext);
		assert.equal(mod.StompVM.runInNewContext, mod.runInNewContext);
		assert.equal(mod.StompVM.runInThisContext, mod.runInThisContext);
	} finally {
		await cleanup();
	}
});
