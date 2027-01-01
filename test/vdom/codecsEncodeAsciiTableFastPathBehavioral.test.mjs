import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { encodeCodecURI, decodeCodecURI, validCodecURI } =
	await loadModule('src/Codecs.ts');

describe('src/Codecs.encodeCodecURI ASCII_ENC lookup fast path', () => {
	test('round-trips ASCII, Latin-1, BMP unicode, NUL, and passthrough strings identically', () => {
		const samples = [
			'',
			'abcXYZ019-_~:',
			'https://example.com/a/b?q=1&x=2#frag',
			'a$b/c%20d\x00\x7f',
			'caf\u00e9 \u00ff \u2026 \u{1f600}',
		];
		for (const sample of samples) {
			const encoded = encodeCodecURI(sample);
			assert.equal(decodeCodecURI(encoded), sample);
		}
		assert.equal(validCodecURI('abcXYZ019-_~:'), true);
		assert.equal(validCodecURI('a$b'), false);
		assert.equal(encodeCodecURI('abcXYZ019-_~:'), 'abcXYZ019-_~:');
		assert.equal(encodeCodecURI('\u0000'), '$00');
		assert.equal(encodeCodecURI('\u00e9'), '$e9');
		assert.equal(encodeCodecURI('\u2026'), '$u2026');
	});
});
