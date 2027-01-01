import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadNetworkPartition() {
	const result = await esbuild.build({
		entryPoints: ['src/transport/networkPartition.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('networkPartitionName handles opaque, same-site, cross-site, and partitioned contexts', async () => {
	const { NETWORK_PARTITION, networkPartitionName } =
		await loadNetworkPartition();
	assert.equal(NETWORK_PARTITION, '$stomp$network');
	assert.equal(networkPartitionName(null, null, false), 'opaque');
	assert.equal(networkPartitionName(null, null, true), 'opaque');
	assert.equal(
		networkPartitionName('https://a.example', 'https://a.example', false),
		'https://a.example same-site',
	);
	assert.equal(
		networkPartitionName('https://a.example', 'https://b.example', false),
		'https://a.example cross-site',
	);
	assert.equal(
		networkPartitionName('https://a.example', 'https://a.example', true),
		'https://a.example cross-site',
	);
	assert.equal(
		networkPartitionName(null, 'https://b.example', false),
		'https://b.example same-site',
	);
	assert.equal(
		networkPartitionName('https://a.example', null, false),
		'https://a.example cross-site',
	);
});
