import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualRequest } from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('VirtualRequest normalizes standard HTTP methods and preserves custom casing (E190)', async () => {
	const { VirtualRequest } = await loadModules();
	const expected = [
		['get', 'GET'],
		['post', 'POST'],
		['put', 'PUT'],
		['delete', 'DELETE'],
		['head', 'HEAD'],
		['options', 'OPTIONS'],
		['patch', 'patch'],
	];

	for (const [input, out] of expected) {
		const req = new VirtualRequest('https://example.com/item', {
			method: input,
		});
		assert.equal(req.method, out);
	}
});

test('VirtualRequest.clone preserves method, headers, and independent readable body (E192)', async () => {
	const { VirtualRequest } = await loadModules();
	const req = new VirtualRequest('https://example.com/submit', {
		method: 'post',
		headers: { 'X-Token': 'abc123', 'Content-Type': 'text/plain' },
		body: 'hello world',
	});

	const cloned = req.clone();
	assert.notEqual(cloned, req);
	assert.equal(cloned.method, 'POST');
	assert.equal(cloned.url, req.url);
	assert.equal(cloned.headers.get('x-token'), 'abc123');
	assert.equal(req.bodyUsed, false);
	assert.equal(cloned.bodyUsed, false);

	// Mutating headers on clone does not affect original.
	cloned.headers.set('X-Token', 'modified');
	assert.equal(req.headers.get('x-token'), 'abc123');

	// Consuming original leaves clone readable independently.
	assert.equal(await req.text(), 'hello world');
	assert.equal(req.bodyUsed, true);
	assert.equal(cloned.bodyUsed, false);
	assert.equal(await cloned.text(), 'hello world');
	assert.equal(cloned.bodyUsed, true);

	assert.throws(() => req.clone(), TypeError);
});
