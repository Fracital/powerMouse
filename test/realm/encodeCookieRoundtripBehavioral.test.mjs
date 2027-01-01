import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return await import(url);
}

test('encodeCookie roundtrips edge cases and matches encodedDoubleJsonLength', async () => {
	const { encodeCookie, decodeCookie, encodedDoubleJsonLength, validCookie } =
		await loadModule('src/encodeCookie.ts');

	const cases = [
		'',
		'simple-value',
		'control\x00\x08\t\n\f\r\x1c\x1f',
		'percent %25 quotes "hi" backslash \\',
		'accented café \u00ff',
		'emoji 🚀 surrogate',
		'lone-\ud800-and-\udc00-and-\ud8c0',
	];

	for (const input of cases) {
		const encoded = encodeCookie(input);
		assert.match(encoded, /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*$/);
		assert.equal(decodeCookie(encoded), input);

		const doubleEncoded = encodeCookie(JSON.stringify(JSON.stringify(input)));
		assert.equal(
			encodedDoubleJsonLength(input),
			doubleEncoded.length,
			`encodedDoubleJsonLength mismatch for ${JSON.stringify(input)}`,
		);
	}

	assert.equal(validCookie('c'), false);
	assert.equal(validCookie('w'), false);
	assert.equal(validCookie('a;b'), false);
	assert.equal(validCookie('a b'), false);
	assert.equal(validCookie('a=b'), false);
	assert.equal(validCookie('café'), false);
	assert.equal(validCookie('ab%25'), true);
});
