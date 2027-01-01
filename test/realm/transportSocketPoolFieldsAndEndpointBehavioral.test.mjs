import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSocketPool() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { endpointOf, fieldsOf } from './src/transport/socketPool.ts';
				export { REQUEST_QUEUE } from './src/transport/requestQueue.ts';
				export { NETWORK_PARTITION } from './src/transport/networkPartition.ts';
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

test('endpointOf normalizes default and explicit ports for ws, wss, and IPv6 hosts', async () => {
	const { endpointOf } = await loadSocketPool();

	assert.equal(
		endpointOf(new URL('wss://example.test/ws')),
		'example.test:443',
	);
	assert.equal(endpointOf(new URL('ws://example.test/ws')), 'example.test:80');
	assert.equal(
		endpointOf(new URL('wss://example.test:8443/ws')),
		'example.test:8443',
	);
	assert.equal(endpointOf(new URL('ws://127.0.0.1:9000/s')), '127.0.0.1:9000');
	assert.equal(endpointOf(new URL('wss://[::1]/ws')), '[::1]:443');
	assert.equal(endpointOf(new URL('ws://[::1]:8080/ws')), '[::1]:8080');
});

test('fieldsOf parses REQUEST_QUEUE, NETWORK_PARTITION, defaults, and invalid numbers', async () => {
	const { fieldsOf, REQUEST_QUEUE, NETWORK_PARTITION } = await loadSocketPool();

	const url = new URL('https://api.example.test:8443/v1/data?a=1');
	const def = fieldsOf(url, [['accept', '*/*']]);
	assert.equal(def.origin, 'https://api.example.test:8443');
	assert.equal(def.partition, '');
	assert.equal(def.credentials, 'credentialed');
	assert.equal(def.urgency, 1);
	assert.equal(def.id, '');
	assert.equal(def.image, false);
	assert.ok(def.asked > 0);

	const full = fieldsOf(url, [
		[REQUEST_QUEUE.toUpperCase(), '3 anonymous req-42 1700000000000 image'],
		[NETWORK_PARTITION.toUpperCase(), '^https://top.example'],
	]);
	assert.equal(full.urgency, 3);
	assert.equal(full.credentials, 'anonymous');
	assert.equal(full.id, 'req-42');
	assert.equal(full.asked, 1700000000000);
	assert.equal(full.image, true);
	assert.equal(full.partition, '^https://top.example');

	const bad = fieldsOf(url, [[REQUEST_QUEUE, 'NaN cred id-1 -5 other']]);
	assert.equal(bad.urgency, 0);
	assert.equal(bad.credentials, 'cred');
	assert.equal(bad.id, 'id-1');
	assert.equal(bad.image, false);
	assert.ok(bad.asked > 0);
});
