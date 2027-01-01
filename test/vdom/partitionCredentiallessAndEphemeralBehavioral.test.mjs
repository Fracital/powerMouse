import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				credentiallessPartition,
				ephemeralKey,
				partitionSite,
				partitionOf,
				registrableDomain,
			} from './src/partition.ts';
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

const {
	credentiallessPartition,
	ephemeralKey,
	partitionSite,
	partitionOf,
	registrableDomain,
} = mod;

const publicSuffix = (host) => {
	if (host.endsWith('.com')) return 'com';
	if (host.endsWith('.github.io')) return 'github.io';
	return null;
};

describe('src/partition.ts credentialless, ephemeralKey, and partitionSite edges', () => {
	test('formats credentialless partitions and identifies ephemeral keys', () => {
		const part = credentiallessPartition(
			'https://sub.example.com:8443',
			'nonce123',
			publicSuffix,
		);
		assert.equal(part, '^https://example.com!nonce123');
		const site = partitionSite(part);
		assert.equal(site, 'https://example.com!nonce123');
		assert.equal(ephemeralKey(site), true);
		assert.equal(ephemeralKey('https://example.com'), false);
		assert.equal(ephemeralKey(undefined), false);
		assert.equal(partitionSite(''), null);
	});

	test('handles private public suffixes, bare suffixes, and crossAncestor partitions', () => {
		assert.equal(
			registrableDomain('foo.github.io', publicSuffix),
			'foo.github.io',
		);
		assert.equal(registrableDomain('github.io', publicSuffix), 'github.io');
		assert.equal(registrableDomain('com', publicSuffix), 'com');
		assert.equal(registrableDomain('localhost', publicSuffix), 'localhost');
		assert.equal(
			partitionOf(
				'https://a.example.com',
				'https://a.example.com',
				publicSuffix,
				true,
			),
			'^https://example.com',
		);
		assert.equal(
			partitionOf(
				'https://a.example.com',
				'http://a.example.com',
				publicSuffix,
			),
			'^http://example.com',
		);
	});
});
