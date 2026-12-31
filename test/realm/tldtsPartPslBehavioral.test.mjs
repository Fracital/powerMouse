import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTldtsPart() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/server/tldtsPart.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('tldtsPart lazily resolves ICANN PSL domains, suffixes, casing, trailing dots, IPs, and private domains', async () => {
	const { getDomain, getPublicSuffix } = await loadTldtsPart();

	assert.equal(getDomain('sub.example.com'), 'example.com');
	assert.equal(getPublicSuffix('sub.example.com'), 'com');

	assert.equal(getDomain('a.b.bbc.co.uk'), 'bbc.co.uk');
	assert.equal(getPublicSuffix('a.b.bbc.co.uk'), 'co.uk');

	assert.equal(getDomain('co.uk'), null);
	assert.equal(getPublicSuffix('co.uk'), 'co.uk');

	assert.equal(getDomain('127.0.0.1'), null);
	assert.equal(getPublicSuffix('127.0.0.1'), null);

	assert.equal(getDomain('EXAMPLE.COM'), 'example.com');
	assert.equal(getPublicSuffix('EXAMPLE.COM'), 'com');

	assert.equal(getDomain('a.example.com.'), 'example.com');
	assert.equal(getPublicSuffix('a.example.com.'), 'com');

	assert.equal(getDomain('foo.github.io'), 'github.io');
	assert.equal(getPublicSuffix('foo.github.io'), 'io');
	assert.equal(
		getDomain('foo.github.io', { allowPrivateDomains: true }),
		'foo.github.io',
	);
	assert.equal(
		getPublicSuffix('foo.github.io', { allowPrivateDomains: true }),
		'github.io',
	);
});
