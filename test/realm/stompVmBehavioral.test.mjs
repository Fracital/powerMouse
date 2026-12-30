import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadVm() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w381-beh-'));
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

test('StompVM createContext, isContext, isolation, and disposeContext', async () => {
	const { mod, cleanup } = await loadVm();
	try {
		const ctx = mod.createContext({ a: 2, b: 3 });
		assert.equal(mod.isContext(ctx), true);
		assert.equal(mod.isContext({}), false);
		assert.equal(mod.isContext(null), false);

		const env = mod.getContextEnvironment(ctx);
		assert.ok(env !== null && env !== undefined);

		const res = mod.runInContext('a + b;', ctx);
		assert.equal(res, 5);

		const isolated = mod.runInNewContext('var secret = 42; secret;', {});
		assert.equal(isolated, 42);
		assert.equal('secret' in globalThis, false);

		const script = new mod.Script('a * b;');
		assert.equal(script.runInContext(ctx), 6);

		mod.disposeContext(ctx);
	} finally {
		await cleanup();
	}
});

test('StompVM runInContext rejects non-context objects', async () => {
	const { mod, cleanup } = await loadVm();
	try {
		assert.throws(() => mod.runInContext('1 + 1', {}), TypeError);
	} finally {
		await cleanup();
	}
});
