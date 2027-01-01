import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadEncodeCookie() {
	const built = await esbuild.build({
		entryPoints: ['src/encodeCookie.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(built.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

test('encodeCookie with BYTE_HEX roundtrips all U+0000..U+00FF code units and BMP samples', async () => {
	const { encodeCookie, decodeCookie } = await loadEncodeCookie();

	let allBytes = '';
	for (let i = 0; i <= 0xff; i++) allBytes += String.fromCharCode(i);
	const encoded = encodeCookie(allBytes);
	assert.equal(decodeCookie(encoded), allBytes);

	// Check exact lowercase %xx formatting for percent, space, semicolon, and high Latin-1.
	assert.equal(encodeCookie('% ;\x7f\x80\xff'), '%25%20%3b%7f%80%ff');

	// Verify >0xFF %uXXXX path still roundtrips accurately.
	const bmp = 'a=1&b=hello%20world&c=\u0100\u2603\ufffd';
	assert.equal(decodeCookie(encodeCookie(bmp)), bmp);

	// Unescaped safe strings return exact same value.
	const safe = 'abdefghijklmnqrstuvxyz0123456789';
	assert.equal(encodeCookie(safe), safe);
});
