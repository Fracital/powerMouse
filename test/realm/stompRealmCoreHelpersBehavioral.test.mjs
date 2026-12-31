import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w438-beh-'));
	const out = path.join(dir, 'realm.mjs');
	await build({
		entryPoints: ['src/realm/StompRealm.ts'],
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

test('StompRealm helpers normalize rewriter results, hash content, and detect node:vm', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.deepEqual(mod.normalizeRewriterResult('let x = 1;'), {
			code: 'let x = 1;',
		});
		const objRes = { code: 'let y = 2;', filename: 'a.js' };
		assert.deepEqual(mod.normalizeRewriterResult(objRes), objRes);

		const h1 = mod.hashContent('alpha');
		const h2 = mod.hashContent('alpha');
		const h3 = mod.hashContent('beta');
		assert.equal(typeof h1, 'string');
		assert.ok(h1.length > 0);
		assert.equal(h1, h2);
		assert.notEqual(h1, h3);

		const vmMod = mod.tryGetNodeVM();
		assert.ok(vmMod !== null);
		assert.equal(typeof vmMod.createContext, 'function');

		const globalObj = {};
		const sanitize = (s) => s.replace(/secret/g, '[redacted]');
		mod.registerCompartmentStackSanitizer(globalObj, sanitize);
		const reg = globalThis[Symbol.for('stomp.compartment.stackSanitizers')];
		assert.equal(reg.get(globalObj), sanitize);
	} finally {
		await cleanup();
	}
});
