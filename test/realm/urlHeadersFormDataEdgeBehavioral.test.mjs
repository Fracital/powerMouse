import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadWebPlatform() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-wp-url-beh-'));
	const wpOut = path.join(dir, 'wp.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: wpOut,
		logLevel: 'silent',
	});
	const wp = await import(pathToFileURL(wpOut).href);
	return { wp, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('VirtualURLSearchParams duplicate keys, sort, delete/has with value, and encoding', async () => {
	const { wp, cleanup } = await loadWebPlatform();
	try {
		const p = new wp.VirtualURLSearchParams([
			['z', '1'],
			['a', 'two words'],
			['a', 'second'],
			['+k', '100%'],
		]);
		assert.equal(p.size, 4);
		assert.equal(p.has('a', 'two words'), true);
		assert.equal(p.has('a', 'missing'), false);
		p.delete('a', 'two words');
		assert.deepEqual(p.getAll('a'), ['second']);
		p.sort();
		assert.deepEqual(Array.from(p.keys()), ['+k', 'a', 'z']);
		assert.equal(p.get('+k'), '100%');
		assert.equal(p.toString(), '%2Bk=100%25&a=second&z=1');
	} finally {
		await cleanup();
	}
});

test('VirtualHeaders construction from tuples/record/Headers and duplicate keys', async () => {
	const { wp, cleanup } = await loadWebPlatform();
	try {
		const fromTuples = new wp.VirtualHeaders([
			['Content-Type', 'text/plain'],
			['X-Dup', '1'],
			['x-dup', '2'],
		]);
		assert.equal(fromTuples.get('content-type'), 'text/plain');
		assert.equal(fromTuples.get('X-DUP'), '1, 2');

		const cloned = new wp.VirtualHeaders(fromTuples);
		cloned.set('x-dup', '3');
		assert.equal(cloned.get('x-dup'), '3');
		assert.equal(fromTuples.get('x-dup'), '1, 2');

		const fromRecord = new wp.VirtualHeaders({
			Accept: 'application/json',
			'Set-Cookie': 'sid=abc',
		});
		assert.equal(fromRecord.get('accept'), 'application/json');
		assert.deepEqual(fromRecord.getSetCookie(), ['sid=abc']);

		assert.throws(() => new wp.VirtualHeaders({ 'bad\tname': '1' }), TypeError);
	} finally {
		await cleanup();
	}
});

test('VirtualFormData wraps Blob as File and preserves entry order', async () => {
	const { wp, cleanup } = await loadWebPlatform();
	try {
		const fd = new wp.VirtualFormData();
		const blob = new wp.VirtualBlob(['abc'], { type: 'text/plain' });
		fd.append('file', blob, 'note.txt');
		fd.append('note', 'hello');
		const got = fd.get('file');
		assert.equal(got instanceof wp.VirtualFile, true);
		assert.equal(got.name, 'note.txt');
		assert.equal(await got.text(), 'abc');
		assert.deepEqual(
			Array.from(fd.entries(), ([k, v]) => [
				k,
				typeof v === 'string' ? v : v.name,
			]),
			[
				['file', 'note.txt'],
				['note', 'hello'],
			],
		);
	} finally {
		await cleanup();
	}
});
