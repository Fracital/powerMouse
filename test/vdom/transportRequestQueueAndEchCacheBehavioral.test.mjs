import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { REQUEST_QUEUE, SEEN_URGENCY, FIRST_IMAGES_URGENCY, queueValue } =
	await loadModule('src/transport/requestQueue.ts');
const { echCache, ECH_KEPT } = await loadModule('src/transport/echCache.ts');

describe('src/transport/requestQueue', () => {
	test('formats queue headers for credentialed/anonymous and image flags', () => {
		assert.equal(REQUEST_QUEUE, '$stomp$queue');
		assert.equal(SEEN_URGENCY, 1);
		assert.equal(FIRST_IMAGES_URGENCY, 2);
		assert.equal(
			queueValue(1, true, 'req-1', 1000, false),
			'1 credentialed req-1 1000',
		);
		assert.equal(
			queueValue(2, false, 'req-2', 2000, true),
			'2 anonymous req-2 2000 image',
		);
	});
});

describe('src/transport/echCache', () => {
	test('returns empty list and tolerates puts safely when indexedDB is unavailable', async () => {
		assert.equal(ECH_KEPT, 1000);
		const cache = echCache();
		assert.equal(cache, echCache());
		assert.deepEqual(await cache.load(), []);

		cache.put({ key: 'expired', ech: null, until: Date.now() - 1000 });
		cache.put({
			key: 'fresh',
			ech: new Uint8Array([1, 2, 3]),
			until: Date.now() + 60_000,
			answer: new ArrayBuffer(4),
		});
		assert.deepEqual(await cache.load(), []);
	});
});
