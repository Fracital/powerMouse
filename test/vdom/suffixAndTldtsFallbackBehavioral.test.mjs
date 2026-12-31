import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadSuffix() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { getDomain, getPublicSuffix } from './src/suffix.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('getDomain and getPublicSuffix match ICANN and private domain rules', async () => {
	const { getDomain, getPublicSuffix } = await loadSuffix();

	assert.equal(getDomain('sub.example.co.uk'), 'example.co.uk');
	assert.equal(getPublicSuffix('sub.example.co.uk'), 'co.uk');

	assert.equal(getDomain('user.github.io', false), 'github.io');
	assert.equal(getPublicSuffix('user.github.io', false), 'io');
	assert.equal(getDomain('user.github.io', true), 'user.github.io');
	assert.equal(getPublicSuffix('user.github.io', true), 'github.io');

	assert.equal(
		getDomain('https://Sub.Example.COM:8443/path?a=1'),
		'example.com',
	);
	assert.equal(getPublicSuffix('https://Sub.Example.COM:8443/path?a=1'), 'com');

	assert.equal(getDomain('127.0.0.1'), null);
	assert.equal(getPublicSuffix('127.0.0.1'), null);
	assert.equal(getDomain('localhost'), null);
	assert.equal(getPublicSuffix('localhost'), 'localhost');
	assert.equal(getDomain(''), null);
	assert.equal(getPublicSuffix(''), null);
});
