import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModule() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-env-proto-'));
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

test('VirtualStorage.snapshot and parseCSPHeader use null-prototype maps', async () => {
	const { mod, cleanup } = await loadModule();
	try {
		const storage = new mod.VirtualStorage();
		storage.setItem('__proto__', 'safe');
		storage.setItem('key', 'val');
		const snap = storage.snapshot();
		assert.equal(Object.getPrototypeOf(snap), null);
		assert.equal(snap['__proto__'], 'safe');
		assert.equal(snap.key, 'val');

		const csp = mod.parseCSPHeader("__proto__ 'none'; default-src 'self'");
		assert.equal(Object.getPrototypeOf(csp), null);
		assert.deepEqual(csp['__proto__'], ["'none'"]);
		assert.deepEqual(csp['default-src'], ["'self'"]);
	} finally {
		await cleanup();
	}
});
