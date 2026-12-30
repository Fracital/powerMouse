import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				VirtualHeaders,
				VirtualFormData,
				VirtualFile,
			} from './src/realm/mdnWebPlatform.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/realm/mdnWebPlatform.ts VirtualHeaders and VirtualFormData behavioral', () => {
	test('VirtualHeaders normalizes names, handles set-cookie separately, iterates sorted, and validates init', async () => {
		const { VirtualHeaders } = await loadWebPlatform();

		assert.throws(() => new VirtualHeaders(null), TypeError);
		assert.throws(
			() => new VirtualHeaders([['only-name']]),
			/must contain \[name, value\] pairs/,
		);

		const h = new VirtualHeaders({
			'X-Test': 'one',
			'Set-Cookie': 'a=1',
		});
		h.append('x-test', 'two');
		h.append('set-cookie', 'b=2');
		h.append('Accept', 'application/json');

		assert.equal(h.get('X-TEST'), 'one, two');
		assert.equal(h.get('set-cookie'), 'a=1, b=2');
		assert.deepEqual(h.getSetCookie(), ['a=1', 'b=2']);
		assert.equal(h.has('accept'), true);
		assert.deepEqual(
			[...h.keys()],
			['accept', 'set-cookie', 'set-cookie', 'x-test'],
		);

		const copied = new VirtualHeaders(h);
		assert.deepEqual(copied.getSetCookie(), ['a=1', 'b=2']);

		h.set('set-cookie', 'c=3');
		assert.deepEqual(h.getSetCookie(), ['c=3']);
		h.delete('set-cookie');
		assert.equal(h.has('set-cookie'), false);
		assert.equal(h.get('set-cookie'), null);

		const visited = [];
		const ctx = { tag: 'ok' };
		h.forEach(function (val, key) {
			visited.push(`${this.tag}:${key}=${val}`);
		}, ctx);
		assert.deepEqual(visited, [
			'ok:accept=application/json',
			'ok:x-test=one, two',
		]);
	});

	test('VirtualFormData supports append, set, get, getAll, has, delete, and VirtualFile entries', async () => {
		const { VirtualFormData, VirtualFile } = await loadWebPlatform();
		const fd = new VirtualFormData();
		const file = new VirtualFile(['bytes'], 'doc.txt', { type: 'text/plain' });

		fd.append('k', 'v1');
		fd.append('k', 'v2');
		fd.append('f', file);
		assert.equal(fd.get('k'), 'v1');
		assert.deepEqual(fd.getAll('k'), ['v1', 'v2']);
		assert.equal(fd.get('f'), file);
		assert.equal(fd.has('missing'), false);

		fd.set('k', 'only');
		assert.deepEqual(fd.getAll('k'), ['only']);
		fd.delete('k');
		assert.equal(fd.has('k'), false);
		assert.deepEqual([...fd.entries()], [['f', file]]);
	});
});
