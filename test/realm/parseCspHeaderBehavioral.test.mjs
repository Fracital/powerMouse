import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w448-beh-'));
	const out = path.join(dir, 'env.mjs');
	await build({
		entryPoints: ['src/realm/environment.ts'],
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

test('parseCSPHeader lowercases names, keeps first duplicate, and handles __proto__', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const map = mod.parseCSPHeader(
			"  DEFAULT-SRC 'self'  https://a.example ; ; script-src 'none'; DEFAULT-SRC 'unsafe-inline'; __proto__ evil\tval ",
		);
		assert.equal(Object.getPrototypeOf(map), null);
		assert.deepEqual(map['default-src'], ["'self'", 'https://a.example']);
		assert.deepEqual(map['script-src'], ["'none'"]);
		assert.deepEqual(map['__proto__'], ['evil', 'val']);

		const empty = mod.parseCSPHeader('   ;  ;\t');
		assert.deepEqual(Object.keys(empty), []);
	} finally {
		await cleanup();
	}
});
