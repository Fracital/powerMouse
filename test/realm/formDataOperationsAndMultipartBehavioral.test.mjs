import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w489-beh-'));
	const out = path.join(dir, 'wp.mjs');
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

test('VirtualFormData manages entries, set replacement order, iterators, and multipart escaping', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const fd = new mod.VirtualFormData();
		assert.equal(fd.get('missing'), null);
		assert.equal(fd.has('missing'), false);

		fd.append('a', '1');
		fd.append('b', '2');
		fd.append('a', '3');
		assert.equal(fd.get('a'), '1');
		assert.deepEqual(fd.getAll('a'), ['1', '3']);

		fd.set('a', 'replaced');
		assert.deepEqual(
			[...fd.entries()],
			[
				['a', 'replaced'],
				['b', '2'],
			],
		);

		const blob = new mod.VirtualBlob(['hi'], { type: 'text/plain' });
		fd.append('file"x\r\n', blob, 'note"1.txt');
		const fileVal = fd.get('file"x\r\n');
		assert.ok(fileVal instanceof mod.VirtualFile);
		assert.equal(fileVal.name, 'note"1.txt');

		const seen = [];
		const ctx = { tag: 'T' };
		fd.forEach(function (v, k, parent) {
			assert.equal(parent, fd);
			seen.push(`${this.tag}:${k}`);
		}, ctx);
		assert.deepEqual(seen, ['T:a', 'T:b', 'T:file"x\r\n']);
		assert.deepEqual([...fd.keys()], ['a', 'b', 'file"x\r\n']);
		assert.equal([...fd.values()].length, 3);
		assert.equal([...fd].length, 3);

		const res = new mod.VirtualResponse(fd);
		const body = await res.text();
		assert.ok(body.includes('name="file%22x%0D%0A"'));
		assert.ok(body.includes('filename="note%221.txt"'));

		fd.delete('b');
		assert.equal(fd.has('b'), false);
		assert.deepEqual([...fd.keys()], ['a', 'file"x\r\n']);
	} finally {
		await cleanup();
	}
});
