import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadIndex() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w392-beh-'));
	const out = path.join(dir, 'index.mjs');
	await build({
		entryPoints: ['src/realm/index.ts'],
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

test('src/realm/index.ts barrel exports working realm APIs', async () => {
	const { mod, cleanup } = await loadIndex();
	try {
		assert.equal(typeof mod.StompRealm, 'function');
		assert.equal(typeof mod.StompVM, 'object');
		assert.equal(typeof mod.BytecodeEngine, 'function');
		assert.equal(typeof mod.compileToBytecode, 'function');
		assert.equal(typeof mod.lowerCompartmentScript, 'function');
		assert.equal(typeof mod.CallableMembrane, 'function');
		assert.equal(typeof mod.RealmEnvironment, 'function');

		const r = new mod.StompRealm({ origin: 'https://barrel.example' });
		assert.equal(r.evaluate('2 + 40;'), 42);
		r.dispose();

		const vmRes = mod.StompVM.runInNewContext('x * 3', { x: 7 });
		assert.equal(vmRes, 21);

		const bc = mod.compileToBytecode('6 * 7;');
		assert.equal(new mod.BytecodeEngine(bc).execute(globalThis), 42);
	} finally {
		await cleanup();
	}
});
