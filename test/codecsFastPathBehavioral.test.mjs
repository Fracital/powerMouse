import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { encodeCodecURI, decodeCodecURI, validCodecURI, Base64Codec } from './src/Codecs.ts';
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

test('encodeCodecURI/decodeCodecURI and Base64Codec preserve exact output across <128 and >=128 inputs', async () => {
	const { encodeCodecURI, decodeCodecURI, validCodecURI, Base64Codec } =
		await loadModule();
	const codec = new Base64Codec('');

	const cases = [
		'',
		'https://example.com/a?b=1&c=2#frag',
		'ABCxyz0123456789-_~:',
		'A'.repeat(127),
		'A'.repeat(128),
		'abc-_~:09'.repeat(25),
		'https://example.com/'.repeat(18) + 'q=hello world&x=1$2=3',
		'a'.repeat(140) + '\u0080\u00e9\u00ff\u4e2d\u{1f600}\ud800',
		'\u00e9'.repeat(130),
	];

	const refEncode = (input) => {
		const isValid = (c) =>
			(c >= 48 && c <= 57) ||
			(c >= 65 && c <= 90) ||
			(c >= 97 && c <= 122) ||
			c === 45 ||
			c === 95 ||
			c === 126 ||
			c === 58;
		const hex = '0123456789abcdef';
		let out = '';
		for (let i = 0; i < input.length; i++) {
			const code = input.charCodeAt(i);
			if (isValid(code)) out += input[i];
			else if (code < 256) out += '$' + hex[code >> 4] + hex[code & 15];
			else out += '$u' + code.toString(16).padStart(4, '0');
		}
		return out;
	};

	for (const input of cases) {
		const enc = encodeCodecURI(input);
		assert.equal(
			enc,
			refEncode(input),
			`encodeCodecURI mismatch for len=${input.length}`,
		);
		assert.equal(validCodecURI(input), enc === input);
		assert.equal(
			decodeCodecURI(enc),
			input,
			`decodeCodecURI mismatch for len=${input.length}`,
		);
		const b64 = codec.encode(input);
		const expectedB64 = new TextDecoder().decode(
			new TextEncoder().encode(input),
		);
		assert.equal(
			codec.decode(b64),
			expectedB64,
			`Base64Codec mismatch for len=${input.length}`,
		);
	}
});
