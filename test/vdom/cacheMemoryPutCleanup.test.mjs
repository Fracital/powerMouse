import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = resolve(import.meta.dirname, '../..');

async function loadMemoryCache() {
	const result = await esbuild.build({
		entryPoints: [resolve(root, 'src/server/cache.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return await import(url);
}

test('MemoryCache.put catches cancel rejection and releases lock when body exceeds budget', async () => {
	const { MemoryCache } = await loadMemoryCache();
	const cache = new MemoryCache();
	cache.share(64); // 1.5 MiB budget on non-Firefox
	let cancelCalls = 0;
	const body = new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array(2 * 1024 * 1024));
		},
		cancel() {
			cancelCalls++;
			return Promise.reject(new Error('cancel failed'));
		},
	});
	const response = new Response(null, {
		status: 200,
		headers: { 'cache-control': 'max-age=60' },
	});
	const key = MemoryCache.key(
		'https://example.test',
		false,
		'https://example.test/big.js',
	);

	await cache.put(key, new Headers(), response, body);

	assert.equal(cancelCalls, 1);
	assert.equal(body.locked, false);
	assert.equal(cache.match(key, new Headers()), null);
	cache.clear();
});

test('MemoryCache.put releases lock when stream read fails', async () => {
	const { MemoryCache } = await loadMemoryCache();
	const cache = new MemoryCache();
	const boom = new Error('read failed');
	const body = new ReadableStream({
		pull(controller) {
			controller.error(boom);
		},
	});
	const response = new Response(null, {
		status: 200,
		headers: { 'cache-control': 'max-age=60' },
	});
	const key = MemoryCache.key(
		'https://example.test',
		false,
		'https://example.test/err.js',
	);

	await assert.rejects(
		() => cache.put(key, new Headers(), response, body),
		/read failed/,
	);
	assert.equal(body.locked, false);
	cache.clear();
});

test('MemoryCache.put stores and serves a valid entry under budget', async () => {
	const { MemoryCache } = await loadMemoryCache();
	const cache = new MemoryCache();
	const body = new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode('hello'));
			controller.close();
		},
	});
	const response = new Response(null, {
		status: 200,
		headers: { 'cache-control': 'max-age=60' },
	});
	const key = MemoryCache.key(
		'https://example.test',
		false,
		'https://example.test/ok.js',
	);

	await cache.put(key, new Headers(), response, body);

	assert.equal(body.locked, false);
	const hit = cache.match(key, new Headers());
	assert.ok(hit);
	assert.equal(await hit.text(), 'hello');
	cache.clear();
});
