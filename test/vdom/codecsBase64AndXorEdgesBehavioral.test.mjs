import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCodecs() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					Base64Codec,
					XORCodec,
					encodeCodecURI,
					decodeCodecURI,
					validCodecURI,
				} from './src/Codecs.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('Base64Codec and XORCodec roundtrip empty, query/hash, Unicode, and long URLs', async () => {
	const { Base64Codec, XORCodec, validCodecURI } = await loadCodecs();

	const b64 = new Base64Codec('');
	const key = XORCodec.generateKey();
	assert.equal(XORCodec.validKey(key), true);
	assert.equal(XORCodec.validKey('bad'), false);
	const xor = new XORCodec(key);

	const samples = [
		'',
		'https://example.com/',
		'https://example.com/search?q=a+b&c=%20#top',
		'https://example.com/café/日本語/🚀',
		`https://example.com/${'segment/'.repeat(50)}end`,
	];

	for (const s of samples) {
		const b64Enc = b64.encode(s);
		assert.match(b64Enc, /^[A-Za-z0-9\-_~:$]*$/);
		assert.equal(b64.encodeStable(s), b64Enc);
		assert.equal(b64.decode(b64Enc), s);

		const xorEnc = xor.encode(s);
		assert.equal(validCodecURI(xorEnc), true);
		assert.equal(xor.encodeStable(s), xorEnc);
		assert.equal(xor.decode(xorEnc), s);
	}

	// Wrong/corrupt XOR wire input returns empty string
	assert.equal(xor.decode('!not-base64!'), '');
	assert.equal(xor.decode('a'), '');
});

test('encodeCodecURI and decodeCodecURI preserve literal invalid escapes', async () => {
	const { encodeCodecURI, decodeCodecURI, validCodecURI } = await loadCodecs();

	assert.equal(validCodecURI('abc-XYZ_09~:'), true);
	assert.equal(validCodecURI('abc/def'), false);
	assert.equal(encodeCodecURI('plain-123_:~'), 'plain-123_:~');
	assert.equal(decodeCodecURI('no-escape'), 'no-escape');
	assert.equal(decodeCodecURI('a$ZZb$'), 'a$ZZb$');
	assert.equal(decodeCodecURI(encodeCodecURI('a/b?c=1$2')), 'a/b?c=1$2');
});
