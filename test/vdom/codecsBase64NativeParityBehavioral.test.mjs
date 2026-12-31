import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				Base64Codec,
				decodeCodecURI,
				encodeCodecURI,
			} from './src/Codecs.ts';
			export { default as CryptoBase64 } from 'crypto-js/enc-base64';
			export { default as CryptoUtf8 } from 'crypto-js/enc-utf8';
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
	Base64Codec,
	CryptoBase64,
	CryptoUtf8,
	decodeCodecURI,
	encodeCodecURI,
} = mod;

describe('src/Codecs.ts Base64Codec native btoa/atob parity behavioral', () => {
	test('matches crypto-js Base64/Utf8 exactly across ASCII, query, UTF-8, and emoji inputs', () => {
		const codec = new Base64Codec('');
		assert.equal(Base64Codec.generateKey(), '');

		const samples = [
			'',
			'https://example.com/',
			'https://example.com/search?q=hello+world&a=1&b=2#frag',
			'https://example.com/path/with/%20percent/and/chars?x=~!@#$%^&*()_+',
			'https://example.com/caf\u00e9/\u65e5\u672c\u8a9e/\u{1f600}',
			'a',
			'ab',
			'abc',
			'abcd',
		];

		for (const input of samples) {
			const expectedEnc = encodeCodecURI(
				CryptoBase64.stringify(CryptoUtf8.parse(input)),
			);
			const actualEnc = codec.encode(input);
			assert.equal(actualEnc, expectedEnc);
			assert.equal(codec.encodeStable(input), expectedEnc);

			const expectedDec = CryptoUtf8.stringify(
				CryptoBase64.parse(decodeCodecURI(actualEnc)),
			);
			const actualDec = codec.decode(actualEnc);
			assert.equal(actualDec, expectedDec);
			assert.equal(actualDec, input);
		}
	});
});
