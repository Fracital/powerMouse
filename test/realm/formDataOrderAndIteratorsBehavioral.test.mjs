import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w535-beh-'));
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

test('VirtualFormData preserves order on set(), wraps blobs as VirtualFile, and supports iterators', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const fd = new mod.VirtualFormData();
		assert.equal(fd.get('missing'), null);
		assert.equal(fd.has('missing'), false);

		fd.append('a', '1');
		fd.append('b', '2');
		fd.append('a', '3');
		assert.deepEqual(fd.getAll('a'), ['1', '3']);
		assert.equal(fd.get('a'), '1');

		// set() replaces first occurrence in place and drops later duplicates.
		fd.set('a', '10');
		assert.deepEqual(Array.from(fd.entries()), [
			['a', '10'],
			['b', '2'],
		]);
		assert.deepEqual(Array.from(fd.keys()), ['a', 'b']);
		assert.deepEqual(Array.from(fd.values()), ['10', '2']);
		assert.deepEqual(Array.from(fd), [
			['a', '10'],
			['b', '2'],
		]);

		// Appending a VirtualBlob wraps it in VirtualFile with 'blob' or custom name.
		const blob = new mod.VirtualBlob(['hi'], { type: 'text/plain' });
		fd.append('f1', blob);
		fd.append('f2', blob, 'note.txt');
		const f1 = fd.get('f1');
		const f2 = fd.get('f2');
		assert.ok(f1 instanceof mod.VirtualFile);
		assert.equal(f1.name, 'blob');
		assert.equal(f2.name, 'note.txt');

		const ctx = { tag: 'seen' };
		const visited = [];
		fd.forEach(function (val, key, parent) {
			assert.equal(parent, fd);
			visited.push([this.tag, key, typeof val === 'string' ? val : val.name]);
		}, ctx);
		assert.deepEqual(visited, [
			['seen', 'a', '10'],
			['seen', 'b', '2'],
			['seen', 'f1', 'blob'],
			['seen', 'f2', 'note.txt'],
		]);

		fd.delete('a');
		assert.equal(fd.has('a'), false);
		assert.deepEqual(fd.getAll('a'), []);
	} finally {
		await cleanup();
	}
});
