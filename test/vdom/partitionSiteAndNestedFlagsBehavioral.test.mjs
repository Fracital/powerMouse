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

const { nestedMark, parseNestedMark, siteOf } = await loadPartition();

const publicSuffix = (host) => {
	if (host === 'github.io' || host.endsWith('.github.io')) return 'github.io';
	if (host === 'co.uk' || host.endsWith('.co.uk')) return 'co.uk';
	if (host === 'com' || host.endsWith('.com')) return 'com';
	return null;
};

describe('src/partition siteOf schemeful sites', () => {
	test('handles standard origins, IPv6, IPv4, localhost, and special schemes', () => {
		assert.equal(
			siteOf('https://sub.example.com:8443', publicSuffix),
			'https://example.com',
		);
		assert.equal(
			siteOf('http://a.b.example.co.uk:8080', publicSuffix),
			'http://example.co.uk',
		);
		assert.equal(
			siteOf('https://a.github.io', publicSuffix),
			'https://a.github.io',
		);
		assert.equal(siteOf('https://[::1]:443', publicSuffix), 'https://[::1]');
		assert.equal(
			siteOf('http://127.0.0.1:9000', publicSuffix),
			'http://127.0.0.1',
		);
		assert.equal(
			siteOf('http://localhost:3000', publicSuffix),
			'http://localhost',
		);
		assert.equal(siteOf('data://', publicSuffix), 'data://');
		assert.equal(siteOf('blob://', publicSuffix), 'blob://');
		assert.equal(siteOf('about://', publicSuffix), 'about://');
		assert.equal(siteOf('file://', publicSuffix), 'file://');
	});
});

describe('src/partition nestedMark and parseNestedMark', () => {
	test('round-trips flags, sandbox tokens, nonce, and delegated origins', () => {
		const plain = nestedMark('https://top.example.com', false);
		assert.equal(plain, 'https://top.example.com');
		const parsedPlain = parseNestedMark(plain);
		assert.ok(parsedPlain);
		assert.equal(parsedPlain.top, 'https://top.example.com');
		assert.equal(parsedPlain.crossAncestor, false);
		assert.equal(parsedPlain.topOpenerSameOrigin, false);
		assert.equal(parsedPlain.sandbox, null);
		assert.equal(parsedPlain.nonce, null);

		const mark = nestedMark(
			'https://top.example.com',
			true,
			{
				origin: 'https://mid.example.com',
				coep: true,
				group: true,
				delegates: 'self',
				origins: ['https://allow.example.com'],
				credentialless: true,
				later: true,
				apart: true,
			},
			['allow-scripts', 'allow-forms'],
			true,
			'nonce42',
		);
		const parsed = parseNestedMark(mark);
		assert.ok(parsed);
		assert.equal(parsed.top, 'https://top.example.com');
		assert.equal(parsed.crossAncestor, true);
		assert.equal(parsed.topOpenerSameOrigin, true);
		assert.equal(parsed.nonce, 'nonce42');
		assert.deepEqual(parsed.sandbox, ['allow-forms', 'allow-scripts']);
		assert.deepEqual(parsed.embedder, {
			origin: 'https://mid.example.com',
			coep: true,
			group: true,
			delegates: 'self',
			origins: ['https://allow.example.com'],
			credentialless: true,
			later: true,
			apart: true,
		});

		assert.equal(parseNestedMark('not a url'), null);
	});
});
