import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadByteString() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/byteString.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('pastASCII detects exact 0x7f vs 0x80 boundary and Unicode', async () => {
	const { pastASCII } = await loadByteString();

	assert.equal(pastASCII(''), false);
	assert.equal(pastASCII('\x00hello\x7f'), false);
	assert.equal(pastASCII('\x80'), true);
	assert.equal(pastASCII('a\u00ffb'), true);
	assert.equal(pastASCII('cafe\u0301'), true);
	assert.equal(pastASCII('😀'), true);
});

test('utf8Text and utf8Bytes roundtrip ASCII, Latin-1, CJK, emoji, and reject invalid UTF-8', async () => {
	const { utf8Text, utf8Bytes } = await loadByteString();

	// ASCII fast path returns identical strings
	assert.equal(utf8Text(''), '');
	assert.equal(utf8Bytes(''), '');
	assert.equal(utf8Text('plain ASCII \x7f'), 'plain ASCII \x7f');
	assert.equal(utf8Bytes('plain ASCII \x7f'), 'plain ASCII \x7f');

	// Valid multi-byte UTF-8 roundtrip
	for (const sample of ['café', '日本語', 'a😀b', '€100']) {
		const bytes = utf8Bytes(sample);
		assert.equal(bytes.length > sample.length, true);
		for (let i = 0; i < bytes.length; i++) {
			assert.equal(bytes.charCodeAt(i) <= 0xff, true);
		}
		assert.equal(utf8Text(bytes), sample);
	}

	// Invalid UTF-8 byte sequences return null
	assert.equal(utf8Text('\xff'), null);
	assert.equal(utf8Text('\xfe\xff'), null);
	assert.equal(utf8Text('\xc3'), null);
	assert.equal(utf8Text('\u0100'), null);

	// Lone surrogate encodes to U+FFFD bytes
	assert.equal(utf8Text(utf8Bytes('\ud800')), '\ufffd');
});
