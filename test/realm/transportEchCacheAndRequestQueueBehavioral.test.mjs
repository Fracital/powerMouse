import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { ECH_KEPT, echCache, withEchCache } from './src/transport/echCache.ts';
				export {
					REQUEST_QUEUE,
					queueValue,
					SEEN_URGENCY,
					FIRST_IMAGES_URGENCY,
				} from './src/transport/requestQueue.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('requestQueue exports constants and formats queueValue cleanly', async () => {
	const { REQUEST_QUEUE, queueValue, SEEN_URGENCY, FIRST_IMAGES_URGENCY } =
		await loadModules();

	assert.equal(REQUEST_QUEUE, '$stomp$queue');
	assert.equal(SEEN_URGENCY, 1);
	assert.equal(FIRST_IMAGES_URGENCY, 2);
	assert.equal(
		queueValue(3, true, 'req-1', 1700000000000, false),
		'3 credentialed req-1 1700000000000',
	);
	assert.equal(
		queueValue(1, false, 'img-9', 1700000000123, true),
		'1 anonymous img-9 1700000000123 image',
	);
});

test('echCache and withEchCache handle missing indexedDB, ech_dns, and explicit ech_cache', async () => {
	const { ECH_KEPT, echCache, withEchCache } = await loadModules();

	assert.equal(ECH_KEPT, 1000);
	const cache = echCache();
	assert.equal(typeof cache.load, 'function');
	assert.equal(typeof cache.put, 'function');
	assert.equal(cache, echCache());

	// Without indexedDB, load returns [] and withEchCache returns options unchanged
	assert.deepEqual(await cache.load(), []);
	const noDns = [{ foo: 1 }];
	assert.equal(withEchCache(noDns), noDns);
	const ownCache = { load: async () => [], put() {} };
	const withOwn = [{ ech_dns: 'https://dns.example', ech_cache: ownCache }];
	assert.equal(withEchCache(withOwn), withOwn);
	const dnsOnly = [{ ech_dns: 'https://dns.example' }];
	assert.equal(withEchCache(dnsOnly), dnsOnly);

	// With indexedDB present, withEchCache attaches echCache to a cloned options tuple
	const prevIdb = globalThis.indexedDB;
	globalThis.indexedDB = {};
	try {
		const updated = withEchCache(dnsOnly);
		assert.notEqual(updated, dnsOnly);
		assert.equal(updated[0].ech_dns, 'https://dns.example');
		assert.equal(updated[0].ech_cache, cache);
	} finally {
		globalThis.indexedDB = prevIdb;
	}
});
