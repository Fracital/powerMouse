import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadPartition() {
	const result = await esbuild.build({
		stdin: {
			contents: `export * from './src/partition.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

const simpleSuffix = (host) => {
	if (host.endsWith('.co.uk')) return 'co.uk';
	const dot = host.lastIndexOf('.');
	return dot === -1 ? null : host.slice(dot + 1);
};

test('partition siteOf and partitionOf replace SIMPLE_ORIGIN regex with zero-alloc helpers', async () => {
	const src = fs.readFileSync('src/partition.ts', 'utf8');
	assert.doesNotMatch(src, /const SIMPLE_ORIGIN =/);
	assert.match(src, /function simpleOriginSchemeLen\(/);
	assert.match(src, /function simpleOriginHostEnd\(/);

	const { siteOf, partitionOf } = await loadPartition();

	// Canonical http/https with and without ports.
	assert.equal(
		siteOf('https://a.example.com', simpleSuffix),
		'https://example.com',
	);
	assert.equal(
		siteOf('http://sub.site.co.uk:8080', simpleSuffix),
		'http://site.co.uk',
	);
	assert.equal(
		siteOf('http://127.0.0.1:3000', simpleSuffix),
		'http://127.0.0.1',
	);

	// Non-canonical / IPv6 / URL object fallback paths.
	assert.equal(
		siteOf('https://SUB.EXAMPLE.COM:443', simpleSuffix),
		'https://example.com',
	);
	assert.equal(siteOf('https://[::1]:8443', simpleSuffix), 'https://[::1]');
	assert.equal(
		siteOf(new URL('https://b.example.com/path'), simpleSuffix),
		'https://example.com',
	);
	assert.equal(
		siteOf('https://example.com:', simpleSuffix),
		'https://example.com',
	);
	assert.throws(() => siteOf('not-a-url', simpleSuffix), TypeError);

	// partitionOf same-site, different-port, cross-scheme, cross-site, and crossAncestor.
	assert.equal(
		partitionOf('https://a.example.com', 'https://a.example.com', simpleSuffix),
		'',
	);
	assert.equal(
		partitionOf(
			'https://a.example.com:8443',
			'https://a.example.com',
			simpleSuffix,
		),
		'',
	);
	assert.equal(
		partitionOf('https://a.example.com', 'https://b.example.com', simpleSuffix),
		'',
	);
	assert.equal(
		partitionOf('http://a.example.com', 'https://a.example.com', simpleSuffix),
		'^https://example.com',
	);
	assert.equal(
		partitionOf('https://a.example.com', 'https://other.org', simpleSuffix),
		'^https://other.org',
	);
	assert.equal(
		partitionOf(
			'https://a.example.com',
			'https://a.example.com',
			simpleSuffix,
			true,
		),
		'^https://example.com',
	);
	assert.equal(
		partitionOf('https://[::1]:8080', 'https://[::1]:9090', simpleSuffix),
		'',
	);
	assert.equal(
		partitionOf('https://[::1]', 'https://other.org', simpleSuffix),
		'^https://other.org',
	);
});
