import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadByteString() {
	const result = await esbuild.build({
		entryPoints: ['src/byteString.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { pastASCII, utf8Bytes, utf8Text } = await loadByteString();

describe('src/byteString utf8Bytes and utf8Text', () => {
	test('round-trips empty, ASCII, accented, and emoji surrogate pairs', () => {
		for (const sample of ['', 'hello world', 'caf\u00e9', 'hi \u{1F30D}!']) {
			const encoded = utf8Bytes(sample);
			assert.equal(utf8Text(encoded), sample);
		}
		assert.equal(pastASCII('abc'), false);
		assert.equal(pastASCII('\u00e9'), true);
	});

	test('returns null for invalid UTF-8 bytes and replaces lone surrogates with U+FFFD', () => {
		assert.equal(utf8Text('\xff\xfe'), null);
		assert.equal(utf8Text(utf8Bytes('\ud800')), '\ufffd');
	});
});
