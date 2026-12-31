import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w440-beh-'));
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

test('StompVM manages context lifecycle, isolation, and Script execution', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const raw = { seed: 10 };
		assert.equal(mod.isContext(raw), false);
		assert.equal(mod.isContext(null), false);

		const ctx = mod.createContext(raw);
		assert.equal(ctx, raw);
		assert.equal(mod.isContext(ctx), true);
		assert.ok(mod.getContextEnvironment(ctx) !== undefined);

		const script = new mod.Script(
			'seed += 5; var doubled = seed * 2; doubled;',
		);
		assert.equal(script.runInContext(ctx), 30);
		assert.equal(ctx.seed, 15);
		assert.equal(ctx.doubled, 30);

		const res = mod.runInNewContext('a + b', { a: 7, b: 8 });
		assert.equal(res, 15);

		const res2 = mod.runInContext('seed + 1', ctx);
		assert.equal(res2, 16);

		assert.equal(mod.StompVM.isContext(ctx), true);
		assert.equal(mod.runInThisContext('6 * 7'), 42);

		mod.disposeContext(ctx);
		mod.disposeContext(ctx);
		assert.throws(() => script.runInContext(ctx));
	} finally {
		await cleanup();
	}
});
