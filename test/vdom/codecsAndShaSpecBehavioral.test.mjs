import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					default as GenericCodec,
					XORCodec,
					AESCodec,
					Base64Codec,
				} from './src/Codecs.ts';
				export { sha256Hex, digest, digestBytes } from './src/sha.ts';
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

test('GenericCodec, XORCodec, Base64Codec, and AESCodec roundtrip URLs and boundary inputs', async () => {
	const { GenericCodec, XORCodec, AESCodec, Base64Codec } = await loadModules();
	const samples = [
		'',
		'https://example.com/',
		'https://example.com/path/to/page?a=1&b=hello%20world#frag',
		'https://example.com/utf8/cafe-%C3%A9',
	];

	for (const codec of [
		new GenericCodec(),
		new XORCodec('test-key'),
		new Base64Codec(),
		new AESCodec('secret-pass'),
	]) {
		for (const sample of samples) {
			const encoded = codec.encode(sample);
			assert.equal(typeof encoded, 'string');
			assert.equal(codec.decode(encoded), sample);
		}
	}
});

test('sha.ts sha256Hex, digest, and digestBytes match node:crypto across algorithms and boundaries', async () => {
	const { sha256Hex, digest, digestBytes } = await loadModules();
	const inputs = [
		'',
		'abc',
		'a'.repeat(55),
		'a'.repeat(56),
		'a'.repeat(64),
		'b'.repeat(119),
		'b'.repeat(128),
		'hello utf8 \u{1f600}',
	];

	for (const text of inputs) {
		const expected = crypto
			.createHash('sha256')
			.update(text, 'utf8')
			.digest('hex');
		assert.equal(sha256Hex(text), expected);
	}

	const bytes = new Uint8Array([0, 1, 2, 3, 250, 251, 252, 253, 254, 255]);
	const sampleText = 'hello integrity \u{1f600}';
	for (const algo of ['sha256', 'sha384', 'sha512']) {
		const expectedBytes = crypto
			.createHash(algo)
			.update(bytes)
			.digest('base64');
		assert.equal(digestBytes(algo, bytes), expectedBytes);
		const expectedText = crypto
			.createHash(algo)
			.update(sampleText, 'utf8')
			.digest('base64');
		assert.equal(digest(algo, sampleText), expectedText);
	}
});
