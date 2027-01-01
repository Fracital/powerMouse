import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadXorWire() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { keyHalves, sealString, openString } from './src/xorWire.ts';`,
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

test('xorWire sealString and openString round-trip empty, short, unaligned, Unicode, and >512B payloads', async () => {
	const { keyHalves, sealString, openString } = await loadXorWire();
	const [a, b] = keyHalves('0123456789abcdef');

	const samples = [
		'',
		'a',
		'ab',
		'abc',
		'abcd',
		'https://cdn.example.com/assets/2026/hero/banner-1920x1080.avif?v=1',
		'https://example.com/caf\u00e9/\ud83d\ude80',
		'x'.repeat(512),
		'y'.repeat(1200),
	];

	for (const s of samples) {
		const sealed = sealString(s, a, b);
		assert.equal(openString(sealed, a, b), s, `round-trip len=${s.length}`);
	}

	assert.equal(openString('a', a, b), null);
	assert.equal(openString('!!!!', a, b), null);
});
