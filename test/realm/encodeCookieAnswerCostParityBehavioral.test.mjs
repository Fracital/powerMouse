import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadEncodeCookie() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/encodeCookie.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('encodedDoubleJsonLength matches encodeCookie(JSON.stringify(JSON.stringify(s))).length exactly', async () => {
	const { encodeCookie, encodedDoubleJsonLength } = await loadEncodeCookie();
	const ref = (s) => encodeCookie(JSON.stringify(JSON.stringify(s))).length;

	// Every code unit 0x00..0x10f
	for (let cp = 0; cp <= 0x10f; cp++) {
		const s = String.fromCharCode(cp);
		assert.equal(
			encodedDoubleJsonLength(s),
			ref(s),
			`mismatch at U+${cp.toString(16).padStart(4, '0')}`,
		);
	}

	// All lone surrogates 0xd800..0xdfff (including 0xc nibbles that escape in validChars)
	for (let cp = 0xd800; cp <= 0xdfff; cp++) {
		const s = String.fromCharCode(cp);
		assert.equal(
			encodedDoubleJsonLength(s),
			ref(s),
			`mismatch at lone surrogate U+${cp.toString(16)}`,
		);
	}

	// Mixed strings: empty, escapes, BMP, surrogate pairs, lone surrogates, 4KB, 256KB
	const s4k =
		'hello "world" \\ \n\r\t\b\f\x00\x1c \u2603 \u{1f600} %20 '.repeat(110);
	for (const s of [
		'',
		'\u2603\u4e2d',
		'\u{1f600}',
		'\ud800a',
		'\ud800\udc00',
		s4k,
		s4k.repeat(64),
	]) {
		assert.equal(encodedDoubleJsonLength(s), ref(s));
	}
});
