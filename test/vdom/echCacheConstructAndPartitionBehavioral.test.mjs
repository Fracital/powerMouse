import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule(entryPoint) {
	const result = await build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('echCache returns options unchanged without ech_dns or indexedDB and loads empty safely', async () => {
	const { ECH_KEPT, echCache, withEchCache } = await loadModule(
		'src/transport/echCache.ts',
	);

	assert.equal(ECH_KEPT, 1000);
	const noDns = [{ wisp: 'wss://relay.example/wisp/' }];
	assert.equal(withEchCache(noDns), noDns);

	const withExisting = [{ ech_dns: 'https://dns.example/', ech_cache: null }];
	assert.equal(withEchCache(withExisting), withExisting);

	// In Node (no indexedDB) load() returns [] and put() drops expired entries safely
	const cache = echCache();
	assert.deepEqual(await cache.load(), []);
	cache.put({ key: 'expired', ech: null, until: Date.now() - 1000 });
	cache.put({
		key: 'fresh',
		ech: new Uint8Array([1, 2, 3]),
		until: Date.now() + 60_000,
	});
});

test('transport construct resolves http3 module URLs and names transport modules cleanly', async () => {
	const { resolveHttp3, transportName } = await loadModule(
		'src/transport/construct.ts',
	);

	assert.equal(
		transportName('https://cdn.example/epoxy-transport/dist/index.mjs'),
		'epoxy',
	);
	assert.equal(transportName('/libcurl/index.js'), 'libcurl');
	assert.equal(transportName('/custom/my-transport.mjs'), 'my');
	assert.equal(transportName(''), 'transport');

	const desc = {
		module: '/epoxy/index.mjs',
		http3: { module: 'h3/stomp_h3.js' },
	};
	assert.equal(
		resolveHttp3(desc, 'https://host.example/stomp/').http3.module,
		'https://host.example/stomp/h3/stomp_h3.js',
	);
	const boolDesc = { module: '/epoxy/index.mjs', http3: true };
	assert.equal(resolveHttp3(boolDesc, 'https://host.example/stomp/'), boolDesc);
});

test('networkPartition and requestQueue format partition names and queue values accurately', async () => {
	const { NETWORK_PARTITION, networkPartitionName } = await loadModule(
		'src/transport/networkPartition.ts',
	);
	const { REQUEST_QUEUE, queueValue, SEEN_URGENCY, FIRST_IMAGES_URGENCY } =
		await loadModule('src/transport/requestQueue.ts');

	assert.equal(NETWORK_PARTITION, '$stomp$network');
	assert.equal(networkPartitionName(null, null, false), 'opaque');
	assert.equal(
		networkPartitionName('https://a.example', 'https://a.example', false),
		'https://a.example same-site',
	);
	assert.equal(
		networkPartitionName('https://a.example', 'https://a.example', true),
		'https://a.example cross-site',
	);
	assert.equal(
		networkPartitionName('https://a.example', 'https://b.example', false),
		'https://a.example cross-site',
	);

	assert.equal(REQUEST_QUEUE, '$stomp$queue');
	assert.equal(
		queueValue(SEEN_URGENCY, true, 'r1', 1234, true),
		'1 credentialed r1 1234 image',
	);
	assert.equal(
		queueValue(FIRST_IMAGES_URGENCY, false, 'r2', 5678, false),
		'2 anonymous r2 5678',
	);
});
