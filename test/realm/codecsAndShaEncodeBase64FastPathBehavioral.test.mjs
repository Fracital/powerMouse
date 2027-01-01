import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadBundle(entry) {
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64');
	return import(url);
}

test('Base64Codec reuses encodeBase64 with exact parity across ASCII and UTF-8 inputs', async () => {
	const src = readFileSync('src/Codecs.ts', 'utf8');
	assert.ok(src.includes("import { encodeBase64 } from './base64';"));
	assert.ok(!src.includes('function bytesToBase64('));

	const { Base64Codec } = await loadBundle('src/Codecs.ts');
	const codec = new Base64Codec('');
	const samples = [
		'',
		'https://example.com/path?a=1&b=2',
		'hello-\u00e9-world-\u2603',
		'\u{1F600}'.repeat(20),
		'caf\u00e9/'.repeat(120),
	];
	for (const s of samples) {
		const encoded = codec.encode(s);
		assert.equal(
			codec.decode(encoded),
			s,
			`round-trip failed for len=${s.length}`,
		);
	}
});

test('sha.ts base64 helper matches node:crypto digests for SHA-256, SHA-384, and SHA-512', async () => {
	const src = readFileSync('src/sha.ts', 'utf8');
	assert.ok(src.includes("import { encodeBase64 } from './base64';"));

	const sha = await loadBundle('src/sha.ts');
	const inputs = [
		'',
		'console.log("hi");',
		'caf\u00e9 \u{1F680} ' + 'x'.repeat(200),
		'a'.repeat(1500),
	];
	for (const s of inputs) {
		assert.equal(
			sha.digest('sha256', s),
			createHash('sha256').update(s, 'utf8').digest('base64'),
		);
		assert.equal(
			sha.digest('sha384', s),
			createHash('sha384').update(s, 'utf8').digest('base64'),
		);
		assert.equal(
			sha.digest('sha512', s),
			createHash('sha512').update(s, 'utf8').digest('base64'),
		);
	}
});
