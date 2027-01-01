import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadByteString() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { pastASCII, utf8Text, utf8Bytes } from './src/byteString.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { pastASCII, utf8Text, utf8Bytes } = await loadByteString();

describe('src/byteString.ts ASCII and UTF-8 helpers', () => {
	test('pastASCII detects characters >= 0x80 and ignores 0x00..0x7F', () => {
		assert.equal(pastASCII(''), false);
		assert.equal(pastASCII('\x00hello\x7f'), false);
		assert.equal(pastASCII('\x80'), true);
		assert.equal(pastASCII('caf\u00e9'), true);
		assert.equal(pastASCII('\u{1F600}'), true);
	});

	test('utf8Bytes and utf8Text round-trip ASCII, multi-byte UTF-8, emoji, and handle invalid inputs', () => {
		assert.equal(utf8Bytes('plain-ascii'), 'plain-ascii');
		assert.equal(utf8Text('plain-ascii'), 'plain-ascii');

		const sample = 'caf\u00e9 \u4e2d\u6587 \u{1F600}';
		const bytes = utf8Bytes(sample);
		assert.equal(
			bytes,
			'\x63\x61\x66\xc3\xa9 \xe4\xb8\xad\xe6\x96\x87 \xf0\x9f\x98\x80',
		);
		assert.equal(utf8Text(bytes), sample);

		// Lone surrogate encodes to U+FFFD UTF-8 bytes (EF BF BD)
		const lone = utf8Bytes('\uD800');
		assert.equal(lone, '\xef\xbf\xbd');
		assert.equal(utf8Text(lone), '\uFFFD');

		// Invalid UTF-8 sequences and characters past U+00FF return null
		assert.equal(utf8Text('\xc3\x28'), null);
		assert.equal(utf8Text('\xff'), null);
		assert.equal(utf8Text('\u0100'), null);
	});
});
