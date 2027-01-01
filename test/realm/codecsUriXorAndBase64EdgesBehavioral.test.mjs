import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCodecs() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/Codecs.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('codecURI, XORCodec, and Base64Codec handle empty, special, UTF-8, and boundary inputs', async () => {
	const {
		validCodecURI,
		encodeCodecURI,
		decodeCodecURI,
		XORCodec,
		Base64Codec,
	} = await loadCodecs();

	// validCodecURI / encodeCodecURI / decodeCodecURI edges
	assert.equal(validCodecURI(''), true);
	assert.equal(validCodecURI('abcXYZ09-_~:'), true);
	assert.equal(validCodecURI('a/b'), false);
	assert.equal(validCodecURI('a$b'), false);

	for (const sample of [
		'',
		'https://example.com/a?x=1&y=2#frag',
		'dollar$$sign',
		'latin1-\u00e9-\u00ff',
		'trailing-percent%',
	]) {
		const enc = encodeCodecURI(sample);
		assert.equal(decodeCodecURI(enc), sample, `roundtrip failed for ${sample}`);
	}

	// XORCodec roundtrip and keyed isolation
	const xor1 = new XORCodec(XORCodec.generateKey());
	const xor2 = new XORCodec(XORCodec.generateKey());
	for (const sample of [
		'',
		'https://example.com/',
		'https://example.com/search?q=a+b&lang=ja#top',
		'https://example.com/\u00e9/path',
	]) {
		const e1 = xor1.encode(sample);
		assert.equal(xor1.decode(e1), sample);
		const e2 = xor2.encode(sample);
		assert.equal(xor2.decode(e2), sample);
	}

	// Base64Codec roundtrip across length mod 3 boundaries and UTF-8
	const b64 = new Base64Codec('');
	for (const sample of [
		'',
		'a',
		'ab',
		'abc',
		'abcd',
		'https://example.com/path?a=1&b=2#hash',
		'https://example.com/\u00e9/\u2603/\u{1f600}',
	]) {
		const encoded = b64.encode(sample);
		assert.equal(b64.decode(encoded), sample);
	}
});
