import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const built = await esbuild.build({
	entryPoints: ['src/partition.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { siteOf, partitionOf } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

const publicSuffix = (host) => {
	if (host.endsWith('.co.uk')) return 'co.uk';
	if (host.endsWith('.com')) return 'com';
	if (host.endsWith('.org')) return 'org';
	return null;
};

test('siteOf and partitionOf canonicalHttpSpan fast path matches URL parsing for full URLs and origins', () => {
	assert.equal(
		siteOf('https://sub.example.com/a/b?q=1#h', publicSuffix),
		'https://example.com',
	);
	assert.equal(
		siteOf('http://a.b.example.co.uk/index.html', publicSuffix),
		'http://example.co.uk',
	);
	assert.equal(
		siteOf('https://example.com', publicSuffix),
		'https://example.com',
	);
	assert.equal(
		siteOf('https://EXAMPLE.COM/path', publicSuffix),
		'https://example.com',
	);
	assert.equal(
		siteOf('http://localhost:8080/path', publicSuffix),
		'http://localhost',
	);

	// Same host across different paths
	assert.equal(
		partitionOf(
			'https://app.example.com/one',
			'https://app.example.com/two?x=1',
			publicSuffix,
		),
		'',
	);
	// Same site across subdomains
	assert.equal(
		partitionOf(
			'https://cdn.example.com/asset.js',
			'https://www.example.com/page',
			publicSuffix,
		),
		'',
	);
	// Cross site full URLs
	assert.equal(
		partitionOf(
			'https://tracker.other.org/pixel',
			'https://www.example.com/page',
			publicSuffix,
		),
		'^https://example.com',
	);
	// Cross scheme
	assert.equal(
		partitionOf('http://example.com/a', 'https://example.com/b', publicSuffix),
		'^https://example.com',
	);
	// crossAncestor forces partition key even for same URL
	assert.equal(
		partitionOf(
			'https://example.com/a',
			'https://example.com/a',
			publicSuffix,
			true,
		),
		'^https://example.com',
	);
	// Fallback cases: ports and uppercase
	assert.equal(
		partitionOf(
			'https://other.org:8443/x',
			'https://EXAMPLE.COM/y',
			publicSuffix,
		),
		'^https://example.com',
	);
});
