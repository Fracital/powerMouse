import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMedia() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { VirtualMediaBlob } from './src/realm/mdnWebAudioRtc';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualMediaBlob UTF-8 encode/decode parity with cached TextEncoder/TextDecoder', async () => {
	const { VirtualMediaBlob } = await loadMedia();
	const samples = [
		'',
		'hello ascii world',
		'cafe\u0301 \u00e9 \u00ff \u07ff',
		'\u4f60\u597d\u4e16\u754c \u20ac \ufffd',
		'emoji \u{1f600} \u{1f680} \u{10ffff}',
		'mixed '.repeat(500) + '\u{1f408}'.repeat(100),
	];
	for (const sample of samples) {
		const blob = new VirtualMediaBlob([sample], { type: 'text/plain' });
		const expected = new TextEncoder().encode(sample);
		assert.equal(blob.size, expected.byteLength);
		assert.equal(await blob.text(), sample);
	}
});
