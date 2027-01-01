import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadBundle(entrySource) {
	const result = await esbuild.build({
		stdin: {
			contents: entrySource,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('networkPartitionName: opaque, same-site, cross-site, and partitioned keys', async () => {
	const { networkPartitionName } = await loadBundle(
		`export * from './src/transport/networkPartition.ts';`,
	);

	assert.equal(networkPartitionName(null, null, false), 'opaque');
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
});

test('responseFacts: chromeProtocol, connectionTimes validation, and laterConnection shift', async () => {
	const { chromeProtocol, connectionTimes, laterConnection } = await loadBundle(
		`export * from './src/transport/responseFacts.ts';`,
	);

	assert.equal(chromeProtocol('2'), 'h2');
	assert.equal(chromeProtocol('HTTP/2.0'), 'h2');
	assert.equal(chromeProtocol('1.1'), 'http/1.1');
	assert.equal(chromeProtocol('http/1.0'), 'http/1.0');
	assert.equal(chromeProtocol('3'), 'h3');
	assert.equal(chromeProtocol('h3'), 'h3');
	assert.equal(chromeProtocol('unknown'), null);
	assert.equal(chromeProtocol(123), null);

	assert.equal(connectionTimes(null), null);
	assert.equal(connectionTimes({}), null);
	const parsed = connectionTimes({
		reused: false,
		dnsStart: 1,
		dnsEnd: 5,
		connectStart: -2,
		requestStart: NaN,
		connectEnd: 12,
	});
	assert.deepEqual(parsed, {
		reused: false,
		dnsStart: 1,
		dnsEnd: 5,
		connectEnd: 12,
	});
	assert.deepEqual(laterConnection(parsed, 10), {
		reused: false,
		dnsStart: 11,
		dnsEnd: 15,
		connectEnd: 22,
	});
});
