import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadWp() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w360-beh-'));
	const out = path.join(dir, 'wp.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const wp = await import(pathToFileURL(out).href);
	return {
		wp,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualHeaders normalization, Set-Cookie list, and invalid name/value guards', async () => {
	const { wp, cleanup } = await loadWp();
	try {
		const h = new wp.VirtualHeaders([
			['X-Test', '  one\t'],
			['x-test', 'two'],
			['Set-Cookie', 'a=1'],
			['set-cookie', 'b=2'],
		]);
		assert.equal(h.get('x-test'), 'one, two');
		assert.equal(h.has('X-TEST'), true);
		assert.deepEqual(h.getSetCookie(), ['a=1', 'b=2']);

		h.set('X-Test', 'only');
		assert.equal(h.get('x-test'), 'only');
		h.delete('x-test');
		assert.equal(h.get('x-test'), null);
		assert.equal(h.has('x-test'), false);

		assert.throws(() => h.set('bad name', 'v'), TypeError);
		assert.throws(() => h.set('bad:name', 'v'), TypeError);
		assert.throws(() => h.set('x-ok', 'a\r\nb'), TypeError);
		assert.throws(() => new wp.VirtualHeaders([['only-one']]), TypeError);
	} finally {
		await cleanup();
	}
});

test('VirtualFormData append, set, getAll, delete, and VirtualBlob handling', async () => {
	const { wp, cleanup } = await loadWp();
	try {
		const fd = new wp.VirtualFormData();
		const blob = new wp.VirtualBlob(['abc'], { type: 'text/plain' });

		fd.append('tag', 'a');
		fd.append('tag', 'b');
		fd.append('file', blob, 'hello.txt');

		assert.deepEqual(fd.getAll('tag'), ['a', 'b']);
		assert.equal(fd.get('tag'), 'a');
		assert.equal(fd.has('file'), true);
		const file = fd.get('file');
		assert.equal(file.name, 'hello.txt');
		assert.equal(await file.text(), 'abc');

		fd.set('tag', 'only');
		assert.deepEqual(fd.getAll('tag'), ['only']);
		fd.delete('tag');
		assert.equal(fd.has('tag'), false);
		assert.deepEqual(fd.getAll('tag'), []);
	} finally {
		await cleanup();
	}
});
