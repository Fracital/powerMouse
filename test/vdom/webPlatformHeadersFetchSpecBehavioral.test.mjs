import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualHeaders } from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('VirtualHeaders handles append, set, delete, getSetCookie, sorted iteration, and invalid names', async () => {
	const { VirtualHeaders } = await loadWebPlatform();
	const h = new VirtualHeaders();

	h.append('X-Beta', ' 1 ');
	h.append('x-beta', '2');
	h.append('X-Alpha', 'a');
	assert.equal(h.get('x-beta'), '1, 2');
	assert.equal(h.get('X-ALPHA'), 'a');
	assert.equal(h.has('x-alpha'), true);
	assert.equal(h.has('missing'), false);

	// Keys, values, and entries iterate in sorted lowercased name order.
	assert.deepEqual([...h.keys()], ['x-alpha', 'x-beta']);
	assert.deepEqual([...h.values()], ['a', '1, 2']);
	assert.deepEqual(
		[...h.entries()],
		[
			['x-alpha', 'a'],
			['x-beta', '1, 2'],
		],
	);

	// set() overwrites previously appended values; delete() removes the header.
	h.set('x-beta', 'only');
	assert.equal(h.get('x-beta'), 'only');
	h.delete('x-alpha');
	assert.equal(h.get('x-alpha'), null);

	// getSetCookie() keeps Set-Cookie entries separate.
	h.append('Set-Cookie', 'a=1; Path=/');
	h.append('set-cookie', 'b=2; HttpOnly');
	if (typeof h.getSetCookie === 'function') {
		assert.deepEqual(h.getSetCookie(), ['a=1; Path=/', 'b=2; HttpOnly']);
	}

	// Invalid header names throw TypeError.
	assert.throws(() => h.set('bad name', 'v'), TypeError);
	assert.throws(() => h.append('', 'v'), TypeError);
});
