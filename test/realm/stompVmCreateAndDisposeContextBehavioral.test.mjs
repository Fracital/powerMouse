import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w596-beh-'));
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

test('StompVM createContext strips Object.prototype, is idempotent, and disposeContext is safe', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(() => mod.createContext(null), TypeError);
		assert.throws(() => mod.createContext('bad'), TypeError);

		assert.equal(mod.isContext(null), false);
		assert.equal(mod.isContext({}), false);
		assert.equal(mod.getContextEnvironment({}), undefined);
		mod.disposeContext({}); // safe no-op on unknown object

		const sandbox = { answer: 42 };
		assert.equal(Object.getPrototypeOf(sandbox), Object.prototype);

		const ctx = mod.createContext(sandbox, null);
		assert.equal(ctx, sandbox);
		assert.equal(Object.getPrototypeOf(ctx), null);
		assert.equal(mod.isContext(ctx), true);
		assert.equal(mod.createContext(ctx), ctx);

		const env = mod.getContextEnvironment(ctx);
		assert.ok(env);

		mod.disposeContext(ctx);
		mod.disposeContext(ctx);
		assert.equal(env.disposed, true);
	} finally {
		await cleanup();
	}
});
