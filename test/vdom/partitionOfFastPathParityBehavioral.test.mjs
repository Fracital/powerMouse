import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { partitionOf, registrableDomain, siteOf } from './src/partition.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { partitionOf, registrableDomain, siteOf } = mod;

const publicSuffix = (host) => {
	if (host.endsWith('.co.uk')) return 'co.uk';
	if (host.endsWith('.com')) return 'com';
	if (host.endsWith('.org')) return 'org';
	return null;
};

function legacyPartitionOf(origin, topOrigin, ps, crossAncestor = false) {
	if (crossAncestor) return `^${siteOf(topOrigin, ps)}`;
	if (origin === topOrigin) return '';
	const top = new URL(topOrigin);
	const own = new URL(origin);
	if (top.protocol === own.protocol && top.hostname === own.hostname) return '';
	const site = siteOf(top, ps);
	return site === siteOf(own, ps) ? '' : `^${site}`;
}

describe('src/partition.ts partitionOf SIMPLE_ORIGIN fast path parity', () => {
	test('matches legacy URL-parsing behavior across same, sub, port, IP, cross, and uppercase origins', () => {
		const cases = [
			['https://a.example.com', 'https://a.example.com', false],
			['https://a.example.com:443', 'https://a.example.com:8443', false],
			['https://sub.example.com', 'https://www.example.com', false],
			['https://sub.example.com', 'https://other.org', false],
			['http://sub.example.com', 'https://sub.example.com', false],
			['https://sub.example.co.uk', 'https://api.example.co.uk', false],
			['https://127.0.0.1:8080', 'https://127.0.0.1:9090', false],
			['https://127.0.0.1:8080', 'https://127.0.0.2:8080', false],
			['https://[::1]:8080', 'https://[::1]:9090', false],
			['https://A.Example.COM', 'https://a.example.com', false],
			['https://a.example.com', 'https://a.example.com', true],
			['https://a.example.com', 'https://other.com', true],
		];

		for (const [origin, topOrigin, cross] of cases) {
			assert.equal(
				partitionOf(origin, topOrigin, publicSuffix, cross),
				legacyPartitionOf(origin, topOrigin, publicSuffix, cross),
				`mismatch for ${origin} under ${topOrigin} (cross=${cross})`,
			);
		}
		assert.equal(
			registrableDomain('a.b.example.co.uk', publicSuffix),
			'example.co.uk',
		);
		assert.throws(() =>
			partitionOf('not-a-url', 'https://example.com', publicSuffix),
		);
	});
});
