import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule(entryPoint, label) {
	const outDir = join(
		tmpdir(),
		`stomp-${label}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, `${label}.mjs`);
	await esbuild.build({
		entryPoints: [entryPoint],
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

test('nativeUtil: formats native function source and distinguishes native getters/setters/names', async () => {
	const { mod, cleanup } = await loadModule(
		'src/inject/nativeUtil.ts',
		'nativeUtil',
	);
	try {
		assert.equal(
			mod.nativeFunction('fetch'),
			Object.toString().replace('Object', 'fetch'),
		);
		assert.equal(mod.isNative(mod.nativeFunction('fetch')), true);
		assert.equal(mod.isNative(mod.nativeFunction('get href')), true);
		assert.equal(mod.isNative(mod.nativeFunction('set href')), true);
		assert.equal(mod.isNative('function fetch() { return 1; }'), false);
		assert.equal(mod.isNative(mod.nativeFunction('bad name')), false);
		assert.equal(mod.isNative(mod.nativeFunction('foo_bar')), false);
		assert.equal(mod.isNative('short'), false);
	} finally {
		cleanup();
	}
});

test('workerBlobs: records, looks up, forgets blobs, sweeps past 256, and checks Blob/File brand', async () => {
	const { mod, cleanup } = await loadModule(
		'src/inject/workerBlobs.ts',
		'workerBlobs',
	);
	try {
		const table = mod.blobTable();
		const blob = new Blob(['worker-code'], { type: 'text/javascript' });
		const url = 'blob:https://proxy.example/w1';

		assert.equal(mod.blobOf(url), undefined);
		mod.recordBlob(url, blob, table);
		assert.equal(mod.blobOf(url), blob);

		// Forgetting removes from both global map and minter table.
		mod.forgetBlob(url);
		assert.equal(mod.blobOf(url), undefined);
		assert.equal(table.has(url), false);
		// Forgetting an unknown URL is a safe no-op.
		mod.forgetBlob('blob:https://proxy.example/missing');

		// Sweep runs at 256 records without dropping live minter entries.
		for (let i = 0; i < 260; i++) {
			mod.recordBlob(`blob:https://proxy.example/b-${i}`, blob, table);
		}
		assert.equal(mod.blobOf('blob:https://proxy.example/b-0'), blob);
		assert.equal(mod.blobOf('blob:https://proxy.example/b-259'), blob);

		// isBlob uses Object.prototype.toString brand check.
		assert.equal(mod.isBlob(blob), true);
		assert.equal(mod.isBlob(new File(['x'], 'a.js')), true);
		assert.equal(mod.isBlob(null), false);
		assert.equal(mod.isBlob('blob:'), false);
		assert.equal(mod.isBlob({}), false);
	} finally {
		cleanup();
	}
});
