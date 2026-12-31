import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w424-beh-'));
	const out = path.join(dir, 'web.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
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

test('VirtualFormData supports append, set order preservation, blob naming, and iteration', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const fd = new mod.VirtualFormData();
		fd.append('k', 'v1');
		fd.append('other', 42);
		fd.append('k', 'v2');
		assert.equal(fd.get('k'), 'v1');
		assert.deepEqual(fd.getAll('k'), ['v1', 'v2']);
		assert.equal(fd.get('missing'), null);
		assert.equal(fd.has('other'), true);

		fd.set('k', 'v3');
		assert.deepEqual(Array.from(fd.entries()), [
			['k', 'v3'],
			['other', '42'],
		]);

		const blob = new mod.VirtualBlob(['hi'], { type: 'text/plain' });
		fd.append('upload', blob);
		const file1 = fd.get('upload');
		assert.ok(file1 instanceof mod.VirtualFile);
		assert.equal(file1.name, 'blob');

		fd.set('upload', blob, 'custom.txt');
		const file2 = fd.get('upload');
		assert.ok(file2 instanceof mod.VirtualFile);
		assert.equal(file2.name, 'custom.txt');

		const keys = Array.from(fd.keys());
		assert.deepEqual(keys, ['k', 'other', 'upload']);
		assert.equal(Array.from(fd.values()).length, 3);

		const seen = [];
		fd.forEach((v, k) => seen.push([k, typeof v]));
		assert.deepEqual(seen, [
			['k', 'string'],
			['other', 'string'],
			['upload', 'object'],
		]);

		fd.delete('other');
		assert.equal(fd.has('other'), false);
		assert.deepEqual(Array.from(fd.keys()), ['k', 'upload']);
	} finally {
		await cleanup();
	}
});
