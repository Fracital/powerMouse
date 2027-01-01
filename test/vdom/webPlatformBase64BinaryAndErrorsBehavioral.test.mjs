import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { virtualAtob, virtualBtoa } from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('virtualBtoa and virtualAtob roundtrip empty and 0x00-0xFF bytes and reject invalid input', async () => {
	const { virtualAtob, virtualBtoa } = await loadWebPlatform();

	// Empty string roundtrip.
	assert.equal(virtualBtoa(''), '');
	assert.equal(virtualAtob(''), '');

	// Full 0x00-0xFF byte range roundtrip.
	let allBytes = '';
	for (let i = 0; i < 256; i++) allBytes += String.fromCharCode(i);
	const encoded = virtualBtoa(allBytes);
	assert.equal(encoded, btoa(allBytes));
	assert.equal(virtualAtob(encoded), allBytes);

	// ASCII whitespace is ignored by atob.
	assert.equal(virtualAtob('  YQ\t=\n= \r'), 'a');

	// Non-Latin1 input to btoa throws InvalidCharacterError.
	assert.throws(
		() => virtualBtoa('a\u0100'),
		(err) => err?.name === 'InvalidCharacterError',
	);

	// Invalid characters or excess padding in atob throw InvalidCharacterError.
	for (const bad of ['!@#', 'YQ===', 'abcde', 'ab cd!']) {
		assert.throws(
			() => virtualAtob(bad),
			(err) => err?.name === 'InvalidCharacterError',
			`expected InvalidCharacterError for ${JSON.stringify(bad)}`,
		);
	}
});
