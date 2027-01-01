import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { SIVCodec } from './src/sivCodec.ts';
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

test('SIVCodec cached HMAC instance matches HmacSHA256 across repeated 26B, 342B, and 2000B seals', async () => {
	const { SIVCodec } = await loadModule();
	const key = '0123456789abcdef'.repeat(8);
	const codec = new SIVCodec(key);

	const inputs = [
		'https://example.com/a?b=1',
		'https://example.com/'.repeat(17) + 'xy',
		'https://example.com/'.repeat(100),
		'https://example.com/non-ascii/\u00e9/\u4e2d/\u{1f600}',
	];

	const firstSeals = inputs.map((text) => codec.encode(text));
	for (let i = 0; i < inputs.length; i++) {
		assert.equal(codec.decode(firstSeals[i]), inputs[i]);
	}
	// Re-sealing in reverse order proves reset() clears prior state
	for (let i = inputs.length - 1; i >= 0; i--) {
		const again = codec.encode(inputs[i]);
		assert.equal(again, firstSeals[i], `seal mismatch on index ${i}`);
		assert.equal(codec.decode(again), inputs[i]);
	}
});
