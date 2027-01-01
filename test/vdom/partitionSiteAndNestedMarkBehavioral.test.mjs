import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadPartition() {
	const result = await esbuild.build({
		entryPoints: ['src/partition.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { siteOf, partitionOf, nestedMark, parseNestedMark } =
	await loadPartition();

const publicSuffix = (host) => {
	if (host.endsWith('.co.uk')) return 'co.uk';
	if (host.endsWith('.com')) return 'com';
	if (host.endsWith('.org')) return 'org';
	return null;
};

describe('partition siteOf, partitionOf, and nestedMark roundtrip', () => {
	test('siteOf handles https, http, ports, IPv4, and IPv6 origins', () => {
		assert.equal(
			siteOf('https://a.b.example.com:8443', publicSuffix),
			'https://example.com',
		);
		assert.equal(
			siteOf('http://sub.site.co.uk:8080', publicSuffix),
			'http://site.co.uk',
		);
		assert.equal(
			siteOf('https://127.0.0.1:9000', publicSuffix),
			'https://127.0.0.1',
		);
		assert.equal(siteOf('https://[::1]:443', publicSuffix), 'https://[::1]');
	});

	test('partitionOf distinguishes same-site, cross-site, scheme diffs, and crossAncestor', () => {
		assert.equal(
			partitionOf(
				'https://a.example.com',
				'https://a.example.com',
				publicSuffix,
			),
			'',
		);
		assert.equal(
			partitionOf(
				'https://a.example.com',
				'https://b.example.com',
				publicSuffix,
			),
			'',
		);
		assert.equal(
			partitionOf(
				'http://a.example.com',
				'https://a.example.com',
				publicSuffix,
			),
			'^https://example.com',
		);
		assert.equal(
			partitionOf('https://frame.org', 'https://top.example.com', publicSuffix),
			'^https://example.com',
		);
		assert.equal(
			partitionOf(
				'https://a.example.com',
				'https://b.example.com',
				publicSuffix,
				true,
			),
			'^https://example.com',
		);
	});

	test('nestedMark and parseNestedMark roundtrip flags, sandbox tokens, nonce, and embedder origins', () => {
		const plain = nestedMark('https://top.example.com', false);
		assert.equal(plain, 'https://top.example.com');
		const parsedPlain = parseNestedMark(plain);
		assert.equal(parsedPlain?.top, 'https://top.example.com');
		assert.equal(parsedPlain?.crossAncestor, false);
		assert.equal(parsedPlain?.sandbox, null);
		assert.equal(parsedPlain?.nonce, null);

		const full = nestedMark(
			'https://top.example.com',
			true,
			{
				origin: 'https://mid.example.org',
				coep: true,
				group: true,
				delegates: 'self',
				origins: ['https://perm.example.com'],
				credentialless: true,
				later: true,
				apart: true,
			},
			['allow-scripts', 'allow-forms'],
			true,
			'abc123',
		);
		const parsed = parseNestedMark(full);
		assert.equal(parsed?.top, 'https://top.example.com');
		assert.equal(parsed?.crossAncestor, true);
		assert.equal(parsed?.topOpenerSameOrigin, true);
		assert.equal(parsed?.nonce, 'abc123');
		assert.deepEqual(parsed?.sandbox, ['allow-forms', 'allow-scripts']);
		assert.deepEqual(parsed?.embedder, {
			origin: 'https://mid.example.org',
			coep: true,
			group: true,
			delegates: 'self',
			origins: ['https://perm.example.com'],
			credentialless: true,
			later: true,
			apart: true,
		});
		assert.equal(parseNestedMark('not a url'), null);
	});
});
