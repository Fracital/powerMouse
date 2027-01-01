import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadBundle(entrySource, plugins = []) {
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
		plugins,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('badPorts: blocks Fetch spec restricted ports and allows standard/custom ports', async () => {
	const { badPort } = await loadBundle(
		`export * from './src/server/badPorts.ts';`,
	);

	for (const url of [
		'http://example.com:22/',
		'https://example.com:25/',
		'http://example.com:6000/',
		'http://example.com:6667/',
		'http://example.com:10080/',
	]) {
		assert.equal(badPort(new URL(url)), true, url);
	}
	for (const url of [
		'http://example.com/',
		'https://example.com/',
		'http://example.com:8080/',
		'https://example.com:8443/',
		'http://localhost:3000/',
	]) {
		assert.equal(badPort(new URL(url)), false, url);
	}
});

test('partitionedKey: keys HTTP cache entries by top site, frame site, and URL', async () => {
	const { partitionedKey } = await loadBundle(
		`export { partitionedKey } from './src/server/cache.ts';`,
	);

	const k1 = partitionedKey(
		'https://cdn.example/a.js',
		'https://top.example',
		'https://top.example',
	);
	const k2 = partitionedKey(
		'https://cdn.example/a.js',
		'https://top.example',
		'https://frame.example',
	);
	const k3 = partitionedKey(
		'https://cdn.example/a.js',
		'https://other.example',
		'https://other.example',
	);
	assert.match(k1, /^https:\/\/partition\.stomp\.invalid\//);
	assert.notEqual(k1, k2);
	assert.notEqual(k1, k3);
	assert.notEqual(k2, k3);
	assert.equal(
		k1,
		partitionedKey(
			'https://cdn.example/a.js',
			'https://top.example',
			'https://top.example',
		),
	);
});
