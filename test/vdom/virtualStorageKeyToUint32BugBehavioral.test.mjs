import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadEnvironment() {
	const outDir = join(
		tmpdir(),
		`stomp-vstorage-key-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'environment.mjs');
	await esbuild.build({
		entryPoints: ['src/realm/environment.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('VirtualStorage.key applies WebIDL unsigned long ToUint32 conversion', async () => {
	const { mod, cleanup } = await loadEnvironment();
	try {
		const store = new mod.VirtualStorage();
		store.setItem('a', '1');
		store.setItem('b', '2');

		assert.equal(store.key(0), 'a');
		assert.equal(store.key(1), 'b');
		assert.equal(store.key(2), null);
		assert.equal(store.key(Number.NaN), 'a');
		assert.equal(store.key(undefined), 'a');
		assert.equal(store.key(4294967296), 'a');
		assert.equal(store.key(4294967297), 'b');
		assert.equal(store.key(-1), null);
		assert.equal(store.key(Number.POSITIVE_INFINITY), 'a');
		assert.equal(store.key(1.9), 'b');
	} finally {
		cleanup();
	}
});
