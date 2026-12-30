import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule() {
	const result = await build({
		entryPoints: ['src/server/cache.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('cache byteRange returns null instead of throwing on consumed or locked response', async () => {
	const { byteRange } = await loadModule();

	const consumed = new Response('hello world', { status: 200 });
	await consumed.text();
	assert.equal(await byteRange(consumed, 'bytes=0-4'), null);

	const locked = new Response('hello world', { status: 200 });
	const reader = locked.body.getReader();
	try {
		assert.equal(await byteRange(locked, 'bytes=0-4'), null);
	} finally {
		reader.releaseLock();
	}

	const fresh = new Response('hello world', { status: 200 });
	const partial = await byteRange(fresh, 'bytes=0-4');
	assert.ok(partial);
	assert.equal(partial.status, 206);
	assert.equal(await partial.text(), 'hello');
});
