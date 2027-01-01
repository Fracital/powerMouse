import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadPartition() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/partition.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

const mockSuffix = (host) => {
	if (host.endsWith('co.uk')) return 'co.uk';
	if (host.endsWith('github.io')) return 'github.io';
	if (host.endsWith('.com')) return 'com';
	if (host.endsWith('.org')) return 'org';
	if (host.endsWith('.com.')) return 'com.';
	return null;
};

test('partitionOf handles same-origin, same-site subdomains, cross-site, scheme diff, and crossAncestor', async () => {
	const { partitionOf, siteOf, registrableDomain } = await loadPartition();

	assert.equal(registrableDomain('a.b.example.com', mockSuffix), 'example.com');
	assert.equal(registrableDomain('sub.app.co.uk', mockSuffix), 'app.co.uk');
	assert.equal(registrableDomain('co.uk', mockSuffix), 'co.uk');
	assert.equal(
		siteOf('https://sub.example.com:8443', mockSuffix),
		'https://example.com',
	);

	// Same origin and same site with different ports/subdomains -> ''
	assert.equal(
		partitionOf('https://example.com', 'https://example.com', mockSuffix),
		'',
	);
	assert.equal(
		partitionOf(
			'https://a.example.com:8443',
			'https://b.example.com:443',
			mockSuffix,
		),
		'',
	);

	// Scheme mismatch and cross-site -> '^<top site>'
	assert.equal(
		partitionOf('http://example.com', 'https://example.com', mockSuffix),
		'^https://example.com',
	);
	assert.equal(
		partitionOf('https://other.org', 'https://a.example.com', mockSuffix),
		'^https://example.com',
	);

	// crossAncestor forces partition even for same origin
	assert.equal(
		partitionOf('https://example.com', 'https://example.com', mockSuffix, true),
		'^https://example.com',
	);
});

test('partitionOf handles IPv4, IPv6, localhost, and trailing-dot edges', async () => {
	const { partitionOf, siteOf } = await loadPartition();

	assert.equal(siteOf('http://127.0.0.1:8080', mockSuffix), 'http://127.0.0.1');
	assert.equal(
		partitionOf('http://127.0.0.1:8080', 'http://127.0.0.1:9090', mockSuffix),
		'',
	);
	assert.equal(
		partitionOf('http://127.0.0.1:8080', 'http://127.0.0.2:8080', mockSuffix),
		'^http://127.0.0.2',
	);

	assert.equal(siteOf('http://[::1]:3000', mockSuffix), 'http://[::1]');
	assert.equal(
		partitionOf('http://[::1]:3000', 'http://[::1]:4000', mockSuffix),
		'',
	);
	assert.equal(
		partitionOf('http://[::1]:3000', 'http://[::2]:3000', mockSuffix),
		'^http://[::2]',
	);

	assert.equal(
		partitionOf('http://localhost:3000', 'http://localhost:5173', mockSuffix),
		'',
	);
	assert.equal(
		partitionOf('http://localhost:3000', 'http://127.0.0.1:3000', mockSuffix),
		'^http://127.0.0.1',
	);

	// Trailing dot is distinct from non-trailing-dot host
	assert.equal(
		partitionOf('https://example.com.', 'https://example.com', mockSuffix),
		'^https://example.com',
	);
	assert.equal(
		partitionOf('https://a.example.com.', 'https://b.example.com.', mockSuffix),
		'',
	);
});
