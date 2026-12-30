import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModule() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-env-bounds-'));
	const outfile = path.join(dir, 'mod.mjs');
	await build({
		entryPoints: ['src/realm/environment.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(outfile).href);
	return { mod, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('VirtualStorage.key, RealmEnvironment timers, and CSP checker guard bounds and prototype keys', async () => {
	const { mod, cleanup } = await loadModule();
	try {
		const storage = new mod.VirtualStorage();
		storage.setItem('a', '1');
		assert.equal(storage.key(NaN), null);
		assert.equal(storage.key(-1), null);
		assert.equal(storage.key(0.9), 'a');
		assert.equal(storage.key(Infinity), null);

		const env = new mod.RealmEnvironment({
			url: 'https://example.com/',
			csp: { directives: {} },
		});
		try {
			// Prototype property name must not be treated as a CSP directive array
			assert.equal(
				env.checkCSP({
					directive: 'toString',
					url: 'https://example.com/script.js',
				}),
				true,
			);

			// Overflowing timeout delay must clamp to 0x7fffffff instead of firing immediately
			let fired = false;
			const id = env.setTimeout(() => {
				fired = true;
			}, 1e15);
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(fired, false);
			env.clearTimeout(id);
		} finally {
			env.dispose();
		}
	} finally {
		await cleanup();
	}
});
